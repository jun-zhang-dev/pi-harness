//! 执行体（bash 版的 run.sh = bgjob-run.sh）：`bgjob-rs run <任务目录>/run.sh`，跑在 tmux 会话里。
//! 任务状态由执行体自己声明：pid → 占位 heartbeat → state running；命令（与验收）出结果后到提交点忽略停止信号，
//! 一口气写 watch.fp → result.json → verdict → state done → leaked / commits.jsonl → 账本一行 → rc。
//! 命令仍交给 bash（`bash [-eo pipefail] cmd.sh`），输出同时进 log 与 tmux 窗格（tee 语义）。
//! 命令行里带着 `<任务目录>/run.sh` 这个字面路径：bash 版判“收尾中”看 pid 的命令行含它。

use agentrt::proc::Command;
use agentrt::sig;

use crate::check::{Judged, changed_pins, judge};
use crate::json::{self, Value};
use crate::ledger::{commits_values, gitcommits, links_values};
use crate::result::{self, PassBy, Verdict, self_report};
use crate::util::{
    alive, append, bash_bin, cat, cut_sp, descendants, dirname, is_file, kill, ledger_append, now,
    ps_table, read, sleep_s, test_hold, tree_of, ts, which, write, write_atomic,
};
use std::env;
use std::ffi::OsStr;
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

/// run.sh 头部（派发者写下的参数；同 bash 版 `d= root= cwd= strict= BASH_BIN= PW_BIN=`）。
struct Hdr {
    d: String,
    root: String,
    cwd: String,
    strict: bool,
    bash: String,
    pw: String,
}

fn parse_hdr(runsh: &str) -> Hdr {
    let mut h = Hdr {
        d: dirname(runsh),
        root: String::new(),
        cwd: String::new(),
        strict: false,
        bash: String::new(),
        pw: String::new(),
    };
    for line in read(runsh).unwrap_or_default().lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let v = crate::util::unshq(v);
        match k {
            "d" => h.d = v,
            "root" => h.root = v,
            "cwd" => h.cwd = v,
            "strict" => h.strict = !v.is_empty(),
            "BASH_BIN" => h.bash = v,
            "PW_BIN" => h.pw = v,
            _ => {}
        }
    }
    if h.root.is_empty() {
        h.root = dirname(&h.d);
    }
    h
}

// ---------------- 信号 ----------------

/// 收到的停止信号（只处理这三个）
#[derive(Clone, Copy)]
enum Sig {
    Hup,
    Term,
    Int,
}

impl Sig {
    fn from(n: i32) -> Option<Sig> {
        match n {
            libc::SIGHUP => Some(Sig::Hup),
            libc::SIGTERM => Some(Sig::Term),
            libc::SIGINT => Some(Sig::Int),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Sig::Hup => "HUP",
            Sig::Term => "TERM",
            Sig::Int => "INT",
        }
    }
    fn num(self) -> i32 {
        match self {
            Sig::Hup => 1,
            Sig::Term => 15,
            Sig::Int => 2,
        }
    }
}

enum Ev {
    Exit(i32),
    Sig(Sig),
}

/// 停止信号走共享的 self-pipe（agentrt::sig）；等待线程把信号转成事件。
fn install_signals(tx: mpsc::Sender<Ev>) {
    let Some(rfd) = sig::install() else {
        return;
    };
    std::thread::spawn(move || {
        loop {
            let n = sig::wait(rfd);
            if n == 0 {
                return;
            }
            if let Some(s) = Sig::from(n)
                && tx.send(Ev::Sig(s)).is_err()
            {
                return;
            }
        }
    });
}

// ---------------- 执行体状态 ----------------

struct Run {
    h: Hdr,
    /// 本次执行的编号（与 attempt 文件相同；核对与结论都用这个本地值，不从命令可写的文件回读）
    attempt: String,
    t_start: i64,
    hb_stop: Arc<AtomicBool>,
    hb: Option<std::thread::JoinHandle<()>>,
    /// 真的处理了信号才有（账本 ended_by：owner-stop / pi-exit / signal；否则 exit）
    sig_by: Option<&'static str>,
}

const TRACK_FD: i32 = 199;

impl Run {
    fn p(&self, f: &str) -> String {
        format!("{}/{}", self.h.d, f)
    }

    fn st(&self, s: &str) {
        write_atomic(&self.p("state"), format!("{} {s}\n", ts()).as_bytes());
    }

    fn stop_hb(&mut self) {
        self.hb_stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.hb.take() {
            let _ = h.join();
        }
    }

    /// 杀净子孙进程树：TERM，3s 不退升级 KILL。
    fn killtree(&self) {
        let me = std::process::id() as i32;
        let pids = descendants(me);
        if pids.is_empty() {
            return;
        }
        for p in &pids {
            kill(*p, libc::SIGTERM);
        }
        for _ in 0..10 {
            if !pids.iter().any(|p| alive(*p)) {
                return;
            }
            sleep_s(0.3);
        }
        for p in &pids {
            kill(*p, libc::SIGKILL);
        }
    }

    /// 逃逸检测（只报不杀）：关掉自己的 track fd，仍持有它的进程 = 脱离进程树还活着，写 leaked。
    fn leakscan(&self) {
        // SAFETY: 关闭本进程的 fd 199（track）。
        unsafe {
            libc::close(TRACK_FD);
        }
        let lsof = which("lsof").unwrap_or_else(|| "/usr/sbin/lsof".into());
        if !crate::util::is_exec_file(&lsof) {
            return;
        }
        let track = self.p("track");
        let Some((_, out)) =
            crate::util::output(Command::new(&lsof).args(["-w", "-t", "--", &track]))
        else {
            return;
        };
        let pids: Vec<String> = String::from_utf8_lossy(&out)
            .split_whitespace()
            .map(String::from)
            .collect();
        if pids.is_empty() {
            return;
        }
        let mut body = String::new();
        for p in &pids {
            let c = p
                .parse::<i32>()
                .ok()
                .and_then(crate::util::ps_command)
                .unwrap_or_default();
            let c: String = c
                .split('\n')
                .map(|l| l.chars().take(200).collect::<String>())
                .collect::<Vec<_>>()
                .join("\n");
            body.push_str(&format!("{p}\t{}\n", c.trim_end_matches('\n')));
        }
        write_atomic(&self.p("leaked"), body.as_bytes());
    }

    /// 结论出处：cmd-verdict 在且 .src 的哈希一致 → pi-worker；在但对不上 → other；不在 → none。
    fn vsrc(&self) -> &'static str {
        if !is_file(&self.p("cmd-verdict")) {
            "none"
        } else if result::worker_src(&self.h.d).is_some() {
            "pi-worker"
        } else {
            "other"
        }
    }

    fn finish(&mut self, rc: i32) {
        test_hold("finish");
        self.stop_hb();
        self.leakscan();
        gitcommits(&self.h.d);
        let meta = self.p("meta.json");
        if is_file(&meta) {
            let ok = match read(&meta)
                .and_then(|s| json::parse(&s))
                .filter(|v| v.is_obj())
            {
                Some(mut v) => {
                    let leaked = read(&self.p("leaked"))
                        .map(|s| s.matches('\n').count())
                        .unwrap_or(0);
                    let verdict = cat(&self.p("verdict"));
                    let state = read(&self.p("state"))
                        .map(|s| cut_sp(&s, 2, true))
                        .unwrap_or_default();
                    v.set("end", Value::Str(ts()));
                    v.set("dur_s", Value::Num((now() - self.t_start).to_string()));
                    v.set("rc", Value::Num(rc.to_string()));
                    v.set(
                        "verdict",
                        if verdict.is_empty() {
                            Value::Null
                        } else {
                            Value::Str(verdict)
                        },
                    );
                    v.set("state", Value::Str(state));
                    v.set("ended_by", Value::Str(self.sig_by.unwrap_or("exit").into()));
                    v.set("leaked", Value::Num(leaked.to_string()));
                    v.set("verdict_src", Value::Str(self.vsrc().into()));
                    let wfp = cat(&self.p("watch.fp"));
                    if !wfp.is_empty() {
                        v.set("watch_fp", Value::Str(wfp));
                    }
                    if is_file(&self.p("commits.jsonl")) {
                        v.set("git_commits", Value::Arr(commits_values(&self.h.d)));
                    }
                    let lks = links_values(&self.h.d);
                    if !lks.is_empty() {
                        v.set("links", Value::Arr(lks));
                    }
                    let mut line = json::dump_jaq(&v);
                    line.push('\n');
                    ledger_append(&format!("{}/ledger.jsonl", self.h.root), line.as_bytes())
                }
                None => false,
            };
            if !ok {
                append(&self.p("log"), "bgjob: ledger 写入失败\n".as_bytes());
            }
        }
        write_atomic(&self.p("rc"), format!("{rc}\n").as_bytes());
    }

    fn on_sig(&mut self, s: Sig) -> ! {
        sig::ignore_all();
        if is_file(&self.p("stopped")) {
            self.st(&format!("stopped sig={}", s.name()));
            self.sig_by = Some("owner-stop");
        } else {
            self.st(&format!("killed sig={}", s.name()));
            self.sig_by = Some(if is_file(&self.p("killed")) {
                "pi-exit"
            } else {
                "signal"
            });
        }
        self.stop_hb();
        self.killtree();
        let rc = 128 + s.num();
        let v = if is_file(&self.p("stopped")) {
            Verdict::Stopped
        } else {
            Verdict::Killed(s.name().into())
        };
        result::commit(&self.h.d, &self.attempt, rc, &v);
        self.finish(rc);
        std::process::exit(rc);
    }

    /// 起一个子进程（stdout+stderr 合到一根管道），输出逐块写进 sinks（log / check.log 与 tmux 窗格），
    /// 等它结束并读到 EOF（同 bash 的 `… | tee`：命令退出且管道读完才算这一步结束）；期间来的停止信号走 on_sig。
    fn run_piped(
        &mut self,
        mut cmd: Command,
        sinks: Vec<std::fs::File>,
        to_stdout: bool,
        rx: &mpsc::Receiver<Ev>,
        tx: &mpsc::Sender<Ev>,
    ) -> i32 {
        let Ok((r, w)) = agentrt::proc::pipe() else {
            return 1;
        };
        let w2 = w.try_clone();
        let Ok(w2) = w2 else { return 1 };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::from(w))
            .stderr(Stdio::from(w2));
        let child = cmd.spawn();
        drop(cmd); // 关掉本进程里的写端，命令退出后读端才见 EOF
        let mut child = match child {
            Ok(c) => c,
            Err(_) => return 127,
        };
        let mut rf = std::fs::File::from(r);
        let reader = std::thread::spawn(move || {
            let mut sinks = sinks;
            let mut buf = [0u8; 8192];
            let mut out = std::io::stdout();
            loop {
                match rf.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        for s in sinks.iter_mut() {
                            let _ = s.write_all(&buf[..n]);
                        }
                        if to_stdout {
                            let _ = out.write_all(&buf[..n]);
                            let _ = out.flush();
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
        let tx2 = tx.clone();
        std::thread::spawn(move || {
            let code = child.wait().map(crate::util::code_of).unwrap_or(1);
            let _ = reader.join();
            let _ = tx2.send(Ev::Exit(code));
        });
        match rx.recv() {
            Ok(Ev::Sig(s)) => self.on_sig(s),
            Ok(Ev::Exit(c)) => {
                // 命令与信号同时到：信号先处理（bash 的 wait 被 trap 打断，trap 先跑）
                if let Some(s) = Sig::from(sig::pending()) {
                    self.on_sig(s);
                }
                c
            }
            Err(_) => 1,
        }
    }
}

/// 验收的结果
enum Check {
    Ran(i32),
    /// 钉住（--pin）的验收文件在派发后被改：不跑验收
    PinChanged,
}

/// verdict 的首词（proto/vocab/verdict-words.txt；tests/proto.test.ts 的 VR 从这里的 word() 取词）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Word {
    Pass,
    Fail,
    Unknown,
    Waiting,
    Skipped,
}

impl Word {
    pub fn word(self) -> &'static str {
        match self {
            Word::Pass => "pass",
            Word::Fail => "fail",
            Word::Unknown => "unknown",
            Word::Waiting => "waiting",
            Word::Skipped => "skipped",
        }
    }

    pub fn parse(s: &str) -> Option<Word> {
        [
            Word::Pass,
            Word::Fail,
            Word::Unknown,
            Word::Waiting,
            Word::Skipped,
        ]
        .into_iter()
        .find(|w| w.word() == s)
    }
}

/// 心跳旁车（线程版）：每 HB 秒采样本进程的子孙树，写 heartbeat："epoch CPU秒 进程数 pid和<TAB>叶子命令"。
fn heartbeat(d: String, hb: f64, stop: Arc<AtomicBool>) {
    let me = std::process::id() as i32;
    while !stop.load(Ordering::SeqCst) {
        let (t, ps) = ps_table("pid=,ppid=,time=,command=");
        let now_s = now();
        let set = tree_of(me, &t, ps);
        let mut cpu = 0.0f64;
        let mut sum: i64 = 0;
        let mut haskid: Vec<i32> = Vec::new();
        for (pid, ppid, rest) in &t {
            if !set.contains(pid) {
                continue;
            }
            sum += *pid as i64;
            haskid.push(*ppid);
            let tm = rest.split(' ').next().unwrap_or("");
            cpu += cpu_secs(tm);
        }
        let mut leaves: Vec<(i32, String)> = Vec::new();
        for (pid, _, rest) in &t {
            if !set.contains(pid) || haskid.contains(pid) {
                continue;
            }
            let cmd = rest.split_once(' ').map(|x| x.1).unwrap_or("");
            if cmd.starts_with("tee ") {
                continue;
            }
            leaves.push((*pid, cmd.chars().take(120).collect()));
        }
        leaves.sort_by_key(|x| x.0);
        let leaf: Vec<String> = leaves.into_iter().map(|x| x.1).collect();
        let line = format!(
            "{now_s} {cpu:.2} {} {sum}\t{}\n",
            set.len(),
            leaf.join("; ")
        );
        if !stop.load(Ordering::SeqCst) {
            write_atomic(&format!("{d}/heartbeat"), line.as_bytes());
        }
        let mut waited = 0.0;
        while waited < hb && !stop.load(Ordering::SeqCst) {
            let step = (hb - waited).min(0.1);
            sleep_s(step);
            waited += step;
        }
    }
}

/// ps 的 time 列（[d-][hh:]mm:ss[.cc]）→ 秒
fn cpu_secs(t: &str) -> f64 {
    let (days, rest) = match t.split_once('-') {
        Some((d, r)) => (d.parse::<f64>().unwrap_or(0.0), r),
        None => (0.0, t),
    };
    let mut v = 0.0;
    for f in rest.split(':') {
        v = v * 60.0 + f.parse::<f64>().unwrap_or(0.0);
    }
    v + days * 86400.0
}

/// cmd-verdict 的第一行（按字符截到 200、不可打印字符换空格、去首尾空白；同 bash 版里的 python 片段）。
pub fn cmd_verdict_line(p: &str) -> String {
    let Ok(b) = std::fs::read(p) else {
        return String::new();
    };
    let end = b
        .iter()
        .position(|c| *c == b'\n')
        .map(|i| i + 1)
        .unwrap_or(b.len());
    let l = String::from_utf8_lossy(&b[..end]);
    let l = l.trim_end_matches(['\r', '\n']);
    let s: String = l
        .chars()
        .map(|c| if printable(c) { c } else { ' ' })
        .take(200)
        .collect();
    s.trim().to_string()
}

/// Python str.isprintable 的近似：控制字符、除 ASCII 空格外的空白、常见格式字符（Cf）与私用区不可打印。
fn printable(c: char) -> bool {
    let u = c as u32;
    if c.is_control() || (c.is_whitespace() && c != ' ') {
        return false;
    }
    let cf = matches!(u,
        0xAD | 0x600..=0x605 | 0x61C | 0x6DD | 0x70F | 0x8E2 | 0x180E | 0x200B..=0x200F
        | 0x202A..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F | 0xFEFF | 0xFFF9..=0xFFFB
        | 0x110BD | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F
        | 0xE000..=0xF8FF | 0xF0000..);
    !cf
}

pub fn main(args: &[String]) -> i32 {
    let Some(runsh) = args.first() else {
        eprintln!("usage: bgjob-rs run <任务目录>/run.sh");
        return 2;
    };
    let mut h = parse_hdr(runsh);
    let d = h.d.clone();
    let Some(data) = take_env(&d) else {
        return 1;
    };
    // 长寿的 tmux server 可能带着其他派发者的密钥；仅保留终端信息供缺省时补回。
    let terminal = ["TMUX", "TMUX_PANE", "TERM"].map(|k| (k, env::var_os(k).unwrap_or_default()));
    // SAFETY: 此时只有主线程，尚未启动信号、心跳线程或子进程。
    unsafe {
        for (k, _) in env::vars_os() {
            env::remove_var(k);
        }
        for kv in data.split(|c| *c == 0) {
            if let Some(i) = kv.iter().position(|c| *c == b'=')
                && i > 0
            {
                env::set_var(OsStr::from_bytes(&kv[..i]), OsStr::from_bytes(&kv[i + 1..]));
            }
        }
        for (k, v) in terminal {
            if env::var_os(k).is_none_or(|s| s.is_empty()) && !v.is_empty() {
                env::set_var(k, v);
            }
        }
        env::remove_var("BGJOB_VERDICT_FILE");
        env::remove_var("BGJOB_LINKS_FILE");
        env::remove_var("BGJOB_ATTEMPT");
        env::remove_var("GIT_TRACE2_EVENT");
    }
    if h.bash.is_empty() {
        h.bash = bash_bin();
    }
    // 在发布 running 之前落盘；核对用本地值，不从命令可写的文件回读。
    let mut bytes = [0u8; 16];
    if let Err(e) = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)) {
        eprintln!("bgjob: 生成 attempt 失败：{e}");
        return not_started(&d, result::LEGACY);
    }
    let attempt = format!("{:032x}", u128::from_be_bytes(bytes));
    if !write_atomic(&format!("{d}/attempt"), format!("{attempt}\n").as_bytes()) {
        eprintln!("bgjob: 写入 attempt 失败");
        return not_started(&d, result::LEGACY);
    }
    if std::env::set_current_dir(&h.cwd).is_err() {
        return not_started(&d, &attempt);
    }
    // SAFETY: 同上。
    unsafe {
        std::env::set_var("PWD", &h.cwd);
    }
    let hb_sec = std::env::var("BGJOB_HB_SEC")
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(30.0);
    let (tx, rx) = mpsc::channel::<Ev>();
    let mut run = Run {
        h,
        attempt,
        t_start: now(),
        hb_stop: Arc::new(AtomicBool::new(false)),
        hb: None,
        sig_by: None,
    };
    install_signals(tx.clone());
    let me = std::process::id();
    write_atomic(&run.p("pid"), format!("{me}\n").as_bytes());
    write(
        &run.p("heartbeat"),
        format!("{} 0 0 0\t\n", now()).as_bytes(),
    );
    run.st("running");
    // 防空闲睡眠（macOS）：在打开 track 之前起，否则会被逃逸检测报成 leaked
    if std::env::var("BGJOB_NO_CAFFEINATE")
        .map(|s| s.is_empty())
        .unwrap_or(true)
        && let Some(caf) = which("caffeinate")
    {
        let _ = Command::new(caf)
            .args(["-i", "-w", &me.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    // track：子孙进程都继承 fd 199（不带 CLOEXEC），结束时仍持有它的 = 逃逸
    if let Ok(f) = std::fs::File::create(run.p("track")) {
        use std::os::fd::IntoRawFd;
        let fd = f.into_raw_fd();
        // SAFETY: dup2 到 199（新 fd 不带 CLOEXEC），再关掉原 fd。
        unsafe {
            libc::dup2(fd, TRACK_FD);
            libc::close(fd);
        }
    }
    {
        let (dd, stop) = (d.clone(), run.hb_stop.clone());
        run.hb = Some(std::thread::spawn(move || heartbeat(dd, hb_sec, stop)));
    }
    // 命令：git trace2、结论文件、关联声明只给命令子树
    let mut cmd = Command::new(&run.h.bash);
    if run.h.strict {
        cmd.arg("-eo").arg("pipefail");
    }
    cmd.arg(run.p("cmd.sh"));
    if std::env::var("BGJOB_NO_GIT_TRACE")
        .map(|s| s.is_empty())
        .unwrap_or(true)
        && std::fs::create_dir_all(run.p("git-trace")).is_ok()
    {
        cmd.env("GIT_TRACE2_EVENT", run.p("git-trace"));
    }
    if is_file(&run.p("selfverdict")) {
        cmd.env("BGJOB_VERDICT_FILE", run.p("cmd-verdict"));
    }
    cmd.env("BGJOB_ATTEMPT", &run.attempt);
    cmd.env("BGJOB_LINKS_FILE", run.p("links.jsonl"));
    let sinks: Vec<std::fs::File> = std::fs::File::create(run.p("log")).into_iter().collect();
    let rc = run.run_piped(cmd, sinks, true, &rx, &tx);
    let mut c: Option<Check> = None; // 验收结果（有 --check 且 rc=0 才有）
    let has_check = is_file(&run.p("check.sh"));
    if has_check && rc == 0 {
        run.st("checking");
        let pinbad = changed_pins(&d, &run.p("fp.sh"));
        if !pinbad.is_empty() {
            let msg = format!("--- bgjob check: 未运行——验收文件在派发后被改：{pinbad}---\n");
            append(&run.p("log"), msg.as_bytes());
            write(&run.p("check.log"), msg.as_bytes());
            c = Some(Check::PinChanged);
        } else {
            let mut head = std::fs::read(run.p("check.sh")).unwrap_or_default();
            head.truncate(200);
            while head.last() == Some(&b'\n') {
                head.pop();
            }
            let mut m = b"--- bgjob check: ".to_vec();
            m.extend_from_slice(&head);
            m.extend_from_slice(b" ---\n");
            append(&run.p("log"), &m);
            let mut ck = Command::new(&run.h.bash);
            ck.arg(run.p("check.sh"));
            let mut sinks = Vec::new();
            if let Ok(f) = std::fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(run.p("log"))
            {
                sinks.push(f);
            }
            if let Ok(f) = std::fs::File::create(run.p("check.log")) {
                sinks.push(f);
            }
            c = Some(Check::Ran(run.run_piped(ck, sinks, false, &rx, &tx)));
        }
    }
    // 提交点：此后忽略停止信号；忽略之前已到的信号仍按被停处理（bash 的 trap 在下一条命令前执行）
    sig::ignore_all();
    if let Some(s) = Sig::from(sig::pending()) {
        run.on_sig(s);
    }
    test_hold("commit");
    let own = self_report(&d);
    // 结论从哪来（顺序即优先级，同 bash 版提交点的四种情况）
    let v = match c {
        Some(Check::Ran(x)) => match judge(x) {
            Judged::Pass => Verdict::Pass(PassBy::Check),
            Judged::Unknown => Verdict::CheckUnknown,
            Judged::Fail(x) => Verdict::CheckFail(x),
        },
        Some(Check::PinChanged) => Verdict::CheckChanged,
        None => match own.word {
            Some(Word::Pass) if rc == 0 => {
                let (runs, bad) = selfpass_check(&run);
                if bad.is_empty() {
                    let run = runs.into_iter().next();
                    Verdict::Pass(run.map_or(PassBy::SelfOnly, PassBy::Worker))
                } else {
                    Verdict::SelfPassMismatch(bad)
                }
            }
            Some(w @ (Word::Fail | Word::Waiting | Word::Unknown)) if rc != 0 => {
                Verdict::Reported(w, own.line, own.by)
            }
            Some(Word::Pass | Word::Fail | Word::Waiting | Word::Unknown | Word::Skipped)
            | None => {
                if rc != 0 {
                    Verdict::TaskExit(rc)
                } else {
                    Verdict::NoCheck
                }
            }
        },
    };
    if v.text(has_check).is_some() && is_file(&run.p("watch")) {
        let fp = run.p("fp.sh");
        let mut body = String::new();
        for w in read(&run.p("watch"))
            .unwrap_or_default()
            .split_terminator('\n')
        {
            if !w.is_empty() {
                body.push_str(&format!("{}\t{w}\n", crate::fp::run(&fp, &[w])));
            }
        }
        write_atomic(&run.p("watch.fp"), body.as_bytes());
    }
    result::commit(&d, &run.attempt, rc, &v);
    run.stop_hb();
    run.st(&format!("done rc={rc}"));
    run.finish(rc);
    rc
}

/// 命令没启动成：结论与退出码（1）照样落盘，等着的人才看得到结束。
fn not_started(d: &str, attempt: &str) -> i32 {
    result::commit(d, attempt, 1, &Verdict::NotStarted);
    write_atomic(&format!("{d}/rc"), b"1\n");
    1
}

/// 自报 pass 的交叉核对：links 里带验收（mode=check|segs）的 pi-worker run_dir，按本次编号核对，只有无编号旧关联才按开始时间。
/// 返回（核对得上的 run_dir，核对不上的 run_dir 与原因）。
fn selfpass_check(run: &Run) -> (Vec<String>, Vec<String>) {
    let attempt = run.attempt.as_str();
    let mut pw = run.h.pw.clone();
    if pw.is_empty() || !is_file(&pw) {
        pw = which("pi-worker").unwrap_or_default();
    }
    let mut seen = Vec::new();
    let mut good = Vec::new();
    let mut bad = Vec::new();
    for (rd, tag) in result::checked_links(&run.h.d) {
        if tag.as_ref().is_some_and(|id| id.as_str() != Some(attempt)) {
            bad.push(format!("{rd}（attempt 不符）"));
            continue;
        }
        let key = (rd, tag.is_some());
        if !seen.contains(&key) {
            seen.push(key);
        }
    }
    let since = run.t_start.to_string();
    for (rd, tagged) in seen {
        let (flag, value) = if tagged {
            ("--attempt", attempt)
        } else {
            ("--since", since.as_str())
        };
        if pw.is_empty() {
            bad.push(format!("{rd}（找不到 pi-worker，核对不了）"));
            continue;
        }
        let r = Command::new(&run.h.bash)
            .arg(&pw)
            .args(["verdict", flag, value, &rd])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(crate::util::code_of)
            .unwrap_or(127);
        match r {
            0 => good.push(rd),
            1 => bad.push(rd),
            _ => bad.push(format!("{rd}（pi-worker verdict exit {r}，核对不了）")),
        }
    }
    (good, bad)
}

/// 新派和重跑各有一份新 env；没能读完并删除就不能执行，也不能覆盖其他执行体的结果。
fn take_env(d: &str) -> Option<Vec<u8>> {
    let path = format!("{d}/env");
    match std::fs::read(&path).and_then(|data| {
        std::fs::remove_file(&path)?;
        Ok(data)
    }) {
        Ok(data) => Some(data),
        Err(e) => {
            let msg = format!("bgjob: 无法读取并删除 {path}，未启动任务：{e}");
            eprintln!("{msg}");
            // tmux 窗格退出后 stderr 不再可见；只在没有旧日志时留一份诊断。
            if let Ok(mut log) = std::fs::File::create_new(format!("{d}/log")) {
                let _ = writeln!(log, "{msg}");
            }
            None
        }
    }
}
