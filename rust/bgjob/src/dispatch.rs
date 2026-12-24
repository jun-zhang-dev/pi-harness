//! 派发：`bgjob [选项…] <名> '<cmd>'`（含 --until、--attach）。逐步对照 bash 版的派发段：
//! 选项 → 名字闸门（tmux 在 / 收尾中 / 启动中 / 正在 recheck）→ rm -rf + mkdir + starting →
//! 派发文件 → meta.json（含 dispatcher）→ run.sh → tmux_socket → new-session → owner → 删 starting。

use agentrt::proc::Command;

use crate::json::{self, Value};
use crate::status::{Ctx, Status, valid_name};
use crate::subcmd::Sub;
use crate::util::{
    basename, bash_bin, cat, cd_pwd, dirname, is_dir, is_exec_file, is_file, logical_cwd,
    pi_dash_p, piworker_tails, read, shq, starts_boundary, starts_space, test_hold, tmux_cmd, ts,
    which, word_hits, write, write_atomic, write_private,
};
use crate::{USAGE, fp};
use std::io::Write;
use std::process::Stdio;

#[derive(Default)]
struct Opts {
    check: String,
    attach: bool,
    strict: bool,
    stall: String,
    until: String,
    every: String,
    max: String,
    watch: Vec<String>,
    pin: Vec<String>,
    selfverdict: bool,
    verify_env: String,
}

fn usage_err() -> i32 {
    eprintln!("{USAGE}");
    2
}

pub fn help() -> i32 {
    println!("{USAGE}");
    0
}

fn is_uint(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())
}

fn pos_int(s: &str) -> bool {
    is_uint(s) && !s.trim_start_matches('0').is_empty()
}

fn env_name_eq(s: &str) -> bool {
    let Some((k, _)) = s.split_once('=') else {
        return false;
    };
    let mut it = k.chars();
    it.next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && it.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn valid_var(s: &str) -> bool {
    let mut it = s.chars();
    it.next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && it.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 系统 /tmp 提醒用的匹配（bash 版 _tmp_re）。
fn mentions_tmp(s: &str) -> bool {
    const PRE: &[char] = &[
        ' ', '\t', '\n', '"', '\'', '=', ':', ';', '|', '&', '(', '<', '>',
    ];
    const POST: &[char] = &['/', ' ', '\t', '\n', '"', '\'', ';', '|', '&', ')'];
    for pat in ["/private/tmp", "/tmp"] {
        let mut from = 0;
        while let Some(i) = s[from..].find(pat) {
            let at = from + i;
            let pre_ok = s[..at]
                .chars()
                .next_back()
                .is_none_or(|c| PRE.contains(&c) || c.is_whitespace());
            let post_ok = s[at + pat.len()..]
                .chars()
                .next()
                .is_none_or(|c| POST.contains(&c) || c.is_whitespace());
            if pre_ok && post_ok {
                return true;
            }
            from = at + 1;
        }
    }
    false
}

pub fn main(cx: &Ctx, argv: &[String]) -> i32 {
    let mut o = Opts {
        every: "30".into(),
        max: "21600".into(),
        ..Opts::default()
    };
    let mut a: &[String] = argv;
    loop {
        let cur = a.first().map(String::as_str).unwrap_or("");
        let nxt = a.get(1).map(String::as_str);
        match cur {
            "-h" | "--help" => return help(),
            "--check" => match nxt {
                Some(v) if !v.is_empty() => {
                    o.check = v.into();
                    a = &a[2..];
                }
                Some(_) | None => return usage_err(),
            },
            "--attach" => {
                o.attach = true;
                a = &a[1..];
            }
            "--watch" => match nxt {
                Some(v) if is_dir(v) => {
                    o.watch.push(cd_pwd(v));
                    a = &a[2..];
                }
                Some(_) | None => {
                    eprintln!("bgjob: --watch 要一个已存在的目录");
                    return 2;
                }
            },
            "--pin" => match nxt {
                Some(v) if crate::util::exists(v) => {
                    o.pin
                        .push(format!("{}/{}", cd_pwd(&dirname(v)), basename(v)));
                    a = &a[2..];
                }
                Some(_) | None => {
                    eprintln!("bgjob: --pin 要一个已存在的文件或目录");
                    return 2;
                }
            },
            "--strict" => {
                o.strict = true;
                a = &a[1..];
            }
            "--self-verdict" => {
                o.selfverdict = true;
                a = &a[1..];
            }
            "--verify-env" => {
                if !o.verify_env.is_empty() {
                    eprintln!("bgjob: --verify-env 只能给一次");
                    return 2;
                }
                match nxt {
                    Some(v) if env_name_eq(v) && !v.contains('\n') => {
                        o.verify_env = v.into();
                        a = &a[2..];
                    }
                    Some(_) | None => {
                        eprintln!(
                            "bgjob: --verify-env 要 NAME=VALUE（NAME 是环境变量名，VALUE 单行）"
                        );
                        return 2;
                    }
                }
            }
            "--stall" => match nxt {
                Some(v) if is_uint(v) => {
                    o.stall = v.into();
                    a = &a[2..];
                }
                Some(_) | None => return usage_err(),
            },
            "--until" => match nxt {
                Some(v) if !v.is_empty() => {
                    o.until = v.into();
                    a = &a[2..];
                }
                Some(_) | None => return usage_err(),
            },
            "--every" => match nxt {
                Some(v) if pos_int(v) => {
                    o.every = v.into();
                    a = &a[2..];
                }
                Some(_) | None => {
                    eprintln!("bgjob: --every 要正整数秒");
                    return 2;
                }
            },
            "--max" => match nxt {
                Some(v) if pos_int(v) => {
                    o.max = v.into();
                    a = &a[2..];
                }
                Some(_) | None => {
                    eprintln!("bgjob: --max 要正整数秒");
                    return 2;
                }
            },
            _ => break,
        }
    }
    let (name, cmd);
    if !o.until.is_empty() {
        if a.len() != 1 {
            eprintln!("bgjob: --until 只接一个任务名，不再接 cmd。{USAGE}");
            return 2;
        }
        name = a[0].clone();
        if o.stall.is_empty() {
            o.stall = "0".into();
        }
        let (u, ev, mx) = (&o.until, &o.every, &o.max);
        cmd = format!(
            "# until (every {ev}s, max {mx}s): {}\nwhile :; do\n  if out=$( set -o pipefail; {{ {u}\n}} 2>&1 ); then printf '条件满足（等了 %ss）：\\n%s\\n' \"$SECONDS\" \"$out\"; exit 0; fi\n  if [ \"$SECONDS\" -ge {mx} ]; then printf '超时：%ss 内条件未满足；最后一次输出：\\n%s\\n' {mx} \"$out\"; exit 124; fi\n  sleep {ev}\ndone",
            u.replace('\n', " ")
        );
    } else {
        if a.len() < 2 {
            return usage_err();
        }
        name = a[0].clone();
        cmd = a[1..].join(" ");
    }
    for p in [
        "--check",
        "--watch",
        "--attach",
        "--strict",
        "--stall",
        "--until",
        "--every",
        "--max",
        "--pin",
        "--verify-env",
    ] {
        if cmd.starts_with(p) {
            eprintln!("bgjob: 选项须放在名字前。{USAGE}");
            return 2;
        }
    }
    if let Some(c) = Sub::parse(&name) {
        eprintln!("bgjob: {name} 是子命令名，不能当任务名。{}", c.usage());
        return 2;
    }
    if !valid_name(&name) {
        eprintln!("bgjob: 名字只能含 [A-Za-z0-9._-]");
        return 2;
    }
    let watch_txt = o.watch.join("\n");
    if !o.pin.is_empty() && o.check.is_empty() {
        eprintln!("bgjob: --pin 须配 --check（哈希在验收前比对）");
        return 2;
    }
    let pin_txt = o.pin.join("\n");
    crate::path_append();
    if std::env::var("BGJOB_TEST_TMUX")
        .map(|s| s.is_empty())
        .unwrap_or(true)
        && which("tmux").is_none()
    {
        eprintln!("bgjob: 需要 tmux");
        return 1;
    }
    let d = cx.dir(&name);
    let s = format!("job-{name}");
    // 命令自己会验收（pi-worker 带验收模式）：唯一一处嗅命令文本
    let selfcheck = piworker_tails(&cmd).iter().any(|t| starts_space(t)) && has_ws_opt(&cmd);
    if !o.verify_env.is_empty() && !selfcheck && !o.selfverdict {
        eprintln!(
            "bgjob: --verify-env 须配 --self-verdict（声明命令自己会验收）；只给 --verify-env 的任务没有结论可重验"
        );
        return 2;
    }
    if o.verify_env.is_empty() && selfcheck {
        o.verify_env = "PI_WORKER_VERIFY_ONLY=1".into();
    }
    let hint = || -> String {
        let sid = std::env::var("PI_SESSION_ID").unwrap_or_default();
        let mut h = if !sid.is_empty()
            && std::env::var("PI_JOB_NOTIFY_SESSION").unwrap_or_default() == sid
        {
            "完成时会自动通知本会话，可先结束本轮".to_string()
        } else if !sid.is_empty()
            && std::env::var("PI_JOB_PRINT_SESSION").unwrap_or_default() == sid
        {
            "pi -p 下不会通知、且 pi 退出时会终止本任务：请短间隔轮询 rc 直到结束".to_string()
        } else {
            "不会有完成通知：请短间隔轮询 rc".to_string()
        };
        if !o.check.is_empty() {
            h.push_str(&format!("；结束后自动跑验收命令，结果见通知或 {d}/verdict"));
        } else if selfcheck {
            h.push_str(&format!(
                "；pi-worker 自带验收，结论（pass / fail … / waiting … / unknown …）见通知或 {d}/verdict"
            ));
        }
        h
    };
    let attach_hint = || -> String {
        let sock = format!("{d}/tmux_socket");
        if is_file(&sock) {
            format!("tmux -L {} attach -t {s}", cat(&sock))
        } else {
            format!("tmux attach -t {s}")
        }
    };
    let mut prev: Option<Vec<u8>> = None;
    if o.attach && is_dir(&d) {
        let p = |f: &str| format!("{d}/{f}");
        let old_check = if is_file(&p("check.sh")) {
            cat(&p("check.sh"))
        } else {
            String::new()
        };
        let old_strict = is_file(&p("strict"));
        let old_sv = is_file(&p("selfverdict"));
        let new_sv = selfcheck || o.selfverdict;
        let old_watch = if is_file(&p("watch")) {
            cat(&p("watch"))
        } else {
            String::new()
        };
        let old_pin = if is_file(&p("pin")) {
            read(&p("pin"))
                .unwrap_or_default()
                .split_terminator('\n')
                .map(|l| l.split('\t').nth(1).unwrap_or(l).to_string())
                .collect::<Vec<_>>()
                .join("\n")
                .trim_end_matches('\n')
                .to_string()
        } else {
            String::new()
        };
        let ve_diff = is_file(&p("verify-env")) && cat(&p("verify-env")) != o.verify_env;
        if cat(&p("cmd.sh")) != cmd
            || old_check != o.check
            || old_strict != o.strict
            || old_sv != new_sv
            || old_watch != watch_txt
            || old_pin != pin_txt
            || ve_diff
        {
            eprintln!(
                "bgjob: --attach 名字 {name} 已被不同的 cmd/check/--strict/--self-verdict/--verify-env/--watch/--pin 占用（见 {d}/cmd.sh），未改动；换个名字或去掉 --attach"
            );
            return 3;
        }
        let report_done = || -> i32 {
            let v = if is_file(&p("verdict")) {
                format!(" verdict={}", cat(&p("verdict")))
            } else {
                String::new()
            };
            write(&p("notified"), format!("{}\n", ts()).as_bytes());
            println!(
                "bgjob {name} 已完成，未重跑：rc={}{v}（log={d}/log）",
                cat(&p("rc"))
            );
            let mut out = std::io::stdout().lock();
            if crate::util::nonempty(&p("leaked")) {
                let _ = writeln!(out, "--- 注意：以下进程脱离任务进程树仍在运行（未清理）---");
                let _ = out.write_all(&std::fs::read(p("leaked")).unwrap_or_default());
            }
            let _ = writeln!(out, "--- log 尾部 ---");
            let _ = out.write_all(&tail_lines(
                &std::fs::read(p("log")).unwrap_or_default(),
                20,
            ));
            0
        };
        if is_file(&p("rc")) {
            return report_done();
        }
        if cx.alive(&name) {
            let sid = std::env::var("PI_SESSION_ID").unwrap_or_default();
            if !sid.is_empty() {
                write_atomic(&p("owner"), sid.as_bytes());
            }
            if is_file(&p("rc")) {
                return report_done();
            }
            println!(
                "bgjob {name} 仍在运行，已接管未重跑：log={d}/log rc={d}/rc（{}）；{}",
                attach_hint(),
                hint()
            );
            return 0;
        }
        if cx.await_rc(&name) {
            return report_done();
        }
        if cx.finishing(&name) {
            eprintln!(
                "bgjob: {name} 的旧执行体（pid {}）仍在收尾、{}s 内未写 rc，未重跑；查 {d}/state 后再试",
                cat(&p("pid")),
                cx.grace
            );
            return 1;
        }
        if is_file(&p("log")) {
            prev = Some(std::fs::read(p("log")).unwrap_or_default());
        }
    }
    if is_dir(&d) && cx.alive(&name) {
        eprintln!("bgjob: {s} 仍在运行（{}）", attach_hint());
        return 1;
    }
    if is_dir(&d) && !o.attach {
        if cx.finishing(&name) {
            eprintln!(
                "bgjob: {s} 的旧执行体（pid {}）仍在收尾、还没写 rc，未重派；等它写完（bgjob status {name} 不再是 finishing）再试",
                cat(&format!("{d}/pid"))
            );
            return 1;
        }
        if cx.status(&name) == Status::Starting {
            eprintln!(
                "bgjob: {s} 正在启动中（另一路派发刚建好目录），未重派；稍后用 bgjob status {name} 看它起没起来"
            );
            return 1;
        }
    }
    let pwd = logical_cwd();
    let pwd_tmp = pwd == "/tmp"
        || pwd.starts_with("/tmp/")
        || pwd == "/private/tmp"
        || pwd.starts_with("/private/tmp/");
    if pwd_tmp || mentions_tmp(&cmd) || mentions_tmp(&o.check) {
        eprintln!(
            "bgjob: 提醒——工作目录或命令用了系统 /tmp（重启即清空）；契约/输入/产物请放 ~/tmp/tasks/<任务>/，任务结束后才找得回"
        );
    }
    // 正在 recheck 的任务不重派：rm -rf 之前对 .recheck.lock 非阻塞加锁，持有到新目录建好
    let lock = if is_dir(&d) {
        match crate::util::flock_nb(&format!("{d}/.recheck.lock")) {
            Ok(f) => Some(f),
            Err(crate::util::LockErr::Busy) => {
                eprintln!(
                    "bgjob: {name} 正在被 bgjob recheck 重验，未重派；等 recheck 结束（它会把结果写在旧任务上）再重发"
                );
                return 1;
            }
            Err(crate::util::LockErr::Open) => return 1,
        }
    } else {
        None
    };
    let _ = std::fs::remove_dir_all(&d);
    if let Err(e) = std::fs::create_dir_all(&d) {
        eprintln!("mkdir: {d}: {e}");
        return 1;
    }
    drop(lock);
    let p = |f: &str| format!("{d}/{f}");
    if !write(&p("starting"), b"") {
        return wfail();
    }
    if let Some(b) = &prev
        && !write(&p("log.prev"), b)
    {
        return wfail();
    }
    if !write(&p("cmd.sh"), format!("{cmd}\n").as_bytes()) {
        return wfail();
    }
    if !o.check.is_empty() && !write(&p("check.sh"), format!("{}\n", o.check).as_bytes()) {
        return wfail();
    }
    if o.strict && !write(&p("strict"), b"") {
        return wfail();
    }
    if (selfcheck || o.selfverdict) && !write(&p("selfverdict"), b"") {
        return wfail();
    }
    if !o.verify_env.is_empty()
        && !write(&p("verify-env"), format!("{}\n", o.verify_env).as_bytes())
    {
        return wfail();
    }
    if !watch_txt.is_empty() && !write(&p("watch"), format!("{watch_txt}\n").as_bytes()) {
        return wfail();
    }
    let fps = fp::script(&cx.lib);
    let mut pin_body = String::new();
    for pp in &o.pin {
        pin_body.push_str(&format!("{}\t{pp}\n", fp::run(&fps, &["--pin", pp])));
    }
    if !pin_body.is_empty() && !write(&p("pin"), pin_body.as_bytes()) {
        return wfail();
    }
    if !o.stall.is_empty() && !write(&p("stall_sec"), format!("{}\n", o.stall).as_bytes()) {
        return wfail();
    }
    // 调用方环境（含密钥，0600；执行体启动读一次即删）。BGJOB_RERUN 只由 --attach 重跑给
    let mut env = Vec::new();
    for (k, v) in std::env::vars_os() {
        use std::os::unix::ffi::OsStrExt;
        let kb = k.as_bytes();
        if kb == b"BGJOB_RERUN"
            || kb == b"BGJOB_VERDICT_FILE"
            || kb == b"BGJOB_LINKS_FILE"
            || kb == b"BGJOB_ATTEMPT"
        {
            continue;
        }
        env.extend_from_slice(kb);
        env.push(b'=');
        env.extend_from_slice(v.as_bytes());
        env.push(0);
    }
    if prev.is_some() {
        env.extend_from_slice(b"BGJOB_RERUN=1\0");
    }
    if !write_private(&p("env"), &env) {
        return wfail();
    }
    let disp = dispatcher(&cx.lib);
    let cmd_val = String::from_utf8_lossy(cmd.as_bytes()).into_owned();
    let len = cmd_val.chars().count();
    let mut meta = Value::Obj(vec![
        ("name".into(), Value::Str(name.clone())),
        ("dir".into(), Value::Str(d.clone())),
        ("cwd".into(), Value::Str(pwd.clone())),
        ("owner".into(), Value::Str(env_s("PI_SESSION_ID"))),
        ("provider".into(), Value::Str(env_s("PI_PROVIDER"))),
        ("model".into(), Value::Str(env_s("PI_MODEL"))),
        ("reasoning".into(), Value::Str(env_s("PI_REASONING_LEVEL"))),
        ("start".into(), Value::Str(ts())),
        (
            "cmd".into(),
            Value::Str(if len > 32768 {
                cmd_val.chars().take(32768).collect()
            } else {
                cmd_val.clone()
            }),
        ),
        ("cmd_len".into(), Value::Num(len.to_string())),
        (
            "check".into(),
            if o.check.is_empty() {
                Value::Null
            } else {
                Value::Str(o.check.clone())
            },
        ),
        ("dispatcher".into(), disp),
    ]);
    if len > 32768 {
        meta.set("cmd_truncated", Value::Bool(true));
        meta.set(
            "cmd_sha256",
            Value::Str(crate::hash::sha256(cmd.as_bytes())),
        );
    }
    write(
        &p("meta.json"),
        format!("{}\n", json::dump_jaq(&meta)).as_bytes(),
    );
    let bash = bash_bin();
    let mut pw = format!("{}/pi-worker", cx.lib);
    if cx.lib.is_empty() || !is_exec_file(&pw) {
        pw = which("pi-worker").unwrap_or_default();
    }
    let exe = std::env::current_exe()
        .map(|x| x.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "bgjob-rs".into());
    let runsh = p("run.sh");
    let body = format!(
        "# ---- bgjob-rs 执行体的参数（Rust 版写；真正的执行体是下面 exec 的二进制：`bgjob-rs run <本文件>`）----\n\
         # 本文件路径出现在执行体的命令行里：bgjob（两个实现）判“收尾中”看 pid 的命令行含 <任务目录>/run.sh\n\
         d={}\nroot={}\ncwd={}\nstrict={}\nBASH_BIN={}\nPW_BIN={}\nexec {} run \"$d/run.sh\"\n",
        shq(&d),
        shq(&cx.root),
        shq(&pwd),
        if o.strict { "1" } else { "''" },
        shq(&bash),
        shq(&pw),
        shq(&exe)
    );
    if !write(&runsh, body.as_bytes()) {
        return wfail();
    }
    let tmux_l = std::env::var("BGJOB_TMUX_L")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "agent-jobs".into());
    if !write(&p("tmux_socket"), tmux_l.as_bytes()) {
        return wfail();
    }
    test_hold("dispatch");
    let start = format!("{} run {}", shq(&exe), shq(&runsh));
    // socket 上最后一个会话结束时 tmux server 会自己退出；新会话正好撞上就报下面这句，会话没建成。等它退干净再来，至多 5 次
    let mut tries = 0;
    loop {
        let out = tmux_cmd()
            .args(["-L", &tmux_l, "new-session", "-d", "-s", &s, &start])
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .output();
        let Ok(out) = out else { return 127 };
        if out.status.success() {
            break;
        }
        let gone = ["server exited unexpectedly", "lost server"]
            .iter()
            .any(|m| String::from_utf8_lossy(&out.stderr).contains(m));
        tries += 1;
        // 会话其实在、或执行体已经起过：不是没建成，重试会报重名或跑两遍
        if !gone || tries >= 5 || cx.alive(&name) || is_file(&p("pid")) {
            let _ = std::io::stderr().write_all(&out.stderr);
            return crate::util::code_of(out.status);
        }
        crate::util::sleep_s(0.2);
    }
    // owner 在 tmux 起来之后才写
    if !write_atomic(&p("owner"), env_s("PI_SESSION_ID").as_bytes()) {
        return wfail();
    }
    crate::util::rm(&p("starting"));
    let mut note = String::new();
    if is_file(&p("log.prev")) {
        note.push_str(
            "（上次运行无 rc 即消失，已重跑；旧输出见 log.prev，cmd 非幂等时先查副作用）",
        );
    }
    if !o.strict && o.until.is_empty() && (cmd.contains(';') || cmd.contains('\n')) {
        note.push_str("（cmd 有多步：rc 只反映最后一步，中间失败会被掩盖；需要时加 --strict）");
    }
    let pi_p = pi_dash_p(&cmd).iter().any(|r| starts_boundary(r));
    let pmap = word_hits(&cmd, "pmap").iter().any(|r| {
        let t = r.trim_start_matches(char::is_whitespace);
        t.len() < r.len() && t.strip_prefix("run").is_some_and(starts_boundary)
    });
    if (pi_p || pmap) && !o.check.contains("pi-ok") && !o.check.contains("pmap verify") {
        note.push_str("（模型任务：provider 报错时 pi 的 rc 仍为 0，--check 里请串上 pi-ok <run.jsonl> 或 pmap verify <out>）");
    }
    let pw_word = piworker_tails(&cmd).iter().any(|r| starts_boundary(r));
    if pw_word && (!o.check.is_empty() || selfcheck) && watch_txt.is_empty() {
        note.push_str("（pi-worker 会改文件：加 --watch <单位目录>，验收后被改动时 bgjob ls/stale 会标出过期）");
    }
    if (pi_p || pw_word) && !o.check.is_empty() && pin_txt.is_empty() {
        let cand = pin_candidates(&cx.lib, &pwd, &o.check);
        if !cand.is_empty() {
            note.push_str(&format!(
                "（模型能改验收：验收引用了这些文件，若 worker 不该改它们（含它们间接调用的），重派时加 {cand}）"
            ));
        }
    }
    println!(
        "bgjob {name} 已启动{note}：log={d}/log rc={d}/rc（{}；停止用 bgjob stop {name}）；{}",
        attach_hint(),
        hint()
    );
    0
}

/// `[[:space:]]--(check|segs)[[:space:]]`
fn has_ws_opt(cmd: &str) -> bool {
    let cs: Vec<char> = cmd.chars().collect();
    for i in 0..cs.len() {
        if !cs[i].is_whitespace() {
            continue;
        }
        let rest: String = cs[i + 1..].iter().collect();
        for w in ["--check", "--segs"] {
            if let Some(r) = rest.strip_prefix(w)
                && r.chars().next().is_some_and(char::is_whitespace)
            {
                return true;
            }
        }
    }
    false
}

/// 派发文件写不进去（磁盘满、目录被删）：同 bash 版 set -e，非 0 退出、不打印“已启动”。
fn wfail() -> i32 {
    eprintln!("bgjob: 写任务目录失败：{}", std::io::Error::last_os_error());
    1
}

fn env_s(k: &str) -> String {
    std::env::var(k).unwrap_or_default()
}

fn tail_lines(b: &[u8], n: usize) -> Vec<u8> {
    if b.is_empty() {
        return Vec::new();
    }
    let body = if b.ends_with(b"\n") {
        &b[..b.len() - 1]
    } else {
        b
    };
    let mut cnt = 0;
    let mut start = 0;
    for i in (0..body.len()).rev() {
        if body[i] == b'\n' {
            cnt += 1;
            if cnt == n {
                start = i + 1;
                break;
            }
        }
    }
    b[start..].to_vec()
}

/// 派发提示里的 --pin 候选；候选解析在 bun 中执行，失败时不影响派发。
fn pin_candidates(lib: &str, cwd: &str, check: &str) -> String {
    let bun = std::env::var("PI_BUN")
        .ok()
        .filter(|p| !p.is_empty())
        .or_else(|| crate::util::which("bun"))
        .or_else(|| {
            let p = format!("{}/.bun/bin/bun", std::env::var("HOME").unwrap_or_default());
            is_exec_file(&p).then_some(p)
        })
        .or_else(|| {
            ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
                .iter()
                .find(|p| is_exec_file(p))
                .map(|p| (*p).to_string())
        });
    let Some(bun) = bun else {
        return String::new();
    };
    let script = format!("{lib}/bgjob-pin.ts");
    let Some((_, out)) = crate::util::output(Command::new(bun).args([&script, cwd, check])) else {
        return String::new();
    };
    String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| format!("--pin {s}"))
        .collect::<Vec<_>>()
        .join(" ")
}

// ---------------- dispatcher：进程祖先链 + 登记表 ----------------

struct Row {
    kind: String,
    pat: String,
    envs: String,
    sid: String,
    sfile: String,
    ver: String,
}

/// 0 = 有变量且全非空，1 = 有变量但不全，2 = 没配变量
fn check_envs(envs: &str) -> i32 {
    let mut any = false;
    for v in envs.split(',') {
        let v = v.trim();
        if v.is_empty() {
            continue;
        }
        any = true;
        if !valid_var(v) || std::env::var(v).map(|x| x.is_empty()).unwrap_or(true) {
            return 1;
        }
    }
    if any { 0 } else { 2 }
}

fn get_env(name: &str) -> String {
    let n = name.trim();
    if valid_var(n) {
        env_s(n)
    } else {
        String::new()
    }
}

fn match_elem(elem: &str, pat: &str) -> bool {
    if pat.is_empty() {
        return false;
    }
    if let Some(sub) = pat.strip_prefix("comm:") {
        if sub.is_empty() {
            return false;
        }
        let base = if elem == "/" {
            "/".to_string()
        } else {
            let e = elem.strip_suffix('/').unwrap_or(elem);
            e.rsplit('/').next().unwrap_or(e).to_string()
        };
        return base == sub;
    }
    if let Some(sub) = pat.strip_prefix("path:") {
        return !sub.is_empty() && elem.contains(sub);
    }
    elem.contains(pat)
}

fn ancestry() -> (Vec<String>, &'static str) {
    if let Ok(t) = std::env::var("BGJOB_TEST_ANCESTRY")
        && !t.is_empty()
    {
        let v = t
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
            .filter(|l| !l.is_empty())
            .collect();
        return (v, "test-override");
    }
    let mut anc = Vec::new();
    // SAFETY: getppid 无副作用。
    let mut pid = unsafe { libc::getppid() } as i64;
    let mut i = 0;
    while i < 16 && pid >= 1 {
        i += 1;
        let Some((rc, out)) = crate::util::output(Command::new("ps").args([
            "-o",
            "ppid=,comm=",
            "-p",
            &pid.to_string(),
        ])) else {
            break;
        };
        if rc != 0 {
            break;
        }
        let text = String::from_utf8_lossy(&out).into_owned();
        let line = text.split('\n').next().unwrap_or("");
        if line.is_empty() {
            break;
        }
        let l = line.trim_start_matches([' ', '\t']);
        let (ppid, comm) = match l.find([' ', '\t']) {
            Some(j) => (&l[..j], l[j..].trim_matches([' ', '\t'])),
            None => (l, ""),
        };
        if !comm.is_empty() {
            anc.push(comm.to_string());
        }
        if pid <= 1 {
            break;
        }
        match ppid.parse::<i64>() {
            Ok(p) => pid = p,
            Err(_) => break,
        }
    }
    (anc, "ps")
}

fn registry(lib: &str) -> Vec<Row> {
    let home = env_s("HOME");
    let cands = [
        env_s("AGENT_DISPATCHERS"),
        format!("{home}/.config/agent-dispatchers.tsv"),
        format!("{}/config/agent-dispatchers.tsv", dirname(lib)),
    ];
    let Some(reg) = cands
        .iter()
        .find(|c| !c.is_empty() && std::fs::File::open(c.as_str()).is_ok() && !is_dir(c))
    else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for raw in read(reg).unwrap_or_default().split('\n') {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let t = raw.trim_start();
        if t.is_empty() || t.starts_with('#') || !raw.contains('\t') {
            continue;
        }
        let mut cols: Vec<String> = Vec::new();
        let mut tmp = raw;
        for _ in 0..6 {
            match tmp.split_once('\t') {
                Some((a, b)) => {
                    cols.push(a.into());
                    tmp = b;
                }
                None => {
                    cols.push(tmp.into());
                    tmp = "";
                }
            }
        }
        if cols[0].is_empty() {
            continue;
        }
        rows.push(Row {
            kind: cols[0].clone(),
            pat: cols[1].clone(),
            envs: cols[2].clone(),
            sid: cols[3].clone(),
            sfile: cols[4].clone(),
            ver: cols[5].clone(),
        });
    }
    rows
}

fn dispatcher(lib: &str) -> Value {
    let owner = env_s("PI_SESSION_ID");
    let (anc, src) = ancestry();
    let (mut kind, mut mtch, mut depth, mut evidence, mut consistent) =
        ("unknown".to_string(), String::new(), -1i64, "none", true);
    let (mut sid, mut sfile, mut ver) = (String::new(), String::new(), String::new());
    let rows = if src == "test-override" || !anc.is_empty() {
        registry(lib)
    } else {
        Vec::new()
    };
    let mut hit = false;
    'outer: for (idx, elem) in anc.iter().enumerate() {
        for r in &rows {
            if match_elem(elem, &r.pat) {
                hit = true;
                kind = r.kind.clone();
                mtch = r.pat.clone();
                depth = idx as i64;
                match check_envs(&r.envs) {
                    0 => {
                        evidence = "ancestry+env";
                        consistent = true;
                    }
                    1 => {
                        evidence = "ancestry";
                        consistent = false;
                    }
                    _ => {
                        evidence = "ancestry";
                        consistent = true;
                    }
                }
                sid = get_env(&r.sid);
                sfile = get_env(&r.sfile);
                ver = get_env(&r.ver);
                break 'outer;
            }
        }
    }
    if !hit && rows.iter().any(|r| check_envs(&r.envs) == 0) {
        evidence = "env-only";
        consistent = false;
    }
    let s = |x: &str| Value::Str(x.to_string());
    Value::Obj(vec![
        ("owner".into(), s(&owner)),
        (
            "agent".into(),
            Value::Obj(vec![
                ("kind".into(), s(&kind)),
                ("match".into(), s(&mtch)),
                ("depth".into(), Value::Num(depth.to_string())),
                ("evidence".into(), s(evidence)),
                ("consistent".into(), Value::Bool(consistent)),
                ("session_id".into(), s(&sid)),
                ("session_file".into(), s(&sfile)),
                ("version".into(), s(&ver)),
            ]),
        ),
        (
            "host".into(),
            Value::Obj(vec![
                ("kind".into(), s(&kind)),
                ("matched".into(), s(&mtch)),
                ("evidence".into(), s(evidence)),
                ("consistent".into(), Value::Bool(consistent)),
                ("conversation".into(), s(&sid)),
                ("app_version".into(), s(&ver)),
            ]),
        ),
        (
            "ancestry".into(),
            Value::Arr(anc.iter().map(|x| s(x)).collect()),
        ),
        ("ancestry_source".into(), s(src)),
    ])
}
