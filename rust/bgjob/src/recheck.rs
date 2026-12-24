//! bgjob recheck [--timeout 秒] [前缀]：已结束、verdict=pass 的任务把验收原样再跑一遍。
//! 每个任务先拿 `.recheck.lock`（flock LOCK_EX|LOCK_NB，拿不到记 busy），拿到后复核派发代号（目录 inode + meta.json 的 start），
//! 对不上就是选中后被同名重派了，不写结果。

use agentrt::proc::Command;

use crate::check::{Judged, changed_pins, judge};
use crate::json;
use crate::status::Ctx;
use crate::util::{
    bash_bin, cat, head_chars, inode, is_dir, is_file, list_dirs, piworker_tails, read,
    starts_space, ts, word1, write, write_atomic,
};
use std::process::Stdio;
use std::time::{Duration, Instant};

/// 判定结果（proto/vocab 的 recheck 词）
#[derive(Clone, Copy, PartialEq, Eq)]
enum W {
    Ok,
    Fail,
    Unknown,
    Busy,
    Gone,
}

impl W {
    fn word(self) -> &'static str {
        match self {
            W::Ok => "ok",
            W::Fail => "fail",
            W::Unknown => "unknown",
            W::Busy => "busy",
            W::Gone => "gone",
        }
    }
}

fn gen_of(cx: &Ctx, n: &str) -> String {
    let d = cx.dir(n);
    let ino = inode(&d).map(|i| i.to_string()).unwrap_or_default();
    let start = read(&format!("{d}/meta.json"))
        .and_then(|s| json::parse(&s))
        .and_then(|v| v.get("start").and_then(|x| x.as_str()).map(String::from))
        .unwrap_or_default();
    format!("{ino}/{start}")
}

/// `timeout -k 5 <秒> …`：子进程自成一组，超时向整组发 TERM，5s 后 KILL；超时 → 124（动用了 KILL → 137）。
fn run_timeout(mut c: Command, secs: u64, log: &str) -> i32 {
    let Ok(f) = std::fs::File::create(log) else {
        return 1;
    };
    let Ok(f2) = f.try_clone() else { return 1 };
    c.stdin(Stdio::null())
        .stdout(Stdio::from(f))
        .stderr(Stdio::from(f2))
        .process_group(0);
    let Ok(mut ch) = c.spawn() else { return 127 };
    let pg = ch.id() as i32;
    let t0 = Instant::now();
    let poll = |ch: &mut std::process::Child| ch.try_wait().ok().flatten();
    loop {
        if let Some(s) = poll(&mut ch) {
            return crate::util::code_of(s);
        }
        if t0.elapsed() >= Duration::from_secs(secs) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    // SAFETY: 向子进程组发信号。
    unsafe {
        libc::killpg(pg, libc::SIGTERM);
    }
    let t1 = Instant::now();
    while t1.elapsed() < Duration::from_secs(5) {
        if poll(&mut ch).is_some() {
            return 124;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    unsafe {
        libc::killpg(pg, libc::SIGKILL);
    }
    let _ = ch.wait();
    137
}

fn base_cmd(bash: &str, cwd: &str) -> Command {
    let mut c = Command::new(bash);
    c.current_dir(cwd)
        .env("PWD", cwd)
        .env_remove("BGJOB_VERDICT_FILE")
        .env_remove("BGJOB_LINKS_FILE")
        .env_remove("BGJOB_ATTEMPT")
        .env_remove("BGJOB_RERUN");
    c
}

fn recheck1(cx: &Ctx, n: &str, g0: &str, rto: u64, bash: &str) -> (W, String) {
    let d = cx.dir(n);
    let p = |f: &str| format!("{d}/{f}");
    let _lock = match crate::util::flock_nb(&p(".recheck.lock")) {
        Ok(f) => f,
        Err(crate::util::LockErr::Open) => {
            return (
                W::Gone,
                "选中之后任务目录已被删掉或重建（同名重派 / gc），没有重验".into(),
            );
        }
        Err(crate::util::LockErr::Busy) => {
            return (
                W::Busy,
                "另一个 bgjob recheck 正在重验这个任务（或正在同名重派）".into(),
            );
        }
    };
    if gen_of(cx, n) != g0 || !is_file(&p("rc")) || word1(&p("verdict")) != "pass" {
        return (
            W::Gone,
            "选中之后任务被同名重派（不再是选中的那一代，或还没有 rc / 不是 pass），没有重验、不写结果".into(),
        );
    }
    let fps = if is_file(&p("fp.sh")) {
        p("fp.sh")
    } else {
        cx.fp_script()
    };
    let cwd = read(&p("meta.json"))
        .and_then(|s| json::parse(&s))
        .and_then(|v| v.get("cwd").and_then(|x| x.as_str()).map(String::from))
        .unwrap_or_default();
    let log = p("recheck.log");
    let mut w: Option<W> = None;
    let mut note = String::new();
    let mut rc = 0;
    if cwd.is_empty() || !is_dir(&cwd) {
        w = Some(W::Fail);
        note = format!(
            "派发时的工作目录不在了（{}）",
            if cwd.is_empty() {
                "meta.json 里没有 cwd"
            } else {
                &cwd
            }
        );
        write(&log, b"");
    } else if is_file(&p("check.sh")) {
        let bad = changed_pins(&d, &fps);
        if !bad.is_empty() {
            w = Some(W::Fail);
            note = format!(
                "check-changed：验收文件在派发后被改：{}",
                bad.trim_end_matches(' ')
            );
            write(
                &log,
                format!("--- bgjob recheck: 未运行——{note}\n").as_bytes(),
            );
        } else {
            let mut c = base_cmd(bash, &cwd);
            c.env_remove("PI_WORKER_VERIFY_ONLY").arg(p("check.sh"));
            rc = run_timeout(c, rto, &log);
        }
    } else if is_file(&p("verify-env")) {
        let ve = read(&p("verify-env"))
            .unwrap_or_default()
            .split('\n')
            .next()
            .unwrap_or("")
            .to_string();
        let valid = ve.split_once('=').is_some_and(|(k, _)| {
            let mut it = k.chars();
            it.next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && it.all(|c| c.is_ascii_alphanumeric() || c == '_')
        });
        if valid {
            let (k, v) = ve.split_once('=').unwrap_or((&ve, ""));
            let mut c = base_cmd(bash, &cwd);
            c.env(k, v).args(["-eo", "pipefail"]).arg(p("cmd.sh"));
            rc = run_timeout(c, rto, &log);
            if rc == 75 {
                w = Some(W::Busy);
                note = "run_dir 正被另一个 pi-worker 占用（exit 75），稍后再 recheck".into();
            }
        } else {
            w = Some(W::Unknown);
            note = format!(
                "verify-env 格式不对（应为 NAME=VALUE）：{}",
                head_chars(&ve, 80)
            );
            write(&log, b"");
        }
    } else if is_file(&p("selfverdict"))
        && piworker_tails(&cat(&p("cmd.sh")))
            .iter()
            .any(|t| starts_space(t))
    {
        // 旧分支：2026-11-30 前派发、没有 verify-env 的 pi-worker 带验收任务目录（2026-12-15 起可删）
        let mut c = base_cmd(bash, &cwd);
        c.env("PI_WORKER_VERIFY_ONLY", "1")
            .args(["-eo", "pipefail"])
            .arg(p("cmd.sh"));
        rc = run_timeout(c, rto, &log);
        if rc == 75 {
            w = Some(W::Busy);
            note = "run_dir 正被另一个 pi-worker 占用（exit 75），稍后再 recheck".into();
        }
    } else {
        w = Some(W::Unknown);
        note = "没有可单独重跑的验收（没给 --check，也没有 --verify-env）；要重验就带 --check 或 --verify-env 重派".into();
        write(&log, b"");
    }
    let w = match w {
        Some(w) => w,
        None => {
            let w = match judge(rc) {
                Judged::Pass => {
                    note = "验收通过".into();
                    W::Ok
                }
                Judged::Unknown => {
                    note = "验收判不了（exit 77：多半是环境 / 凭证 / 依赖问题）".into();
                    W::Unknown
                }
                Judged::Fail(124 | 137) => {
                    note = format!("验收超时（{rto}s）");
                    W::Fail
                }
                Judged::Fail(x) => {
                    note = format!("验收 exit={x}");
                    W::Fail
                }
            };
            let lg = read(&log).unwrap_or_default();
            let last = lg
                .split('\n')
                .rfind(|l| !l.trim().is_empty())
                .unwrap_or("")
                .replace('\t', " ");
            let last = if last.chars().count() > 160 {
                format!("{}…", head_chars(&last, 160))
            } else {
                last
            };
            if w != W::Ok && !last.is_empty() {
                note.push('：');
                note.push_str(&last);
            }
            w
        }
    };
    if w == W::Ok && is_file(&p("watch")) {
        let mut body = String::new();
        for pp in read(&p("watch")).unwrap_or_default().split_terminator('\n') {
            if !pp.is_empty() {
                body.push_str(&format!("{}\t{pp}\n", crate::fp::run(&fps, &[pp])));
            }
        }
        write_atomic(&p("watch.fp"), body.as_bytes());
    }
    let note = note.replace(['\n', '\t'], " ");
    write_atomic(
        &p("recheck"),
        format!("{} {} {note}\n", ts(), w.word()).as_bytes(),
    );
    (w, note)
}

pub fn main(cx: &Ctx, args: &[String]) -> i32 {
    let mut rto: u64 = 600;
    let mut a = args;
    while let Some(x) = a.first() {
        match x.as_str() {
            "--timeout" => {
                let v = a.get(1).map(String::as_str).unwrap_or("");
                let ok = !v.is_empty()
                    && v.bytes().all(|c| c.is_ascii_digit())
                    && v.parse::<u64>().is_ok_and(|n| n >= 1);
                if !ok {
                    eprintln!("bgjob recheck: --timeout 要正整数秒");
                    return 2;
                }
                rto = v.parse().unwrap_or(600);
                a = &a[2..];
            }
            s if s.starts_with('-') => return crate::subcmd::Sub::Recheck.misuse(),
            _ => break,
        }
    }
    if a.len() > 1 {
        return crate::subcmd::Sub::Recheck.misuse();
    }
    let pre = a.first().map(String::as_str).unwrap_or("");
    let bash = bash_bin();
    let (mut n, mut nbad, mut ngone) = (0, 0, 0);
    for t in list_dirs(&cx.root) {
        if !t.starts_with(pre) {
            continue;
        }
        let d = cx.dir(&t);
        if !is_file(&format!("{d}/rc")) || word1(&format!("{d}/verdict")) != "pass" {
            continue;
        }
        let g = gen_of(cx, &t);
        let (w, note) = recheck1(cx, &t, &g, rto, &bash);
        println!("{:<7}  {t}  （{note}）", w.word());
        match w {
            W::Gone => ngone += 1,
            W::Ok => n += 1,
            W::Fail | W::Unknown | W::Busy => {
                n += 1;
                nbad += 1;
            }
        }
    }
    if n == 0 {
        let p = if pre.is_empty() {
            String::new()
        } else {
            format!("前缀 {pre} 下")
        };
        let g = if ngone == 0 {
            String::new()
        } else {
            format!("（{ngone} 个选中后被同名重派，等新任务结束再 recheck）")
        };
        let msg = format!("bgjob recheck: {p}没有已结束且 verdict=pass 的任务，没有要重验的{g}");
        if !pre.is_empty() {
            eprintln!(
                "{msg}——给了前缀却没重验任何任务，不算通过（检查前缀是否打错，bgjob ls 看任务名与 verdict）"
            );
            return 1;
        }
        println!("{msg}");
        return 0;
    }
    if nbad == 0 {
        println!("bgjob recheck: {n} 个任务的验收现在都还通过");
        return 0;
    }
    println!(
        "bgjob recheck: {n} 个里 {nbad} 个没通过重验（输出见 <任务目录>/recheck.log）——bgjob ls / stale 会标出，修好后再 recheck"
    );
    1
}
