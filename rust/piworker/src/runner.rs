//! 运行器层：只管进程生命周期，不懂 verdict、验收与账本。
//!
//! pi-worker 起的每个子进程（pi 会话、验收脚本、带验收模式调起的会话）都经 `Runner`。本段只有本地后端
//! `LocalRunner`：std::process + 新进程组（`process_group(0)`），超时与停止都按组杀——对应 bash 版的
//! `timeout -k <宽限> <秒> cmd`（GNU timeout 自己当组长、信号发给整组）。tmux / systemd 后端是 bgjob 的事，
//! 接口按 §3 留好：`start/stop/status/leaked/watch_cmd/list` 与 `Exit/Status/Limits` 的形状不随后端变。
//!
//! 和 §3 的差异（pi-worker 需要、§3 没写的）：
//! - `wait(h)`：前台等到结束并返回 `Exit`；`Limits.runtime_s` 到点先 TERM 整组，`Limits.kill_grace_s` 后 KILL。
//! - `Spec` 多三项：`stdin`（默认 /dev/null）、`stderr`（单独的 stderr 文件；不给则并进 `log`）、
//!   `capture_stdout`（stdout 走管道，`start` 把读端交给调用方——pi 的事件流要边读边过滤落盘）。
//! - `arg0`：子进程看到的 argv[0]（带验收模式调自己时保留调用路径，找须知 / 生成命令都按它）。

// 接口按 §3 完整定义（Phase / Status / Proc / stop / status / leaked / watch_cmd / list 与 Limits 的资源项）；
// pi-worker 自己只用到其中一部分，其余是给其他后端与读者的形状，不算死代码。
#![allow(dead_code)]

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::File;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdout, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentrt::proc::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Starting,
    Running,
    Finishing,
    Exited,
    Gone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitKind {
    /// 自己退出（code 是退出码）
    Exited,
    /// 被信号杀（signal 是哪个）
    Killed,
    /// 后端判定内存超限（本地后端不会产生）
    Oom,
    /// Limits.runtime_s 到点被杀（code 照 GNU timeout：TERM 够了 124，动用 KILL 137）
    Timeout,
    /// 命令找不到 / 不可执行（code 照 shell：127 / 126）
    NotStarted,
}

impl ExitKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ExitKind::Exited => "exited",
            ExitKind::Killed => "killed",
            ExitKind::Oom => "oom",
            ExitKind::Timeout => "timeout",
            ExitKind::NotStarted => "not-started",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Exit {
    pub kind: ExitKind,
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub by_stop: bool,
}

impl Exit {
    /// 折成 shell 的退出码（bash 版各处判的就是它）。
    pub fn rc(&self) -> i32 {
        match self.kind {
            ExitKind::Exited | ExitKind::Timeout | ExitKind::NotStarted => self.code.unwrap_or(1),
            ExitKind::Killed | ExitKind::Oom => 128 + self.signal.unwrap_or(libc::SIGKILL),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Limits {
    pub mem: Option<String>,
    pub cpu_quota: Option<String>,
    pub tasks: Option<u32>,
    pub runtime_s: Option<f64>,
    /// runtime_s 到点 TERM 之后多久 KILL（bash 版的 timeout -k）
    pub kill_grace_s: f64,
}

#[derive(Debug, Clone)]
pub struct Proc {
    pub pid: u32,
    pub cmd: String,
}

#[derive(Debug, Clone)]
pub struct Status {
    pub phase: Phase,
    pub exit: Option<Exit>,
    pub cpu_s: Option<f64>,
    pub tasks: Option<u32>,
    pub mem_bytes: Option<u64>,
    pub leaf_cmds: Vec<String>,
    pub invocation: String,
}

/// 后端无关的句柄；后端私有的状态由后端自己按 key 存。
#[derive(Debug, Clone)]
pub struct Handle {
    pub name: String,
    pub backend: &'static str,
    pub pid: Option<u32>,
    pub invocation: String,
    pub key: usize,
}

/// 起一个子进程要的全部东西。
pub struct Spec {
    pub argv: Vec<OsString>,
    pub arg0: Option<OsString>,
    pub cwd: PathBuf,
    /// 完整环境（不继承调用方，调用方自己拼好）
    pub env: Vec<(OsString, OsString)>,
    /// None：stdout / stderr 继承调用方（前台子进程的输出直接进任务日志）
    pub log: Option<PathBuf>,
    /// 收尾钩子：拿到 RESULT / EXIT_CODE / EXIT_STATUS 环境变量
    pub on_exit: Option<Vec<OsString>>,
    pub limits: Option<Limits>,
    pub stdin: Option<PathBuf>,
    pub stderr: Option<PathBuf>,
    pub capture_stdout: bool,
}

impl Spec {
    pub fn new(
        argv: Vec<OsString>,
        cwd: impl Into<PathBuf>,
        env: Vec<(OsString, OsString)>,
    ) -> Self {
        Spec {
            argv,
            arg0: None,
            cwd: cwd.into(),
            env,
            log: None,
            on_exit: None,
            limits: None,
            stdin: None,
            stderr: None,
            capture_stdout: false,
        }
    }
}

pub trait Runner: Send + Sync {
    fn backend(&self) -> &'static str;
    /// 起进程；capture_stdout 时第二项是 stdout 的读端。
    fn start(&self, name: &str, spec: Spec) -> (Handle, Option<ChildStdout>);
    fn wait(&self, h: &Handle) -> Exit;
    fn stop(&self, h: &Handle, grace_s: f64) -> Exit;
    fn status(&self, h: &Handle) -> Status;
    fn leaked(&self, h: &Handle) -> Vec<Proc>;
    fn watch_cmd(&self, h: &Handle) -> String;
    fn list(&self, prefix: &str) -> Vec<Handle>;
    /// 停掉经本 Runner 起的、还在跑的全部进程树；信号收尾时用。
    fn kill_all(&self, grace_s: f64);
}

/// 本地后端每个子进程的私有状态。
struct Local {
    handle: Handle,
    child: Option<Child>,
    exit: Option<Exit>,
    timed_out: Arc<Mutex<(bool, bool)>>, // (到点了, 动用了 KILL)
    by_stop: bool,
    done_tx: Option<Sender<()>>,
    on_exit: Option<Vec<OsString>>,
    cwd: PathBuf,
    env: Vec<(OsString, OsString)>,
}

pub struct LocalRunner {
    st: Mutex<HashMap<usize, Local>>,
    next: Mutex<usize>,
}

impl Default for LocalRunner {
    fn default() -> Self {
        Self::new()
    }
}

pub fn killpg(pgid: u32, sig: i32) {
    // SAFETY: 只发信号；进程组不在时返回错误，忽略。
    unsafe {
        libc::killpg(pgid as libc::pid_t, sig);
    }
}

fn open_out(p: &PathBuf) -> Option<File> {
    File::create(p).ok()
}

impl LocalRunner {
    pub fn new() -> Self {
        LocalRunner {
            st: Mutex::new(HashMap::new()),
            next: Mutex::new(0),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<usize, Local>> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn not_started(&self, key: usize, code: i32, msg: &str, errf: Option<&PathBuf>) {
        match errf.and_then(|p| std::fs::OpenOptions::new().append(true).open(p).ok()) {
            Some(mut f) => {
                use std::io::Write;
                let _ = writeln!(f, "{msg}");
            }
            None => crate::core::err(msg),
        }
        if let Some(l) = self.lock().get_mut(&key) {
            l.exit = Some(Exit {
                kind: ExitKind::NotStarted,
                code: Some(code),
                signal: None,
                by_stop: false,
            });
        }
    }

    fn run_on_exit(hook: &[OsString], cwd: &PathBuf, env: &[(OsString, OsString)], ex: &Exit) {
        if hook.is_empty() {
            return;
        }
        let mut c = Command::new(&hook[0]);
        c.args(&hook[1..])
            .current_dir(cwd)
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .env("RESULT", ex.kind.as_str())
            .env("EXIT_CODE", ex.kind.as_str())
            .env("EXIT_STATUS", ex.rc().to_string())
            .stdin(Stdio::null());
        let _ = c.status();
    }
}

impl Runner for LocalRunner {
    fn backend(&self) -> &'static str {
        "local"
    }

    fn start(&self, name: &str, spec: Spec) -> (Handle, Option<ChildStdout>) {
        let key = {
            let mut n = self.next.lock().unwrap_or_else(|e| e.into_inner());
            *n += 1;
            *n
        };
        let started = crate::core::unix_now_f();
        let mut handle = Handle {
            name: name.to_string(),
            backend: "local",
            pid: None,
            invocation: String::new(),
            key,
        };
        let timed_out = Arc::new(Mutex::new((false, false)));
        self.lock().insert(
            key,
            Local {
                handle: handle.clone(),
                child: None,
                exit: None,
                timed_out: timed_out.clone(),
                by_stop: false,
                done_tx: None,
                on_exit: spec.on_exit.clone(),
                cwd: spec.cwd.clone(),
                env: spec.env.clone(),
            },
        );
        let Some(prog) = spec.argv.first() else {
            self.not_started(key, 127, "?: 空命令", spec.stderr.as_ref());
            return (handle, None);
        };
        let mut c = Command::new(prog);
        c.args(&spec.argv[1..])
            .current_dir(&spec.cwd)
            .env_clear()
            .envs(spec.env.iter().map(|(k, v)| (k, v)))
            .process_group(0);
        if let Some(a0) = &spec.arg0 {
            c.arg0(a0);
        }
        match spec.stdin.as_ref().and_then(|p| File::open(p).ok()) {
            Some(f) => c.stdin(f),
            None => c.stdin(Stdio::null()),
        };
        let logf = spec.log.as_ref().and_then(open_out);
        if spec.capture_stdout {
            c.stdout(Stdio::piped());
        } else if let Some(f) = &logf {
            match f.try_clone() {
                Ok(f2) => c.stdout(f2),
                Err(_) => c.stdout(Stdio::null()),
            };
        }
        if let Some(p) = &spec.stderr {
            match open_out(p) {
                Some(f) => c.stderr(f),
                None => c.stderr(Stdio::null()),
            };
        } else if let (Some(f), false) = (&logf, spec.capture_stdout) {
            match f.try_clone() {
                Ok(f2) => c.stderr(f2),
                Err(_) => c.stderr(Stdio::null()),
            };
        }
        let mut child = match c.spawn() {
            Ok(ch) => ch,
            Err(e) => {
                // 同 shell：不可执行 126，找不到（含 cwd 不在）127
                let code = if e.kind() == std::io::ErrorKind::PermissionDenied {
                    126
                } else {
                    127
                };
                let msg = format!("{}: {}", prog.to_string_lossy(), e);
                self.not_started(key, code, &msg, spec.stderr.as_ref());
                return (handle, None);
            }
        };
        let pid = child.id();
        handle.pid = Some(pid);
        handle.invocation = format!("{pid}@{started:.6}");
        let stdout = child.stdout.take();
        let mut tx_opt = None;
        if let Some(lim) = &spec.limits
            && let Some(rt) = lim.runtime_s
        {
            let (tx, rx) = mpsc::channel::<()>();
            tx_opt = Some(tx);
            let grace = lim.kill_grace_s;
            let to = timed_out.clone();
            std::thread::spawn(move || {
                match rx.recv_timeout(Duration::from_secs_f64(rt.max(0.0))) {
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                }
                to.lock().unwrap_or_else(|e| e.into_inner()).0 = true;
                killpg(pid, libc::SIGTERM);
                match rx.recv_timeout(Duration::from_secs_f64(grace.max(0.0))) {
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                }
                to.lock().unwrap_or_else(|e| e.into_inner()).1 = true;
                killpg(pid, libc::SIGKILL);
            });
        }
        if let Some(l) = self.lock().get_mut(&key) {
            l.handle = handle.clone();
            l.child = Some(child);
            l.done_tx = tx_opt;
        }
        (handle, stdout)
    }

    fn wait(&self, h: &Handle) -> Exit {
        let (child, timed) = {
            let mut g = self.lock();
            let Some(l) = g.get_mut(&h.key) else {
                return Exit {
                    kind: ExitKind::NotStarted,
                    code: Some(127),
                    signal: None,
                    by_stop: false,
                };
            };
            if let Some(ex) = l.exit {
                return ex;
            }
            (l.child.take(), l.timed_out.clone())
        };
        let Some(mut child) = child else {
            // 另一个线程正在 wait：等它记下结果
            loop {
                std::thread::sleep(Duration::from_millis(20));
                if let Some(ex) = self.lock().get(&h.key).and_then(|l| l.exit) {
                    return ex;
                }
            }
        };
        let st = child.wait();
        let (to, hard) = *timed.lock().unwrap_or_else(|e| e.into_inner());
        let mut g = self.lock();
        let Some(l) = g.get_mut(&h.key) else {
            return Exit {
                kind: ExitKind::Exited,
                code: Some(1),
                signal: None,
                by_stop: false,
            };
        };
        if let Some(tx) = l.done_tx.take() {
            let _ = tx.send(());
        }
        let ex = match st {
            Err(_) => Exit {
                kind: ExitKind::Exited,
                code: Some(1),
                signal: None,
                by_stop: l.by_stop,
            },
            Ok(_) if to => Exit {
                kind: ExitKind::Timeout,
                code: Some(if hard { 137 } else { 124 }),
                signal: Some(if hard { libc::SIGKILL } else { libc::SIGTERM }),
                by_stop: l.by_stop,
            },
            Ok(s) => match (s.code(), s.signal()) {
                (Some(c), _) => Exit {
                    kind: ExitKind::Exited,
                    code: Some(c),
                    signal: None,
                    by_stop: l.by_stop,
                },
                (None, sig) => Exit {
                    kind: ExitKind::Killed,
                    code: None,
                    signal: sig,
                    by_stop: l.by_stop,
                },
            },
        };
        l.exit = Some(ex);
        let hook = l.on_exit.clone();
        let cwd = l.cwd.clone();
        let env = l.env.clone();
        drop(g);
        if let Some(hook) = hook {
            Self::run_on_exit(&hook, &cwd, &env, &ex);
        }
        ex
    }

    fn stop(&self, h: &Handle, grace_s: f64) -> Exit {
        let pid = {
            let mut g = self.lock();
            let Some(l) = g.get_mut(&h.key) else {
                return Exit {
                    kind: ExitKind::NotStarted,
                    code: Some(127),
                    signal: None,
                    by_stop: false,
                };
            };
            if let Some(ex) = l.exit {
                return ex;
            }
            l.by_stop = true;
            l.handle.pid
        };
        let Some(pid) = pid else {
            return self.wait(h);
        };
        killpg(pid, libc::SIGTERM);
        let deadline = std::time::Instant::now() + Duration::from_secs_f64(grace_s.max(0.0));
        loop {
            let alive = {
                let mut g = self.lock();
                match g.get_mut(&h.key).and_then(|l| l.child.as_mut()) {
                    Some(c) => matches!(c.try_wait(), Ok(None)),
                    None => false,
                }
            };
            if !alive {
                break;
            }
            if std::time::Instant::now() >= deadline {
                killpg(pid, libc::SIGKILL);
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        self.wait(h)
    }

    fn status(&self, h: &Handle) -> Status {
        let mut g = self.lock();
        let mk = |phase, exit| Status {
            phase,
            exit,
            cpu_s: None,
            tasks: None,
            mem_bytes: None,
            leaf_cmds: Vec::new(),
            invocation: h.invocation.clone(),
        };
        let Some(l) = g.get_mut(&h.key) else {
            return mk(Phase::Gone, None);
        };
        if let Some(ex) = l.exit {
            return mk(Phase::Exited, Some(ex));
        }
        match l.child.as_mut() {
            None if l.handle.pid.is_some() => mk(Phase::Running, None), // 有线程在 wait 它
            None => mk(Phase::Starting, None),
            Some(c) => match c.try_wait() {
                Ok(None) => mk(Phase::Running, None),
                Ok(Some(_)) | Err(_) => mk(Phase::Finishing, None),
            },
        }
    }

    /// 主进程结束后仍留在它进程组里的进程。
    fn leaked(&self, h: &Handle) -> Vec<Proc> {
        let Some(pg) = h.pid else {
            return Vec::new();
        };
        let mut out = Vec::new();
        if let Ok(rd) = std::fs::read_dir("/proc") {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let Ok(pid) = name.parse::<u32>() else {
                    continue;
                };
                let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                    continue;
                };
                let Some(i) = stat.rfind(')') else { continue };
                let fields: Vec<&str> = stat[i + 2..].split_whitespace().collect();
                if fields.get(2).and_then(|x| x.parse::<u32>().ok()) == Some(pg) && pid != pg {
                    let cmd = std::fs::read(format!("/proc/{pid}/cmdline"))
                        .map(|b| {
                            String::from_utf8_lossy(&b)
                                .replace('\0', " ")
                                .trim()
                                .to_string()
                        })
                        .unwrap_or_default();
                    out.push(Proc { pid, cmd });
                }
            }
            return out;
        }
        let Ok(o) = Command::new("ps")
            .args(["-axo", "pid=,pgid=,command="])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            return out;
        };
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            let mut it = line.split_whitespace();
            let (Some(p), Some(g)) = (it.next(), it.next()) else {
                continue;
            };
            if g == pg.to_string() && p != pg.to_string() {
                let cmd: Vec<&str> = it.collect();
                if let Ok(pid) = p.parse() {
                    out.push(Proc {
                        pid,
                        cmd: cmd.join(" "),
                    });
                }
            }
        }
        out
    }

    fn watch_cmd(&self, h: &Handle) -> String {
        match h.pid {
            Some(p) => format!("ps -o pid,stat,command -g {p}"),
            None => String::new(),
        }
    }

    fn list(&self, prefix: &str) -> Vec<Handle> {
        let g = self.lock();
        let mut v: Vec<Handle> = g
            .values()
            .filter(|l| l.handle.name.starts_with(prefix))
            .map(|l| l.handle.clone())
            .collect();
        v.sort_by_key(|h| h.key);
        v
    }

    fn kill_all(&self, grace_s: f64) {
        let handles = self.list("");
        let grace = Duration::from_secs_f64(grace_s.max(0.0));
        for h in handles {
            if self.status(&h).exit.is_none()
                && let Some(pid) = h.pid
            {
                // 先按父子关系快照杀树，再由 stop reap 根进程；这样 pi 自己 setsid 也不会逃掉。
                agentrt::stop_tree(pid as i32, grace);
                let _ = self.stop(&h, grace_s);
            }
        }
    }
}

/// 后端在运行时选：目前只有本地后端（tmux / systemd 后端以后由 bgjob 提供）。
pub fn default_runner() -> Arc<dyn Runner> {
    Arc::new(LocalRunner::new())
}
