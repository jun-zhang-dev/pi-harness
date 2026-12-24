//! 文件小件：存在性判断、读、删、原子写（tmp+rename）、追加、非阻塞排他 flock。

use std::fs;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::Path;

pub fn is_file(p: &str) -> bool {
    Path::new(p).is_file()
}

pub fn is_dir(p: &str) -> bool {
    Path::new(p).is_dir()
}

pub fn exists(p: &str) -> bool {
    Path::new(p).exists()
}

/// 不跟 symlink 的存在（`[ -L f ] || [ -e f ]`）。
pub fn lexists(p: &str) -> bool {
    fs::symlink_metadata(p).is_ok()
}

/// 读成文本（非 UTF-8 字节按 U+FFFD 替换）；读不了为 None。
pub fn read_text(p: &str) -> Option<String> {
    fs::read(p)
        .ok()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
}

pub fn rm(p: &str) {
    let _ = fs::remove_file(p);
}

pub fn is_exec_file(p: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match fs::metadata(p) {
        Ok(m) => m.is_file() && m.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

/// 原子写：先写 `<p>.tmp` 再 rename（同目录）。
pub fn write_atomic(p: &str, data: &[u8]) -> std::io::Result<()> {
    let tmp = format!("{p}.tmp");
    fs::write(&tmp, data)?;
    fs::rename(&tmp, p)
}

/// 追加（`>>`，不在就建）。
pub fn append(p: &str, data: &[u8]) -> std::io::Result<()> {
    let mut f = fs::OpenOptions::new().append(true).create(true).open(p)?;
    f.write_all(data)
}

pub enum LockErr {
    /// 锁文件打不开（建不了）
    Open,
    /// 别人持有
    Busy,
}

/// `exec N>>f` + `flock LOCK_EX|LOCK_NB`：返回持锁的文件（drop 即释放；Rust 打开的 fd 带 O_CLOEXEC，子进程不继承）。
pub fn flock_nb(p: &str) -> Result<fs::File, LockErr> {
    let f = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(p)
        .map_err(|_| LockErr::Open)?;
    // SAFETY: flock 只作用于 f 的 fd。
    let r = unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if r == 0 { Ok(f) } else { Err(LockErr::Busy) }
}
