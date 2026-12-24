//! bgjob 的指纹适配层：算法在共享 agentrt 中实现，不再启动脚本或外部哈希工具。

/// `fpcache` 的算法标识；不是文件路径。
pub const NATIVE: &str = concat!("<bgjob-", "fp-native-v1>");

pub fn script(_lib: &str) -> String {
    NATIVE.into()
}

pub fn run(_script: &str, args: &[&str]) -> String {
    agentrt::dirhash::run(args)
}

pub fn run_checked(_script: &str, args: &[&str]) -> (String, bool) {
    (agentrt::dirhash::run(args), true)
}
