//! 账本相关的读法：links.jsonl 的有效对象、git trace2 溯源出的提交（commits.jsonl）。

use agentrt::proc::Command;

use crate::json::{self, Value};
use crate::util::{nonempty, parse_utc, read};
use std::process::Stdio;

/// links.jsonl 里每行能解析成 JSON 对象的（坏行、标量、空行跳过）——同 `jaq -nRrc 'inputs | fromjson? | select(type=="object")'`。
pub fn links_values(d: &str) -> Vec<Value> {
    let p = format!("{d}/links.jsonl");
    if !nonempty(&p) {
        return Vec::new();
    }
    read(&p)
        .unwrap_or_default()
        .split('\n')
        .filter_map(json::parse)
        .filter(|v| v.is_obj())
        .collect()
}

fn first<'a>(evs: &[&'a Value], event: &str, key: &str) -> Option<&'a Value> {
    evs.iter()
        .find(|e| e.get("event").and_then(|x| x.as_str()) == Some(event))
        .and_then(|e| e.get(key))
        .filter(|v| !matches!(v, Value::Null))
}

const COMMIT_CMDS: [&str; 7] = [
    "commit",
    "merge",
    "cherry-pick",
    "revert",
    "am",
    "rebase",
    "pull",
];

/// `-m` / `-qm` 这类：`^-[a-zA-Z]*m$`
fn is_m_flag(a: &str) -> bool {
    let b = a.as_bytes();
    b.len() >= 2
        && b[0] == b'-'
        && b[b.len() - 1] == b'm'
        && b[1..b.len() - 1].iter().all(|c| c.is_ascii_alphabetic())
}

/// git 提交溯源（bash 版 gitcommits）：任务进程树里成功的 commit/merge/… 按实际仓库与起止秒查出新提交，
/// 写 commits.jsonl（每行 {hash,subject,repo,t,cmd}，按 hash 排序去重），随后删原始 trace 文件（留目录）。
pub fn gitcommits(d: &str) {
    let t = format!("{d}/git-trace");
    if !crate::util::is_dir(&t) {
        return;
    }
    let mut files = Vec::new();
    collect_files(&t, &mut files);
    let mut evs: Vec<Value> = Vec::new();
    for f in &files {
        if let Ok(b) = std::fs::read(f) {
            for line in String::from_utf8_lossy(&b).split('\n') {
                if let Some(v) = json::parse(line) {
                    evs.push(v);
                }
            }
        }
    }
    // group_by(.sid)：按 sid 排序分组（没有 sid 的归 null 组，排最前）
    let key = |v: &Value| {
        v.get("sid")
            .map(json::dump_jaq)
            .unwrap_or_else(|| "null".into())
    };
    let mut idx: Vec<usize> = (0..evs.len()).collect();
    idx.sort_by(|a, b| {
        let (ka, kb) = (evs[*a].get("sid"), evs[*b].get("sid"));
        match (ka.and_then(|x| x.as_str()), kb.and_then(|x| x.as_str())) {
            (Some(x), Some(y)) => x.cmp(y),
            (None, Some(_)) => std::cmp::Ordering::Less,
            (Some(_), None) => std::cmp::Ordering::Greater,
            (None, None) => key(&evs[*a]).cmp(&key(&evs[*b])),
        }
    });
    let mut groups: Vec<Vec<&Value>> = Vec::new();
    let mut last: Option<String> = None;
    for i in idx {
        let k = key(&evs[i]);
        if last.as_deref() != Some(k.as_str()) {
            groups.push(Vec::new());
            last = Some(k);
        }
        if let Some(g) = groups.last_mut() {
            g.push(&evs[i]);
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for g in &groups {
        let n = first(g, "cmd_name", "name").and_then(|x| x.as_str());
        let r = first(g, "def_repo", "worktree").and_then(|x| x.as_str());
        let a = first(g, "start", "time").and_then(|x| x.as_str());
        let b = first(g, "exit", "time").and_then(|x| x.as_str());
        let c = first(g, "exit", "code");
        let (Some(n), Some(r), Some(a), Some(b), Some(Value::Num(c))) = (n, r, a, b, c) else {
            continue;
        };
        if c.parse::<f64>().ok() != Some(0.0) || !COMMIT_CMDS.contains(&n) {
            continue;
        }
        let argv: Vec<&Value> = match first(g, "start", "argv") {
            Some(Value::Arr(v)) => v.iter().collect(),
            Some(Value::Null | Value::Bool(_) | Value::Num(_) | Value::Str(_) | Value::Obj(_))
            | None => Vec::new(),
        };
        let mut cands: Vec<Option<String>> = Vec::new();
        for (i, x) in argv.iter().enumerate() {
            if x.as_str().is_some_and(is_m_flag) {
                cands.push(argv.get(i + 1).and_then(|y| y.as_str()).map(String::from));
            }
        }
        for x in &argv {
            if let Some(m) = x.as_str().and_then(|s| s.strip_prefix("--message=")) {
                cands.push(Some(m.to_string()));
            }
        }
        let msg = cands
            .into_iter()
            .next()
            .flatten()
            .unwrap_or_default()
            .split('\n')
            .next()
            .unwrap_or("")
            .to_string();
        let (Some(ta), Some(tb)) = (parse_utc(a), parse_utc(b)) else {
            continue;
        };
        let o = Command::new("git")
            .args([
                "-C",
                r,
                "log",
                "--all",
                &format!("--since=@{ta}"),
                &format!("--until=@{tb}"),
                "--format=%H%x1f%ct%x1f%s",
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let Ok(o) = o else { continue };
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            let mut it = line.splitn(3, '\x1f');
            let (Some(h), Some(ct), subj) = (it.next(), it.next(), it.next().unwrap_or("")) else {
                continue;
            };
            if !msg.is_empty() && subj != msg && !subj.starts_with(&format!("{msg} ")) {
                continue;
            }
            if ct.is_empty() || !ct.bytes().all(|c| c.is_ascii_digit()) {
                continue;
            }
            let v = Value::Obj(vec![
                ("hash".into(), Value::Str(h.into())),
                ("subject".into(), Value::Str(subj.into())),
                ("repo".into(), Value::Str(r.into())),
                ("t".into(), Value::Num(ct.into())),
                ("cmd".into(), Value::Str(n.into())),
            ]);
            out.push((h.to_string(), json::dump_jaq(&v)));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.dedup_by(|a, b| a.0 == b.0);
    let mut body = String::new();
    for (_, l) in &out {
        body.push_str(l);
        body.push('\n');
    }
    crate::util::write_atomic(&format!("{d}/commits.jsonl"), body.as_bytes());
    for f in &files {
        crate::util::rm(f);
    }
}

fn collect_files(dir: &str, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let p = e.path().to_string_lossy().into_owned();
        match e.file_type() {
            Ok(ft) if ft.is_dir() => collect_files(&p, out),
            Ok(ft) if ft.is_file() => out.push(p),
            Ok(_) | Err(_) => {}
        }
    }
}

/// commits.jsonl 的各行（jaq --slurpfile）。
pub fn commits_values(d: &str) -> Vec<Value> {
    read(&format!("{d}/commits.jsonl"))
        .unwrap_or_default()
        .split('\n')
        .filter_map(json::parse)
        .collect()
}
