//! bgjob 的 Rust 实现（入口 bin/bgjob-rs：编译缓存壳）。与 bash 版同时读写同一个 $AGENT_JOBS_DIR：
//! 文件格式、单写者划分、原子手段、锁、gc 判活、名字占用与同一任务根下的其他 bgjob 进程共用同一套约定。
//! 执行体也在这里：`bgjob-rs run <任务目录>/run.sh`（tmux 会话里跑；用户命令仍交给 bash）。
// 状态、结论等是 enum，对它们的 match 不准用 `_` 兜底。
#![deny(clippy::wildcard_enum_match_arm)]
#![deny(clippy::match_wildcard_for_single_variants)]

// 编译缓存壳设的源码哈希（见 agentrt::SRC_KEY）：让 cargo 在键变时必重编本 crate，不靠 mtime。
const _: Option<&str> = option_env!("AGENTRT_SRC_KEY");

use agentrt::{hash, json};

mod check;
mod dispatch;
mod fp;
mod fpcache;
mod ledger;
mod ops;
mod recheck;
mod result;
mod runner;
mod status;
mod subcmd;
mod util;

pub const USAGE: &str = include_str!("usage.txt");

/// 编译期写入的仓库 bin 目录（安装命令编译时设 BGJOB_RS_REPO_BIN）；壳编出的缓存二进制里为空——那时按调用路径找。
const REPO_BIN: Option<&str> = option_env!("BGJOB_RS_REPO_BIN");

/// 同 bash 版开头的 `PATH=$PATH:/opt/homebrew/bin:/usr/local/bin`（launchd/cron 的精简 PATH 下也找得到 tmux）。
pub fn path_append() {
    let p = std::env::var("PATH").unwrap_or_default();
    // SAFETY: 只在单线程的命令入口处调用。
    unsafe {
        std::env::set_var("PATH", format!("{p}:/opt/homebrew/bin:/usr/local/bin"));
    }
}

/// 资源目录：调用路径的真身目录（bash 版 `lib=$(dirname "$(realpath "$0")")`）；那里没有 bgjob-pin.ts 时用编译期写入的仓库 bin。
fn lib_dir() -> String {
    let a0 = std::env::args().next().unwrap_or_default();
    let p = if a0.contains('/') {
        a0
    } else {
        util::which(&a0).unwrap_or(a0)
    };
    let d = util::dirname(&util::realpath(&p));
    if !util::is_file(&format!("{d}/bgjob-pin.ts"))
        && let Some(r) = REPO_BIN.filter(|r| !r.is_empty() && util::is_dir(r))
    {
        return r.to_string();
    }
    d
}

fn is_runner_call(a: &[String]) -> bool {
    a.len() == 2
        && a[0] == "run"
        && a[1].ends_with("/run.sh")
        && util::read(&a[1]).is_some_and(|s| s.contains("bgjob-rs 执行体"))
}

fn fp_main(args: &[String]) -> i32 {
    let value = match args {
        [flag, path] if flag == "--pin" => agentrt::dirhash::pin(path),
        [flag, path] if flag == "--watch-v1" => agentrt::dirhash::watch(path, true),
        [path] => agentrt::dirhash::watch(path, false),
        _ => {
            eprintln!("usage: bgjob-rs __fp [--pin|--watch-v1] <path>");
            return 2;
        }
    };
    println!("{value}");
    0
}

fn real_main() -> i32 {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    if is_runner_call(&args) {
        return runner::main(&args[1..]);
    }
    let root = std::env::var("AGENT_JOBS_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            format!(
                "{}/tmp/agent-jobs",
                std::env::var("HOME").unwrap_or_default()
            )
        });
    path_append();
    let grace = std::env::var("BGJOB_FINISH_GRACE")
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(120);
    let cx = status::Ctx {
        root,
        lib: lib_dir(),
        grace,
        fp_memo: Default::default(),
    };
    let first = args.first().map(String::as_str).unwrap_or("");
    if first == "__fp" {
        return fp_main(&args[1..]);
    }
    match subcmd::Sub::parse(first) {
        Some(c) => c.main(&cx, &args[1..]),
        None => dispatch::main(&cx, &args),
    }
}

fn main() {
    let code = real_main();
    use std::io::Write;
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}
