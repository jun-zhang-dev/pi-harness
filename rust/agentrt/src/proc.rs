//! 起子进程：三个 crate 都用这里的 [`Command`]，不直接用标准库的。
//!
//! macOS 没有 pipe2：建管道后才补 CLOEXEC，这一瞬别的线程起了进程，那个进程就继承到管道写端，读的一方要等它退出才读到头。
//! 所以“建管道 + 起进程”一次只许一个线程（[`one`]）；等待和读输出都在锁外，并行的调用互不等待。
//! 自己建管道也走 [`pipe`]，同一把锁。漏用由 `rust/agentrt/tests/spawn_scan.rs` 拦（三个 crate 的 `cargo test` 都跑它）。

use std::ffi::OsStr;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, ExitStatus, Output, Stdio};
use std::sync::{Mutex, MutexGuard};

fn one() -> MutexGuard<'static, ()> {
    static ONE: Mutex<()> = Mutex::new(());
    ONE.lock().unwrap_or_else(|e| e.into_inner())
}

/// 标准库的 `Command` 加上面那把锁；方法同名同义。标准库读不出“这一路设过没有”，所以自己记，`output()` 才能只补没设的。
pub struct Command {
    inner: std::process::Command,
    stdin_set: bool,
    stdout_set: bool,
    stderr_set: bool,
}

impl Command {
    pub fn new(program: impl AsRef<OsStr>) -> Self {
        Command {
            inner: std::process::Command::new(program),
            stdin_set: false,
            stdout_set: false,
            stderr_set: false,
        }
    }

    pub fn arg(&mut self, a: impl AsRef<OsStr>) -> &mut Self {
        self.inner.arg(a);
        self
    }

    pub fn args<S: AsRef<OsStr>>(&mut self, a: impl IntoIterator<Item = S>) -> &mut Self {
        self.inner.args(a);
        self
    }

    pub fn arg0(&mut self, a: impl AsRef<OsStr>) -> &mut Self {
        self.inner.arg0(a);
        self
    }

    pub fn env(&mut self, k: impl AsRef<OsStr>, v: impl AsRef<OsStr>) -> &mut Self {
        self.inner.env(k, v);
        self
    }

    pub fn envs<K: AsRef<OsStr>, V: AsRef<OsStr>>(
        &mut self,
        vars: impl IntoIterator<Item = (K, V)>,
    ) -> &mut Self {
        self.inner.envs(vars);
        self
    }

    pub fn env_remove(&mut self, k: impl AsRef<OsStr>) -> &mut Self {
        self.inner.env_remove(k);
        self
    }

    pub fn env_clear(&mut self) -> &mut Self {
        self.inner.env_clear();
        self
    }

    pub fn current_dir(&mut self, d: impl AsRef<Path>) -> &mut Self {
        self.inner.current_dir(d);
        self
    }

    pub fn process_group(&mut self, pgid: i32) -> &mut Self {
        self.inner.process_group(pgid);
        self
    }

    pub fn stdin(&mut self, s: impl Into<Stdio>) -> &mut Self {
        self.inner.stdin(s);
        self.stdin_set = true;
        self
    }

    pub fn stdout(&mut self, s: impl Into<Stdio>) -> &mut Self {
        self.inner.stdout(s);
        self.stdout_set = true;
        self
    }

    pub fn stderr(&mut self, s: impl Into<Stdio>) -> &mut Self {
        self.inner.stderr(s);
        self.stderr_set = true;
        self
    }

    /// 没设过的三路按这次调用的默认补上（不记成“设过”：同一个 Command 再用别的方式起，默认仍各按各的）。
    fn start(&mut self, stdin: fn() -> Stdio, out: fn() -> Stdio) -> io::Result<Child> {
        if !self.stdin_set {
            self.inner.stdin(stdin());
        }
        if !self.stdout_set {
            self.inner.stdout(out());
        }
        if !self.stderr_set {
            self.inner.stderr(out());
        }
        let _held = one();
        self.inner.spawn()
    }

    /// 起了就返回；没设的三路继承。
    pub fn spawn(&mut self) -> io::Result<Child> {
        self.start(Stdio::inherit, Stdio::inherit)
    }

    /// 等它结束；没设的三路继承。
    pub fn status(&mut self) -> io::Result<ExitStatus> {
        self.spawn()?.wait()
    }

    /// 等它结束并收输出；没设的 stdin 给 /dev/null，没设的 stdout / stderr 接管。
    pub fn output(&mut self) -> io::Result<Output> {
        self.start(Stdio::null, Stdio::piped)?.wait_with_output()
    }

    /// 替换自身，不起子进程，不用锁；只在失败时返回。
    pub fn exec(&mut self) -> io::Error {
        self.inner.exec()
    }
}

/// 建一条两端都带 CLOEXEC 的管道：(读端, 写端)。
pub fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0 as libc::c_int; 2];
    let _held = one();
    // SAFETY: pipe 只往本地数组写两个 fd；成功后它们归这里所有，各包一次。
    let (r, w) = unsafe {
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1]))
    };
    for fd in [&r, &w] {
        // SAFETY: 只改刚建出的 fd 的标志。
        unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    Ok((r, w))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    /// 子进程列出自己手里的 fd，数个数。
    fn fds(run: impl Fn(&mut Command) -> Output) -> usize {
        let mut c = Command::new("ls");
        let o = run(c.arg("/dev/fd").stdin(Stdio::null()).stderr(Stdio::null()));
        String::from_utf8_lossy(&o.stdout).lines().count()
    }

    fn by_output(c: &mut Command) -> Output {
        c.output().unwrap()
    }

    fn by_spawn(c: &mut Command) -> Output {
        let k = c.stdout(Stdio::piped()).spawn().unwrap();
        k.wait_with_output().unwrap()
    }

    /// 4 个线程不停地建管道，另 4 个同时起子进程，子进程的 fd 比单独起时多，就是继承到了别人的管道。
    /// `Command::start` 与 `pipe` 任一处去掉锁都红：每次几百个（12-23 实测各 6 次）。
    /// 只让几路 `ls` 互相撞也测得出，但去掉锁后 6 次里有 1 次一个都没撞上，所以用 `pipe` 加压。
    #[test]
    fn pipes_never_leak_into_concurrent_children() {
        let alone = fds(by_output);
        let end = Instant::now() + Duration::from_secs(4);
        let n: usize = std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| {
                    while Instant::now() < end {
                        drop(pipe().unwrap());
                    }
                });
            }
            let probes: Vec<_> = (0..4)
                .map(|_| {
                    s.spawn(|| {
                        let mut n = 0;
                        while Instant::now() < end {
                            n += usize::from(fds(by_output) > alone);
                            n += usize::from(fds(by_spawn) > alone);
                        }
                        n
                    })
                })
                .collect();
            probes.into_iter().map(|p| p.join().unwrap()).sum()
        });
        assert_eq!(n, 0, "有 {n} 个子进程继承到了别人的管道");
    }

    /// 等待和读输出不在锁里：第一个等着 stdin 读到头，这时第二个也得起得来、跑得完。
    #[test]
    fn waiting_does_not_hold_the_lock() {
        type Wait = fn(&mut Command) -> io::Result<ExitStatus>;
        let ways: [Wait; 2] = [Command::status, |c| c.output().map(|o| o.status)];
        for wait in ways {
            let (r, w) = pipe().unwrap();
            let (started, tell) = pipe().unwrap();
            let first = std::thread::spawn(move || {
                let mut c = Command::new("sh");
                c.args(["-c", "echo >&2; cat"]).stdin(r).stderr(tell);
                wait(&mut c).unwrap().success()
            });
            std::fs::File::from(started).read_exact(&mut [0]).unwrap();
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || tx.send(Command::new("true").status().unwrap().success()));
            let second = rx.recv_timeout(Duration::from_secs(60));
            assert_eq!(second, Ok(true), "第一个没结束，第二个就起不来");
            drop(w);
            assert!(first.join().unwrap());
        }
    }

    /// 三路默认与标准库逐个相同；同一个 Command 换一种方式再起，默认也不串。
    #[test]
    fn stdio_defaults_match_std() {
        // 打印自己三路各是什么（设备号:inode），写到第一个参数指的文件
        let script = "import os,sys;open(sys.argv[1],'w').write(' '.join('%d:%d'%(s.st_dev,s.st_ino) for s in map(os.fstat,(0,1,2))))";
        let f = std::env::temp_dir().join(format!("agentrt-stdio-{}", std::process::id()));
        let read = || std::fs::read_to_string(&f).unwrap();
        let args = [OsStr::new("-c"), OsStr::new(script), f.as_os_str()];
        let mut ours = Command::new("python3");
        let mut std_ = std::process::Command::new("python3");
        ours.args(args);
        std_.args(args);

        assert!(ours.output().unwrap().status.success());
        let null = read().split(' ').next().unwrap().to_string();
        assert!(std_.output().unwrap().status.success());
        assert_eq!(read().split(' ').next(), Some(null.as_str()));

        assert!(ours.status().unwrap().success());
        let got = read();
        assert!(std_.status().unwrap().success());
        assert_eq!(got, read());

        let mut k = ours.spawn().unwrap();
        assert!(k.stdin.is_none() && k.stdout.is_none() && k.stderr.is_none());
        assert!(k.wait().unwrap().success());
        assert_eq!(got, read());

        let o = Command::new("sh")
            .args(["-c", "cat; echo o; echo e >&2"])
            .output();
        let o = o.unwrap();
        assert_eq!((&o.stdout[..], &o.stderr[..]), (&b"o\n"[..], &b"e\n"[..]));
        let o = Command::new("sh")
            .args(["-c", "echo o; echo e >&2"])
            .stdout(Stdio::null())
            .output()
            .unwrap();
        assert_eq!((&o.stdout[..], &o.stderr[..]), (&b""[..], &b"e\n"[..]));
        let _ = std::fs::remove_file(f);
    }
}
