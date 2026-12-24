//! 越界检查（并行段每个单位都带 .paths 时）：工作区状态快照与比对，.paths 的 glob 规则。
//! 基线文件 <run_dir>/oob/<段名>.json 的格式与 bash / Python 版相同（Python json.dump 的默认写法）。

use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::process::Stdio;

use agentrt::proc::Command;

use crate::core::{basename, dirname, join, read_text, realpath};
use crate::hash::{Algo, digest_file};
use crate::json::{self, Value};

const NOISE_DIRS: [&str; 7] = [
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".venv",
    "node_modules",
];

/// 运行副产物不算越界改动。
fn noise(p: &str) -> bool {
    let parts: Vec<&str> = p.split('/').collect();
    let last = parts.last().copied().unwrap_or("");
    parts[..parts.len().saturating_sub(1)]
        .iter()
        .any(|x| NOISE_DIRS.contains(x))
        || NOISE_DIRS.contains(&last)
        || p.ends_with(".pyc")
        || p.ends_with(".pyo")
        || last == ".DS_Store"
}

/// .paths 的一条 glob：* 与 ? 不跨 /，** 跨；[...] 字符类（! 取反）；写目录（或目录/）则它下面的都算。
#[derive(Debug, Clone)]
enum Tok {
    Lit(char),
    Star,
    Quest,
    DStar,
    DStarSlash,
    Class(bool, Vec<(char, char)>),
}

pub struct Glob(Vec<Tok>);

impl Glob {
    pub fn new(g: &str) -> Glob {
        let mut g = g;
        while let Some(r) = g.strip_prefix("./") {
            g = r;
        }
        let g: Vec<char> = g.trim_end_matches('/').chars().collect();
        let mut toks = Vec::new();
        let mut i = 0;
        while i < g.len() {
            let c = g[i];
            if c == '*' && g.get(i + 1) == Some(&'*') {
                if g.get(i + 2) == Some(&'/') {
                    toks.push(Tok::DStarSlash);
                    i += 3;
                } else {
                    toks.push(Tok::DStar);
                    i += 2;
                }
                continue;
            }
            if c == '*' {
                toks.push(Tok::Star);
            } else if c == '?' {
                toks.push(Tok::Quest);
            } else if c == '['
                && let Some(off) = g.iter().skip(i + 2).position(|x| *x == ']')
            {
                let j = i + 2 + off;
                let mut body: Vec<char> = g[i + 1..j].to_vec();
                let neg = body.first().is_some_and(|x| *x == '!' || *x == '^');
                if neg {
                    body.remove(0);
                }
                let mut ranges = Vec::new();
                let mut k = 0;
                while k < body.len() {
                    if k + 2 < body.len() && body[k + 1] == '-' {
                        ranges.push((body[k], body[k + 2]));
                        k += 3;
                    } else {
                        ranges.push((body[k], body[k]));
                        k += 1;
                    }
                }
                toks.push(Tok::Class(neg, ranges));
                i = j + 1;
                continue;
            } else {
                toks.push(Tok::Lit(c));
            }
            i += 1;
        }
        Glob(toks)
    }

    /// `(?:P)(?:/.*)?\Z` 从头匹配。
    pub fn matches(&self, p: &str) -> bool {
        let s: Vec<char> = p.chars().collect();
        self.m(0, &s, 0)
    }

    fn m(&self, ti: usize, s: &[char], si: usize) -> bool {
        let Some(t) = self.0.get(ti) else {
            return si == s.len() || s[si] == '/';
        };
        match t {
            Tok::Lit(c) => si < s.len() && s[si] == *c && self.m(ti + 1, s, si + 1),
            Tok::Quest => si < s.len() && s[si] != '/' && self.m(ti + 1, s, si + 1),
            Tok::Class(neg, rs) => {
                si < s.len()
                    && (rs.iter().any(|(a, b)| *a <= s[si] && s[si] <= *b) != *neg)
                    && self.m(ti + 1, s, si + 1)
            }
            Tok::Star => {
                let mut j = si;
                loop {
                    if self.m(ti + 1, s, j) {
                        return true;
                    }
                    if j >= s.len() || s[j] == '/' {
                        return false;
                    }
                    j += 1;
                }
            }
            Tok::DStar => (si..=s.len()).any(|j| self.m(ti + 1, s, j)),
            Tok::DStarSlash => {
                // (?:.*/)?：空，或任意串后接 /
                self.m(ti + 1, s, si)
                    || (si..s.len()).any(|j| s[j] == '/' && self.m(ti + 1, s, j + 1))
            }
        }
    }
}

fn executable(p: &str) -> bool {
    let Ok(c) = std::ffi::CString::new(p) else {
        return false;
    };
    // SAFETY: access 只读路径。
    unsafe { libc::access(c.as_ptr(), libc::X_OK) == 0 }
}

/// git 管的 + 未跟踪且未被忽略的文件 → 内容签名（run_dir 与段目录除外，运行副产物不算）；保持 git 输出的顺序。
pub fn state(workdir: &str, run: &str, segs: &str) -> Option<Vec<(String, String)>> {
    let skip = [
        format!("{}/", realpath(run)),
        format!("{}/", realpath(segs)),
    ];
    let o = Command::new("git")
        .args(["ls-files", "-z", "-co", "--exclude-standard"])
        .current_dir(workdir)
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()
        .ok()?;
    if !o.status.success() {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    let mut res: Vec<(String, String)> = Vec::new();
    let mut idx: HashMap<String, usize> = HashMap::new();
    for b in o.stdout.split(|c| *c == 0) {
        if b.is_empty() {
            continue;
        }
        let p = String::from_utf8_lossy(b).into_owned();
        if !seen.insert(p.clone()) {
            continue;
        }
        let full = join(workdir, &p);
        let key = p.trim_end_matches('/').to_string();
        if noise(&key) {
            continue;
        }
        let probe = format!("{}/{}/", realpath(&dirname(&full)), basename(&full));
        if skip.iter().any(|s| probe.starts_with(s.as_str())) {
            continue;
        }
        let Ok(md) = fs::symlink_metadata(&full) else {
            continue;
        };
        let sig = if md.file_type().is_symlink() {
            match fs::read_link(&full) {
                Ok(l) => format!("L{}", l.to_string_lossy()),
                Err(_) => continue,
            }
        } else if md.is_dir() {
            "D".to_string()
        } else {
            let Some(h) = digest_file(Algo::Sha1, &full) else {
                continue;
            };
            let _ = md.mode();
            if executable(&full) {
                format!("{h}x")
            } else {
                h
            }
        };
        match idx.get(&key) {
            Some(i) => res[*i].1 = sig,
            None => {
                idx.insert(key.clone(), res.len());
                res.push((key, sig));
            }
        }
    }
    Some(res)
}

/// Python json.dump 的默认写法：", " / ": "，非 ASCII 写成 \uXXXX。
fn py_json_str(o: &mut String, s: &str) {
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            '\u{8}' => o.push_str("\\b"),
            '\u{c}' => o.push_str("\\f"),
            c if (c as u32) < 0x20 || (c as u32) > 0x7e => {
                let mut b = [0u16; 2];
                for u in c.encode_utf16(&mut b) {
                    o.push_str(&format!("\\u{:04x}", u));
                }
            }
            c => o.push(c),
        }
    }
    o.push('"');
}

pub fn snap(base: &str, workdir: &str, run: &str, segs: &str) -> bool {
    let Some(st) = state(workdir, run, segs) else {
        return false;
    };
    let mut o = String::from("{");
    for (i, (k, v)) in st.iter().enumerate() {
        if i > 0 {
            o.push_str(", ");
        }
        py_json_str(&mut o, k);
        o.push_str(": ");
        py_json_str(&mut o, v);
    }
    o.push('}');
    crate::core::write_atomic(base, o.as_bytes()).is_ok()
}

/// 基线之后新增 / 修改 / 删除、且不匹配任何 glob 的文件。
pub fn diff(base: &str, pfs: &[String], workdir: &str, run: &str, segs: &str) -> Vec<String> {
    let mut globs = Vec::new();
    for pf in pfs {
        for line in read_text(pf).unwrap_or_default().split('\n') {
            let l = line.trim();
            if !l.is_empty() && !l.starts_with('#') {
                globs.push(Glob::new(l));
            }
        }
    }
    let mut old: HashMap<String, String> = HashMap::new();
    if let Some(Value::Obj(kv)) = read_text(base).and_then(|t| json::parse(&t)) {
        for (k, v) in kv {
            if let Value::Str(s) = v {
                old.insert(k, s);
            }
        }
    }
    let new: HashMap<String, String> = state(workdir, run, segs)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let mut all: Vec<&String> = old.keys().chain(new.keys()).collect();
    all.sort();
    all.dedup();
    let mut res = Vec::new();
    for p in all {
        if old.get(p) != new.get(p) && !globs.iter().any(|g| g.matches(p)) {
            res.push(p.replace('\n', "?"));
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs() {
        assert!(Glob::new("a/*.py").matches("a/x.py"));
        assert!(!Glob::new("a/*.py").matches("a/b/x.py"));
        assert!(Glob::new("a/**/x.py").matches("a/x.py"));
        assert!(Glob::new("a/**/x.py").matches("a/b/c/x.py"));
        assert!(Glob::new("a").matches("a/b/c"));
        assert!(Glob::new("./a/").matches("a/b"));
        assert!(!Glob::new("a").matches("ab"));
        assert!(Glob::new("**").matches("x/y"));
        assert!(Glob::new("f[0-9].t?t").matches("f3.txt"));
        assert!(!Glob::new("f[!0-9]").matches("f3"));
    }
}
