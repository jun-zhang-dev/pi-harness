// 起子进程只许经 `agentrt::proc::Command`（为什么见 rust/agentrt/src/proc.rs）：rust/*/src 的非测试代码里碰到标准库的
// `Command`、或 libc 的起进程 / 建管道函数就红。查的是类型而不是 `.spawn()` 字样：拿不到标准库的 `Command`，就调不到它的方法。
// bgjob、piworker 的 tests/spawn_scan.rs 直接 include 本文件，改哪个 crate 都会跑到。

use std::fs;
use std::path::{Path, PathBuf};

/// 例外：（文件，理由）。文件里已经没有直接用法时也红，免得留下空头例外。
const ALLOW: [(&str, &str); 1] = [(
    "agentrt/src/proc.rs",
    "唯一包着标准库 Command 与 libc::pipe 的地方，锁就在这里",
)];

/// 模块名 → 不许从它那里拿的东西（`*`、改名同样不许）。
const BANNED: [(&str, &[&str]); 2] = [
    ("process", &["Command"]),
    (
        "libc",
        &[
            "fork",
            "vfork",
            "forkpty",
            "posix_spawn",
            "posix_spawnp",
            "system",
            "popen",
            "pipe",
        ],
    ),
];

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    Sym(char),
}

/// 切成词和符号；注释、字符串、字符字面量丢掉。
fn tokens(src: &str) -> Vec<(usize, Tok)> {
    let c: Vec<char> = src.chars().collect();
    let at = |i: usize| c.get(i).copied().unwrap_or('\0');
    let word = |ch: char| ch.is_alphanumeric() || ch == '_';
    let (mut i, mut line, mut out) = (0, 1, Vec::new());
    while i < c.len() {
        let start = i;
        if at(i) == '/' && at(i + 1) == '/' {
            while i < c.len() && at(i) != '\n' {
                i += 1;
            }
        } else if at(i) == '/' && at(i + 1) == '*' {
            let mut depth = 0;
            loop {
                match (at(i), at(i + 1)) {
                    ('/', '*') => (depth, i) = (depth + 1, i + 2),
                    ('*', '/') => (depth, i) = (depth - 1, i + 2),
                    _ => i += 1,
                }
                if depth == 0 || i >= c.len() {
                    break;
                }
            }
        } else if at(i) == '"' {
            i += 1;
            while i < c.len() && at(i) != '"' {
                i += if at(i) == '\\' { 2 } else { 1 };
            }
            i += 1;
        } else if at(i) == '\'' && (at(i + 1) == '\\' || at(i + 2) == '\'') {
            i += if at(i + 1) == '\\' { 3 } else { 2 };
            while i < c.len() && at(i) != '\'' {
                i += 1;
            }
            i += 1;
        } else if word(at(i)) {
            while word(at(i)) {
                i += 1;
            }
            let w: String = c[start..i].iter().collect();
            let hashes = c[i..].iter().take_while(|x| **x == '#').count();
            if ["r", "br", "cr"].contains(&w.as_str()) && at(i + hashes) == '"' {
                i += hashes + 1;
                while i < c.len() && !(at(i) == '"' && (1..=hashes).all(|k| at(i + k) == '#')) {
                    i += 1;
                }
                i += hashes + 1;
            } else if w == "r" && hashes == 1 && word(at(i + 1)) {
                i += 1; // r#名字：按名字算
            } else {
                out.push((line, Tok::Word(w)));
            }
        } else {
            if !at(i).is_whitespace() {
                out.push((line, Tok::Sym(at(i))));
            }
            i += 1;
        }
        let end = i.min(c.len());
        line += c[start..end].iter().filter(|x| **x == '\n').count();
    }
    out
}

fn is(t: &[(usize, Tok)], i: usize, s: &str) -> bool {
    t.get(i).is_some_and(|(_, t)| match t {
        Tok::Word(w) => w == s,
        Tok::Sym(c) => s.chars().eq([*c]),
    })
}

/// 从 `i` 处的左括号起，配对右括号的下一个位置。
fn past_group(t: &[(usize, Tok)], mut i: usize) -> usize {
    let mut depth = 0;
    while i < t.len() {
        if let Tok::Sym(c) = t[i].1 {
            depth += i32::from("({[".contains(c)) - i32::from(")}]".contains(c));
        }
        i += 1;
        if depth == 0 {
            break;
        }
    }
    i
}

/// 去掉 `#[cfg(test)]` 管着的那一项（到它的 `;` 或花括号体结束）。
fn drop_tests(t: Vec<(usize, Tok)>) -> Vec<(usize, Tok)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        let attr = ["#", "[", "cfg", "(", "test", ")", "]"];
        if !attr.iter().enumerate().all(|(k, s)| is(&t, i + k, s)) {
            out.push(t[i].clone());
            i += 1;
            continue;
        }
        i += attr.len();
        while i < t.len() && !is(&t, i, ";") && !is(&t, i, "{") {
            i = if is(&t, i, "(") || is(&t, i, "[") {
                past_group(&t, i)
            } else {
                i + 1
            };
        }
        i = if is(&t, i, "{") {
            past_group(&t, i)
        } else {
            i + 1
        };
    }
    out
}

/// 一份源码里直接起进程的地方：（行号，拿了什么）。
fn hits(src: &str) -> Vec<(usize, String)> {
    let t = drop_tests(tokens(src));
    let mut out = Vec::new();
    for i in 0..t.len() {
        for (module, names) in BANNED {
            if !is(&t, i, module) {
                continue;
            }
            // `use std::process as p`、`use std::{process as p}`：改了名后面就认不出，直接不许
            if is(&t, i + 1, "as") {
                out.push((t[i].0, format!("{module} as …")));
            }
            if !(is(&t, i + 1, ":") && is(&t, i + 2, ":")) {
                continue;
            }
            let end = if is(&t, i + 3, "{") {
                past_group(&t, i + 3)
            } else {
                (i + 4).min(t.len())
            };
            for k in i + 3..end {
                let bad = names.iter().chain(&["*"]).any(|n| is(&t, k, n))
                    || (is(&t, k, "self") && is(&t, k + 1, "as"));
                if bad {
                    let what = match &t[k].1 {
                        Tok::Word(w) => w.clone(),
                        Tok::Sym(c) => c.to_string(),
                    };
                    out.push((t[k].0, format!("{module}::{what}")));
                }
            }
        }
    }
    out
}

fn rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            rs_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

#[test]
fn children_start_only_through_agentrt_proc() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut files = Vec::new();
    for e in fs::read_dir(root).unwrap() {
        let src = e.unwrap().path().join("src");
        if src.is_dir() {
            rs_files(&src, &mut files);
        }
    }
    files.sort();
    let mut bad = Vec::new();
    let mut used = Vec::new();
    for f in &files {
        let name = f.strip_prefix(root).unwrap().to_str().unwrap().to_string();
        let found = hits(&fs::read_to_string(f).unwrap());
        if ALLOW.iter().any(|(a, _)| *a == name) {
            if !found.is_empty() {
                used.push(name);
            }
            continue;
        }
        bad.extend(found.iter().map(|(l, w)| format!("rust/{name}:{l} {w}")));
    }
    assert!(
        bad.is_empty(),
        "起子进程 / 建管道要经 agentrt::proc（例外写进 ALLOW 并说明理由）：\n{}",
        bad.join("\n")
    );
    assert_eq!(used, ALLOW.map(|(a, _)| a), "ALLOW 里有用不着的例外");
}

#[test]
fn scan_sees_every_way_in_and_nothing_else() {
    for red in [
        "fn f() { std::process::Command::new(\"a\").output(); }",
        "use std::process::Command;",
        "use std::process::{Child, Command as C};",
        "use std::{fs, process::{self, Command}};",
        "use std::process; fn f() { process::Command::new(\"a\").status(); }",
        "use std::process::*;",
        "use std::process as p;",
        "use std::{process as p};",
        "use std::process::{self as p};",
        "type C = std :: process ::\n Command;",
        "#[cfg(test)] mod tests { fn a() {} } use std::process::Command;",
        "#[cfg(test)] use x::y; use std::process::Command;",
        "const A: char = '\"'; use std::process::Command; const B: char = '\"';",
        "fn f<'a>(x: &'a str) { std::process::Command::new(x).spawn(); }",
        "fn f() { unsafe { libc::fork() }; }",
        "use libc::{c_int, pipe};",
    ] {
        assert!(!hits(red).is_empty(), "漏了：{red}");
    }
    for green in [
        "use agentrt::proc::Command; fn f() { Command::new(\"a\").output(); }",
        "use std::process::{Child, Stdio}; fn f() { std::process::exit(1) }",
        "#[cfg(test)] #[allow(x)] mod tests { use std::process::Command; mod b {} }",
        "#[cfg(test)] use std::process::Command;",
        "// std::process::Command\n/* a /* b */ std::process::Command */",
        "const A: &str = \"\\\" std::process::Command\"; const B: &str = r#\"\" std::process::Command\"#;",
        "fn f() { libc::killpg(1, 2); }",
    ] {
        assert_eq!(hits(green), [], "误报：{green}");
    }
    let src = "\n\"a\nb\"\nuse std::process::Command;";
    assert_eq!(hits(src)[0].0, 4, "行号");
}
