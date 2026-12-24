//! 路径：bash 的逻辑 $PWD、纯文字规范化、拼接、`command -v`。
//! dirname / basename 两边语义不同（pi-worker 按 bash 脚本里的 ${p%/*} 写法，bgjob 按 dirname(1)），各留各的。

use std::fs;
use std::os::unix::fs::MetadataExt;

use crate::file::is_exec_file;

/// bash 的 $PWD：继承来的 PWD 确实指向当前目录就用它（保留 symlink 写法，如 /tmp），否则 getcwd。
pub fn logical_cwd() -> String {
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".into());
    if let Ok(pwd) = std::env::var("PWD")
        && pwd.starts_with('/')
        && same_file(&pwd, &cwd)
    {
        return pwd;
    }
    cwd
}

fn same_file(a: &str, b: &str) -> bool {
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        (Ok(_), Err(_)) | (Err(_), Ok(_)) | (Err(_), Err(_)) => false,
    }
}

/// 折叠 //、.、..（纯文字处理，= os.path.normpath，也 = bash `cd` 后 `pwd` 的逻辑路径：开头恰好两个 / 保留）。
pub fn normpath(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let abs = p.starts_with('/');
    let lead2 = p.starts_with("//") && !p.starts_with("///");
    let mut parts: Vec<&str> = Vec::new();
    for c in p.split('/') {
        if c.is_empty() || c == "." {
            continue;
        }
        if c == ".." {
            if parts.last().is_some_and(|l| *l != "..") {
                parts.pop();
                continue;
            }
            if abs {
                continue;
            }
        }
        parts.push(c);
    }
    let body = parts.join("/");
    if abs {
        let pre = if lead2 { "//" } else { "/" };
        format!("{pre}{body}")
    } else if body.is_empty() {
        ".".into()
    } else {
        body
    }
}

/// os.path.join（两段）：b 是绝对路径就是 b；a 以 / 结尾不再加 /。
pub fn join(a: &str, b: &str) -> String {
    if b.starts_with('/') {
        b.to_string()
    } else if a.is_empty() || a.ends_with('/') {
        format!("{a}{b}")
    } else {
        format!("{a}/{b}")
    }
}

/// `command -v` / shutil.which：按给定的 PATH 找第一个可执行文件；名字里带 / 时看它本身。
/// PATH 项以 / 结尾时不重复加 /（bash 的 command -v 同样只出一个 /）。
pub fn which_in(name: &str, path: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    if name.contains('/') {
        return if is_exec_file(name) {
            Some(name.to_string())
        } else {
            None
        };
    }
    for d in path.split(':') {
        let c = join(if d.is_empty() { "." } else { d }, name);
        if is_exec_file(&c) {
            return Some(c);
        }
    }
    None
}

pub fn which(name: &str) -> Option<String> {
    which_in(name, &std::env::var("PATH").unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn norm() {
        assert_eq!(normpath(""), ".");
        assert_eq!(normpath("/a/./b/../c/"), "/a/c");
        assert_eq!(normpath("//a//b"), "//a/b");
        assert_eq!(normpath("///a"), "/a");
        assert_eq!(normpath("/.."), "/");
        assert_eq!(normpath("../x/.."), "..");
        assert_eq!(join("/a/", "b"), "/a/b");
        assert_eq!(join("/a", "/b"), "/b");
    }
}
