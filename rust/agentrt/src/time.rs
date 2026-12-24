//! 时间：epoch 秒与本地时区分解（localtime_r）。

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn now_f() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// 本地时区分解（tm_gmtoff 是 UTC 偏移秒）。
pub fn local_tm(t: i64) -> libc::tm {
    // SAFETY: localtime_r 只写我们给的 tm；tm 全零是合法初值。
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        let tt = t as libc::time_t;
        libc::localtime_r(&tt, &mut tm);
        tm
    }
}
