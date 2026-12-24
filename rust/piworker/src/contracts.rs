//! 契约快照（contracts/NNN/ 与 index.tsv）：段定义文件、命令行契约、.check 引用到的工作目录内普通文件。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;

use crate::core::{dirname, is_dir, is_file, join, normpath, now_ts, read_text, realpath};
use crate::hash::{Algo, digest_file};

/// .check 文本按 shell 的引号规则粗切成词（不展开变量），用来找它引用到的文件。
pub fn tokenize_check(text: &str) -> Vec<String> {
    let t: Vec<char> = text.chars().collect();
    let (mut toks, mut buf) = (Vec::new(), String::new());
    let (mut in_sq, mut in_dq, mut has) = (false, false, false);
    let meta = " \t\r\n\u{b}\u{c}|&;()<>`";
    let mut i = 0;
    while i < t.len() {
        let c = t[i];
        if in_sq {
            if c == '\'' {
                in_sq = false;
            } else {
                buf.push(c);
            }
        } else if in_dq {
            if c == '"' {
                in_dq = false;
            } else if c == '\\' && i + 1 < t.len() && "\"\\$`\n".contains(t[i + 1]) {
                i += 1;
                if t[i] != '\n' {
                    buf.push(t[i]);
                }
            } else {
                buf.push(c);
            }
        } else if c == '\'' {
            in_sq = true;
            has = true;
        } else if c == '"' {
            in_dq = true;
            has = true;
        } else if c == '\\' && i + 1 < t.len() {
            i += 1;
            if t[i] != '\n' {
                buf.push(t[i]);
                has = true;
            }
        } else if meta.contains(c) {
            if has {
                toks.push(std::mem::take(&mut buf));
                has = false;
            }
        } else {
            buf.push(c);
            has = true;
        }
        i += 1;
    }
    if has {
        toks.push(buf);
    }
    toks
}

/// glob(<d>/*<suffix>) 的普通文件（不含点开头）。
fn files_with(d: &str, suffix: &str) -> Vec<String> {
    let mut v = Vec::new();
    if let Ok(rd) = fs::read_dir(d) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with('.') || !n.ends_with(suffix) {
                continue;
            }
            let p = format!("{d}/{n}");
            if is_file(&p) {
                v.push(p);
            }
        }
    }
    v
}

/// os.path.relpath(p, start)（两个都是绝对路径）。
fn relpath(p: &str, start: &str) -> String {
    let a: Vec<&str> = p.split('/').filter(|x| !x.is_empty()).collect();
    let b: Vec<&str> = start.split('/').filter(|x| !x.is_empty()).collect();
    let n = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut parts: Vec<&str> = vec![".."; b.len() - n];
    parts.extend(&a[n..]);
    if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}

fn with_slash(p: &str) -> String {
    if p == "/" {
        "/".into()
    } else {
        format!("{}/", p.trim_end_matches('/'))
    }
}

/// 契约快照（细则"产物"的 contracts/）。与最新一版相同就不新建。
pub fn snapshot(
    run: &str,
    segs: &str,
    workdir: &str,
    cli_contracts: &[String],
) -> std::io::Result<String> {
    let mut targets: BTreeSet<String> = BTreeSet::new();
    let mut check_files: BTreeSet<String> = BTreeSet::new();
    for suf in [".md", ".check", ".gate", ".pending", ".discover", ".paths"] {
        for p in files_with(segs, suf) {
            if suf == ".check" {
                check_files.insert(p.clone());
            }
            targets.insert(p);
        }
    }
    if let Ok(rd) = fs::read_dir(segs) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            let d = format!("{segs}/{n}");
            if n.starts_with('.') || !is_dir(&d) {
                continue;
            }
            for suf in [".md", ".check", ".paths"] {
                for p in files_with(&d, suf) {
                    if suf == ".check" {
                        check_files.insert(p.clone());
                    }
                    targets.insert(p);
                }
            }
        }
    }
    for p in cli_contracts {
        if is_file(p) {
            targets.insert(p.clone());
        }
    }
    let work_norm = normpath(workdir);
    let work_prefix = with_slash(&work_norm);
    let real_work = realpath(&work_norm);
    let real_work_prefix = with_slash(&real_work);
    let mut refs: BTreeSet<String> = BTreeSet::new();
    let (max_size, max_refs) = (1024 * 1024u64, 50usize);
    'outer: for cf in &check_files {
        let Some(text) = read_text(cf) else { continue };
        for tok in tokenize_check(&text) {
            if tok.is_empty() || tok.contains('\0') {
                continue;
            }
            let norm = normpath(&join(&work_norm, &tok));
            let real = realpath(&norm);
            if !real.starts_with(&real_work_prefix) || !is_file(&real) {
                continue;
            }
            if fs::metadata(&real)
                .map(|m| m.len() > max_size)
                .unwrap_or(true)
            {
                continue;
            }
            let stored = if norm.starts_with(&work_prefix) {
                norm
            } else {
                normpath(&join(&work_norm, &relpath(&real, &real_work)))
            };
            if targets.contains(&stored) || refs.contains(&stored) {
                continue;
            }
            refs.insert(stored);
            if refs.len() >= max_refs {
                break 'outer;
            }
        }
    }
    targets.extend(refs);
    // BTreeMap 按字节序（= os.fsencode 排序）
    let mut new_map: BTreeMap<String, String> = BTreeMap::new();
    for p in &targets {
        if let Some(h) = digest_file(Algo::Sha256, p) {
            new_map.insert(p.clone(), h);
        }
    }
    let cdir = format!("{run}/contracts");
    let idx_path = format!("{cdir}/index.tsv");
    let mut old_map: Option<BTreeMap<String, String>> = None;
    let mut next_num = 1u64;
    let mut previous = String::new();
    if let Some(t) = read_text(&idx_path) {
        let lines: Vec<&str> = t.lines().filter(|l| !l.trim().is_empty()).collect();
        if let Some(last) = lines.last() {
            let parts: Vec<&str> = last.split('\t').collect();
            if parts.len() >= 2
                && !parts[1].is_empty()
                && parts[1].bytes().all(|b| b.is_ascii_digit())
            {
                previous = parts[1].to_owned();
                next_num = previous
                    .parse::<u64>()
                    .ok()
                    .and_then(|n| n.checked_add(1))
                    .ok_or_else(|| std::io::Error::other("契约版本号溢出"))?;
                let mpath = format!("{cdir}/{}/manifest.tsv", parts[1]);
                if is_file(&mpath) {
                    let mut m = BTreeMap::new();
                    for ml in read_text(&mpath).unwrap_or_default().lines() {
                        if let Some((sha, path)) = ml.split_once('\t') {
                            m.insert(path.to_string(), sha.to_string());
                        }
                    }
                    old_map = Some(m);
                }
            }
        }
    }
    if old_map.as_ref() == Some(&new_map) {
        return Ok(previous);
    }
    while crate::core::lexists(&format!("{cdir}/{next_num:03}")) {
        next_num += 1;
    }
    let nnn = format!("{next_num:03}");
    fs::create_dir_all(&cdir)?;
    let tmp_ver = format!("{cdir}/.tmp-{nnn}-{}", std::process::id());
    let final_ver = format!("{cdir}/{nnn}");
    let _ = fs::remove_dir_all(&tmp_ver);
    fs::create_dir_all(format!("{tmp_ver}/files"))?;
    let mut manifest = String::new();
    for (p, h) in &new_map {
        let dest = format!("{tmp_ver}/files/{}", p.trim_start_matches('/'));
        fs::create_dir_all(dirname(&dest))?;
        fs::copy(p, &dest)?;
        manifest.push_str(&format!("{h}\t{p}\n"));
    }
    fs::write(format!("{tmp_ver}/manifest.tsv"), manifest)?;
    fs::rename(&tmp_ver, &final_ver)?;
    let changes = match &old_map {
        None => "初版".to_string(),
        Some(old) => {
            let all: BTreeSet<&String> = old.keys().chain(new_map.keys()).collect();
            let mut toks = Vec::new();
            for p in all {
                let ep = p.replace(' ', "%20");
                match (old.get(p), new_map.get(p)) {
                    (None, _) => toks.push(format!("+{ep}")),
                    (Some(_), None) => toks.push(format!("-{ep}")),
                    (Some(a), Some(b)) if a != b => toks.push(format!("~{ep}")),
                    (Some(_), Some(_)) => {}
                }
            }
            toks.join(" ")
        }
    };
    let chain_lines = fs::read(format!("{run}/chain.tsv"))
        .map(|b| {
            let n = b.iter().filter(|c| **c == b'\n').count();
            if b.last().is_some_and(|c| *c != b'\n') {
                n + 1
            } else {
                n
            }
        })
        .unwrap_or(0);
    crate::core::append_file(
        &idx_path,
        format!("{}\t{nnn}\t{changes}\t{chain_lines}\n", now_ts()).as_bytes(),
    )?;
    Ok(nnn)
}
