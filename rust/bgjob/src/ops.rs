//! stop 与 gc。

use crate::json::{self, Value};
use crate::ledger::links_values;
use crate::status::{Ctx, Status, valid_name};
use crate::util::{
    cat, cut_sp, is_dir, is_file, ledger_append, now, read, rm, sleep_s, tm, tm_spawn, ts, write,
};

pub const ON_EXIT: &str = "--on-exit";
/// `stop --on-exit` 从头到尾的时限。job-notify 给一次调用 8 秒，留 1 秒给壳和进程启动。
const ON_EXIT_BUDGET: std::time::Duration = std::time::Duration::from_secs(7);

/// bgjob stop <名>：先写标记、再 kill-session，执行体收 HUP 自己收尾。
pub fn cmd_stop(cx: &Ctx, n: &str) -> i32 {
    let d = cx.dir(n);
    if !valid_name(n) || !is_dir(&d) {
        eprintln!("bgjob stop: 没有任务 {n}（{}）", cx.root);
        return 1;
    }
    let rc = format!("{d}/rc");
    if is_file(&rc) {
        println!("bgjob {n} 已结束：rc={}，无需停止", cat(&rc));
        return 0;
    }
    if !cx.alive(n) && !cx.finishing(n) {
        eprintln!("bgjob {n} 不在运行且没有 rc（结果未知；bgjob gc 会标 lost）");
        return 1;
    }
    let owner = cat(&format!("{d}/owner"));
    let sid = std::env::var("PI_SESSION_ID").unwrap_or_default();
    // 只有发起会话（或不在 pi 里的人）停才写 stopped
    if sid.is_empty() || owner == sid {
        let by = if sid.is_empty() { "human" } else { &sid };
        write(
            &format!("{d}/stopped"),
            format!("{} bgjob stop by {by}\n", ts()).as_bytes(),
        );
    }
    tm(&d, &["kill-session", "-t", &format!("=job-{n}")]);
    for _ in 0..50 {
        if is_file(&rc) {
            break;
        }
        sleep_s(0.2);
    }
    if !is_file(&rc) {
        cx.await_rc(n);
    }
    let state = read(&format!("{d}/state")).unwrap_or_default();
    if is_file(&rc) && cut_sp(&state, 2, false) == "done" {
        let vp = format!("{d}/verdict");
        let v = if is_file(&vp) {
            format!(" verdict={}", cat(&vp))
        } else {
            String::new()
        };
        println!(
            "bgjob {n} 在停止信号生效前已自行结束：rc={}{v}（结果有效；完成通知照常发出）",
            cat(&rc)
        );
    } else if is_file(&rc) {
        println!(
            "bgjob {n} 已停止：rc={}（{}）",
            cat(&rc),
            cut_sp(&state, 2, true)
        );
    } else {
        eprintln!("bgjob {n} 已发停止信号，10s 内未写 rc（进程树可能未退净，查 {d}/state）");
        return 1;
    }
    0
}

/// bgjob stop --on-exit <会话 id>：pi -p 要退出了，它名下没结束的任务没人再读结果。
/// 逐个先写 killed 再发 kill-session（顺序同 cmd_stop）；各任务的 tmux 同时跑，一个挂住不耽误别的。
/// 不等 rc：执行体收到 HUP 后自己收尾，这里等它只会拖住 pi 退出。
pub fn cmd_stop_on_exit(cx: &Ctx, id: &str) -> i32 {
    let t0 = std::time::Instant::now();
    let mut kids = Vec::new();
    let mut failed = 0;
    for n in crate::util::list_dirs(&cx.root) {
        let d = cx.dir(&n);
        // lost = gc 已对账过的，早没进程了
        if !valid_name(&n)
            || cat(&format!("{d}/owner")) != id
            || is_file(&format!("{d}/rc"))
            || is_file(&format!("{d}/lost"))
        {
            continue;
        }
        // 写不进标记也照样停：留着没人收更糟，只是会被记成外部信号终止
        let mark = format!("{d}/killed");
        if !is_file(&mark) && !write(&mark, format!("pi -p 退出时终止 {}\n", ts()).as_bytes())
        {
            eprintln!("bgjob stop --on-exit: 写不了 {mark}");
            failed += 1;
        }
        match tm_spawn(&d, &["kill-session", "-t", &format!("=job-{n}")]) {
            Some(c) => kids.push((n, c)),
            None => {
                eprintln!("bgjob stop --on-exit: 起不来 tmux，{n} 没停");
                failed += 1;
            }
        }
    }
    while !kids.is_empty() {
        // 退出码不看：会话已经没了也算停了
        kids.retain_mut(|(_, c)| matches!(c.try_wait(), Ok(None)));
        if t0.elapsed() >= ON_EXIT_BUDGET {
            break;
        }
        if !kids.is_empty() {
            sleep_s(0.01);
        }
    }
    for (n, c) in &mut kids {
        eprintln!(
            "bgjob stop --on-exit: {n} 的 tmux {}s 没回应，放弃；可能还在跑",
            ON_EXIT_BUDGET.as_secs()
        );
        let _ = c.kill();
        let _ = c.wait();
        failed += 1;
    }
    i32::from(failed > 0)
}

/// bgjob gc [--days N] [--dry-run]
pub fn cmd_gc(cx: &Ctx, args: &[String]) -> i32 {
    let mut days = "14".to_string();
    let mut dry = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--days" => {
                days = args.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--dry-run" => {
                dry = true;
                i += 1;
            }
            _ => return crate::subcmd::Sub::Gc.misuse(),
        }
    }
    if days.is_empty() || !days.bytes().all(|c| c.is_ascii_digit()) {
        eprintln!("bgjob gc: --days 要整数");
        return 2;
    }
    let days_s = days.clone();
    let days: i64 = days.parse().unwrap_or(i64::MAX);
    if !is_dir(&cx.root) {
        return 0;
    }
    let t = now();
    let (mut nl, mut nd, mut ne, mut keep) = (0, 0, 0, 0);
    for n in crate::util::list_dirs(&cx.root) {
        let d = cx.dir(&n);
        let mut s = cx.status(&n);
        match s {
            Status::Running | Status::Starting | Status::Finishing => {
                keep += 1;
                continue;
            }
            Status::Done | Status::Stopped | Status::Killed | Status::Lost | Status::LostQ => {}
        }
        if s == Status::LostQ {
            nl += 1;
            println!("lost   {n}");
            if !dry {
                write(&format!("{d}/lost"), format!("{}\n", ts()).as_bytes());
                // 空文件 = 不必再通知，但没有哪个会话收到过；送达过的写着时刻，不能覆盖
                if !is_file(&format!("{d}/notified")) {
                    write(&format!("{d}/notified"), b"");
                }
                let meta = format!("{d}/meta.json");
                let base = if is_file(&meta) {
                    read(&meta).and_then(|s| json::parse(&s))
                } else {
                    Some(Value::Obj(vec![
                        ("name".into(), Value::Str(n.clone())),
                        ("dir".into(), Value::Str(d.clone())),
                    ]))
                };
                // meta.json 解析不了：bash 版 jaq 失败、不写账本（且 set -e 下中止 gc）；这里只跳过这一行
                if let Some(mut v) = base.filter(|v| v.is_obj()) {
                    v.set("end", Value::Str(ts()));
                    v.set("rc", Value::Null);
                    v.set("verdict", Value::Null);
                    v.set("state", Value::Str("lost".into()));
                    v.set("ended_by", Value::Str("unknown".into()));
                    v.set("gc", Value::Bool(true));
                    let lks = links_values(&d);
                    if !lks.is_empty() {
                        v.set("links", Value::Arr(lks));
                    }
                    let mut line = json::dump_jaq(&v);
                    line.push('\n');
                    ledger_append(&format!("{}/ledger.jsonl", cx.root), line.as_bytes());
                }
            }
            s = Status::Lost;
        }
        let envf = format!("{d}/env");
        if is_file(&envf) {
            ne += 1;
            if !dry {
                rm(&envf);
            }
        }
        let age = (t - cx.mtime(&n)) / 86400;
        if age >= days {
            nd += 1;
            println!("delete {n}（{}，{age} 天）", s.word());
            if !dry {
                let _ = std::fs::remove_dir_all(&d);
            }
        } else {
            keep += 1;
        }
    }
    let dr = if dry { "（dry-run）" } else { "" };
    println!(
        "bgjob gc{dr}: 标 lost {nl} 个，删除目录 {nd} 个，删残留 env {ne} 份，保留 {keep} 个（在跑或未满 {days_s} 天）；lost 已补记到 {}/ledger.jsonl（账本只追加，不删）",
        cx.root
    );
    0
}
