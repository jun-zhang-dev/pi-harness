//! 停止信号（HUP / INT / TERM）的 self-pipe：处理函数只记下信号号、往管道里写一个字节（async-signal-safe），
//! 由调用方的等待线程读出来再做收尾。捕获的处理函数在 exec 时自动复位成默认，子进程不受影响。

use std::os::fd::IntoRawFd;
use std::sync::atomic::{AtomicI32, Ordering};

static PIPE_W: AtomicI32 = AtomicI32::new(-1);
/// 最近一次收到的信号号（0 = 还没收到过）
static PENDING: AtomicI32 = AtomicI32::new(0);

extern "C" fn on_sig(n: libc::c_int) {
    PENDING.store(n, Ordering::SeqCst);
    let fd = PIPE_W.load(Ordering::SeqCst);
    if fd >= 0 {
        let b = n as u8;
        // SAFETY: write 是 async-signal-safe；写失败（管道满）就丢掉。
        unsafe {
            libc::write(fd, (&b as *const u8).cast(), 1);
        }
    }
}

pub const SIGS: [libc::c_int; 3] = [libc::SIGHUP, libc::SIGINT, libc::SIGTERM];

/// 装处理函数，返回管道读端（两端都带 CLOEXEC）；建不了管道返回 None（处理函数没装）。
pub fn install() -> Option<libc::c_int> {
    let (r, w) = crate::proc::pipe().ok()?;
    PIPE_W.store(w.into_raw_fd(), Ordering::SeqCst);
    for s in SIGS {
        // SAFETY: 只改本进程的信号处置。
        unsafe {
            libc::signal(s, on_sig as *const () as libc::sighandler_t);
        }
    }
    Some(r.into_raw_fd())
}

/// 等下一个信号号（>0）；读失败返回 0。
pub fn wait(rfd: libc::c_int) -> i32 {
    let mut b = 0u8;
    loop {
        // SAFETY: 读一个字节到本地变量。
        let r = unsafe { libc::read(rfd, (&mut b as *mut u8).cast(), 1) };
        if r == 1 {
            return b as i32;
        }
        if r < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return 0;
    }
}

/// 处理函数记下的最近一个信号号（0 = 没有）：把信号设成忽略之后再查一次，补上忽略之前已到、等待线程还没送到的那个。
pub fn pending() -> i32 {
    PENDING.load(Ordering::SeqCst)
}

/// 三个信号都设成忽略（之后起的子进程继承“忽略”，同 bash 的 trap ''）。
pub fn ignore_all() {
    for s in SIGS {
        // SAFETY: 只改本进程的信号处置。
        unsafe {
            libc::signal(s, libc::SIG_IGN);
        }
    }
}

/// 按信号 n 的默认处置结束本进程（调用方看到的仍是“被信号 n 终止”）。
pub fn die(n: i32) -> ! {
    // SAFETY: 只改本进程的信号处置并给自己发信号。
    unsafe {
        libc::signal(n, libc::SIG_DFL);
        libc::kill(libc::getpid(), n);
    }
    std::thread::sleep(std::time::Duration::from_secs(1));
    std::process::exit(128 + n)
}

pub fn name(n: i32) -> &'static str {
    match n {
        libc::SIGHUP => "HUP",
        libc::SIGINT => "INT",
        libc::SIGTERM => "TERM",
        _ => "?",
    }
}
