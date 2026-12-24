//! 会话结束后给事件流与 err.log 就地打码：pi 的流式更新不经过 cred-guard，落盘的是原文。
//! 规则与读写都在 `redact-file`（TypeScript，用 pi-extensions/cred-guard 的那一份），这里只调用它。
//! 打码失败只警告一行，不改结论与退出码。

use std::io::Read;
use std::process::Stdio;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use agentrt::proc::Command;

use crate::core::{err, is_file, res_dir};

/// 正在写的那次会话的文件；一个进程同时至多跑一次会话。
static CURRENT: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn current_files() -> MutexGuard<'static, Vec<String>> {
    CURRENT.lock().unwrap_or_else(|e| e.into_inner())
}

/// 不等会话结束，先给已落盘的部分打码（马上要随信号退出时用）。替换后继续写进旧文件的内容随旧文件丢掉，不会再留明文。
pub fn current(self_path: &str) {
    let now = current_files().clone();
    files(self_path, &now);
}

/// 离开作用域时打码：会话怎么结束（正常、失败、超时、回退写失败中途 bail）都走这里。
pub struct OnEnd<'a> {
    self_path: &'a str,
}

impl<'a> OnEnd<'a> {
    pub fn new(self_path: &'a str, files: &[&str]) -> Self {
        *current_files() = files.iter().map(|f| f.to_string()).collect();
        OnEnd { self_path }
    }
}

impl Drop for OnEnd<'_> {
    fn drop(&mut self) {
        current(self.self_path);
        current_files().clear();
    }
}

/// <run_dir> 最近一次会话写的事件流与 err.log（resume-last.jsonl 指着哪次续问就是哪次，没有就是新跑那次）。
pub fn last_files(run: &str) -> Vec<String> {
    let stem = std::fs::read_link(format!("{run}/resume-last.jsonl"))
        .ok()
        .and_then(|t| t.to_str()?.strip_suffix(".jsonl").map(String::from));
    match stem {
        Some(s) => vec![format!("{run}/{s}.jsonl"), format!("{run}/{s}.err.log")],
        None => vec![format!("{run}/run.jsonl"), format!("{run}/err.log")],
    }
}

pub fn files(self_path: &str, files: &[String]) {
    let files: Vec<&String> = files.iter().filter(|f| is_file(f)).collect();
    if files.is_empty() {
        return;
    }
    let bin = format!("{}/redact-file", res_dir(self_path));
    if let Err(why) = run(&bin, &files) {
        let list: Vec<&str> = files.iter().map(|f| f.as_str()).collect();
        err(&format!(
            "pi-worker: ⚠ 没有打码，文件里可能有明文密钥（{why}）：{}",
            list.join(" ")
        ));
    }
}

fn run(bin: &str, files: &[&String]) -> Result<(), String> {
    let bytes: u64 = files
        .iter()
        .filter_map(|f| std::fs::metadata(f).ok())
        .map(|m| m.len())
        .sum();
    // 实测 100 MB 约 5 秒；到这个时限说明卡住了，不能拖住收尾
    let limit = Duration::from_secs(30 + bytes / 2_000_000);
    let mut child = Command::new(bin)
        .args(files)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{bin}: {e}"))?;
    let end = Instant::now() + limit;
    let st = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(5)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{}s 没做完", limit.as_secs()));
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    if st.success() {
        return Ok(());
    }
    let mut msg = String::new();
    if let Some(e) = child.stderr.take() {
        let _ = e.take(2000).read_to_string(&mut msg);
    }
    let msg = msg.trim().replace('\n', "；");
    Err(if msg.is_empty() { st.to_string() } else { msg })
}
