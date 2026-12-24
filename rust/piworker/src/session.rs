//! 一次会话（③）与续问（④）：调 pi、过滤事件流落盘、pi-ok 把关、--report、单写者锁、bgjob 重跑。

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use agentrt::proc::Command;

use crate::core::{
    Ctx, Rc, abspath, bail, bail_rc, cd_pwd, err, file_abs, flat, head_chars, is_dir, is_file,
    lexists, logical_cwd, meta_field, now_ts, out, read_text, sha1_16, write_atomic,
};
use crate::json;
use crate::model::resolve;
use crate::runner::{Limits, Spec};

/// 只留这些事件（供 pi-ok 判定与排障）
const KEEP: [&str; 12] = [
    "message_end",
    "agent_settled",
    "agent_end",
    "session",
    "tool_execution_start",
    "tool_execution_update",
    "tool_execution_end",
    "auto_retry_start",
    "auto_retry_end",
    "compaction_start",
    "compaction_end",
    "extension_error",
];

pub const RERUN_MSG: &str = "上一轮被中断了（宿主崩溃或任务被杀），不是出错。先看当前工作区的实际状态（哪些已经改了、哪些还没做），再按原来的说明接着做完，最后照常自查验收。";

/// 持有的锁文件（进程退出即释放；Rust 打开的 fd 带 O_CLOEXEC，不被子进程继承）
static HELD: Mutex<Vec<File>> = Mutex::new(Vec::new());

/// 在 <dir>/<name> 上拿非阻塞排他 flock；拿到就一直持有到进程退出。
pub fn try_lock(path: &str) -> bool {
    let Ok(f) = agentrt::file::flock_nb(path) else {
        return false;
    };
    HELD.lock().unwrap_or_else(|e| e.into_inner()).push(f);
    true
}

/// 单写者锁：run_dir/.lock 上的 flock，拿不到 → exit 75。
pub fn lock_run(run: &str, who: &str) {
    if !try_lock(&format!("{run}/.lock")) {
        err(&format!(
            "{who}: {run} 正被另一个 pi-worker 使用（新跑或续问还没结束），稍后再试 → exit 75"
        ));
        bail_rc(Rc::Busy);
    }
}

/// GNU timeout 的时长：数字加可选 s/m/h/d；0 = 不限时（返回 Ok(None)）。不合法返回 Err。
pub fn parse_duration(s: &str) -> Result<Option<f64>, ()> {
    let t = s.trim();
    let (num, mul) = match t.chars().last() {
        Some('s') => (&t[..t.len() - 1], 1.0),
        Some('m') => (&t[..t.len() - 1], 60.0),
        Some('h') => (&t[..t.len() - 1], 3600.0),
        Some('d') => (&t[..t.len() - 1], 86400.0),
        Some(_) | None => (t, 1.0),
    };
    // [0-9]*\.?[0-9]+
    let ok = {
        let (a, b) = match num.split_once('.') {
            Some((a, b)) => (a, Some(b)),
            None => (num, None),
        };
        match b {
            None => !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit()),
            Some(b) => {
                a.bytes().all(|c| c.is_ascii_digit())
                    && !b.is_empty()
                    && b.bytes().all(|c| c.is_ascii_digit())
            }
        }
    };
    if !ok {
        return Err(());
    }
    let v: f64 = num.parse::<f64>().map_err(|_| ())? * mul;
    Ok(if v == 0.0 { None } else { Some(v) })
}

fn observe_compaction(line: &[u8], starts: &mut u64, ends: &mut u64) {
    let Some(line) = std::str::from_utf8(line).ok() else {
        return;
    };
    let Some(event) = json::parse(line) else {
        return;
    };
    match event.get("type").and_then(json::Value::as_str) {
        Some("compaction_start") => *starts = starts.saturating_add(1),
        Some("compaction_end") => *ends = ends.saturating_add(1),
        Some(_) | None => {}
    }
}

fn keep_line(line: &[u8]) -> bool {
    let s = String::from_utf8_lossy(line);
    s.split("\"type\"").skip(1).any(|tail| {
        tail.trim_start()
            .strip_prefix(':')
            .and_then(|v| v.trim_start().strip_prefix('"'))
            .and_then(|v| v.split_once('"'))
            .is_some_and(|(kind, _)| KEEP.contains(&kind))
    })
}

// 不能从损坏或不可读的事件流证明没有工具执行。
fn no_tools(path: &str) -> bool {
    let Ok(f) = File::open(path) else {
        return false;
    };
    BufReader::new(f).lines().all(|line| {
        let Ok(line) = line else {
            return false;
        };
        let mut parser = json::Parser::new(&line);
        let Some(v) = parser.value() else {
            return false;
        };
        !matches!(
            v.get("type").and_then(json::Value::as_str),
            Some("tool_execution_start" | "tool_execution_update" | "tool_execution_end")
        )
    })
}

fn arm_session_signal_guard(ctx: &Ctx) {
    // bgjob 已对执行体做整棵树的信号收尾；再转发一次会打断 pi 自己的 TERM trap，且拖住重跑拿锁。
    // 这两个变量是 bgjob 的隔离接缝：有它们时不转发也不等 pi，给已落盘的部分打完码就按原信号退出（锁随之释放）；
    // 无它们的独立 session/resume 仍由本守卫负责回收 pi。
    let hosted = std::env::var_os("AGENT_JOBS_DIR").is_some_and(|v| !v.is_empty())
        && std::env::var_os("BGJOB_TMUX_L").is_some_and(|v| !v.is_empty());
    let Some(rfd) = agentrt::sig::install() else {
        return;
    };
    let runner = ctx.runner.clone();
    let self_path = ctx.self_path.clone();
    std::thread::spawn(move || {
        let n = agentrt::sig::wait(rfd);
        if n > 0 && hosted {
            crate::redact::current(&self_path);
            agentrt::sig::die(n);
        }
        if n > 0 {
            // bgjob stop 会同时给这棵树里的 pi 发 TERM；异步留一点 trap 收尾时间，
            // 避免第二个 TERM 打断最后写入。直接只杀 pi-worker 时，定时回收模型树。
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1200));
                runner.kill_all(3.0);
            });
        }
    });
}

// 持有 run 锁；两次尝试共用同一个 resume 编号和最终 gate。
fn run_pi(
    ctx: &Ctx,
    mut args: Vec<String>,
    cwd: &str,
    timeout: &str,
    out_path: &str,
    err_path: &str,
) -> i32 {
    // 函数怎么返回都打码；放在这里而不是 pi_attempt，回退前判断“有没有执行过工具”读的还是原文件
    let _redact = crate::redact::OnEnd::new(&ctx.self_path, &[out_path, err_path]);
    // pi 的 -- 只结束选项解析，@ 仍是文件语法。对 @ 开头的用户消息加一个前导空格：
    // 原文作为完整子串送达，但参数本身不再以 @ 开头，避免被宿主当成文件。
    let prompt = args.pop().unwrap_or_default();
    args.push("--".into());
    args.push(if prompt.starts_with('@') {
        format!(" {prompt}")
    } else {
        prompt
    });
    let rc = pi_attempt(ctx, &args, cwd, timeout, out_path, err_path);
    let run = crate::core::dirname(out_path);
    if agentrt::sig::pending() != 0
        || args[6] != "openai-codex/gpt-6.3-astra"
        || meta_field(&run, "model_src") != "astra-default"
        || (rc == 0 && pi_ok(out_path))
        || !no_tools(out_path)
    {
        return rc;
    }
    out(&format!(
        "pi-worker: Astra 回退 anthropic/claude-opus-5-5 (astra-fallback)：pi rc={rc}，pi-ok {}",
        pi_ok_json(out_path)
    ));
    args[6] = "anthropic/claude-opus-5-5".into();
    let path = format!("{run}/meta.tsv");
    let data = read_text(&path).unwrap_or_default();
    let updated = data.replacen(
        "\tmodel=openai-codex/gpt-6.3-astra\tmodel_src=astra-default\t",
        "\tmodel=anthropic/claude-opus-5-5\tmodel_src=astra-fallback\t",
        1,
    );
    if data == updated || write_atomic(&path, updated.as_bytes()).is_err() {
        err("pi-worker: 回退写 meta.tsv 失败");
        bail(1);
    }
    ctx.fallback_link();
    if args[3] == "--session-dir" {
        for f in sessions_of(&run) {
            if let Err(e) = fs::rename(&f, format!("{f}.astra-failed")) {
                err(&e.to_string());
                bail(1);
            }
        }
    }
    if let Err(e) = File::create(out_path) {
        err(&e.to_string());
        bail(1);
    }
    pi_attempt(ctx, &args, cwd, timeout, out_path, err_path)
}

/// 调 pi（经 Runner，新进程组，超时按组杀），stdout 逐行过滤追加进 out_path，返回 shell 意义的退出码。
fn pi_attempt(
    ctx: &Ctx,
    args: &[String],
    cwd: &str,
    timeout: &str,
    out_path: &str,
    err_path: &str,
) -> i32 {
    let lim = match parse_duration(timeout) {
        Ok(l) => l,
        Err(()) => {
            let _ = fs::write(
                err_path,
                format!("timeout: invalid time interval ‘{timeout}’\n"),
            );
            return 125;
        }
    };
    let mut argv: Vec<OsString> = vec![OsString::from(&ctx.pi_bin)];
    argv.extend(args.iter().map(OsString::from));
    let mut env = ctx.child_env();
    env.retain(|(k, _)| k != "PWD");
    env.push(("PWD".into(), cwd.into()));
    let mut spec = Spec::new(argv, cwd, env);
    spec.limits = Some(Limits {
        runtime_s: lim,
        kill_grace_s: 30.0,
        ..Limits::default()
    });
    spec.stderr = Some(err_path.into());
    spec.capture_stdout = true;
    let mut usage = crate::usage::Usage::default();
    let mut compaction_starts = 0;
    let mut compaction_ends = 0;
    let seq = crate::metrics::begin("worker", "");
    let (h, stdout) = ctx.runner.start("pi", spec);
    if let Some(so) = stdout
        && let Ok(mut o) = fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(out_path)
    {
        let mut r = BufReader::new(so);
        let mut line = Vec::new();
        loop {
            line.clear();
            match r.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            usage.observe(&line);
            observe_compaction(&line, &mut compaction_starts, &mut compaction_ends);
            if keep_line(&line) {
                if !line.ends_with(b"\n") {
                    line.push(b'\n');
                }
                let _ = o.write_all(&line);
                let _ = o.flush();
            }
        }
    }
    let rc = ctx.runner.wait(&h).rc();
    crate::metrics::add_compaction(
        seq,
        crate::metrics::CompactionStats {
            end_count: compaction_ends,
            unclosed_start_count: compaction_starts.saturating_sub(compaction_ends),
        },
    );
    crate::metrics::send_usage(seq, rc, usage);
    crate::metrics::end(seq, rc);
    rc
}

pub fn pi_ok(f: &str) -> bool {
    Command::new("pi-ok")
        .args(["-q", f])
        .stdin(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn pi_ok_json(f: &str) -> String {
    let Ok(o) = Command::new("pi-ok")
        .args(["--json", f])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return String::new();
    };
    let b = &o.stdout[..o.stdout.len().min(300)];
    String::from_utf8_lossy(b)
        .trim_end_matches('\n')
        .to_string()
}

/// 事件流里最后一条 assistant message_end 的文字（多段以换行连接）；读不了 / 有坏行返回 None。
pub fn last_reply(f: &str) -> Option<String> {
    let raw = read_text(f)?;
    let mut p = json::Parser::new(&raw);
    let mut last: Option<json::Value> = None;
    while p.skip_ws() {
        let v = p.value()?;
        if v.get("type").and_then(json::Value::as_str) == Some("message_end")
            && let Some(m) = v.get("message")
            && m.get("role").and_then(json::Value::as_str) == Some("assistant")
            && matches!(m, json::Value::Obj(_))
        {
            last = Some(m.clone());
        }
    }
    let Some(last) = last else {
        return Some(String::new());
    };
    let mut texts: Vec<String> = Vec::new();
    if let Some(json::Value::Arr(cs)) = last.get("content") {
        for c in cs {
            if c.get("type").and_then(json::Value::as_str) == Some("text")
                && let Some(t) = c.get("text").and_then(json::Value::as_str)
            {
                texts.push(t.to_string());
            }
        }
    }
    Some(texts.join("\n"))
}

/// --report：会话正常结束后把最后一条回复写进文件（没有文字就不建）。
fn put_report(ctx: &Ctx, f: &str, who: &str) {
    if ctx.report.is_empty() {
        return;
    }
    let rep = &ctx.report;
    let d = crate::core::dirname(rep);
    let _ = fs::create_dir_all(if d.is_empty() { "." } else { &d });
    match last_reply(f) {
        Some(text) if !text.trim().is_empty() => {
            let data = format!("{text}\n");
            let _ = write_atomic(rep, data.as_bytes());
            out(&format!(
                "{who}: 报告已写到 {rep}（最后一条回复，{} 字节）",
                data.len()
            ));
        }
        Some(_) | None => {
            let _ = fs::remove_file(format!("{rep}.tmp"));
            err(&format!("{who}: 最后一条回复里没有文字，没有写 {rep}"));
        }
    }
}

/// pi rc=0 但事件流没过 pi-ok → exit 70；否则原样返回 pi 的退出码。
fn okgate(ctx: &Ctx, rc: i32, f: &str, who: &str) -> ! {
    if !ctx.vfile.is_empty() {
        let _ = fs::remove_file(&ctx.vfile);
        let _ = fs::remove_file(format!("{}.src", ctx.vfile));
    }
    if rc == 0 && std::env::var_os("PI_WORKER_NO_GATE").is_none_or(|v| v.is_empty()) && !pi_ok(f) {
        out(&format!(
            "{who}: pi rc=0 但事件流未通过 pi-ok：{} → 以 70 退出",
            pi_ok_json(f)
        ));
        bail_rc(Rc::NotOk);
    }
    out(&format!(
        "{who}: pi rc={rc}{}（{f}）",
        if rc == 0 { "，pi-ok 通过" } else { "" }
    ));
    if rc == 0 {
        put_report(ctx, f, who);
    }
    bail(rc)
}

pub fn sessions_of(run: &str) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(format!("{run}/session"))
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.ends_with(".jsonl") && !n.starts_with('.'))
                .map(|n| format!("{run}/session/{n}"))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// bash 的 cd（set -e 下失败即 exit 1）。
fn cd_or_die(d: &str) -> String {
    if !is_dir(d) {
        err(&format!(
            "pi-worker: line 0: cd: {d}: No such file or directory"
        ));
        bail_rc(Rc::ShellErr);
    }
    d.to_string()
}

/// 续问 run 的唯一会话（调用方已持有锁），经 okgate 退出。
fn do_resume(ctx: &Ctx, run: &str, msg: &str, timeout: &str) -> ! {
    let ss = sessions_of(run);
    if ss.len() != 1 {
        err(&format!(
            "pi-worker resume: {run}/session/ 下应恰有 1 个会话文件，实际 {} 个",
            ss.len()
        ));
        bail_rc(Rc::Usage);
    }
    let d = meta_field(run, "dir");
    let model = meta_field(run, "model");
    let thinking = meta_field(run, "thinking");
    let tools = meta_field(run, "tools");
    if model.is_empty() {
        err("pi-worker resume: meta.tsv 里没有 model");
        bail_rc(Rc::Usage);
    }
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--mode".into(),
        "json".into(),
        "--session".into(),
        ss[0].clone(),
        "--model".into(),
        model,
    ];
    args.extend(ctx.note_args());
    if !thinking.is_empty() && thinking != "default" {
        args.extend(["--thinking".into(), thinking]);
    }
    if !tools.is_empty() && tools != "default" {
        args.extend(["--tools".into(), tools]);
    }
    let mut n = 1;
    while lexists(&format!("{run}/resume-{n}.jsonl")) {
        n += 1;
    }
    let outp = format!("{run}/resume-{n}.jsonl");
    let _ = File::create(&outp);
    let last = format!("{run}/resume-last.jsonl");
    let _ = fs::remove_file(&last); // 先指向本次：中途被杀时 pi-ok 判失败而不是误读上一次
    let _ = std::os::unix::fs::symlink(format!("resume-{n}.jsonl"), &last);
    let _ = crate::core::append_file(
        &format!("{run}/meta.tsv"),
        format!(
            "{}\tresume={n}\tmsgsha={}\tmsg={}\n",
            now_ts(),
            sha1_16(msg),
            flat(&head_chars(msg, 200))
        )
        .as_bytes(),
    );
    let cwd = cd_or_die(if d.is_empty() { run } else { &d });
    args.push(msg.to_string());
    let rc = run_pi(
        ctx,
        args,
        &cwd,
        timeout,
        &outp,
        &format!("{run}/resume-{n}.err.log"),
    );
    okgate(ctx, rc, &outp, "pi-worker resume")
}

fn last_msgsha(run: &str) -> String {
    let Some(text) = read_text(&format!("{run}/meta.tsv")) else {
        return String::new();
    };
    let Some(last) = text.lines().last() else {
        return String::new();
    };
    for tok in last.split('\t') {
        if let Some(v) = tok.strip_prefix("msgsha=") {
            return v.to_string();
        }
    }
    String::new()
}

pub fn resume_main(ctx: &mut Ctx, argv: &[String], usage: &str) -> ! {
    arm_session_signal_guard(ctx);
    let mut timeout = "7200".to_string();
    let mut i = 0;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--timeout" {
            if i + 1 >= argv.len() {
                err("pi-worker: $2: unbound variable");
                bail_rc(Rc::ShellErr);
            }
            timeout = argv[i + 1].clone();
            i += 2;
        } else if a == "--report" {
            if i + 1 >= argv.len() || argv[i + 1].is_empty() {
                err("pi-worker: 2: parameter null or not set");
                bail_rc(Rc::ShellErr);
            }
            ctx.report = abspath(&argv[i + 1]);
            i += 2;
        } else if a == "-h" || a == "--help" {
            out(usage);
            bail(0);
        } else {
            break;
        }
    }
    let rest = &argv[i..];
    if rest.len() != 2 {
        err("用法：pi-worker resume [--timeout 秒] [--report 文件] <run_dir> \"追问\"");
        bail_rc(Rc::Usage);
    }
    let run = cd_pwd(&cd_or_die(&rest[0]));
    let msg = &rest[1];
    ctx.need_note();
    if !is_file(&format!("{run}/meta.tsv")) {
        err(&format!(
            "pi-worker resume: 缺 {run}/meta.tsv（不是 pi-worker 的 run_dir？）"
        ));
        bail_rc(Rc::Usage);
    }
    lock_run(&run, "pi-worker resume");
    crate::metrics::attach(&run);
    ctx.emit_link(
        "resume",
        &run,
        &meta_field(&run, "dir"),
        "",
        &meta_field(&run, "model"),
        &meta_field(&run, "thinking"),
        &meta_field(&run, "model_src"),
        &meta_field(&run, "thinking_src"),
    );
    let last = format!("{run}/resume-last.jsonl");
    if std::env::var_os("BGJOB_RERUN").is_some_and(|v| !v.is_empty())
        && crate::core::exists(&last)
        && pi_ok(&last)
        && last_msgsha(&run) == sha1_16(msg)
    {
        out(&format!(
            "pi-worker resume: bgjob 重跑——上一次就是这条续问且已跑完（{last} 通过 pi-ok），不再调模型"
        ));
        put_report(ctx, &last, "pi-worker resume");
        bail(0);
    }
    do_resume(ctx, &run, msg, &timeout)
}

pub struct SessionOpts<'a> {
    pub d: &'a str,
    pub model: &'a str,
    pub thinking: &'a str,
    pub tools: &'a str,
    pub timeout: &'a str,
}

/// 一次会话（不带验收）：rest = <run_dir> <提示.md>... [-- "附加指令"]。
pub fn session_main(ctx: &Ctx, rest: &[String], o: SessionOpts, usage: &str) -> ! {
    arm_session_signal_guard(ctx);
    if rest.len() < 2 {
        err(usage);
        bail_rc(Rc::Usage);
    }
    let d = if o.d.is_empty() {
        logical_cwd()
    } else {
        o.d.to_string()
    };
    let timeout = if o.timeout.is_empty() {
        "7200"
    } else {
        o.timeout
    };
    let mut files: Vec<String> = Vec::new();
    let mut msg = "按上面的说明完成任务。".to_string();
    let mut k = 1;
    while k < rest.len() {
        let a = &rest[k];
        if a == "--" {
            let extra = rest[k + 1..].join(" ");
            if !extra.is_empty() {
                msg = extra;
            }
            break;
        }
        if !is_file(a) {
            err(&format!("pi-worker: 提示文件不存在：{a}"));
            bail_rc(Rc::Usage);
        }
        files.push(format!("@{}", file_abs(a)));
        k += 1;
    }
    if files.is_empty() {
        err("pi-worker: 至少给一个提示文件");
        bail_rc(Rc::Usage);
    }
    ctx.need_note();
    let mut cfg = resolve(true, o.model, o.thinking).unwrap_or_else(|e| {
        err(&format!("pi-worker: {e}"));
        bail_rc(Rc::Usage)
    });
    let _ = fs::create_dir_all(format!("{}/session", rest[0]));
    let run = cd_pwd(&rest[0]);
    let d = cd_pwd(&cd_or_die(&d));
    lock_run(&run, "pi-worker");
    crate::metrics::attach(&run);
    if cfg.model_src == "astra-default" && meta_field(&run, "model_src") == "astra-fallback" {
        cfg.model = meta_field(&run, "model");
        cfg.model_src = "astra-fallback".into();
    }
    let old = sessions_of(&run);
    let files_s = files.join(" ");
    if !old.is_empty() {
        if std::env::var_os("BGJOB_RERUN").is_none_or(|v| v.is_empty()) {
            err(&format!(
                "pi-worker: {run} 已有会话（{} 个会话文件）——接着做用 pi-worker resume {run} \"…\"，从头做换一个新 run_dir → exit 2",
                old.len()
            ));
            bail_rc(Rc::Usage);
        }
        if meta_field(&run, "files") != files_s {
            err(&format!(
                "pi-worker: bgjob 重跑，但提示文件与上次不同（上次 {}）——不是同一个任务，换一个新 run_dir → exit 2",
                meta_field(&run, "files")
            ));
            bail_rc(Rc::Usage);
        }
        ctx.emit_link(
            "session",
            &run,
            &meta_field(&run, "dir"),
            "",
            &meta_field(&run, "model"),
            &meta_field(&run, "thinking"),
            &meta_field(&run, "model_src"),
            &meta_field(&run, "thinking_src"),
        );
        let mut last = format!("{run}/run.jsonl");
        if crate::core::exists(&format!("{run}/resume-last.jsonl")) {
            last = format!("{run}/resume-last.jsonl");
        }
        if pi_ok(&last) {
            out(&format!(
                "pi-worker: bgjob 重跑——上一次已跑完（{last} 通过 pi-ok），不再调模型，交给验收"
            ));
            put_report(ctx, &last, "pi-worker");
            bail(0);
        }
        out(&format!(
            "pi-worker: bgjob 重跑——上一次没跑完（{last} 未通过 pi-ok），续问原会话接着做"
        ));
        do_resume(ctx, &run, RERUN_MSG, timeout);
    }
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--mode".into(),
        "json".into(),
        "--session-dir".into(),
        format!("{run}/session"),
        "--model".into(),
        cfg.model.clone(),
    ];
    args.extend(ctx.note_args());
    if !cfg.thinking.is_empty() {
        args.extend(["--thinking".into(), cfg.thinking.clone()]);
    }
    if !o.tools.is_empty() {
        args.extend(["--tools".into(), o.tools.to_string()]);
    }
    let th = if cfg.thinking.is_empty() {
        "default".to_string()
    } else {
        cfg.thinking.clone()
    };
    let tools_s = if o.tools.is_empty() {
        "default"
    } else {
        o.tools
    };
    let note = if ctx.note { 1 } else { 0 };
    let _ = fs::write(
        format!("{run}/meta.tsv"),
        format!(
            "{}\tdir={d}\tmodel={}\tmodel_src={}\tthinking={th}\tthinking_src={}\ttools={tools_s}\tnote={note}\tfiles={files_s}\n",
            now_ts(),
            cfg.model,
            cfg.model_src,
            cfg.thinking_src
        ),
    );
    ctx.emit_link(
        "session",
        &run,
        &d,
        "",
        &cfg.model,
        &th,
        &cfg.model_src,
        &cfg.thinking_src,
    );
    out(&format!(
        "pi-worker: model={}（{}）thinking={th}（{}）tools={tools_s} note={note}",
        cfg.model, cfg.model_src, cfg.thinking_src
    ));
    let runj = format!("{run}/run.jsonl");
    let _ = File::create(&runj);
    args.extend(files);
    args.push(msg);
    let rc = run_pi(ctx, args, &d, timeout, &runj, &format!("{run}/err.log"));
    okgate(ctx, rc, &runj, "pi-worker")
}
