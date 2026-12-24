//! 对外接口：dispatch（放进 bgjob 的入口）、verdict（chain.tsv 的唯一对外读法）、pwd_lint（只警告）。不拿锁、不调模型。

use agentrt::proc::Command;

use crate::core::{
    Ctx, Rc, abspath, bail, bail_rc, cd_pwd, dq, err, is_dir, is_exec_file, is_file,
    parse_local_ts, read_text, res_dir, which,
};

const VERDICT_USAGE: &str =
    "用法：pi-worker verdict [--since <epoch秒>] [--attempt <编号>] <run_dir>";

/// 有 final-pass（符合所给条件）→ 0；没有（含没有 chain.tsv）→ 1；用法错 / 读不了 → 2。
pub fn verdict_main(argv: &[String]) -> i32 {
    let mut attempt = None;
    let mut since: Option<i64> = None;
    let mut i = 0;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--attempt" {
            let id = argv.get(i + 1).map(String::as_str).unwrap_or("");
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            {
                err(VERDICT_USAGE);
                return 2;
            }
            attempt = Some(format!("attempt={id}"));
            i += 2;
        } else if a == "--since" {
            let v = argv.get(i + 1).map(String::as_str).unwrap_or("");
            if !crate::core::isnum(v) {
                err("pi-worker verdict: --since 要整数秒（epoch）");
                return 2;
            }
            since = Some(v.parse::<i64>().unwrap_or(i64::MAX));
            i += 2;
        } else if a == "-h" || a == "--help" {
            crate::core::out(&format!(
                "{VERDICT_USAGE}   # 有 final-pass（符合所给条件）→ 0，没有 → 1，用法错 → 2"
            ));
            return 0;
        } else if a.starts_with('-') {
            err(&format!(
                "pi-worker verdict: 不认识的选项 {a}（{VERDICT_USAGE}）"
            ));
            return 2;
        } else {
            break;
        }
    }
    let rest = &argv[i..];
    if rest.len() != 1 || rest[0].is_empty() {
        err(VERDICT_USAGE);
        return 2;
    }
    let f = format!("{}/chain.tsv", rest[0]);
    if !is_file(&f) {
        return 1;
    }
    let text = match std::fs::read(&f) {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(e) => {
            err(&format!("pi-worker verdict: 读不了 {f}：{e}"));
            return 2;
        }
    };
    for line in text.lines() {
        let x: Vec<&str> = line.split('\t').collect();
        if x.len() < 3 || x[2] != "final-pass" {
            continue;
        }
        if let Some(tag) = &attempt
            && !x
                .get(3)
                .is_some_and(|note| note.split_whitespace().any(|word| word == tag))
        {
            continue;
        }
        let Some(t0) = since else {
            return 0;
        };
        if let Some(t) = parse_local_ts(x[0])
            && t >= t0
        {
            return 0;
        }
    }
    1
}

/// 与选项解析同一张表：带一个值的选项
const VALUE_OPTS: [&str; 9] = [
    "--dir",
    "--model",
    "--thinking",
    "--tools",
    "--timeout",
    "--report",
    "--check-timeout",
    "--retries",
    "--jobs",
];

pub fn dispatch_main(ctx: &Ctx, argv: &[String], usage: &str) -> ! {
    let (mut attach, mut nowatch, mut gave) = (false, false, false);
    let mut stall = String::new();
    let mut watch: Vec<String> = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--attach" {
            attach = true;
            i += 1;
        } else if a == "--stall" {
            let v = argv.get(i + 1).map(String::as_str).unwrap_or("");
            if !crate::core::isnum(v) {
                err("pi-worker dispatch: --stall 要非负整数秒");
                bail_rc(Rc::Usage);
            }
            stall = v.to_string();
            i += 2;
        } else if a == "--watch" {
            let w = argv.get(i + 1).map(String::as_str).unwrap_or("");
            if w.is_empty() {
                err("pi-worker dispatch: --watch 后面要跟目录");
                bail_rc(Rc::Usage);
            }
            watch.push(if is_dir(w) { cd_pwd(w) } else { abspath(w) });
            gave = true;
            i += 2;
        } else if a == "--no-watch" {
            nowatch = true;
            i += 1;
        } else if a == "-h" || a == "--help" {
            crate::core::out(usage);
            bail(0);
        } else if a.starts_with('-') {
            err(&format!(
                "pi-worker dispatch: 不认识的选项 {a}（选项放在名字前：--attach / --stall N / --watch <目录> / --no-watch）"
            ));
            bail_rc(Rc::Usage);
        } else {
            break;
        }
    }
    if gave && nowatch {
        err("pi-worker dispatch: --watch 与 --no-watch 不能同时给");
        bail_rc(Rc::Usage);
    }
    let rest = &argv[i..];
    if rest.len() < 2 {
        err(
            "用法：pi-worker dispatch [--attach] [--stall N] [--watch <目录>]… [--no-watch] <名> <带验收模式的 pi-worker 参数…>",
        );
        bail_rc(Rc::Usage);
    }
    let (name, args) = (&rest[0], &rest[1..]);
    let mut d = String::new();
    let mut ver = false;
    let mut k = 0;
    while k < args.len() {
        let a = args[k].as_str();
        if a == "--dir" {
            k += 1;
            d = args.get(k).cloned().unwrap_or_default();
        } else if a == "--check" || a == "--segs" {
            ver = true;
            k += 1;
        } else if VALUE_OPTS.contains(&a) {
            k += 1;
        } else if a != "--live-check" {
            break;
        }
        k += 1;
    }
    if !ver {
        err(
            "pi-worker dispatch: 只用于带验收模式——参数里要有 --check '<验收>' 或 --segs <段目录>（不带验收的一次会话直接放进 bgjob）→ exit 2",
        );
        bail_rc(Rc::Usage);
    }
    if !gave && !nowatch {
        watch = vec![if d.is_empty() {
            cd_pwd(".")
        } else if is_dir(&d) {
            cd_pwd(&d)
        } else {
            abspath(&d)
        }];
    }
    let mut cmd = dq(&ctx.self_path);
    for a in args {
        cmd.push(' ');
        cmd.push_str(&dq(a));
    }
    let mut opts: Vec<String> = vec![
        "--strict".into(),
        "--self-verdict".into(),
        "--verify-env".into(),
        "PI_WORKER_VERIFY_ONLY=1".into(),
    ];
    if attach {
        opts.push("--attach".into());
    }
    if !stall.is_empty() {
        opts.extend(["--stall".into(), stall]);
    }
    for w in watch {
        opts.extend(["--watch".into(), w]);
    }
    let mut bg = std::env::var("BGJOB_BIN").unwrap_or_default();
    if bg.is_empty() {
        let cand = format!("{}/bgjob", res_dir(&ctx.self_path));
        bg = if is_exec_file(&cand) {
            cand
        } else {
            which("bgjob").unwrap_or_default()
        };
    }
    if bg.is_empty() || !is_exec_file(&bg) {
        err(
            "pi-worker dispatch: 找不到 bgjob（BGJOB_BIN / pi-worker 真身同目录 / PATH 都没有）→ exit 2",
        );
        bail_rc(Rc::Usage);
    }
    if let Err(e) = crate::model::check_local() {
        err(&format!("pi-worker dispatch: {e}"));
        bail_rc(Rc::Usage);
    }
    pwd_lint(args);
    obligations_lint(
        &format!("{}/obligations-check", res_dir(&ctx.self_path)),
        args,
    );
    let e = Command::new(&bg).args(&opts).arg(name).arg(&cmd).exec();
    err(&format!("pi-worker dispatch: 起不了 {bg}：{e}"));
    bail(126)
}

// ---- pwd_lint：验收脚本里同一个子 shell 先 cd 再用 $PWD（展开的是 cd 之后的目录）→ 警告，不拦 ----

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// 只算会被展开的 $PWD：单引号里的不算；双引号里的单引号是普通字符。
fn expands_pwd(t: &[char]) -> bool {
    let (mut sq, mut dq_) = (false, false);
    let mut i = 0;
    while i < t.len() {
        let c = t[i];
        if c == '\\' && !sq {
            i += 2;
            continue;
        }
        if c == '\'' && !dq_ {
            sq = !sq;
        } else if c == '"' && !sq {
            dq_ = !dq_;
        } else if c == '$' && !sq {
            // \$\{?PWD\b
            let mut j = i + 1;
            if t.get(j) == Some(&'{') {
                j += 1;
            }
            if t.get(j..j + 3) == Some(&['P', 'W', 'D'][..])
                && !t.get(j + 3).is_some_and(|c| is_word(*c))
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// `\(\s*(?:[^()]*?\s)?cd\s` 在位置 i（一个 '('）能否匹配：'(' 之后到 "cd" 之前全是非括号字符，且为空或以空白结尾。
fn opener_at(l: &[char], i: usize) -> bool {
    let mut j = i + 1;
    while j < l.len() {
        if l[j] == 'c'
            && l.get(j + 1) == Some(&'d')
            && l.get(j + 2).is_some_and(|c| c.is_whitespace())
        {
            let seg = &l[i + 1..j];
            if seg.is_empty() || seg.last().is_some_and(|c| c.is_whitespace()) {
                return true;
            }
        }
        if l[j] == '(' || l[j] == ')' {
            return false;
        }
        j += 1;
    }
    false
}

fn bad(line: &str) -> bool {
    let l: Vec<char> = line.chars().collect();
    for st in 0..l.len() {
        if l[st] != '(' || !opener_at(&l, st) {
            continue;
        }
        let (mut depth, mut i) = (1i32, st + 1);
        while i < l.len() && depth != 0 {
            match l[i] {
                '(' => depth += 1,
                ')' => depth -= 1,
                _ => {}
            }
            i += 1;
        }
        let span = &l[st..i];
        if let Some(j) = span.windows(2).position(|w| w == ['&', '&'])
            && expands_pwd(&span[j..])
        {
            return true;
        }
    }
    false
}

fn file_src(p: &str) -> (String, Vec<String>) {
    match read_text(p) {
        Some(t) => (p.to_string(), t.split('\n').map(str::to_string).collect()),
        None => (p.to_string(), Vec::new()),
    }
}

fn walk_checks(d: &str, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(d) else {
        return;
    };
    for e in rd.flatten() {
        let p = format!("{d}/{}", e.file_name().to_string_lossy());
        if is_dir(&p) && !e.file_type().is_ok_and(|t| t.is_symlink()) {
            walk_checks(&p, out);
        } else if p.ends_with(".check") && is_file(&p) {
            out.push(p);
        }
    }
}

/// 扫 --check 命令串与其中出现的存在的文件、--segs 段目录下全部 .check。
pub fn pwd_lint(args: &[String]) {
    let mut srcs: Vec<(String, Vec<String>)> = Vec::new();
    let mut k = 0;
    while k < args.len() {
        let a = args[k].as_str();
        if a == "--check" {
            k += 1;
            let s = args.get(k).cloned().unwrap_or_default();
            srcs.push(("--check 命令".into(), vec![s.clone()]));
            for w in s.split_whitespace() {
                let w = w.replace(['\'', '"'], "");
                if is_file(&w) {
                    srcs.push(file_src(&w));
                }
            }
        } else if a == "--segs" {
            k += 1;
            let sd = args.get(k).cloned().unwrap_or_default();
            if !sd.is_empty() && is_dir(&sd) {
                let mut found = Vec::new();
                walk_checks(&sd, &mut found);
                found.sort();
                for p in found {
                    srcs.push(file_src(&p));
                }
            }
        } else if VALUE_OPTS.contains(&a) {
            k += 1;
        } else if a.starts_with('-') {
        } else {
            break;
        }
        k += 1;
    }
    for (name, lines) in srcs {
        for (i, line) in lines.iter().enumerate() {
            if bad(line) {
                let s: String = line.trim().chars().take(160).collect();
                err(&format!(
                    "pi-worker dispatch: 警告：{name}:{} 同一子 shell 里先 cd 再用 $PWD，展开的是 cd 之后的目录（常让验收恒失败）；cd 前先存绝对路径：{s}",
                    i + 1
                ));
            }
        }
    }
}

/// 义务表提醒：规则只在 bin/obligations-check（TS）里，这里只递参数；工具不在或起不来都不影响派单。
fn obligations_lint(tool: &str, args: &[String]) {
    if !is_exec_file(tool) {
        return;
    }
    let mut c = Command::new(tool);
    c.arg("--dispatch");
    let mut k = 0;
    while k < args.len() {
        let a = args[k].as_str();
        if a == "--segs" {
            if let Some(s) = args.get(k + 1) {
                c.arg("--segs").arg(s);
            }
            k += 1;
        } else if a == "--check" || VALUE_OPTS.contains(&a) {
            k += 1;
        } else if !a.starts_with('-') {
            break;
        }
        k += 1;
    }
    // 第一个位置参数是 run_dir，其后才是契约
    c.args(args.iter().skip(k + 1));
    let _ = c.stdout(std::process::Stdio::null()).status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lint() {
        assert!(bad(r#"( cd /x && test -f "$PWD/y" )"#));
        assert!(bad(
            r#"( cd $tmp && X=0 bun -e "import('$PWD/$E/index.ts');" ) || fail x"#
        ));
        assert!(!bad(r#"( cd "$W" && bash tests/a.sh ) || fail z"#));
        assert!(!bad(r#"cd "$tmp" && echo "$PWD""#));
        assert!(!bad(r#"( cd /x && FAKE='$PWD' y )"#));
        assert!(bad(r#"(cd /x && echo ${PWD})"#));
        assert!(!bad(r#"( cd /x && echo $PWDX )"#));
    }
}
