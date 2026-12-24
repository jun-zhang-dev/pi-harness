//! bgjob/pi-worker 共用的原生目录指纹与内容哈希。
//! 外部边界只允许 git；不再经 bash、shasum、stat、sort 或 xargs。

use crate::hash::{Algo, Hasher};
use crate::proc::Command;
use std::cmp::Ordering;
use std::ffi::{CString, OsStr};
use std::fs::{self, Metadata};
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

fn digest_file(path: &Path, algo: Algo) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Hasher::new(algo);
    let mut buf = [0u8; 65536];
    loop {
        match file.read(&mut buf) {
            Ok(0) => return Some(hasher.hexdigest()),
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
}

fn collate(a: &[u8], b: &[u8]) -> Ordering {
    if !cfg!(target_os = "macos") {
        return a.cmp(b);
    }
    if let Some((x, y)) = a.iter().zip(b).find(|(x, y)| x != y) {
        let xn = *x >= 0x80;
        let yn = *y >= 0x80;
        if xn != yn {
            return xn.cmp(&yn).reverse();
        }
    }
    let Ok(a_c) = CString::new(a) else {
        return a.cmp(b);
    };
    let Ok(b_c) = CString::new(b) else {
        return a.cmp(b);
    };
    unsafe {
        libc::setlocale(libc::LC_ALL, c"".as_ptr());
        let result = libc::strcoll(a_c.as_ptr(), b_c.as_ptr());
        if result < 0 {
            Ordering::Less
        } else if result > 0 {
            Ordering::Greater
        } else {
            a.len().cmp(&b.len()).then_with(|| a.cmp(b))
        }
    }
}

fn excluded(rel: &[u8]) -> bool {
    rel.windows(6).any(|w| w == b"/.git/") || rel.windows(14).any(|w| w == b"/node_modules/")
}

fn files_under(dir: &Path, rel: &Path, out: &mut Vec<(Vec<u8>, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let next_rel = rel.join(&name);
        let rel_bytes = next_rel.as_os_str().as_bytes();
        if excluded(rel_bytes) {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            files_under(&entry.path(), &next_rel, out);
        } else if kind.is_file() {
            out.push((rel_bytes.to_vec(), entry.path()));
        }
    }
}

#[repr(C)]
struct SortEntry {
    key: [u8; 4096],
    index: usize,
}
unsafe extern "C" fn qsort_entry(a: *const libc::c_void, b: *const libc::c_void) -> libc::c_int {
    let a = unsafe { &*a.cast::<SortEntry>() };
    let b = unsafe { &*b.cast::<SortEntry>() };
    let aa = unsafe { std::ffi::CStr::from_ptr(a.key.as_ptr().cast()) }.to_bytes();
    let bb = unsafe { std::ffi::CStr::from_ptr(b.key.as_ptr().cast()) }.to_bytes();
    match collate(aa, bb) {
        Ordering::Less => -1,
        Ordering::Equal => 0,
        Ordering::Greater => 1,
    }
}
fn sorted_files(dir: &Path) -> Vec<(Vec<u8>, PathBuf)> {
    let mut raw = Vec::new();
    files_under(dir, Path::new("."), &mut raw);
    if !cfg!(target_os = "macos") {
        raw.sort_by(|(a, _), (b, _)| a.cmp(b));
        return raw;
    }
    let mut entries = Vec::new();
    for (index, (name, _)) in raw.iter().enumerate() {
        if name.len() < 4096 {
            let mut key = [0u8; 4096];
            key[..name.len()].copy_from_slice(name);
            entries.push(SortEntry { key, index });
        }
    }
    unsafe {
        libc::qsort(
            entries.as_mut_ptr().cast(),
            entries.len(),
            std::mem::size_of::<SortEntry>(),
            Some(qsort_entry),
        );
    }
    entries
        .into_iter()
        .map(|entry| raw[entry.index].clone())
        .collect()
}

fn pin_directory(dir: &Path) -> String {
    let mut h = Hasher::new(Algo::Sha256);
    for (name, path) in sorted_files(dir) {
        let Some(sum) = digest_file(&path, Algo::Sha256) else {
            continue;
        };
        h.update(sum.as_bytes());
        h.update(b"  ");
        h.update(&name);
        h.update(b"\n");
    }
    h.hexdigest()[..16].to_string()
}

fn metadata_line(name: &[u8], metadata: &Metadata, legacy: bool) -> Vec<u8> {
    let mut out = name.to_vec();
    out.push(b' ');
    out.extend_from_slice(metadata.len().to_string().as_bytes());
    out.push(b' ');
    out.extend_from_slice(metadata.mtime().to_string().as_bytes());
    if cfg!(target_os = "linux") {
        if !legacy {
            out.push(b' ');
            out.extend_from_slice(metadata.ino().to_string().as_bytes());
            out.push(b' ');
            out.extend_from_slice(gnu_ctime(metadata).as_bytes());
        }
    } else if !legacy {
        out.push(b' ');
        out.extend_from_slice(metadata.ino().to_string().as_bytes());
        out.push(b' ');
        out.extend_from_slice(
            format!("{}.{:09}", metadata.ctime(), metadata.ctime_nsec()).as_bytes(),
        );
    }
    out.push(b'\n');
    out
}

fn gnu_ctime(metadata: &Metadata) -> String {
    // GNU stat's %z is the last status-change time in the TZ=UTC0 environment
    // used by the shell implementation: YYYY-MM-DD HH:MM:SS.NNNNNNNNN +0000.
    let mut tm = unsafe { std::mem::zeroed::<libc::tm>() };
    let seconds = metadata.ctime();
    // SAFETY: tm points to writable storage and seconds is a valid time_t value.
    let ok = unsafe { libc::gmtime_r(&seconds, &mut tm) };
    if ok.is_null() {
        return format!("{seconds}.{:09}", metadata.ctime_nsec());
    }
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:09} +0000",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        metadata.ctime_nsec(),
    )
}

fn non_git(dir: &Path, legacy: bool) -> String {
    let mut h = Hasher::new(Algo::Sha1);
    h.update(b"nogit\n");
    for (name, path) in sorted_files(dir) {
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        h.update(&metadata_line(&name, &metadata, legacy));
    }
    h.hexdigest()[..16].to_string()
}

fn git_output(dir: &Path, args: &[&str]) -> Option<std::process::Output> {
    Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .ok()
}

fn git_dirhash(dir: &Path) -> String {
    let prefix = git_output(dir, &["rev-parse", "--show-prefix"])
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim_end_matches('\n')
                .to_string()
        })
        .unwrap_or_default();
    let tree_arg = format!("HEAD:{prefix}");
    // 与旧脚本 `$(git rev-parse "HEAD:$pre" 2>/dev/null || echo none)` 逐字节一致：
    // 失败时 git 仍把参数原样打到 stdout（如没有提交的仓库输出 "HEAD:"），命令替换拿到的是“stdout + none”，再去掉末尾换行。
    let tree = match git_output(dir, &["rev-parse", &tree_arg]) {
        Some(o) => {
            let mut s = String::from_utf8_lossy(&o.stdout).into_owned();
            if !o.status.success() {
                s.push_str("none\n");
            }
            s.trim_end_matches('\n').to_string()
        }
        None => "none".into(),
    };
    let diff = git_output(dir, &["diff", "HEAD", "--binary", "--", "."])
        .map(|o| o.stdout)
        .unwrap_or_default();
    let names = git_output(dir, &["ls-files", "-o", "--exclude-standard", "-z", "--"])
        .map(|o| o.stdout)
        .unwrap_or_default();
    let mut h = Hasher::new(Algo::Sha1);
    h.update(b"tree ");
    h.update(tree.as_bytes());
    h.update(b"\n");
    h.update(&diff);
    for name in names.split(|b| *b == 0).filter(|n| !n.is_empty()) {
        let path = dir.join(OsStr::from_bytes(name));
        let Some(sum) = digest_file(&path, Algo::Sha1) else {
            continue;
        };
        h.update(sum.as_bytes());
        h.update(b"  ");
        h.update(name);
        h.update(b"\n");
    }
    h.hexdigest()[..16].to_string()
}

pub fn pin(path: &str) -> String {
    let path = Path::new(path);
    if path.is_file() {
        return digest_file(path, Algo::Sha256)
            .map(|s| s[..16].into())
            .unwrap_or_else(|| "missing".into());
    }
    if path.is_dir() {
        return pin_directory(path);
    }
    "missing".into()
}

pub fn watch(path: &str, legacy: bool) -> String {
    let path = Path::new(path);
    if !path.is_dir() {
        return "missing".into();
    }
    if git_output(path, &["rev-parse", "--is-inside-work-tree"]).is_some_and(|o| o.status.success())
    {
        git_dirhash(path)
    } else {
        non_git(path, legacy)
    }
}

pub fn run(args: &[&str]) -> String {
    match args {
        ["--pin", path] => pin(path),
        ["--watch-v1", path] => watch(path, true),
        [path] => watch(path, false),
        _ => "missing".into(),
    }
}
