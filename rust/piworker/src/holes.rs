//! 验收漏洞通道的读写（细则"验收漏洞"）：认行、快照求差、交给主会话（open-holes / holes-delivered.tsv）。
//!
//! 认行的判据来自 config/hole-re.txt：
//!   `^\s*(?:[-*]\s*)?`?验收漏洞[：:]\s*(.+?)\s*`?\s*$`
//! 这里按这条正则手写匹配（不引正则库）。

use std::collections::{HashMap, HashSet};
use std::fs;

use crate::core::{read_text, write_atomic};

/// Python 文本模式读文件的行（通用换行：\r\n 与 \r 都当 \n）。
fn text_lines(p: &str) -> Option<Vec<String>> {
    let t = read_text(p)?;
    let t = t.replace("\r\n", "\n").replace('\r', "\n");
    let mut v: Vec<String> = t.split('\n').map(str::to_string).collect();
    if v.last().is_some_and(String::is_empty) {
        v.pop();
    }
    Some(v)
}

/// `_HOLE_RE.match(line)`（line 不含换行）。
pub fn is_hole_line(line: &str) -> bool {
    let mut s = line.trim_start_matches(char::is_whitespace);
    if let Some(r) = s.strip_prefix(['-', '*']) {
        s = r.trim_start_matches(char::is_whitespace);
    }
    if let Some(r) = s.strip_prefix('`') {
        s = r;
    }
    let Some(r) = s.strip_prefix("验收漏洞") else {
        return false;
    };
    let Some(r) = r.strip_prefix(['：', ':']) else {
        return false;
    };
    // \s*(.+?)\s*`?\s*$：冒号后至少还有一个字符（任意，`.` 不含换行，行里本就没有换行）
    !r.is_empty()
}

/// 验收漏洞认行的正则：单一来源是仓库的 config/hole-re.txt。
/// Rust 版不引正则库、按它手写匹配，所以这里留一份字面量：单测核对与配置文件逐字一致，运行时不同则打警告。
/// 不用 include_str!：crate 被拷出仓库（缓存构建、测试副本）时也要能编，且 pi-worker-rs 的缓存键不含 config/。
pub const HOLE_RE_SRC: &str = r"^\s*(?:[-*]\s*)?`?验收漏洞[：:]\s*(.+?)\s*`?\s*$";

pub fn check_hole_re(path: &str) {
    let Some(src) = read_text(path) else {
        return;
    };
    let lit = src.trim_end_matches(['\n', '\r']);
    if lit != HOLE_RE_SRC {
        crate::core::err(&format!(
            "pi-worker: 警告：{path}（{lit}）与 Rust 版内置的验收漏洞判据不同，仍按内置判据认行；请同步 rust/piworker/src/holes.rs"
        ));
    }
}

#[cfg(test)]
mod hole_re_sync {
    #[test]
    fn literal_matches_config_file() {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../../config/hole-re.txt");
        let s = std::fs::read_to_string(p).expect("读 config/hole-re.txt");
        assert_eq!(s.trim_end_matches(['\n', '\r']), super::HOLE_RE_SRC);
    }
}

pub fn hole_lines(p: &str) -> Vec<String> {
    text_lines(p)
        .unwrap_or_default()
        .into_iter()
        .filter(|l| is_hole_line(l))
        .collect()
}

/// 按行内容的多重集求差：当前文件比快照多出来的漏洞行。
pub fn new_lines(hf: &str, bf: &str) -> Vec<String> {
    let mut old: HashMap<String, usize> = HashMap::new();
    for l in hole_lines(bf) {
        *old.entry(l).or_insert(0) += 1;
    }
    let mut res = Vec::new();
    for l in hole_lines(hf) {
        if let Some(n) = old.get_mut(&l)
            && *n > 0
        {
            *n -= 1;
            continue;
        }
        res.push(l);
    }
    res
}

fn ledger(p: &str) -> HashSet<String> {
    text_lines(p).unwrap_or_default().into_iter().collect()
}

/// os.walk 的顺序：目录名排序后逐层，文件名排序。返回 (相对路径, 绝对路径)。
fn walk_sorted(root: &str, rel: &str, out: &mut Vec<(String, String)>) {
    let dir = if rel.is_empty() {
        root.to_string()
    } else {
        format!("{root}/{rel}")
    };
    let Ok(rd) = fs::read_dir(&dir) else {
        return;
    };
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let p = format!("{dir}/{name}");
        if std::path::Path::new(&p).is_dir() {
            dirs.push(name);
        } else {
            files.push(name);
        }
    }
    files.sort();
    dirs.sort();
    for f in files {
        let r = if rel.is_empty() {
            f.clone()
        } else {
            format!("{rel}/{f}")
        };
        out.push((r, format!("{dir}/{f}")));
    }
    for d in dirs {
        let r = if rel.is_empty() {
            d.clone()
        } else {
            format!("{rel}/{d}")
        };
        walk_sorted(root, &r, out);
    }
}

/// 把 holes/**.md 里还没交付的漏洞行写进 open-holes（tmp+改名；没有就不建），返回行数。
pub fn deliver_final(run: &str) -> usize {
    let hd = format!("{run}/holes");
    let mut done = ledger(&format!("{run}/holes-delivered.tsv"));
    let mut recs: Vec<String> = Vec::new();
    let mut files = Vec::new();
    walk_sorted(&hd, "", &mut files);
    for (rel, abs) in files {
        let Some(key) = rel.strip_suffix(".md") else {
            continue;
        };
        let mut seen = HashSet::new();
        for l in hole_lines(&abs) {
            if !seen.insert(l.clone()) {
                continue;
            }
            let rec = format!("{key}\t{l}");
            if done.insert(rec.clone()) {
                recs.push(rec);
            }
        }
    }
    if !recs.is_empty() {
        let data: String = recs.iter().map(|r| format!("{r}\n")).collect();
        if write_atomic(&format!("{run}/open-holes"), data.as_bytes()).is_err() {
            return 0;
        }
    }
    recs.len()
}

/// open-holes 里的行记入已交付记录（结论写下之后）。
pub fn commit_delivered(run: &str) {
    let lg = format!("{run}/holes-delivered.tsv");
    let Some(lines) = text_lines(&format!("{run}/open-holes")) else {
        return;
    };
    let mut have = ledger(&lg);
    let mut add = String::new();
    for r in lines {
        if r.trim().is_empty() {
            continue;
        }
        if have.insert(r.clone()) {
            add.push_str(&r);
            add.push('\n');
        }
    }
    if !add.is_empty() {
        let _ = crate::core::append_file(&lg, add.as_bytes());
    }
}

/// 链写下了结论：删掉全部 checks/**.hole-base。
pub fn drop_snapshots(run: &str) {
    let mut files = Vec::new();
    walk_sorted(&format!("{run}/checks"), "", &mut files);
    for (rel, abs) in files {
        if rel.ends_with(".hole-base") {
            let _ = fs::remove_file(abs);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hole_re() {
        assert!(is_hole_line("验收漏洞：x"));
        assert!(is_hole_line("  - `验收漏洞: x`"));
        assert!(is_hole_line("\u{3000}* 验收漏洞：a"));
        assert!(is_hole_line("验收漏洞： "));
        assert!(!is_hole_line("验收漏洞："));
        assert!(!is_hole_line("存疑：验收漏洞：x"));
        assert!(!is_hole_line("-- 验收漏洞：x"));
    }
}
