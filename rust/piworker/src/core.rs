//! 各形态共用的小件：退出码、结束方式（bail）、输出、时间戳、路径（bash 式逻辑路径）、引号、meta.tsv 读法、
//! 调用上下文 Ctx（结论文件、关联声明、worker 须知）。

use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;

pub use agentrt::file::{
    append as append_file, exists, is_dir, is_exec_file, is_file, lexists, read_text, rm,
    write_atomic,
};
pub use agentrt::hash::sha256_file;
pub use agentrt::path::{join, logical_cwd, normpath, which};
use agentrt::reason::{Code, Reason, src_line};
use agentrt::time::local_tm;
pub use agentrt::time::{now as unix_now, now_f as unix_now_f};

use crate::hash::{self, Algo};
use crate::holes;
use crate::json::Value;
use crate::runner::{Runner, default_runner};

/// 对外退出码（文件头"退出码"表）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rc {
    Ok,
    /// bash 版 `${2:?}` 缺值 / cd 失败（set -e）时 shell 自己的退出码
    ShellErr,
    Usage,
    /// 一次会话：pi rc=0 但事件流没过 pi-ok
    NotOk,
    /// 带验收：重试用尽 / 越界 / 终检修复用尽
    Fail,
    /// 验收定义在运行中被改
    Tampered,
    /// run_dir 被占
    Busy,
    /// 验收判不了 / worker 报验收漏洞
    Unknown,
    /// 停在放行点
    Gate,
}

impl Rc {
    pub fn code(self) -> i32 {
        match self {
            Rc::Ok => 0,
            Rc::ShellErr => 1,
            Rc::Usage => 2,
            Rc::NotOk => 70,
            Rc::Fail => 71,
            Rc::Tampered => 73,
            Rc::Busy => 75,
            Rc::Unknown => 77,
            Rc::Gate => 78,
        }
    }
}

/// 结束本次调用（或并行单位线程）的方式：沿调用栈展开到顶层（main / 单位线程）再取退出码，
/// 相当于 Python 版的 SystemExit——途中的收尾（链的 on_exit、锁文件的 Drop）照样执行。
pub struct Bail(pub i32);

pub fn bail(code: i32) -> ! {
    let _ = std::io::stdout().flush();
    std::panic::resume_unwind(Box::new(Bail(code)))
}

pub fn bail_rc(rc: Rc) -> ! {
    bail(rc.code())
}

pub fn out(msg: &str) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{msg}");
    let _ = o.flush();
}

pub fn err(msg: &str) {
    let _ = std::io::stdout().flush();
    let _ = writeln!(std::io::stderr().lock(), "{msg}");
}

/// bash 版的 date '+%F %T'（本地时区、到秒）。
pub fn now_ts() -> String {
    let tm = local_tm(unix_now());
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

/// date '+%Y%m%d-%H%M%S'
pub fn now_compact() -> String {
    let tm = local_tm(unix_now());
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

/// time.mktime(time.strptime(s, "%Y-%m-%d %H:%M:%S"))：按本地时区换回 epoch；格式不对返回 None。
pub fn parse_local_ts(s: &str) -> Option<i64> {
    let (d, t) = s.split_once(' ')?;
    let dp: Vec<&str> = d.split('-').collect();
    let tp: Vec<&str> = t.split(':').collect();
    if dp.len() != 3 || tp.len() != 3 {
        return None;
    }
    let num = |x: &str, maxlen: usize| -> Option<i32> {
        if x.is_empty() || x.len() > maxlen || !x.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        x.parse().ok()
    };
    let (y, mo, da) = (num(dp[0], 4)?, num(dp[1], 2)?, num(dp[2], 2)?);
    let (h, mi, se) = (num(tp[0], 2)?, num(tp[1], 2)?, num(tp[2], 2)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&da) || h > 23 || mi > 59 || se > 61 {
        return None;
    }
    // SAFETY: mktime 读写我们给的 tm。
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        tm.tm_year = y - 1900;
        tm.tm_mon = mo - 1;
        tm.tm_mday = da;
        tm.tm_hour = h;
        tm.tm_min = mi;
        tm.tm_sec = se;
        tm.tm_isdst = -1;
        let r = libc::mktime(&mut tm);
        Some(r as i64)
    }
}

pub fn dirname(p: &str) -> String {
    match p.rfind('/') {
        Some(0) => "/".into(),
        Some(i) => {
            let d = p[..i].trim_end_matches('/');
            if d.is_empty() { "/".into() } else { d.into() }
        }
        None => String::new(),
    }
}

pub fn basename(p: &str) -> String {
    match p.rfind('/') {
        Some(i) => p[i + 1..].to_string(),
        None => p.to_string(),
    }
}

/// bash 版 abspath：相对路径接在当前目录后（不规范化）。
pub fn abspath(p: &str) -> String {
    if p.starts_with('/') {
        p.to_string()
    } else {
        format!("{}/{}", logical_cwd(), p)
    }
}

/// bash 的 $(cd "$d" && pwd)：逻辑路径（不解开 symlink），规范化 . 与 ..。
pub fn cd_pwd(d: &str) -> String {
    let p = if d.starts_with('/') {
        d.to_string()
    } else {
        join(&logical_cwd(), d)
    };
    if Path::new(&p).is_dir() {
        normpath(&p)
    } else {
        p
    }
}

/// bash 的 $(cd "$(dirname "$f")" && pwd)/$(basename "$f")。
pub fn file_abs(f: &str) -> String {
    let d = dirname(f);
    let d = if d.is_empty() { ".".to_string() } else { d };
    format!("{}/{}", cd_pwd(&d), basename(f))
}

/// os.path.realpath：跟 symlink；路径不在时尽量解开存在的前缀。
pub fn realpath(p: &str) -> String {
    let abs = if p.starts_with('/') {
        p.to_string()
    } else {
        join(
            &std::env::current_dir()
                .map(|x| x.to_string_lossy().into_owned())
                .unwrap_or_default(),
            p,
        )
    };
    if let Ok(c) = fs::canonicalize(&abs) {
        return c.to_string_lossy().into_owned();
    }
    let n = normpath(&abs);
    let d = dirname(&n);
    if d == n || d.is_empty() {
        return n;
    }
    join(&realpath(&d), &basename(&n))
}

pub fn real_dir_of(p: &str) -> String {
    dirname(&realpath(p))
}

/// 编译期写入的仓库 bin 目录（bin/pi-worker-install 编译时设环境变量 PI_WORKER_REPO_BIN）；
/// 壳（bin/pi-worker-rs）编出的缓存二进制里为空——那时 argv[0] 就是仓库 bin 里的壳，资源按调用路径找。
pub const REPO_BIN: Option<&str> = option_env!("PI_WORKER_REPO_BIN");

/// 随仓库走的资源（pi-worker-note.md、bgjob）所在目录：
/// 调用路径的真身目录里有 pi-worker-note.md 就用它（经壳调用、或二进制装在仓库 bin 里）；
/// 否则（装到 ~/.local/bin 这类目录的二进制）用编译期写入的 REPO_BIN；都不行仍回真身目录（之后按原样报找不到）。
pub fn res_dir(p: &str) -> String {
    let d = real_dir_of(p);
    if let Some(r) = REPO_BIN.filter(|r| !r.is_empty())
        && !is_file(&format!("{d}/pi-worker-note.md"))
        && std::path::Path::new(r).is_dir()
    {
        return r.to_string();
    }
    d
}

const SAFE: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_./:=,@%+-";

/// dispatch 生成命令的引号：只看 ASCII 安全字符表，与 locale 无关。
pub fn dq(a: &str) -> String {
    if a.is_empty() {
        return "''".into();
    }
    if a.chars().all(|c| SAFE.contains(c)) {
        return a.to_string();
    }
    format!("'{}'", a.replace('\'', "'\\''"))
}

/// 给人抄的命令里的路径：有特殊字符才加单引号（与 dq 同表）。
pub fn shq(a: &str) -> String {
    dq(a)
}

pub fn isnum(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

pub fn sha1_16(s: &str) -> String {
    hash::digest(Algo::Sha1, s.as_bytes())[..16].to_string()
}

/// bash 版 field：meta.tsv 按 \t 与换行拆开，第一个 key= 开头的取值；没有为空。
pub fn meta_field(run: &str, key: &str) -> String {
    let Some(text) = read_text(&format!("{run}/meta.tsv")) else {
        return String::new();
    };
    let pre = format!("{key}=");
    for tok in text.split(['\t', '\n']) {
        if let Some(v) = tok.strip_prefix(&pre) {
            return v.to_string();
        }
    }
    String::new()
}

/// tr '\t\n' '  '
pub fn flat(s: &str) -> String {
    s.replace(['\t', '\n'], " ")
}

/// 前 n 个字符（bash ${x:0:n}，按字符）。
pub fn head_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

pub fn char_len(s: &str) -> usize {
    s.chars().count()
}

/// 子进程环境：当前进程环境加改动（None = 去掉）。
pub fn env_with(changes: &[(&str, Option<&str>)]) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = std::env::vars_os().collect();
    for (k, v) in changes {
        env.retain(|(ek, _)| ek != k);
        if let Some(v) = v {
            env.push((OsString::from(k), OsString::from(v)));
        }
    }
    env
}

/// 一次调用的上下文（bash 版的全局变量）。
pub struct Ctx {
    pub attempt: String,
    pub contract: String, // 链锁内取得的版本，单会话和只重验为空
    /// 调用路径的绝对形式（不跟 symlink）：dispatch 生成的命令与带验收模式调自己都用它
    pub self_path: String,
    /// BGJOB_VERDICT_FILE（启动时已从环境里拿掉）
    pub vfile: String,
    fallback_record: std::sync::Mutex<Option<crate::metrics::LinkField>>,
    /// BGJOB_LINKS_FILE（同上；写过一行即清空）
    pub lfile: std::sync::Mutex<String>,
    pub verified: bool,
    pub verify_only: bool,
    pub note: bool,
    pub note_file: String,
    pub pi_bin: String,
    pub report: String,
    pub run: String,
    pub chain_locked: bool,
    pub runner: Arc<dyn Runner>,
}

impl Ctx {
    pub fn new(self_path: String) -> Self {
        Ctx {
            self_path,
            vfile: String::new(),
            attempt: String::new(),
            contract: String::new(),
            lfile: std::sync::Mutex::new(String::new()),
            fallback_record: std::sync::Mutex::new(None),
            verified: false,
            verify_only: false,
            note: true,
            note_file: String::new(),
            pi_bin: "pi".into(),
            report: String::new(),
            run: String::new(),
            chain_locked: false,
            runner: default_runner(),
        }
    }

    /// 带验收模式退出前告诉 bgjob 结论（并行单位与被信号中断不写——调用方保证）。
    /// `why` 是同一个结论的结构化原因，写进 .src、与这份结论的哈希绑在一行；bgjob 归因只看它，不看 `line` 的文案。
    pub fn say_verdict(&self, line: &str, why: &Reason) {
        if !self.verified {
            return;
        }
        let mut oh_n = 0;
        if self.chain_locked && !self.verify_only {
            oh_n = holes::deliver_final(&self.run);
            if oh_n > 0 {
                err(&format!(
                    "pi-worker: 附 {oh_n} 条 worker 报告的验收漏洞，随这次结论交主会话逐条看：{}/open-holes",
                    self.run
                ));
            }
        }
        if !self.vfile.is_empty() {
            let src = format!("{}.src", self.vfile);
            let body = format!("{}\n", flat(line));
            // 写不进（目录不在、无权限、磁盘满）不静默吞掉：stderr 说一行、清掉半截 tmp、退出码不变（同 bash 版 9157ca0）
            if write_atomic(&self.vfile, body.as_bytes()).is_err() {
                let _ = fs::remove_file(format!("{}.tmp", self.vfile));
                err(&format!(
                    "pi-worker: 结论写不进 {}（bgjob 会当作没有结论，按退出码判）",
                    self.vfile
                ));
            } else {
                // 哈希取刚写下的内容：原因只绑本次这一行
                let h = hash::digest(Algo::Sha256, body.as_bytes());
                let line = src_line(&h, &self.run, std::process::id(), why);
                let _ = write_atomic(&src, line.as_bytes());
            }
        }
        if oh_n > 0 {
            holes::commit_delivered(&self.run);
        }
        if self.chain_locked && !self.verify_only {
            holes::drop_snapshots(&self.run);
        }
    }

    /// 用法错、契约缺失 → exit 2。
    pub fn die2(&self, msg: &str) -> ! {
        self.die(msg, Code::Usage)
    }

    /// 评审依据、契约快照这类证据写不下来 / 取不到 → 同样 exit 2，但不是用法错。
    pub fn die_evidence(&self, msg: &str) -> ! {
        self.die(msg, Code::EvidenceWrite)
    }

    fn die(&self, msg: &str, code: Code) -> ! {
        err(&format!("pi-worker: {msg}"));
        self.say_verdict(&format!("fail {msg}"), &Reason::new(code));
        bail_rc(Rc::Usage)
    }

    /// 关联声明（BGJOB_LINKS_FILE）：一次顶层调用只写一行。
    #[allow(clippy::too_many_arguments)]
    pub fn emit_link(
        &self,
        mode: &str,
        run_dir: &str,
        d: &str,
        segs: &str,
        model: &str,
        thinking: &str,
        model_src: &str,
        thinking_src: &str,
    ) {
        let lf = {
            let mut g = self.lfile.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *g)
        };
        if lf.is_empty() {
            return;
        }
        let nz = |v: &str| {
            if v.is_empty() {
                Value::Null
            } else {
                Value::Str(v.to_string())
            }
        };
        let mut fields = vec![
            ("kind".into(), Value::Str("pi-worker".into())),
            ("t".into(), Value::Num(unix_now().to_string())),
            ("mode".into(), Value::Str(mode.into())),
            ("run_dir".into(), Value::Str(run_dir.into())),
            ("dir".into(), nz(d)),
            ("segs".into(), nz(segs)),
            ("model".into(), nz(model)),
            ("thinking".into(), nz(thinking)),
            ("model_src".into(), nz(model_src)),
            ("thinking_src".into(), nz(thinking_src)),
        ];
        if !self.attempt.is_empty() {
            fields.push(("attempt".into(), nz(&self.attempt)));
        }
        if !self.contract.is_empty() {
            fields.push(("contract".into(), nz(&self.contract)));
        }
        let rec = Value::Obj(fields);
        let d = dirname(&lf);
        if !d.is_empty() {
            let _ = fs::create_dir_all(&d);
        }
        match crate::metrics::append_link(&lf, &rec) {
            Ok(field) => {
                if model_src == "astra-default" {
                    *self
                        .fallback_record
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = field;
                }
            }
            Err(e) => err(&format!("pi-worker: links: {e}")),
        }
    }

    // 两字段合计等长，原位更新声明前缀，不碰 metrics 与其他调用。
    pub fn fallback_link(&self) {
        let Some(field) = self
            .fallback_record
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        else {
            return;
        };
        let old = &field.old;
        let line = old
            .replace(
                r#""model":"openai-codex/gpt-6.3-astra""#,
                r#""model":"anthropic/claude-opus-5-5""#,
            )
            .replace(
                r#""model_src":"astra-default""#,
                r#""model_src":"astra-fallback""#,
            );
        if line.len() == old.len() && field.update(&line).is_ok() {
            return;
        }
        err("pi-worker: 回退后更新 links 失败");
    }

    pub fn need_note(&self) {
        if self.note && !is_file(&self.note_file) {
            err(&format!(
                "pi-worker: 找不到 worker 须知 pi-worker-note.md（应与 pi-worker 真身同目录：{}）→ exit 2",
                self.note_file
            ));
            bail_rc(Rc::Usage);
        }
    }

    pub fn note_args(&self) -> Vec<String> {
        if self.note {
            vec!["--append-system-prompt".into(), self.note_file.clone()]
        } else {
            Vec::new()
        }
    }

    /// 调 pi 的环境：带须知时 PI_WORKER=1，不带时清掉继承来的 PI_WORKER。
    pub fn child_env(&self) -> Vec<(OsString, OsString)> {
        env_with(&[
            ("PI_WORKER", self.note.then_some("1")),
            ("PI_WORKER_TCACHE", None),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        assert_eq!(normpath("/a/./b/../c//d/"), "/a/c/d");
        assert_eq!(normpath("a/../.."), "..");
        assert_eq!(dirname("/a/b"), "/a");
        assert_eq!(dirname("b"), "");
        assert_eq!(dirname("/b"), "/");
        assert_eq!(dq("a b'c"), "'a b'\\''c'");
        assert_eq!(dq("ok/x=1"), "ok/x=1");
    }
}
