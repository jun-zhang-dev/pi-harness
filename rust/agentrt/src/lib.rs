//! pi-worker（rust/piworker）与 bgjob（rust/bgjob）共用的运行时小件。
//! 两边原先各有一份（bgjob 的是从 pi-worker 复制来的）；行为不同的地方在这里显式分开（如 JSON 的两种转义写法），
//! 不偷偷改任何一边的对外输出。改这里两个二进制都要重编：bin/pi-worker-rs、bin/bgjob-rs 的缓存键与
//! bin/pi-worker-install 的 src_hash 都把本 crate 的 Cargo.toml 与 src/ 算进去。
#![deny(clippy::wildcard_enum_match_arm)]
#![deny(clippy::match_wildcard_for_single_variants)]

use proc::Command;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// 编译缓存壳（bin/pi-worker-rs、bin/bgjob-rs）与 bin/pi-worker-install 编译时设的源码哈希。读它只为让 cargo 记下这个环境变量：
/// 键一变本 crate 必重编，不靠源文件 mtime。
pub const SRC_KEY: Option<&str> = option_env!("AGENTRT_SRC_KEY");

pub mod file;
pub mod dirhash;
pub mod hash;
pub mod json;
pub mod path;
pub mod proc;
pub mod reason;
pub mod sig;
pub mod time;

fn descendants(root: i32) -> Vec<i32> {
    let Ok(out) = Command::new("ps").args(["-A", "-o", "pid=,ppid="]).output() else {
        return Vec::new();
    };
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut fields = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (fields.next(), fields.next()) else {
            continue;
        };
        let (Ok(pid), Ok(ppid)) = (pid.parse::<i32>(), ppid.parse::<i32>()) else {
            continue;
        };
        if pid > 0 && ppid > 0 {
            children.entry(ppid).or_default().push(pid);
        }
    }
    let mut out = children.remove(&root).unwrap_or_default();
    for i in 0..out.len() {
        out.extend(children.remove(&out[i]).unwrap_or_default());
    }
    out
}

fn kill(pid: i32, sig: libc::c_int) {
    if pid > 0 {
        // SAFETY: 只给调用方刚扫描到的进程发信号；目标不存在时忽略错误。
        unsafe { libc::kill(pid, sig) };
    }
}

fn kill_group(root: i32, sig: libc::c_int) {
    if root > 0 {
        // SAFETY: 只给调用方拥有的本地 runner 进程组发信号；进程组不存在时忽略错误。
        unsafe { libc::kill(-(root as libc::pid_t), sig) };
    }
}

/// 在杀根进程前快照并停止它的全部子孙，包含被子进程另行 setsid 的模型进程。
/// 根进程由 runner 自己 reap；这里不 wait 根，只负责避免子孙脱离进程组后残留。
pub fn stop_tree(root: i32, grace: Duration) {
    let ids = descendants(root);
    kill_group(root, libc::SIGTERM);
    for &pid in &ids {
        kill(pid, libc::SIGTERM);
    }
    let deadline = Instant::now() + grace;
    let mut live = ids;
    while !live.is_empty() && Instant::now() < deadline {
        live.retain(|&pid| unsafe { libc::kill(pid, 0) == 0 });
        if !live.is_empty() {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    for pid in live {
        kill(pid, libc::SIGKILL);
    }
    kill_group(root, libc::SIGKILL);
}
