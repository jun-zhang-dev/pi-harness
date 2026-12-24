//! pi-worker 的 Rust 实现（与 bin/pi-worker 的 bash 版并存、对账；用法与退出码相同：pi-worker-rs -h）。
//! 入口是 bin/pi-worker-rs（bash 小壳：按源码哈希缓存 release 二进制，`exec -a "$0"` 把调用路径交给这里）。
// 状态、事件、结论等是 enum，对它们的 match 不准用 `_` 兜底（对应 Python 版的穷举 match）；
// wildcard_enum_match_arm 不管只兜一个变体的 `_`，那一类由 match_wildcard_for_single_variants 管，一起 deny。
#![deny(clippy::wildcard_enum_match_arm)]
#![deny(clippy::match_wildcard_for_single_variants)]

// 编译缓存壳设的源码哈希（见 agentrt::SRC_KEY）：让 cargo 在键变时必重编本 crate，不靠 mtime。
const _: Option<&str> = option_env!("AGENTRT_SRC_KEY");

use agentrt::{hash, json, sig};

mod chain;
mod cli;
mod contracts;
mod core;
mod dispatch;
mod holes;
mod metrics;
mod model;
mod oob;
mod redact;
mod runner;
mod session;
mod usage;

fn main() {
    let code = cli::main_entry();
    metrics::finish(code);
    use std::io::Write;
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}
