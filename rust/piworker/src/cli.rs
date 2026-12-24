//! 顶层：按第一个参数分形态（verdict / dispatch / resume / 带验收 / 一次会话），选项解析与用法 / 错误路径。

use crate::chain::{Opts, chain_main};
use crate::core::{
    Ctx, Rc, bail_rc, cd_pwd, dirname, err, is_exec_file, is_file, join, logical_cwd, out, res_dir,
};
use crate::dispatch::{dispatch_main, verdict_main};
use crate::session::{SessionOpts, resume_main, session_main};

pub const USAGE: &str = include_str!("usage.txt");

pub fn usage() -> &'static str {
    USAGE.trim_end_matches('\n')
}

/// bash 版的 $self：调用路径的绝对形式（不跟 symlink）。
pub fn self_path_of(argv0: &str) -> String {
    if argv0.contains('/') {
        let d = dirname(argv0);
        return format!(
            "{}/{}",
            cd_pwd(if d.is_empty() { "." } else { &d }),
            crate::core::basename(argv0)
        );
    }
    let cand = join(&logical_cwd(), argv0);
    if is_file(&cand) {
        return cand;
    }
    for p in std::env::var("PATH").unwrap_or_default().split(':') {
        let c = join(if p.is_empty() { "." } else { p }, argv0);
        if is_exec_file(&c) {
            return c;
        }
    }
    argv0.to_string()
}

/// bash 版 ${2:?}：缺值或空值 → shell 报错退出 1。
fn need_value(argv: &[String], i: usize) -> String {
    match argv.get(i + 1) {
        Some(v) if !v.is_empty() => v.clone(),
        Some(_) | None => {
            err("pi-worker: 2: parameter null or not set");
            bail_rc(Rc::ShellErr)
        }
    }
}

/// 从环境里拿掉一个变量并返回原值（在起任何线程之前调用）。
fn take_env(k: &str) -> String {
    let v = std::env::var(k).unwrap_or_default();
    // SAFETY: 只在 main 线程、起任何线程之前调用。
    unsafe { std::env::remove_var(k) };
    v
}

pub fn run(argv: Vec<String>) -> i32 {
    let argv0 = argv.first().cloned().unwrap_or_else(|| "pi-worker".into());
    let args = &argv[1..];
    crate::metrics::init(take_env("PI_WORKER_METRICS_CHILD"));
    let mut ctx = Ctx::new(self_path_of(&argv0));
    if args.first().map(String::as_str) == Some("verdict") {
        return verdict_main(&args[1..]);
    }
    if args.first().map(String::as_str) == Some("dispatch") {
        dispatch_main(&ctx, &args[1..], usage());
    }
    // bgjob 给的结论文件 / 关联声明文件：收进上下文并从环境里拿掉——之后起的会话与验收脚本都拿不到
    ctx.attempt = take_env("BGJOB_ATTEMPT");
    ctx.vfile = take_env("BGJOB_VERDICT_FILE");
    let lf = take_env("BGJOB_LINKS_FILE");
    *ctx.lfile.get_mut().unwrap_or_else(|e| e.into_inner()) =
        if lf.is_empty() || lf.starts_with('/') {
            lf
        } else {
            format!("{}/{}", logical_cwd(), lf)
        };
    let mut verified = false;
    for a in args {
        if a == "--" {
            break;
        }
        if a == "--check" || a == "--segs" {
            verified = true;
        }
    }
    let is_resume = args.first().map(String::as_str) == Some("resume");
    if is_resume {
        verified = false;
    }
    ctx.verified = verified;
    ctx.verify_only = !matches!(
        std::env::var("PI_WORKER_VERIFY_ONLY")
            .unwrap_or_default()
            .as_str(),
        "" | "0"
    );
    if ctx.verify_only {
        if !verified {
            err(
                "pi-worker: PI_WORKER_VERIFY_ONLY 只用于带验收模式（--check / --segs）；一次会话与 resume 一定会调模型 → exit 2",
            );
            return Rc::Usage.code();
        }
        ctx.vfile.clear();
        ctx.lfile
            .get_mut()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
    // worker 须知：先看调用路径所在目录，没有再跟 symlink 找真身所在目录
    if std::env::var_os("PI_WORKER_NO_NOTE").is_some_and(|v| !v.is_empty()) {
        ctx.note = false;
    } else {
        let d = dirname(&argv0);
        let mut nf = format!(
            "{}/pi-worker-note.md",
            cd_pwd(if d.is_empty() { "." } else { &d })
        );
        if !is_file(&nf) {
            nf = format!("{}/pi-worker-note.md", res_dir(&argv0));
        }
        ctx.note_file = nf;
    }
    // 测试接缝：模型命令；默认按 PATH 找 pi
    ctx.pi_bin = std::env::var("PI_WORKER_TEST_PI")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "pi".into());
    if is_resume {
        resume_main(&mut ctx, &args[1..], usage());
    }

    let mut o = Opts::default();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--dir" => o.d = need_value(args, i),
            "--model" => o.model = need_value(args, i),
            "--thinking" => o.thinking = need_value(args, i),
            "--tools" => o.tools = need_value(args, i),
            "--timeout" => o.timeout = need_value(args, i),
            "--report" => {
                let v = need_value(args, i);
                ctx.report = if v.starts_with('/') {
                    v
                } else {
                    format!("{}/{}", logical_cwd(), v)
                };
            }
            "--live-check" => {
                o.live_check = true;
                o.vonly = a.into();
                i += 1;
                continue;
            }
            "--check-timeout" => {
                o.check_timeout = need_value(args, i);
                o.vonly = a.into();
            }
            "--retries" => {
                o.retries = need_value(args, i);
                o.vonly = a.into();
            }
            "--jobs" => {
                o.jobs = need_value(args, i);
                o.vonly = a.into();
            }
            "--check" => {
                match args.get(i + 1) {
                    Some(v) if !v.is_empty() => o.check = v.clone(),
                    Some(_) | None => ctx.die2("--check 后面要跟验收命令"),
                }
                o.has_check = true;
            }
            "--segs" => {
                match args.get(i + 1) {
                    Some(v) if !v.is_empty() => o.segs = v.clone(),
                    Some(_) | None => ctx.die2("--segs 后面要跟段目录"),
                }
                o.has_segs = true;
            }
            "-h" | "--help" => {
                out(usage());
                return 0;
            }
            "--" => {
                i += 1;
                break;
            }
            _ if a.starts_with('-') => ctx.die2(&format!("不认识的选项 {a}（-h 看用法）")),
            _ => break,
        }
        i += 2;
    }
    let rest = &args[i.min(args.len())..];
    ctx.verified = o.has_check || o.has_segs;
    if ctx.verified {
        chain_main(ctx, o, rest);
    }
    if !o.vonly.is_empty() {
        ctx.die2(&format!(
            "{} 只在带验收模式（--check 或 --segs）下有意义",
            o.vonly
        ));
    }
    session_main(
        &ctx,
        rest,
        SessionOpts {
            d: &o.d,
            model: &o.model,
            thinking: &o.thinking,
            tools: &o.tools,
            timeout: &o.timeout,
        },
        usage(),
    );
}

pub fn main_entry() -> i32 {
    let argv: Vec<String> = std::env::args_os()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    let r = std::panic::catch_unwind(|| run(argv));
    match r {
        Ok(c) => c,
        Err(p) => match p.downcast::<crate::core::Bail>() {
            Ok(b) => b.0,
            Err(_) => 1,
        },
    }
}
