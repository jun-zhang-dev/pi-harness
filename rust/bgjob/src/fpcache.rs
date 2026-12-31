//! Only ls/stale reuse derived directory hashes. Never update a job's watch.fp here.
use crate::hash::{self, Algo, Hasher};
use agentrt::proc::Command;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
};
use std::path::{Path, PathBuf};

fn field(h: &mut Hasher, b: &[u8]) {
    h.update(&(b.len() as u64).to_le_bytes());
    h.update(b);
}
fn file_stamp(h: &mut Hasher, p: &Path, m: &fs::Metadata) {
    field(h, p.as_os_str().as_bytes());
    for v in [
        m.dev(),
        m.ino(),
        u64::from(m.mode()),
        m.size(),
        m.mtime() as u64,
        m.mtime_nsec() as u64,
        m.ctime() as u64,
        m.ctime_nsec() as u64,
    ] {
        h.update(&v.to_le_bytes());
    }
}
fn tree_stamp(h: &mut Hasher, dir: &Path) -> Option<()> {
    let mut entries = fs::read_dir(dir)
        .ok()?
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    entries.sort_by_cached_key(|e| e.file_name());
    for e in entries {
        let t = e.file_type().ok()?;
        if t.is_dir() && e.file_name() != ".git" && e.file_name() != "node_modules" {
            tree_stamp(h, &e.path())?;
        } else if t.is_file() {
            let m = e.metadata().ok()?;
            if !m.is_file() {
                return None;
            }
            file_stamp(h, &e.path(), &m);
        }
    }
    Some(())
}
fn stamp(script: &str, path: &Path, legacy: bool) -> Option<String> {
    let mut h = Hasher::new(Algo::Sha256);
    if script == crate::fp::NATIVE {
        field(&mut h, concat!("bgjob-", "fp-native-v1").as_bytes());
    } else {
        field(&mut h, &fs::read(script).ok()?);
    }
    field(&mut h, path.as_os_str().as_bytes());
    field(&mut h, &[u8::from(legacy)]);
    if script != crate::fp::NATIVE {
        for key in [
            "LC_ALL",
            "LANG",
            "LC_COLLATE",
            "LC_CTYPE",
            "LC_TIME",
            "LC_NUMERIC",
            "TZ",
        ] {
            field(&mut h, std::env::var_os(key).unwrap_or_default().as_bytes());
        }
    }
    let git = |args: &[&str]| {
        Command::new("git")
            .args(args)
            .current_dir(path)
            .output()
            .ok()
    };
    let probe = git(&["rev-parse", "--is-inside-work-tree", "--show-prefix"])?;
    if probe.status.code() == Some(128) {
        tree_stamp(&mut h, path)?;
    } else if probe.status.success() {
        let prefix = std::str::from_utf8(probe.stdout.strip_prefix(b"true\n")?)
            .ok()?
            .trim_end_matches('\n');
        field(&mut h, &probe.stdout);
        for args in [
            &["rev-parse", &format!("HEAD:{prefix}")][..],
            &["diff", "HEAD", "--binary", "--", "."][..],
            &["ls-files", "-o", "--exclude-standard", "-z", "--", "."][..],
        ] {
            let result = git(args)?;
            if !result.status.success() {
                return None;
            }
            field(&mut h, &result.stdout);
            if args[0] == "ls-files" {
                // shasum follows symlinks, so validate the target's metadata.
                // Untracked symlinks (to dirs, or dangling) and nested repos are common in real work
                // dirs; shasum prints nothing for them (error to /dev/null), so stamp the link itself
                // plus what it resolves to instead of giving up on the cache.
                for n in result.stdout.split(|&b| b == 0).filter(|n| !n.is_empty()) {
                    let p = path.join(OsStr::from_bytes(n));
                    let l = p.symlink_metadata().ok()?;
                    if l.file_type().is_symlink() {
                        field(&mut h, b"L");
                        field(&mut h, fs::read_link(&p).ok()?.as_os_str().as_bytes());
                        file_stamp(&mut h, &p, &l);
                    }
                    match p.metadata() {
                        Ok(m) if m.is_file() => file_stamp(&mut h, &p, &m),
                        Ok(m) if m.is_dir() => field(&mut h, b"D"),
                        Ok(_) => return None,
                        Err(_) if l.file_type().is_symlink() => field(&mut h, b"X"),
                        Err(_) => return None,
                    }
                }
            }
        }
    } else {
        return None;
    }
    Some(h.hexdigest())
}

fn cache_path(path: &Path, legacy: bool) -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|v| PathBuf::from(v).join(".cache")))?;
    let mut dir = base.join("bgjob/watch-v1/rs");
    // Resolve symlinked parents even before the cache directory exists.
    let parent = dir.ancestors().find_map(|p| p.canonicalize().ok())?;
    if !path.is_absolute() || !dir.is_absolute() || parent.starts_with(path.canonicalize().ok()?) {
        return None;
    }
    if legacy {
        dir.push("legacy");
    }
    Some(dir.join(hash::sha256(path.as_os_str().as_bytes())))
}
// Bind the 16-character result to the validated inputs; damaged records miss.
fn record(sig: &str, value: &str) -> String {
    format!(
        "{value}{}",
        hash::sha256(format!("{sig}{value}").as_bytes())
    )
}
fn publish(p: &Path, data: &str) -> std::io::Result<()> {
    let tmp = p.with_extension(format!("tmp-{}", std::process::id()));
    fs::create_dir_all(p.parent().expect("cache path has a parent"))?;
    let mut f = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)?;
    let res = f
        .write_all(data.as_bytes())
        .and_then(|_| fs::rename(&tmp, p));
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}
pub fn watch(script: &str, path: &str, legacy: bool) -> String {
    let dir = Path::new(path);
    let args = if legacy {
        &["--watch-v1", path][..]
    } else {
        &[path][..]
    };
    let Some(file) = cache_path(dir, legacy) else {
        return crate::fp::run(script, args);
    };
    through(&file, script, dir, legacy, || {
        crate::fp::run_checked(script, args)
    })
}
/// 先查缓存，没有就 `compute`；算的途中目录又变了，就只返回、不缓存。
fn through(
    file: &Path,
    script: &str,
    dir: &Path,
    legacy: bool,
    compute: impl Fn() -> (String, bool),
) -> String {
    let Some(before) = stamp(script, dir, legacy) else {
        return compute().0;
    };
    if file
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() == 80)
        && let Ok(data) = fs::read_to_string(&file)
        && data.len() == 80
        && data.bytes().all(|c| c.is_ascii_hexdigit())
        && data == record(&before, &data[..16])
    {
        return data[..16].into();
    }
    let (value, mut ok) = compute();
    if !ok && value.len() == 16 {
        // 脚本非零退出但有输出（如未跟踪符号链接指向目录时 shasum 报错）：bash 版照用这个值；
        // 再算一次，两次一致才缓存，防偶发错误被钉住。
        ok = compute().0 == value;
    }
    if ok && value.len() == 16 && stamp(script, dir, legacy).as_ref() == Some(&before) {
        let _ = publish(file, &record(&before, &value));
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changed_while_computing_is_not_cached() {
        let top = std::env::temp_dir().join(format!("bgjob-fpcache-{}", std::process::id()));
        let (dir, file) = (top.join("watched"), top.join("cache/entry"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a"), "1").unwrap();
        let value = "0123456789abcdef".to_string();
        let run = |edit: bool| {
            through(&file, crate::fp::NATIVE, &dir, false, || {
                if edit {
                    fs::write(dir.join("a"), "changed").unwrap();
                }
                (value.clone(), true)
            })
        };
        assert_eq!(run(true), value);
        assert!(!file.exists(), "算的途中目录变了，这个指纹不能留下");
        assert_eq!(run(false), value);
        assert!(file.exists(), "没变就要缓存，否则上一条说明不了什么");
        fs::remove_dir_all(&top).unwrap();
    }
}
