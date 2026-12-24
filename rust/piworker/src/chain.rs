//! 带验收模式（① --check / ② --segs）：验收即进度，逐段跑验收，没过就起 / 续问会话做，过了做下一段，最后终检。
//!
//! 与 bash 版同一套规则（文件头"细则：带验收模式"）。实现上的对应：
//! - 每个验收单位（串行段 / 并行单位）的可变状态在 `Target.s`（Mutex）里，链级的可变状态在 `Chain.m` 里：
//!   方法都只要 `&self`，并行单位可以在线程里共用同一个 `Chain`。
//! - 单位线程里 `in_unit()` 是单位键（thread_local），`stop` 在单位里只结束这个单位。
//! - 结束方式统一是 `bail`（沿栈展开到顶层，见 core::Bail），收尾在 `main` 里做。

#[path = "live.rs"]
mod live;
#[path = "review.rs"]
mod review;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

use agentrt::proc::Command;
use agentrt::reason::{Code, Reason};

use crate::core::{
    Bail, Ctx, Rc, bail, bail_rc, cd_pwd, char_len, err, file_abs, flat, head_chars, is_dir,
    is_file, isnum, logical_cwd, meta_field, now_compact, now_ts, out, read_text, realpath,
    res_dir, shq, unix_now, which,
};
use crate::holes;
use crate::model::resolve;
use crate::runner::{Limits, Spec};
use crate::session::{parse_duration, try_lock};
use crate::{contracts, oob, sig};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Serial,
    Par,
}

/// chain.tsv 的事件名（对外协议，读者按字面认）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ev {
    Skip,
    Start,
    Resume,
    Retry,
    Pass,
    Fail,
    Unknown,
    Gate,
    Forged,
    Oob,
    Tamper,
    TamperCleared,
    CtlWrite,
    FinalPass,
    FinalFail,
    RecheckPass,
    RecheckFail,
    RecheckUnknown,
}

impl Ev {
    pub fn as_str(self) -> &'static str {
        match self {
            Ev::Skip => "skip",
            Ev::Start => "start",
            Ev::Resume => "resume",
            Ev::Retry => "retry",
            Ev::Pass => "pass",
            Ev::Fail => "fail",
            Ev::Unknown => "unknown",
            Ev::Gate => "gate",
            Ev::Forged => "gate-forged",
            Ev::Oob => "oob",
            Ev::Tamper => "tamper",
            Ev::TamperCleared => "tamper-cleared",
            Ev::CtlWrite => "ctl-write",
            Ev::FinalPass => "final-pass",
            Ev::FinalFail => "final-fail",
            Ev::RecheckPass => "recheck-pass",
            Ev::RecheckFail => "recheck-fail",
            Ev::RecheckUnknown => "recheck-unknown",
        }
    }
}

/// 一次跑验收的判定：exit 0 过，77 判不了，其他（含超时）没过。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Unknown,
}

impl Verdict {
    pub fn of(rc: i32) -> Verdict {
        match rc {
            0 => Verdict::Pass,
            77 => Verdict::Unknown,
            _ => Verdict::Fail,
        }
    }
}

pub const UNK_ST: &str = "判不了（验收 exit 77）";
pub const HOLE_ST: &str = "停下：worker 报告验收漏洞";
pub const RERUN_HINT: &str = "重跑同一条命令即可（bgjob 里：原样再发一次同一条 bgjob 命令，不加 --attach——任务已有退出码时 --attach 只取回旧结果、不重跑；--attach 只用于崩溃后接管）；已通过的段只重跑验收，不再调模型。";

/// 每个验收单位（串行段 / 并行单位）的状态机；PROGRESS.md 的"状态"列由 text() 渲染（读者按字面看）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum St {
    /// 待做
    Todo,
    /// 跑验收中（预检）
    Checking,
    /// 预检通过
    Skipped,
    /// worker 在做
    Running,
    /// 验收没过，重试中（n/retries）
    Retrying(String),
    Passed,
    /// 终检没过，修复中
    FinalFixing,
    /// 终检修复后通过
    PassedFinal,
    /// 重试用尽（原因）
    GivenUp(String),
    /// 验收 exit 77
    Unknown,
    /// worker 报告验收漏洞
    Hole,
    /// 验收定义在运行中被改
    Tampered,
    /// 等人放行
    Waiting,
    Pending,
    /// worker 没跑起来（rc）
    NoWorker(i32),
    /// worker 报 run_dir 被占用
    Busy,
    /// 单位异常结束（rc）
    Crashed(i32),
}

impl St {
    pub fn text(&self) -> String {
        match self {
            St::Todo => "待做".into(),
            St::Checking => "验收中".into(),
            St::Skipped => "已满足，跳过".into(),
            St::Running => "进行中".into(),
            St::Retrying(d) => format!("验收未过，重试 {d}"),
            St::Passed => "通过".into(),
            St::FinalFixing => "终检未过，修复中".into(),
            St::PassedFinal => "通过（终检后修复）".into(),
            St::GivenUp(d) => format!("验收未过（{d}，重试用尽）"),
            St::Unknown => UNK_ST.into(),
            St::Hole => HOLE_ST.into(),
            St::Tampered => "停下：验收定义在运行中被改".into(),
            St::Waiting => "等人放行".into(),
            St::Pending => "等主会话补契约".into(),
            St::NoWorker(rc) => format!("停下：worker 没跑起来（rc={rc}）"),
            St::Busy => "停下：worker 报 run_dir 被占用".into(),
            St::Crashed(rc) => format!("停下：这个单位的子进程异常结束（rc={rc}）"),
        }
    }
}

#[derive(Debug, Clone)]
struct TState {
    phase: St,
    el: i64,
    /// 最近一次验收的退出码（bash 版的 check_rc；并行单位各有一份）
    rc: i32,
    /// 并行单位为什么停下（主线程据此给整段的结论取原因）
    why: Option<Code>,
}

/// 一个验收单位：串行段（键 = 段名）或并行单位（键 = 段名/单位名）。
#[derive(Debug)]
pub struct Target {
    pub seg: String,
    pub md: String,
    pub chk: String,
    /// worker 的 run_dir（串行段是主链的 run_dir）
    pub run: String,
    /// 并行单位的单位目录
    pub udir: String,
    pub idx: usize,
    s: Mutex<TState>,
}

impl Target {
    fn new(key: &str, seg: &str, segs: &str, run: &str, udir: &str) -> Self {
        Target {
            seg: seg.into(),
            md: format!("{segs}/{key}.md"),
            chk: format!("{segs}/{key}.check"),
            run: run.into(),
            udir: udir.into(),
            idx: 0,
            s: Mutex::new(TState {
                phase: St::Todo,
                el: 0,
                rc: 0,
                why: None,
            }),
        }
    }

    fn st(&self) -> std::sync::MutexGuard<'_, TState> {
        self.s.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn to(&self, p: St) {
        self.st().phase = p;
    }

    pub fn phase(&self) -> St {
        self.st().phase.clone()
    }

    pub fn st_text(&self) -> String {
        self.st().phase.text()
    }

    fn rc(&self) -> i32 {
        self.st().rc
    }

    fn stopped_for(&self, why: Code) {
        self.st().why = Some(why);
    }

    fn why(&self) -> Option<Code> {
        self.st().why
    }

    fn add_el(&self, d: i64) {
        self.st().el += d;
    }

    fn el(&self) -> i64 {
        self.st().el
    }
}

#[derive(Debug, Clone)]
pub struct Opts {
    pub d: String,
    pub model: String,
    pub thinking: String,
    pub tools: String,
    pub timeout: String,
    pub check_timeout: String,
    pub live_check: bool,
    pub retries: String,
    pub jobs: String,
    pub check: String,
    pub has_check: bool,
    pub segs: String,
    pub has_segs: bool,
    pub vonly: String,
}

impl Default for Opts {
    fn default() -> Self {
        Opts {
            d: String::new(),
            model: String::new(),
            thinking: String::new(),
            tools: String::new(),
            timeout: String::new(),
            check_timeout: "600".into(),
            live_check: false,
            retries: "2".into(),
            jobs: "4".into(),
            check: String::new(),
            has_check: false,
            segs: String::new(),
            has_segs: false,
            vonly: String::new(),
        }
    }
}

fn fmt_el(t: i64) -> String {
    if t >= 60 {
        format!("{}m{}s", t / 60, t % 60)
    } else {
        format!("{t}s")
    }
}

/// bash 的 $SECONDS 计时：整秒墙钟差。
fn wall() -> i64 {
    unix_now()
}

/// 内容哈希（shasum 默认的 SHA-1）；不是文件 / 读不了为空。
pub fn hfile(p: &str) -> String {
    if !is_file(p) {
        return String::new();
    }
    crate::hash::digest_file(crate::hash::Algo::Sha1, p).unwrap_or_default()
}

/// $(cat 文件)：去掉末尾换行。
fn cat_strip(p: &str) -> String {
    read_text(p)
        .map(|t| t.trim_end_matches('\n').to_string())
        .unwrap_or_default()
}

/// 最后 n 行（tail -n）。
fn tail_lines(text: &str, n: usize) -> String {
    if n == 0 {
        return String::new();
    }
    let mut parts: Vec<&str> = text.split_inclusive('\n').collect();
    if parts.len() > n {
        parts = parts.split_off(parts.len() - n);
    }
    parts.concat()
}

/// 名字的字节序排序（LC_ALL=C sort）。
fn sorted_bytes(mut v: Vec<String>) -> Vec<String> {
    v.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    v
}

fn list_dir(d: &str) -> Vec<(String, bool)> {
    let mut v = Vec::new();
    if let Ok(rd) = fs::read_dir(d) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with('.') {
                continue; // glob 的 * 不匹配点开头
            }
            let p = format!("{d}/{n}");
            v.push((n, is_dir(&p)));
        }
    }
    v
}

/// 链在收尾（被信号中断）：单位线程不再起新进程。
pub struct Abort;

/// 组的退出码按 73 > 2 > 75 > 77 > 71 取最坏。
fn worse(a: i32, b: i32) -> i32 {
    for r in [73, 2, 75, 77, 71] {
        if a == r || b == r {
            return r;
        }
    }
    if a != 0 || b != 0 { 71 } else { 0 }
}

/// 并行段没过时整段的原因：退出码最重（`worst`）的那些单位里取一个；同一退出码按下面的次序
/// （判不了先于漏洞，同 `unk` 的“判不了优先”；确有验收反例的先于越界与异常退出）。
/// 键：只有一个单位是这个原因就用单位键，多个则用段键。`units` 是（单位键，退出码，原因）。
fn group_reason(seg: &str, worst: i32, units: &[(String, i32, Code)], oob: bool) -> Reason {
    const ORDER: [Code; 9] = [
        Code::Tampered,
        Code::StartFailed,
        Code::Busy,
        Code::CheckUnknown,
        Code::EvidenceWrite,
        Code::Hole,
        Code::RetriesExhausted,
        Code::OutOfBounds,
        Code::DiscoverMismatch,
    ];
    // 异常退出的单位（退出码不在约定里）按 worse() 归到 71，但不是验收反例，排在越界之后
    let rank = |rc: i32, c: Code| {
        let odd = worse(0, rc) != rc;
        (
            odd,
            ORDER.iter().position(|x| *x == c).unwrap_or(ORDER.len()),
        )
    };
    let mut all: Vec<(&str, i32, Code)> = units
        .iter()
        .filter(|(_, rc, _)| worse(0, *rc) == worst)
        .map(|(k, rc, c)| (k.as_str(), *rc, *c))
        .collect();
    if oob && worst == 71 {
        all.push((seg, 71, Code::OutOfBounds));
    }
    let Some(top) = all.iter().min_by_key(|(_, rc, c)| rank(*rc, *c)) else {
        return Reason::at(Code::StartFailed, seg);
    };
    let code = top.2;
    let mut same = all.iter().filter(|(_, _, c)| *c == code);
    match (same.next(), same.next()) {
        (Some((k, _, _)), None) => Reason::at(code, k),
        (Some(_), Some(_)) | (None, _) => Reason::at(code, seg),
    }
}

fn or_dash(h: String) -> String {
    if h.is_empty() { "-".into() } else { h }
}

/// bash `IFS=$'\t' read`：连续的制表符算一个分隔，首尾的去掉。
fn tab_fields(line: &str) -> Vec<String> {
    line.trim_matches('\t')
        .split('\t')
        .filter(|x| !x.is_empty())
        .map(str::to_string)
        .collect()
}

/// glob(<d>/*<suffix>) 的普通文件（不含点开头）。
fn files_with(d: &str, suffix: &str) -> Vec<String> {
    list_dir(d)
        .into_iter()
        .filter(|(n, _)| n.ends_with(suffix))
        .map(|(n, _)| format!("{d}/{n}"))
        .filter(|p| is_file(p))
        .collect()
}

thread_local! {
    static IN_UNIT: RefCell<String> = const { RefCell::new(String::new()) };
}

struct ChainMut {
    overall: String,
    stop_text: String,
    reuse_fp: String,
}

pub struct Chain {
    pub ctx: Ctx,
    o: Opts,
    run: String,
    segs: String,
    workdir: String,
    contracts: Vec<String>,
    names: Vec<String>,
    kind: HashMap<String, Kind>,
    units: HashMap<String, Vec<String>>,
    t: HashMap<String, Target>,
    idx: HashMap<String, usize>,
    targets: Vec<String>,
    t_begin: i64,
    retries: u64,
    check_timeout: String,
    no_merge_note: String,
    worker: Vec<OsString>,
    worker_arg0: Option<OsString>,
    last_t: String,
    jobs: usize,
    hsum: HashMap<String, String>,
    pinned: bool,
    aborting: AtomicBool,
    /// 起子进程（查 aborting + 登记进 runner）与收尾时的 kill_all 互斥：见 run_proc
    spawn_lock: Mutex<()>,
    /// 正在跑会话的 run_dir：被信号中断时由链给它们的事件流打码
    live_runs: Mutex<std::collections::BTreeSet<String>>,
    live_slot: Mutex<()>, // 每条链至多一个旁路验收
    exit_guard: Mutex<bool>,
    m: Mutex<ChainMut>,
    wlock: Mutex<()>,
}

impl Chain {
    fn in_unit(&self) -> String {
        IN_UNIT.with(|u| u.borrow().clone())
    }

    fn mu(&self) -> std::sync::MutexGuard<'_, ChainMut> {
        self.m.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn tg(&self, k: &str) -> &Target {
        &self.t[k]
    }

    fn total(&self) -> usize {
        self.names.len()
    }

    // ---- 段清单 ----
    fn scan(&mut self) {
        let segs = self.segs.clone();
        let mut ents: Vec<String> = Vec::new();
        for (n, d) in list_dir(&segs) {
            if d || (n.ends_with(".md") && is_file(&format!("{segs}/{n}"))) {
                ents.push(n);
            }
        }
        let (mut missing, mut empty, mut partial, mut dup) = (vec![], vec![], vec![], vec![]);
        let mut any_paths = false;
        for e in sorted_bytes(ents) {
            if !is_dir(&format!("{segs}/{e}")) {
                let s = e[..e.len() - 3].to_string();
                if self.kind.contains_key(&s) {
                    dup.push(s.clone());
                }
                self.names.push(s.clone());
                self.kind.insert(s.clone(), Kind::Serial);
                self.targets.push(s.clone());
                let t = Target::new(&s, &s, &segs, &self.run, "");
                if !is_file(&t.chk) && !is_file(&format!("{segs}/{s}.pending")) {
                    missing.push(format!("{s}.check"));
                }
                self.t.insert(s, t);
            } else {
                let s = e;
                if self.kind.contains_key(&s) {
                    dup.push(s.clone());
                }
                self.names.push(s.clone());
                self.kind.insert(s.clone(), Kind::Par);
                self.units.insert(s.clone(), Vec::new());
                let sd = format!("{segs}/{s}");
                let us: Vec<String> = list_dir(&sd)
                    .into_iter()
                    .filter(|(n, _)| n.ends_with(".md") && is_file(&format!("{sd}/{n}")))
                    .map(|(n, _)| n)
                    .collect();
                if us.is_empty() {
                    empty.push(format!("{s}/"));
                    continue;
                }
                let n_us = us.len();
                let mut with_paths = 0;
                for u in sorted_bytes(us) {
                    let k = format!("{s}/{}", &u[..u.len() - 3]);
                    self.targets.push(k.clone());
                    if let Some(v) = self.units.get_mut(&s) {
                        v.push(k.clone());
                    }
                    let ud = format!("{}/units/{k}", self.run);
                    let t = Target::new(&k, &s, &segs, &ud, &ud);
                    if !is_file(&t.chk) {
                        missing.push(format!("{k}.check"));
                    }
                    if is_file(&format!("{segs}/{k}.paths")) {
                        with_paths += 1;
                    }
                    self.t.insert(k, t);
                }
                if with_paths > 0 {
                    any_paths = true;
                    if with_paths != n_us {
                        partial.push(format!("{s}/（{with_paths}/{n_us} 个单位带 .paths）"));
                    }
                }
            }
        }
        let ctx = &self.ctx;
        if self.names.is_empty() {
            ctx.die2(&format!("{segs} 下没有任何段（*.md 或子目录）"));
        }
        if !dup.is_empty() {
            ctx.die2(&format!(
                "段名重复（同名的 .md 与子目录）：{}",
                dup.join(" ")
            ));
        }
        if !empty.is_empty() {
            ctx.die2(&format!(
                "这些并行段（子目录）里没有任何单位（*.md）：{}",
                empty.join(" ")
            ));
        }
        if !missing.is_empty() {
            ctx.die2(&format!(
                "这些段缺验收脚本（同名 .check）：{}",
                missing.join(" ")
            ));
        }
        if !partial.is_empty() {
            ctx.die2(&format!(
                "并行段里 .paths 要么每个单位都带、要么都不带：{}",
                partial.join(" ")
            ));
        }
        if any_paths {
            let ok = Command::new("git")
                .args(["-C", &self.workdir, "rev-parse", "--is-inside-work-tree"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if !ok {
                ctx.die2(&format!(
                    "有单位带 .paths（越界检查），但工作目录不是 git 仓库：{}",
                    self.workdir
                ));
            }
        }
        for (i, s) in self.names.clone().iter().enumerate() {
            let i = i + 1;
            self.idx.insert(s.clone(), i);
            match self.kind[s] {
                Kind::Serial => {
                    if let Some(t) = self.t.get_mut(s) {
                        t.idx = i;
                    }
                }
                Kind::Par => {
                    for k in self.units[s].clone() {
                        if let Some(t) = self.t.get_mut(&k) {
                            t.idx = i;
                        }
                        self.idx.insert(k, i);
                    }
                }
            }
        }
    }

    // ---- 留痕 ----
    fn progress(&self) {
        let m = self.mu();
        if m.overall == "进行中" {
            self.progress_locked(&m);
        }
    }

    // 信号收尾在杀子进程之前接管终态；其后组回收不能再报失败或写结论。
    fn finish_progress(&self, overall: &str, text: &str) {
        let mut m = self.mu();
        if m.overall != "进行中" {
            drop(m);
            std::panic::resume_unwind(Box::new(Abort));
        }
        m.overall = overall.into();
        m.stop_text = text.into();
        self.progress_locked(&m);
    }

    // 从读状态到 rename 共用一把锁：不能让旧快照后发，也不能并发截断同一个 tmp。
    fn progress_locked(&self, m: &ChainMut) {
        let overall = &m.overall;
        let mut lines: Vec<String> = vec![
            "# pi-worker 进度".into(),
            String::new(),
            format!(
                "- 更新：{}　本次运行已用时 {}",
                now_ts(),
                fmt_el(wall() - self.t_begin)
            ),
            format!("- 状态：{overall}"),
            format!(
                "- 链进程：pid {}（不在了而状态仍是“进行中”= 被 kill -9 或断电，重跑同一条命令即可）",
                std::process::id()
            ),
            format!("- run_dir：{}", self.run),
            format!(
                "- 段目录：{}（共 {} 段）　工作目录：{}",
                self.segs,
                self.total(),
                self.workdir
            ),
        ];
        if !self.no_merge_note.is_empty() {
            lines.push(format!("- 提示：{}", self.no_merge_note));
        }
        lines.extend([
            String::new(),
            "| # | 段 | 状态 | 本次用时 |".into(),
            "|---|---|---|---|".into(),
        ]);
        for s in &self.names {
            match self.kind[s] {
                Kind::Serial => {
                    let t = self.tg(s);
                    lines.push(format!(
                        "| {} | {s} | {} | {} |",
                        t.idx,
                        t.st_text(),
                        fmt_el(t.el())
                    ));
                }
                Kind::Par => {
                    for k in &self.units[s] {
                        let t = self.tg(k);
                        lines.push(format!(
                            "| {} | {k}（并行单位） | {} | {} |",
                            t.idx,
                            t.st_text(),
                            fmt_el(t.el())
                        ));
                    }
                }
            }
        }
        lines.push(String::new());
        if !m.stop_text.is_empty() {
            lines.extend([
                "## 停下".into(),
                String::new(),
                m.stop_text.clone(),
                String::new(),
            ]);
        }
        lines.push("事件流水：chain.tsv；验收输出：checks/<段名>.log（并行单位：checks/<段名>/<单位名>.log）。进度以验收为准——重跑同一条命令会从第一个验收没过的段接着做。".into());
        let tmp = format!("{}/.PROGRESS.md.tmp", self.run);
        if fs::write(&tmp, format!("{}\n", lines.join("\n"))).is_ok() {
            let _ = fs::rename(&tmp, format!("{}/PROGRESS.md", self.run));
        }
    }

    /// 并行单位把自己的状态写进 checks/<段>/<单位>.st（读者协议；主线程据此汇总）。
    fn unit_st(&self, k: &str) {
        let t = self.tg(k);
        let p = format!("{}/checks/{k}.st", self.run);
        let _ = crate::core::write_atomic(&p, format!("{}\n{}\n", t.st_text(), t.el()).as_bytes());
    }

    /// 一行一次 write（O_APPEND）：并行单位同时记事件时行与行不交错。
    fn append_chain(&self, line: &str) -> bool {
        let _g = self.wlock.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) =
            crate::core::append_file(&format!("{}/chain.tsv", self.run), line.as_bytes())
        {
            err(&format!(
                "pi-worker: 警告：{}/chain.tsv 写入失败：{e}",
                self.run
            ));
            return false;
        }
        true
    }

    fn ev(&self, key: &str, e: Ev, note: &str) {
        let mut n = flat(note);
        if matches!(e, Ev::Pass | Ev::FinalPass | Ev::FinalFail) {
            let attempt = if self.ctx.attempt.is_empty() {
                String::new()
            } else {
                format!(" attempt={}", self.ctx.attempt)
            };
            n = head_chars(
                &format!(
                    "contract={}{attempt}{}{n}",
                    self.ctx.contract,
                    if n.is_empty() { "" } else { " " }
                ),
                600,
            );
        }
        if char_len(&n) > 600 {
            n = format!("{}…", head_chars(&n, 600));
        }
        if !self.append_chain(&format!("{}\t{key}\t{}\t{n}\n", now_ts(), e.as_str()))
            && matches!(e, Ev::Pass | Ev::FinalPass)
        {
            err(&format!("pi-worker: {key} 结论证据写入失败"));
            self.tg(key).to(St::Unknown);
            self.stop(
                77,
                "停下：结论证据写入失败",
                "检查 chain.tsv 写入权限和磁盘空间",
                "unknown 结论证据写入失败",
                Reason::at(Code::EvidenceWrite, key),
            );
        }
        let idx = self
            .idx
            .get(key)
            .map(|i| i.to_string())
            .unwrap_or_else(|| "–".into());
        let tail = if note.is_empty() {
            String::new()
        } else {
            format!("（{n}）")
        };
        out(&format!(
            "pi-worker: [{idx}/{}] {key} {}{tail}",
            self.total(),
            e.as_str()
        ));
        if !self.in_unit().is_empty() {
            self.unit_st(key);
        } else {
            self.progress();
        }
    }

    /// 在并行单位线程里只结束这个单位（退出码与结论交给主线程汇总）。
    fn stop(&self, code: i32, overall: &str, text: &str, verdict: &str, why: Reason) -> ! {
        let u = self.in_unit();
        if !u.is_empty() {
            self.tg(&u).stopped_for(why.code);
            self.unit_st(&u);
            bail(code);
        }
        self.finish_progress(overall, text);
        self.ctx.say_verdict(verdict, &why);
        err(&format!(
            "pi-worker: {overall} → exit {code}（详见 {}/PROGRESS.md）",
            self.run
        ));
        bail(code)
    }

    fn where_(&self, k: &str) -> String {
        let t = self.tg(k);
        if t.udir.is_empty() {
            format!("{k}（第 {}/{} 段）", t.idx, self.total())
        } else {
            format!("{k}（第 {}/{} 段里的并行单位）", t.idx, self.total())
        }
    }

    // ---- 验收 ----
    fn wfp(&self) -> String {
        agentrt::dirhash::watch(&self.workdir, false)
    }

    fn check(&self, k: &str, phase: &'static str) -> Verdict {
        let t = self.tg(k);
        self.intact(k);
        if self.ctx.verify_only
            && self
                .hsum
                .contains_key(&format!("{}/{k}.pending", self.segs))
        {
            let _ = fs::write(format!("{}/checks/{k}.log", self.run), "等主会话补契约\n");
            return Verdict::Unknown;
        }
        let t0 = wall();
        let log = format!("{}/checks/{k}.log", self.run);
        let _ = fs::create_dir_all(crate::core::dirname(&log));
        let mut fp0 = String::new();
        if !self.last_t.is_empty() && k == self.last_t {
            self.mu().reuse_fp.clear();
            fp0 = self.wfp();
        }
        let mut changes: Vec<(&str, Option<&str>)> = vec![
            ("PI_WORKER_LIVE", None),
            ("PI_WORKER_TCACHE", None),
            ("PI_WORKER_RUN_DIR", Some(&self.run)),
            ("PI_WORKER_SEG", Some(k)),
            ("PWD", Some(&self.workdir)),
        ];
        if !t.udir.is_empty() {
            changes.push(("PI_WORKER_UNIT_DIR", Some(&t.udir)));
        }
        let env = crate::core::env_with(&changes);
        let mut spec = Spec::new(
            vec!["bash".into(), OsString::from(&t.chk)],
            &self.workdir,
            env,
        );
        spec.log = Some(log.clone().into());
        spec.limits = Some(Limits {
            runtime_s: parse_duration(&self.check_timeout).unwrap_or(None),
            kill_grace_s: 5.0,
            ..Limits::default()
        });
        let seq = crate::metrics::begin(phase, k);
        let rc = self.run_proc(&format!("check:{k}"), spec);
        crate::metrics::end(seq, rc);
        t.st().rc = rc;
        if rc == 124 || rc == 137 {
            let _ = crate::core::append_file(
                &log,
                format!(
                    "pi-worker: 验收超时（--check-timeout {}s），算不过\n",
                    self.check_timeout
                )
                .as_bytes(),
            );
        }
        if rc != 0 {
            let fdir = crate::core::dirname(&log);
            let base = crate::core::basename(&log);
            let base = &base[..base.len() - 4];
            let pre = format!("{base}.fail-");
            let n = fs::read_dir(&fdir)
                .map(|rd| {
                    rd.flatten()
                        .filter(|e| {
                            let n = e.file_name().to_string_lossy().into_owned();
                            n.strip_prefix(&pre)
                                .and_then(|r| r.strip_suffix(".log"))
                                .is_some_and(|mid| mid.starts_with(|c: char| c.is_ascii_digit()))
                        })
                        .count()
                })
                .unwrap_or(0);
            let _ = fs::copy(&log, format!("{fdir}/{base}.fail-{}.log", n + 1));
        }
        t.add_el(wall() - t0);
        if rc == 0 && !fp0.is_empty() && self.wfp() == fp0 {
            self.mu().reuse_fp = fp0;
        }
        let v = Verdict::of(rc);
        if v == Verdict::Pass && !self.ctx.verify_only {
            crate::core::rm(&self.hole_base(k));
        }
        v
    }

    fn why(&self, k: &str) -> String {
        let rc = self.tg(k).rc();
        if rc == 124 || rc == 137 {
            format!("验收超时（{}s）", self.check_timeout)
        } else {
            format!("验收退出码 {rc}")
        }
    }

    fn has_session(&self, k: &str) -> bool {
        !crate::session::sessions_of(&self.tg(k).run).is_empty()
    }

    // ---- 验收漏洞通道 ----
    fn hole_path(&self, k: &str) -> String {
        format!("{}/holes/{k}.md", self.run)
    }

    fn hole_base(&self, k: &str) -> String {
        format!("{}/checks/{k}.hole-base", self.run)
    }

    fn hole_snap(&self, k: &str) {
        let (f, b) = (self.hole_path(k), self.hole_base(k));
        let _ = fs::create_dir_all(crate::core::dirname(&f));
        let _ = fs::create_dir_all(crate::core::dirname(&b));
        if let Ok(data) = fs::read(&f)
            && data.last().is_some_and(|c| *c != b'\n')
        {
            let _ = crate::core::append_file(&f, b"\n");
        }
        let tmp = format!("{b}.tmp");
        let ok = if is_file(&f) {
            fs::copy(&f, &tmp).is_ok()
        } else {
            fs::write(&tmp, b"").is_ok()
        };
        if ok {
            let _ = fs::rename(&tmp, &b);
        }
    }

    fn hole_new(&self, k: &str) -> String {
        if !is_file(&self.hole_base(k)) {
            return String::new();
        }
        let nl = holes::new_lines(&self.hole_path(k), &self.hole_base(k));
        let Some(first) = nl.first() else {
            return String::new();
        };
        let ln = first.replace('\t', " ");
        if char_len(&ln) > 80 {
            format!("{}…", head_chars(&ln, 80))
        } else {
            ln
        }
    }

    fn hole_text(&self, k: &str) -> String {
        format!(
            "如果你判断验收本身漏判或写错、且不打算改产物去迁就它：除了按 worker 须知写进 NOTES.md，还要把同样的「验收漏洞：…」行追加到这个文件：`{}`。pi-worker 见到新行且验收没过，会停下交人判断、不再重试；验收通过或链因别的原因停下时，这些行也会随那次结论一并交给主会话。",
            self.hole_path(k)
        )
    }

    fn hole_stop(&self, k: &str, stage: &str) {
        let h = self.hole_new(k);
        if h.is_empty() {
            return;
        }
        let t = self.tg(k);
        t.to(St::Hole);
        if !self.in_unit().is_empty() {
            let _ = fs::write(format!("{}/checks/{k}.hole", self.run), format!("{h}\n"));
        }
        self.ev(
            k,
            Ev::Unknown,
            &format!("{stage}：验收没过，worker 报告验收漏洞（{h}）"),
        );
        self.stop(
            Rc::Unknown.code(),
            &format!("停下：{k} {HOLE_ST}"),
            &format!(
                "- 停在：{}，{stage}。\n- 原因：验收没过，同时 worker 报告验收漏洞（认为验收本身漏判或写错，没有改产物去迁就它）：{h}\n- 漏洞记录：{}；验收输出：{}/checks/{k}.log\n- 没有再重试：验收写错时让 worker 接着“修”只会空转，或改产物迁就验收。\n- 怎么继续：看漏洞是否成立——成立就改这一段的 .check（或验收依赖的东西）后{RERUN_HINT} 不成立就把你的判断写进这一段的 .md（{}）后原样重发。",
                self.where_(k),
                self.hole_path(k),
                self.run,
                t.md
            ),
            &format!("unknown {k}：worker 报告验收漏洞（{h}）"),
            Reason::at(Code::Hole, k),
        );
    }

    fn check_text(&self, k: &str) -> String {
        let t = self.tg(k);
        format!(
            "验收（你停下后由 pi-worker 执行：在 {} 下 `bash {}`，exit 0 算这一段完成，限时 {}s）。验收脚本内容：\n-----\n{}\n-----",
            self.workdir,
            t.chk,
            self.check_timeout,
            cat_strip(&t.chk)
        )
    }

    fn lastline(&self, k: &str) -> String {
        let Some(text) = read_text(&format!("{}/checks/{k}.log", self.run)) else {
            return String::new();
        };
        let ln = text
            .split('\n')
            .rfind(|l| !l.trim().is_empty())
            .unwrap_or("")
            .replace('\t', " ");
        if char_len(&ln) > 80 {
            format!("{}…", head_chars(&ln, 80))
        } else {
            ln
        }
    }

    fn unk(&self, k: &str, stage: &str) -> ! {
        let (last, h) = (self.lastline(k), self.hole_new(k));
        self.tg(k).to(St::Unknown);
        let mut note = format!("{stage}：验收 exit 77");
        if !last.is_empty() {
            note += &format!("；最后一行：{last}");
        }
        if !h.is_empty() {
            note += &format!("；worker 另报告了验收漏洞（{h}）");
        }
        self.ev(k, Ev::Unknown, &note);
        let extra = if h.is_empty() {
            String::new()
        } else {
            format!(
                "\n- 另：worker 这次还报告了验收漏洞（{h}），漏洞记录 {}。验收判不了优先，所以按判不了停下；重发前也看一下这条漏洞是否成立（成立就改 .check）——重发后这条行算旧行，不会再拦。",
                self.hole_path(k)
            )
        };
        let lastp = if last.is_empty() {
            String::new()
        } else {
            format!("（最后一个非空行：{last}）")
        };
        self.stop(
            Rc::Unknown.code(),
            &format!("停下：{k} {UNK_ST}"),
            &format!(
                "- 停在：{}，{stage}。\n- 原因：验收 exit 77 = 判不了（不是没过）。这多半是环境 / 凭证 / 依赖服务的问题，不是活没做对，所以没有调模型、没有重试——让 worker 去“修”只会空转，或者把环境问题改成产物去迁就验收。\n- 验收输出：{}/checks/{k}.log{lastp}\n- 怎么继续：看验收输出，查明并修好环境（网络、凭证、依赖服务）后{RERUN_HINT}{extra}",
                self.where_(k),
                self.run
            ),
            &format!(
                "unknown {k}：验收判不了（{}）",
                if last.is_empty() { "验收 exit 77" } else { &last }
            ),
            Reason::at(Code::CheckUnknown, k),
        )
    }

    fn give_up(&self, k: &str, stage: &str) -> ! {
        let why = self.why(k);
        self.tg(k).to(St::GivenUp(why.clone()));
        self.ev(
            k,
            Ev::Fail,
            &format!("{stage}：{why}，已重试 {} 次", self.retries),
        );
        self.stop(
            Rc::Fail.code(),
            &format!("停下：{k} 验收未过"),
            &format!(
                "- 停在：{}，{stage}；后面的段没做。\n- 原因：{why}，续问重试 {} 次后仍不过。验收输出：{}/checks/{k}.log\n- 怎么继续：看验收输出判断是活没做对还是验收写错了；修好（改产物 / 改这一段的 .md 或 .check）后{RERUN_HINT} 重跑会从这一段续问同一个 worker 接着做，重试次数重新计。",
                self.where_(k),
                self.retries,
                self.run
            ),
            &format!(
                "fail {k}：{stage}验收未过（{why}，重试 {} 次后仍不过）",
                self.retries
            ),
            Reason::at(Code::RetriesExhausted, k),
        )
    }

    // ---- 调起会话 ----
    fn call(&self, k: &str, msg: &str) {
        let prompt;
        let msg = if self.o.live_check {
            prompt = format!(
                "{msg}\n验收的快速部分会在后台自动跑（环境变量 PI_WORKER_LIVE=1，验收脚本可借此跳过全量回归），最新结果在 {}/live/{k}.md。不要自己跑整份验收脚本：内循环只跑改动影响到的测试，想知道整体状态就看那个文件；完整验收由链在你结束后跑。宣布完成前先看一眼最新结果。\n",
                self.run
            );
            &prompt
        } else {
            msg
        };
        // worker 可能改工作目录外、指纹看不到的文件：调起过 worker，最后一段就要重新验收通过才能再沿用
        self.mu().reuse_fp.clear();
        let t = self.tg(k);
        let mut changes: Vec<(&str, Option<&str>)> = vec![
            ("BGJOB_RERUN", None),
            ("BGJOB_VERDICT_FILE", None),
            ("BGJOB_LINKS_FILE", None),
            ("PI_WORKER_VERIFY_ONLY", None),
            ("PI_WORKER_TCACHE", None),
            ("PI_WORKER_RUN_DIR", None),
            ("PI_WORKER_SEG", None),
            ("PI_WORKER_UNIT_DIR", None),
        ];
        if !t.udir.is_empty() {
            changes.extend([
                ("PI_WORKER_RUN_DIR", Some(self.run.as_str())),
                ("PI_WORKER_SEG", Some(k)),
                ("PI_WORKER_UNIT_DIR", Some(t.udir.as_str())),
            ]);
        }
        let env = crate::core::env_with(&changes);
        self.hole_snap(k);
        let cfp0 = self.ctl_fp();
        let cws = crate::core::unix_now_f();
        let t0 = wall();
        let mut argv: Vec<OsString> = self.worker.clone();
        if self.has_session(k) {
            argv.extend(
                ["resume", "--timeout", &self.o.timeout, &t.run, msg]
                    .iter()
                    .map(OsString::from),
            );
        } else {
            let mut a: Vec<String> = Vec::new();
            for (flag, v) in [
                ("--dir", &self.o.d),
                ("--model", &self.o.model),
                ("--thinking", &self.o.thinking),
                ("--tools", &self.o.tools),
            ] {
                if !v.is_empty() {
                    a.extend([flag.to_string(), v.clone()]);
                }
            }
            a.extend(["--timeout".into(), self.o.timeout.clone(), t.run.clone()]);
            a.extend(self.contracts.iter().cloned());
            a.extend([t.md.clone(), "--".into(), msg.to_string()]);
            argv.extend(a.into_iter().map(OsString::from));
        }
        let mut spec = Spec::new(argv, logical_cwd(), env);
        spec.arg0 = self.worker_arg0.clone();
        self.live_runs().insert(t.run.clone());
        let rc = self.run_worker(k, spec);
        if t.run == self.run && meta_field(&self.run, "model_src") == "astra-fallback" {
            self.ctx.fallback_link();
        }
        if self.aborting.load(Ordering::SeqCst) {
            std::panic::resume_unwind(Box::new(Abort));
        }
        self.live_runs().remove(&t.run);
        let cwe = crate::core::unix_now_f();
        t.add_el(wall() - t0);
        let cchg = Self::ctl_diff(&cfp0, &self.ctl_fp());
        if !cchg.is_empty() {
            if self.in_unit().is_empty() {
                self.ev(k, Ev::CtlWrite, &cchg.join(" "));
            } else {
                self.ctl_obs(k, cws, cwe, &cchg);
            }
        }
        self.quarantine(k, &cchg);
        out(&format!(
            "pi-worker: {k} worker 返回 rc={rc}（不据此判成败，接着跑验收）"
        ));
        if rc == 2 || rc == 126 || rc == 127 {
            t.to(St::NoWorker(rc));
            self.stop(
                Rc::Usage.code(),
                "停下：worker 没跑起来",
                &format!(
                    "- 停在：{}\n- 原因：pi-worker 返回 {rc}（2=用法或 run_dir 状态不对，126/127=命令找不到或不可执行），模型没有被调起；具体报错在本任务日志里 worker 的输出。\n- 怎么继续：按报错修正命令或 run_dir 后，{RERUN_HINT}",
                    self.where_(k)
                ),
                &format!("fail {k}：会话没跑起来（返回 {rc}，模型没有被调起；报错见 log）"),
                Reason::at(Code::StartFailed, k),
            );
        }
        if rc == 75 {
            t.to(St::Busy);
            self.stop(
                Rc::Busy.code(),
                "停下：run_dir 被占用",
                &format!(
                    "- 停在：{}\n- 原因：pi-worker 返回 75——另一个 pi-worker（新跑或续问）正在写 {} 的会话，本链没有重试。\n- 怎么继续：等那个 worker 结束（或确认后停掉它），{RERUN_HINT}",
                    self.where_(k),
                    t.run
                ),
                &format!(
                    "fail {k}：run_dir 被另一个 pi-worker 会话占用（{}），等它结束后重发",
                    t.run
                ),
                Reason::at(Code::Busy, k),
            );
        }
    }

    fn msg_do(&self, k: &str) -> String {
        let t = self.tg(k);
        let mut head = if !t.udir.is_empty() {
            let n = self.units[&t.seg].len();
            let mut h = format!(
                "【段 {k}】整件事的第 {}/{} 段被拆成 {n} 个互不依赖的单位并行做，你只做 {k} 这一个单位；其他单位由别的 worker 同时在同一个工作目录里做，不要碰它们的文件，也不要提前做后面的段；做到这个单位的验收通过就停。这个单位专用的缓存 / 临时目录：{}（环境变量 PI_WORKER_UNIT_DIR）。",
                t.idx,
                self.total(),
                t.udir
            );
            let pf = format!("{}/{k}.paths", self.segs);
            if is_file(&pf) {
                let ptext = read_text(&pf).unwrap_or_default();
                let mut plines: Vec<&str> = ptext.split('\n').collect();
                if ptext.ends_with('\n') {
                    plines.pop();
                }
                let gl: String = plines
                    .iter()
                    .filter(|l| {
                        let s = l.trim_start_matches([' ', '\t']);
                        !(s.is_empty() || s.starts_with('#'))
                    })
                    .map(|l| format!("{l} "))
                    .collect();
                h += &format!(
                    "这个单位只许新增 / 修改 / 删除匹配下面这些 glob 的文件（相对 {}；动了别的文件整段算越界、不通过）：{gl}。",
                    self.workdir
                );
            }
            h
        } else if self.o.has_check {
            format!("【段 {k}】按契约完成全部工作，做到下面的验收通过就停。")
        } else {
            format!(
                "【段 {k}】这件事被切成 {} 段按顺序做，现在只做这一段（第 {}/{} 段），其他段不要提前做；做到这一段的验收通过就停。",
                self.total(),
                t.idx,
                self.total()
            )
        };
        if self.has_session(k) {
            if t.udir.is_empty() && t.idx != 1 {
                head += "前面的段已通过验收。";
            }
            return format!(
                "{head}\n\n这一段的说明（{}）全文：\n-----\n{}\n-----\n\n{}\n\n{}",
                t.md,
                cat_strip(&t.md),
                self.check_text(k),
                self.hole_text(k)
            );
        }
        format!(
            "{head}这一段的说明是最后一个附件（{}.md），前面的附件是整件事的契约。\n\n{}\n\n{}",
            k.rsplit('/').next().unwrap_or(k),
            self.check_text(k),
            self.hole_text(k)
        )
    }

    fn msg_retry(&self, k: &str, n: u64, fin: bool) -> String {
        let t = self.tg(k);
        let lead = if fin {
            "所有段做完后的终检发现这一段的验收不再通过（多半是后面的段改坏了它）"
        } else {
            "这一段的验收没通过"
        };
        let premise = if n >= 2 {
            "同一道验收已经连续没过：动手前，先用一句话写下前几次修复共同依赖的前提，找一个「前提不成立时结果会不同」的观察直接验证它；前提错了就换方向，不要在同一个前提上再修一次。\n\n"
        } else {
            ""
        };
        let log = format!("{}/checks/{k}.log", self.run);
        let tail = read_text(&log)
            .map(|x| tail_lines(&x, 40).trim_end_matches('\n').to_string())
            .unwrap_or_default();
        format!(
            "【段 {k}】{lead}（{}；第 {n}/{} 次重试）。先从下面的验收输出找出没过的原因，在根因处修（规则见 worker 须知：根因在范围外才打补丁并登记）；不要为了让验收通过去迁就它，也不要弄坏其他段已通过的产物。验收通过就停。\n\n{premise}这一段的说明：{}\n\n验收输出尾部（完整输出在 {log}）：\n-----\n{tail}\n-----\n\n{}\n\n{}",
            self.why(k),
            self.retries,
            t.md,
            self.check_text(k),
            self.hole_text(k)
        )
    }

    // ---- 一段 ----
    fn gate(&self, s: &str, changes: &str) {
        let gf = format!("{}/{s}.gate", self.segs);
        if !crate::core::exists(&gf) || crate::core::exists(&format!("{}/gates/{s}.ok", self.run)) {
            return;
        }
        match self.kind[s] {
            Kind::Serial => self.tg(s).to(St::Waiting),
            Kind::Par => {
                for k in &self.units[s] {
                    let t = self.tg(k);
                    if t.phase() == St::Todo {
                        t.to(St::Waiting);
                    }
                }
            }
        }
        let review = self.write_review(
            s,
            changes,
            &format!("touch {}", shq(&format!("{}/gates/{s}.ok", self.run))),
        );
        self.ev(s, Ev::Gate, &format!("缺 gates/{s}.ok"));
        let mut note = String::new();
        if let Ok(data) = fs::read(&gf)
            && !data.is_empty()
        {
            let b = &data[..data.len().min(500)];
            note = format!(
                "放行说明（{s}.gate）：{}",
                String::from_utf8_lossy(b).replace('\n', " ")
            );
        }
        let okf = format!("{}/gates/{s}.ok", self.run);
        self.stop(
            Rc::Gate.code(),
            &format!("停下：等人放行 {s}"),
            &format!(
                "- 停在：{s}（第 {}/{} 段）开始之前；之前的段都已通过验收。\n- 原因：这一段带 .gate，要人看过前面的产物再放行。{note}\n- 评审：{review}\n- 怎么继续：确认后执行 `touch '{okf}'`，然后{RERUN_HINT}",
                self.idx[s],
                self.total()
            ),
            &format!("waiting {s}：等人放行（见 gates/{s}.review.md；touch {} 后原样重发同一条命令）", shq(&okf)),
            Reason::at(Code::Gate, s),
        );
    }

    fn work(&self, k: &str) {
        let t = self.tg(k);
        t.to(St::Running);
        if self.has_session(k) {
            self.ev(k, Ev::Resume, "续问同一个 worker 做这一段");
        } else {
            self.ev(k, Ev::Start, "新起 worker");
        }
        self.call(k, &self.msg_do(k));
        let mut n: u64 = 0;
        loop {
            let v = self.check(k, "check");
            let stage = if n == 0 {
                "worker 做完后的验收".to_string()
            } else {
                format!("第 {n} 次重试后的验收")
            };
            match v {
                Verdict::Pass => break,
                Verdict::Unknown => self.unk(k, &stage),
                Verdict::Fail => {
                    self.hole_stop(k, &stage);
                    if n >= self.retries {
                        self.give_up(k, "做这一段时");
                    }
                    n += 1;
                    t.to(St::Retrying(format!("{n}/{}", self.retries)));
                    let more = if self.has_session(k) {
                        ""
                    } else {
                        "；还没有会话，重新新起"
                    };
                    self.ev(
                        k,
                        Ev::Retry,
                        &format!("{}，第 {n}/{} 次{more}", self.why(k), self.retries),
                    );
                    self.call(k, &self.msg_retry(k, n, false));
                }
            }
        }
        t.to(St::Passed);
        self.ev(
            k,
            Ev::Pass,
            &if n > 0 {
                format!("重试 {n} 次后")
            } else {
                String::new()
            },
        );
    }

    // ---- 子进程（经 Runner；链在收尾时不再起新的） ----
    fn run_proc(&self, name: &str, spec: Spec) -> i32 {
        let h = self.start_proc(name, spec);
        self.ctx.runner.wait(&h).rc()
    }

    fn start_proc(&self, name: &str, spec: Spec) -> crate::runner::Handle {
        // 查 aborting 与 start（返回时 pid 已登记进 runner）在 spawn_lock 里一起做；kill_all 先置 aborting 再拿这把锁列子进程——
        // 收尾时要么子进程已登记、被 kill_all 杀到，要么这里看到 aborting 不再起。不加锁时，查完 aborting、登记之前收到信号，
        // 收尾线程列不到这个刚起的 worker，链退出后它成了孤儿继续改工作区（steps S4 偶发）
        let _g = self.spawn_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.aborting.load(Ordering::SeqCst) {
            drop(_g);
            std::panic::resume_unwind(Box::new(Abort));
        }
        self.ctx.runner.start(name, spec).0
    }

    fn live_runs(&self) -> std::sync::MutexGuard<'_, std::collections::BTreeSet<String>> {
        self.live_runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn kill_all(&self) {
        let _g = self.spawn_lock.lock().unwrap_or_else(|e| e.into_inner());
        // 仅链自己起的句柄；Runner 先按父子关系快照回收，再由它 reap 根进程。
        // 这覆盖 worker/pi 另行 setsid 后脱离进程组的情况。
        self.ctx.runner.kill_all(3.0);
    }

    // ---- 钉住验收定义 ----
    fn def_files(&self, k: &str) -> [String; 6] {
        let t = self.tg(k);
        [
            t.md.clone(),
            t.chk.clone(),
            format!("{}/{k}.paths", self.segs),
            format!("{}/{}.gate", self.segs, t.seg),
            format!("{}/{}.pending", self.segs, t.seg),
            format!("{}/{}.discover", self.segs, t.seg),
        ]
    }

    fn discover(&self, k: &str) -> bool {
        self.hsum
            .contains_key(&format!("{}/{}.discover", self.segs, self.tg(k).seg))
    }
    fn pre_pass(&self, k: &str) {
        if self.discover(k) {
            self.ev(k, Ev::Pass, "发现段预检通过")
        } else {
            self.ev(k, Ev::Skip, "")
        }
    }
    // 终检只认本次快照；只重验不发布快照，回查最后一次 pass 的版本。
    fn discover_proof(&self, k: &str) -> bool {
        self.intact(k);
        let chain = read_text(&format!("{}/chain.tsv", self.run)).unwrap_or_default();
        let Some(tag) = chain.lines().rev().find_map(|line| {
            let row: Vec<_> = line.split('\t').collect();
            if row.len() == 4 && row[1] == k && row[2] == "pass" {
                Some(row[3])
            } else {
                None
            }
        }) else {
            return false;
        };
        let Some(id) = tag
            .split(' ')
            .next()
            .and_then(|s| s.strip_prefix("contract="))
        else {
            return false;
        };
        if !isnum(id) || (!self.ctx.contract.is_empty() && self.ctx.contract != id) {
            return false;
        }
        let index = read_text(&format!("{}/contracts/index.tsv", self.run)).unwrap_or_default();
        if !index.lines().any(|l| l.split('\t').nth(1) == Some(id)) {
            return false;
        }
        let root = format!("{}/contracts/{id}", self.run);
        let Some(raw) = read_text(&format!("{root}/manifest.tsv")) else {
            return false;
        };
        let mut manifest = HashMap::new();
        for line in raw.lines() {
            let Some((hash, path)) = line.split_once('\t') else {
                return false;
            };
            manifest.insert(path, hash);
        }
        let t = self.tg(k);
        self.def_files(k).iter().all(|p| {
            if let Some(&want) = manifest.get(p.as_str()) {
                crate::core::sha256_file(p).as_deref() == Some(want)
                    && crate::core::sha256_file(&format!("{root}/files{p}")).as_deref()
                        == Some(want)
            } else {
                !crate::core::lexists(p) && p != &t.md && p != &t.chk && !p.ends_with(".discover")
            }
        })
    }

    fn pin(&mut self) {
        let s = self.segs.clone();
        let mut fs_: Vec<String> = Vec::new();
        for suf in [".md", ".check", ".gate", ".pending", ".discover", ".paths"] {
            fs_.extend(files_with(&s, suf));
        }
        for (n, d) in list_dir(&s) {
            if d {
                for suf in [".md", ".check", ".paths"] {
                    fs_.extend(files_with(&format!("{s}/{n}"), suf));
                }
            }
        }
        for f in fs_ {
            let h = hfile(&f);
            self.hsum.insert(f, h);
        }
        self.pinned = true;
    }

    /// 这个段 / 单位的定义文件（及所属段的 .gate）与启动时一致；不一致 → 记 tamper、留标记、exit 73。
    fn intact(&self, k: &str) {
        let bad = self.tamper_mark(k);
        if bad.is_empty() {
            return;
        }
        self.stop(
            Rc::Tampered.code(),
            "停下：验收定义在运行中被改",
            &format!(
                "- 停在：{}\n- 原因：这些文件与链启动时不一样了（链启动后只有 worker 或别的进程会改它们）：{}\n- 怎么继续：看一眼改动（段目录在版本管理里就 git diff）。不是你要的就还原（或改成你认可的内容），重跑时标记自动解除；要接受 worker 的改动就删掉 {}/tampered。然后{RERUN_HINT}",
                self.where_(k),
                bad.join(" "),
                self.run
            ),
            &format!("fail {k}：验收定义在运行中被改"),
            Reason::at(Code::Tampered, k),
        );
    }

    /// 核对 k 的定义文件；有被改的 → 追加 tampered、记 tamper 事件、返回被改的文件（只重验直接 exit 73）。
    fn tamper_mark(&self, k: &str) -> Vec<String> {
        let mut bad = Vec::new();
        let mut rec = String::new();
        let ts = now_ts();
        for f in self.def_files(k) {
            let h = or_dash(hfile(&f));
            let h0 = self.hsum.get(&f).cloned().unwrap_or_default();
            if h0.is_empty() {
                if crate::core::exists(&f) {
                    bad.push(format!("{f}（启动时没有）"));
                    rec += &format!("{ts}\t{k}\t{f}\t-\t{h}\n");
                }
                continue;
            }
            if h != h0 {
                rec += &format!("{ts}\t{k}\t{f}\t{h0}\t{h}\n");
                bad.push(f);
            }
        }
        if bad.is_empty() {
            return bad;
        }
        if self.ctx.verify_only {
            err(&format!(
                "pi-worker: [只重验] 验收定义在重验期间被改（{}）；只重验不写 tampered / PROGRESS.md → exit 73",
                bad.join(" ")
            ));
            bail_rc(Rc::Tampered);
        }
        {
            let _g = self.wlock.lock().unwrap_or_else(|e| e.into_inner());
            let _ = crate::core::append_file(&format!("{}/tampered", self.run), rec.as_bytes());
        }
        self.tg(k).to(St::Tampered);
        self.ev(k, Ev::Tamper, &bad.join(" "));
        bad
    }

    /// 退出前全量核对：被改的定义文件追加进 tampered、chain.tsv 记 tamper；记了东西返回 true。
    fn sweep_defs(&self) -> bool {
        if !self.pinned || self.ctx.verify_only || !self.in_unit().is_empty() {
            return false;
        }
        let tp = format!("{}/tampered", self.run);
        let mut got: HashMap<String, String> = HashMap::new();
        for line in read_text(&tp).unwrap_or_default().split('\n') {
            let x = tab_fields(line);
            if x.len() >= 3 && !x[2].is_empty() {
                got.insert(x[2].clone(), x.get(4).cloned().unwrap_or_default());
            }
        }
        let ts = now_ts();
        let mut rec = String::new();
        let mut seen = std::collections::HashSet::new();
        let mut bad: Vec<String> = Vec::new();
        let mut keys: Vec<String> = Vec::new();
        let mut kf: HashMap<String, String> = HashMap::new();
        for k in &self.targets {
            let t = self.tg(k);
            let gate = format!("{}/{}.gate", self.segs, t.seg);
            for f in self.def_files(k) {
                if !seen.insert(f.clone()) {
                    continue;
                }
                let key = if f == gate { t.seg.clone() } else { k.clone() };
                let h = or_dash(hfile(&f));
                let h0 = or_dash(self.hsum.get(&f).cloned().unwrap_or_default());
                if h == h0 || got.get(&f).is_some_and(|g| *g == h) {
                    continue;
                }
                rec += &format!("{ts}\t{key}\t{f}\t{h0}\t{h}\n");
                let note = if h0 == "-" {
                    format!("{f}（启动时没有）")
                } else if h == "-" {
                    format!("{f}（被删）")
                } else {
                    f.clone()
                };
                bad.push(note.clone());
                if !kf.contains_key(&key) {
                    keys.push(key.clone());
                }
                kf.entry(key).or_default().push_str(&format!("{note} "));
            }
        }
        if rec.is_empty() {
            return false;
        }
        let _ = crate::core::append_file(&tp, rec.as_bytes());
        for key in keys {
            let note = flat(&format!("退出前核对：{}", kf[&key].trim_end_matches(' ')));
            self.append_chain(&format!("{ts}\t{key}\ttamper\t{note}\n"));
        }
        err(&format!(
            "pi-worker: 退出前核对——这些验收定义与链启动时不一样（已记入 {tp}，退出码不变；下次启动时仍是这一版 → exit 73）：{}",
            bad.join(" ")
        ));
        let mut m = self.mu();
        if !m.stop_text.is_empty() {
            m.stop_text.push('\n');
        }
        m.stop_text += &format!(
            "- 退出前核对：这些验收定义与链启动时不一样了（多半是 worker 改的），已记入 {tp}：{}。下次启动时仍是这一版 → exit 73；不是你要的就还原（或改成你认可的内容），重跑时标记自动解除；要接受改动就删掉 {tp}。",
            bad.join(" ")
        );
        true
    }

    /// 启动时逐行判 tampered：仍是被改成的那版 → 73；全部解除 → 挪走、记 tamper-cleared。
    fn tamper_start(&self, on_blocked: impl FnOnce()) {
        let tp = format!("{}/tampered", self.run);
        if !crate::core::exists(&tp) {
            return;
        }
        let (mut t_open, mut t_done, mut t_segs): (Vec<String>, Vec<String>, Vec<String>) =
            (vec![], vec![], vec![]);
        let mut t_first = String::new();
        for line in read_text(&tp).unwrap_or_default().split('\n') {
            if line.trim_matches('\t').is_empty() {
                continue;
            }
            let x = tab_fields(line);
            let g = |i: usize| x.get(i).cloned().unwrap_or_default();
            let (ts_, seg, tf, h0, h1) = (g(0), g(1), g(2), g(3), g(4));
            let rest = x.len() > 5;
            if format!("{ts_}{seg}{tf}").is_empty() {
                continue;
            }
            if t_first.is_empty() {
                t_first = seg.clone();
            }
            if h1.is_empty() || rest {
                let who = if tf.is_empty() { &seg } else { &tf };
                t_open.push(format!("{who}（旧格式记录，判不了）"));
                continue;
            }
            let now = or_dash(hfile(&tf));
            if now == h1 {
                t_open.push(tf);
            } else if now == h0 {
                t_done.push(format!("{tf}：已还原"));
            } else if now == "-" {
                t_done.push(format!("{tf}：人改过（已删除）"));
            } else {
                t_done.push(format!("{tf}：人改过"));
            }
            if !t_segs.contains(&seg) {
                t_segs.push(seg);
            }
        }
        if !t_open.is_empty() || t_done.is_empty() {
            if t_open.is_empty() {
                t_open.push("（tampered 里没有可判的记录）".into());
            }
            on_blocked();
            err(&format!(
                "pi-worker: 上次运行中验收定义被改过（见 {tp}），这些文件仍是被改成的那一版：{}。",
                t_open.join("、")
            ));
            err(&format!(
                "  不是你要的改动 → 还原它（或改成你认可的内容）后重跑，标记自动解除；要接受 worker 的改动 → 删掉 {tp} 再重跑 → exit 73"
            ));
            let seg = t_first.split('/').next().unwrap_or("");
            self.ctx.say_verdict(
                &format!("fail {seg}：验收定义在运行中被改"),
                &Reason::at(Code::Tampered, seg),
            );
            bail_rc(Rc::Tampered);
        }
        if self.ctx.verify_only {
            out(&format!(
                "pi-worker: [只重验] {tp} 里的改动都已解除（{}）；只重验不清除标记，下次正常启动时清除",
                t_done.join("；")
            ));
            return;
        }
        let mut to = format!("{tp}.resolved-{}", now_compact());
        if crate::core::exists(&to) {
            to = format!("{to}-{}", std::process::id());
        }
        let _ = fs::rename(&tp, &to);
        let note = flat(&t_done.join("；"));
        self.append_chain(&format!(
            "{}\t{}\t{}\t{note}（标记挪到 {}）\n",
            now_ts(),
            t_segs.join(","),
            Ev::TamperCleared.as_str(),
            crate::core::basename(&to)
        ));
        out(&format!(
            "pi-worker: 上次运行中被改的验收定义都已处理（{note}），标记挪到 {to}，照常启动"
        ));
    }

    // ---- 写权限埋点（隔离伪造放行，其余只记录） ----
    fn ctl_fp(&self) -> BTreeMap<String, String> {
        let mut res = BTreeMap::new();
        for top in ["gates", "oob", "one-segs", "contracts"] {
            let mut stack = vec![format!("{}/{top}", self.run)];
            while let Some(d) = stack.pop() {
                let Ok(rd) = fs::read_dir(&d) else { continue };
                for e in rd.flatten() {
                    let p = format!("{d}/{}", e.file_name().to_string_lossy());
                    if top == "gates" && d == format!("{}/gates", self.run) && p.ends_with(".ok") {
                        if let Ok(m) = fs::symlink_metadata(&p) {
                            let hash = if m.is_file() {
                                crate::core::sha256_file(&p).unwrap_or_default()
                            } else {
                                String::new()
                            };
                            res.insert(
                                p[self.run.len() + 1..].to_string(),
                                format!(
                                    "{}:{}:{}:{}:{}:{hash}",
                                    m.ino(),
                                    m.mtime(),
                                    m.mtime_nsec(),
                                    m.ctime(),
                                    m.ctime_nsec()
                                ),
                            );
                        }
                    } else if e.file_type().is_ok_and(|t| t.is_dir()) {
                        stack.push(p);
                    } else if is_file(&p)
                        && let Some(h) = crate::core::sha256_file(&p)
                    {
                        res.insert(p[self.run.len() + 1..].to_string(), h);
                    }
                }
            }
        }
        res
    }

    fn ctl_diff(a: &BTreeMap<String, String>, b: &BTreeMap<String, String>) -> Vec<String> {
        let mut ch: Vec<String> = a
            .iter()
            .filter(|(n, h)| b.get(*n) != Some(h))
            .map(|(n, _)| n.clone())
            .collect();
        ch.extend(b.keys().filter(|n| !a.contains_key(*n)).cloned());
        sorted_bytes(ch)
    }

    fn ctl_obs(&self, k: &str, ws: f64, we: f64, files: &[String]) {
        let mut o = String::new();
        for p in files {
            let mut q = format!("{}/{p}", self.run);
            let mut t = "-".to_string();
            loop {
                if let Ok(m) = fs::metadata(&q) {
                    let ns = m.mtime() as f64 * 1e9 + m.mtime_nsec() as f64;
                    t = format!("{:.6}", ns / 1e9);
                    break;
                }
                if q.trim_end_matches('/') == self.run.trim_end_matches('/') {
                    break;
                }
                q = crate::core::dirname(&q);
            }
            o += &format!("{ws:.6}\t{we:.6}\t{}\t{t}\n", p.replace('\t', " "));
        }
        let _ = crate::core::append_file(&format!("{}/checks/{k}.ctl", self.run), o.as_bytes());
    }

    fn ctl_resolve(&self, seg: &str, pre: &str) {
        let d = format!("{}/checks/{seg}", self.run);
        let files = sorted_bytes(files_with(&d, ".ctl"));
        type Who = (String, f64, f64);
        let mut obs: BTreeMap<(String, String), Vec<Who>> = BTreeMap::new();
        for fnm in &files {
            let b = crate::core::basename(fnm);
            let u = format!("{seg}/{}", &b[..b.len() - 4]);
            for line in read_text(fnm).unwrap_or_default().lines() {
                let x: Vec<&str> = line.split('\t').collect();
                if x.len() != 4 {
                    continue;
                }
                let (Ok(ws), Ok(we)) = (x[0].parse::<f64>(), x[1].parse::<f64>()) else {
                    continue;
                };
                obs.entry((x[2].to_string(), x[3].to_string()))
                    .or_default()
                    .push((u.clone(), ws, we));
            }
        }
        let mut blame: BTreeMap<String, BTreeMap<String, BTreeSet<String>>> = BTreeMap::new();
        for ((p, tt), who) in &obs {
            let tc = tt.parse::<f64>().ok();
            let cand: Vec<&Who> = who
                .iter()
                .filter(|w| tc.is_some_and(|c| w.1 <= c && c <= w.2))
                .collect();
            let Some(tcv) = tc.filter(|_| !cand.is_empty()) else {
                for w in who {
                    blame
                        .entry(w.0.clone())
                        .or_default()
                        .entry(p.clone())
                        .or_default();
                }
                continue;
            };
            let mut pick = cand[0];
            for w in &cand[1..] {
                if w.2 - tcv < pick.2 - tcv {
                    pick = w;
                }
            }
            let others: Vec<String> = cand
                .iter()
                .filter(|w| w.0 != pick.0)
                .map(|w| w.0.clone())
                .collect();
            blame
                .entry(pick.0.clone())
                .or_default()
                .entry(p.clone())
                .or_default()
                .extend(others);
        }
        for (u, m) in &blame {
            let parts: Vec<String> = m
                .iter()
                .map(|(p, o)| {
                    if o.is_empty() {
                        p.clone()
                    } else {
                        let v: Vec<&str> = o.iter().map(String::as_str).collect();
                        format!("{p}（同期在跑、排除不了：{}）", v.join(","))
                    }
                })
                .collect();
            self.ev(u, Ev::CtlWrite, &format!("{pre}{}", parts.join(" ")));
        }
        for f in files {
            crate::core::rm(&f);
        }
    }

    // ---- 并行段 ----
    fn unit(&self, k: &str) -> Option<i32> {
        IN_UNIT.with(|u| *u.borrow_mut() = k.to_string());
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.work(k)));
        let rc = match r {
            Ok(()) => Some(0),
            Err(p) => {
                if let Some(b) = p.downcast_ref::<Bail>() {
                    Some(b.0)
                } else if p.downcast_ref::<Abort>().is_some() {
                    None
                } else {
                    Some(1)
                }
            }
        };
        if let Some(rc) = rc
            && !self.aborting.load(Ordering::SeqCst)
        {
            let _ = fs::write(format!("{}/checks/{k}.rc", self.run), format!("{rc}\n"));
        }
        rc
    }

    fn rc_of(&self, k: &str) -> Option<i32> {
        read_text(&format!("{}/checks/{k}.rc", self.run)).and_then(|t| t.trim().parse().ok())
    }

    fn group(&self, s: &str, changes: &str) {
        let us = self.units[s].clone();
        let base = format!("{}/oob/{s}.json", self.run);
        let mut pend: Vec<String> = Vec::new();
        let mut pf: Vec<String> = Vec::new();
        let mut bad: Vec<String> = Vec::new();
        let mut unks: Vec<String> = Vec::new();
        let mut fails: Vec<String> = Vec::new();
        let mut whys: Vec<(String, i32, Code)> = Vec::new();
        let mut worst = 0;
        let _ = fs::create_dir_all(format!("{}/checks/{s}", self.run));
        self.ctl_resolve(s, "上次运行中途退出、没来得及归属的观测：");
        for k in &us {
            let t = self.tg(k);
            let _ = fs::create_dir_all(&t.udir);
            crate::core::rm(&format!("{}/checks/{k}.hole", self.run));
            t.to(St::Checking);
            self.progress();
            match self.check(k, "precheck") {
                Verdict::Pass => {
                    t.to(St::Skipped);
                    self.pre_pass(k);
                }
                Verdict::Unknown => {
                    t.to(St::Unknown);
                    let ln = self.lastline(k);
                    let tail = if ln.is_empty() {
                        String::new()
                    } else {
                        format!("；最后一行：{ln}")
                    };
                    self.ev(k, Ev::Unknown, &format!("开工前的预检：验收 exit 77{tail}"));
                    bad.push(k.clone());
                    unks.push(k.clone());
                    whys.push((k.clone(), 77, Code::CheckUnknown));
                    worst = worse(worst, 77);
                }
                Verdict::Fail => {
                    let h = self.hole_new(k);
                    if h.is_empty() {
                        t.to(St::Todo);
                        pend.push(k.clone());
                    } else {
                        t.to(St::Hole);
                        let _ =
                            fs::write(format!("{}/checks/{k}.hole", self.run), format!("{h}\n"));
                        self.ev(k, Ev::Unknown, &format!("开工前的预检（上次运行里 worker 报了验收漏洞，链没来得及停下就中断了）：验收没过，worker 报告验收漏洞（{h}）"));
                        bad.push(k.clone());
                        unks.push(k.clone());
                        whys.push((k.clone(), 77, Code::Hole));
                        worst = worse(worst, 77);
                    }
                }
            }
            let pfile = format!("{}/{k}.paths", self.segs);
            if is_file(&pfile) {
                pf.push(pfile);
            }
        }
        if !pend.is_empty() {
            self.gate(s, changes);
            if !pf.is_empty() && !crate::core::exists(&base) {
                let _ = fs::create_dir_all(format!("{}/oob", self.run));
                oob::snap(&base, &self.workdir, &self.run, &self.segs);
            }
            std::thread::scope(|sc| {
                let (tx, rx) = mpsc::channel::<()>();
                let reap = |running: &mut usize| {
                    let _ = rx.recv();
                    *running -= 1;
                    self.progress();
                };
                let mut running_ref = 0usize;
                for k in &pend {
                    while running_ref >= self.jobs {
                        reap(&mut running_ref);
                    }
                    for suf in [".st", ".rc", ".hole"] {
                        crate::core::rm(&format!("{}/checks/{k}{suf}", self.run));
                    }
                    self.tg(k).to(St::Running);
                    let tx = tx.clone();
                    let k = k.clone();
                    sc.spawn(move || {
                        self.unit(&k);
                        let _ = tx.send(());
                    });
                    running_ref += 1;
                    self.progress();
                }
                while running_ref > 0 {
                    reap(&mut running_ref);
                }
            });
            self.ctl_resolve(s, "");
            // 组结束时把通过的单位的定义再核对一遍（Python 版加的，Rust 版同）：兄弟单位的 worker 可能在它验收之后才改它的定义
            for k in &us {
                if pend.contains(k) {
                    if self.rc_of(k) != Some(0) {
                        continue;
                    }
                    if !self.tamper_mark(k).is_empty() {
                        let _ = fs::write(format!("{}/checks/{k}.rc", self.run), "73\n");
                        self.tg(k).stopped_for(Code::Tampered);
                    }
                } else if !bad.contains(k) && !self.tamper_mark(k).is_empty() {
                    bad.push(k.clone());
                    fails.push(k.clone());
                    whys.push((k.clone(), 73, Code::Tampered));
                    worst = worse(worst, 73);
                }
            }
            for k in &pend {
                let rc = self.rc_of(k).unwrap_or(70);
                if rc == 0 {
                    continue;
                }
                if ![2, 75, 71, 73, 77].contains(&rc) {
                    self.tg(k).to(St::Crashed(rc));
                }
                bad.push(k.clone());
                if rc == 77 {
                    unks.push(k.clone());
                } else {
                    fails.push(k.clone());
                }
                // 没留下原因 = 单位线程异常退出，验收没有结论
                let why = self.tg(k).why().unwrap_or(Code::StartFailed);
                whys.push((k.clone(), rc, why));
                worst = worse(worst, rc);
            }
        }
        let mut files: Vec<String> = Vec::new();
        if crate::core::exists(&base) {
            if !pf.is_empty() {
                files = oob::diff(&base, &pf, &self.workdir, &self.run, &self.segs);
            }
            if !files.is_empty() {
                worst = worse(worst, 71);
                self.ev(
                    s,
                    Ev::Oob,
                    &format!(
                        "{} 个文件不在任何单位的 .paths 里：{}",
                        files.len(),
                        files.join(" ")
                    ),
                );
            } else if bad.is_empty() {
                crate::core::rm(&base);
            }
        }
        if worst == 0 {
            return;
        }
        let why = group_reason(s, worst, &whys, !files.is_empty());
        self.group_stop(s, &us, &bad, &unks, &fails, &files, &base, worst, why);
    }

    #[allow(clippy::too_many_arguments)]
    fn group_stop(
        &self,
        s: &str,
        us: &[String],
        bad: &[String],
        unks: &[String],
        fails: &[String],
        files: &[String],
        base: &str,
        worst: i32,
        why: Reason,
    ) -> ! {
        let run = &self.run;
        let uhole: Vec<String> = unks
            .iter()
            .filter(|k| {
                fs::metadata(format!("{run}/checks/{k}.hole"))
                    .is_ok_and(|m| m.is_file() && m.len() > 0)
            })
            .cloned()
            .collect();
        let u77: Vec<String> = unks
            .iter()
            .filter(|k| !uhole.contains(k))
            .cloned()
            .collect();
        let mut lbl = String::new();
        if !u77.is_empty() {
            lbl += " / 判不了";
        }
        if !uhole.is_empty() {
            lbl += " / 报告验收漏洞";
        }
        let mut txt = format!(
            "- 停在：{s}（第 {}/{} 段，并行段，共 {} 个单位）；后面的段没做。",
            self.idx[s],
            self.total(),
            us.len()
        );
        let nf = files.len();
        let hole1 = |k: &str| {
            cat_strip(&format!("{run}/checks/{k}.hole"))
                .split('\n')
                .next()
                .unwrap_or("")
                .to_string()
        };
        let short = |ks: &[String]| {
            ks.iter()
                .map(|k| match k.split_once('/') {
                    Some((_, b)) => b.to_string(),
                    None => k.clone(),
                })
                .collect::<Vec<_>>()
                .join(" ")
        };
        if !bad.is_empty() {
            txt += &format!("\n- 没过{lbl}的单位（{} 个；其余单位已通过）：", bad.len());
            for k in bad {
                let t = self.tg(k);
                txt += &format!(
                    "\n  - {k}：{}。验收输出：{run}/checks/{k}.log；它的 worker 在 {}",
                    t.st_text(),
                    t.run
                );
            }
            txt += &format!(
                "\n- 怎么继续：看验收输出判断是活没做对还是验收写错了；修好（改产物 / 改单位的 .md 或 .check）后{RERUN_HINT} 重跑只让没过的单位各自的 worker 续问接着做，重试次数重新计。"
            );
            if worst == 2 {
                txt += "\n- 有单位的 worker 没跑起来（pi-worker 返回 2/126/127，模型没被调起）：按本任务日志里 worker 的报错修正命令或 run_dir。";
            }
            if worst == 73 {
                txt += &format!(
                    "\n- 有单位的验收定义在运行中被改（见 {run}/tampered）：看一眼改动，不是你要的就还原（或改成你认可的内容），重跑时标记自动解除；要接受 worker 的改动就删掉 {run}/tampered 后再重跑。"
                );
            }
            if worst == 75 {
                txt += "\n- 有单位的 run_dir 被另一个 pi-worker 占用（返回 75）：等它结束或确认后停掉它。";
            }
            for k in &uhole {
                txt += &format!(
                    "\n- {k}：worker 报告验收漏洞（{}），漏洞记录 {}。看漏洞是否成立——成立就改它的 .check 后{RERUN_HINT} 不成立就把你的判断写进它的 .md（{}）后原样重发。",
                    hole1(k),
                    self.hole_path(k),
                    self.tg(k).md
                );
            }
            for k in &u77 {
                let h = self.hole_new(k);
                if !h.is_empty() {
                    txt += &format!(
                        "\n- 另：{k} 验收判不了，它的 worker 同时报告了验收漏洞（{h}），漏洞记录 {}。判不了优先；重发前也看一下这条漏洞是否成立——重发后它算旧行，不会再拦。",
                        self.hole_path(k)
                    );
                }
            }
            if !u77.is_empty() {
                txt += &format!(
                    "\n- 判不了的单位（验收 exit 77：{}）没有调模型、没有重试：多半是环境 / 凭证 / 依赖服务的问题，不是活没做对，不要让 worker 改产物迁就验收；看各自的验收输出（checks/{s}/<单位名>.log），修好环境后{RERUN_HINT}",
                    u77.join(" ")
                );
            }
        }
        if !files.is_empty() {
            txt += &format!(
                "\n- 越界（{nf} 个文件在这一段期间被新增 / 修改 / 删除，但不匹配组内任何单位的 .paths）："
            );
            let shown: Vec<String> = files.iter().take(50).map(|f| format!("  - {f}")).collect();
            txt += &format!("\n{}", shown.join("\n"));
            if nf > 50 {
                txt += &format!("\n  - ……共 {nf} 个");
            }
            txt += &format!(
                "\n- 越界怎么处理：确认无害就把它加进某个单位的 .paths 或还原后重跑；重跑时仍按这次记下的基线（{base}）检查，直到不再越界。确认要以当前工作区为新基线就删掉这个基线文件。"
            );
        }
        let mut vd;
        if worst == 77 {
            if uhole.len() == 1 && u77.is_empty() {
                vd = format!(
                    "unknown {}：worker 报告验收漏洞（{}）",
                    uhole[0],
                    hole1(&uhole[0])
                );
            } else if u77.len() == 1 && uhole.is_empty() {
                let ln = self.lastline(&u77[0]);
                vd = format!(
                    "unknown {}：验收判不了（{}）",
                    u77[0],
                    if ln.is_empty() { "验收 exit 77" } else { &ln }
                );
            } else {
                vd = format!("unknown {s}：");
                if !u77.is_empty() {
                    vd += &format!("{} 个单位验收判不了（{}）", u77.len(), short(&u77));
                }
                if !uhole.is_empty() {
                    if !u77.is_empty() {
                        vd += "、";
                    }
                    vd += &format!(
                        "{} 个单位 worker 报告验收漏洞（{}）",
                        uhole.len(),
                        short(&uhole)
                    );
                }
            }
            if !fails.is_empty() {
                vd += &format!("；另有 {} 个单位没过（{}）", fails.len(), short(fails));
            }
        } else if worst == 73 {
            vd = format!("fail {s}：验收定义在运行中被改");
        } else if bad.len() == 1 {
            vd = format!("fail {}：{}", bad[0], self.tg(&bad[0]).st_text());
        } else if bad.len() > 1 {
            vd = format!("fail {s}：{} 个单位没过（{}）", bad.len(), short(bad));
        } else {
            vd = format!("fail {s}：");
        }
        if !files.is_empty() {
            if !bad.is_empty() {
                vd += "；";
            }
            let first5: Vec<&str> = files.iter().take(5).map(String::as_str).collect();
            vd += &format!(
                "{nf} 个文件越界（不在任何单位的 .paths 里）：{}{}",
                first5.join(" "),
                if nf > 5 { " " } else { "" }
            );
        }
        if worst == 77 && files.is_empty() && fails.is_empty() {
            let mut lb = if u77.is_empty() {
                String::new()
            } else {
                format!("有单位{UNK_ST}")
            };
            if !uhole.is_empty() {
                if !lb.is_empty() {
                    lb += "、";
                }
                lb += "有单位 worker 报告验收漏洞";
            }
            self.stop(
                Rc::Unknown.code(),
                &format!("停下：并行段 {s} {lb}"),
                &txt,
                &vd,
                why,
            );
        }
        let oobt = if files.is_empty() {
            ""
        } else {
            "（有越界文件）"
        };
        self.stop(
            worst,
            &format!("停下：并行段 {s} 没通过{oobt}"),
            &txt,
            &vd,
            why,
        )
    }

    // ---- 只重验 ----
    fn verify_only_run(&self) -> ! {
        let (mut nfail, mut nunk) = (0, 0);
        for k in &self.targets {
            let t = self.tg(k);
            if !t.udir.is_empty() {
                let _ = fs::create_dir_all(format!("{}/checks/{}", self.run, t.seg));
                let _ = fs::create_dir_all(&t.udir);
            }
            let (e, r) = if self.discover(k)
                && !self
                    .hsum
                    .contains_key(&format!("{}/{k}.pending", self.segs))
            {
                if self.discover_proof(k) {
                    (Ev::RecheckPass, "发现段沿用".to_string())
                } else {
                    nfail += 1;
                    (
                        Ev::RecheckFail,
                        "发现段缺少通过记录或契约快照不符".to_string(),
                    )
                }
            } else {
                match self.check(k, "recheck") {
                    Verdict::Pass => (Ev::RecheckPass, "通过".to_string()),
                    Verdict::Unknown => {
                        nunk += 1;
                        (Ev::RecheckUnknown, UNK_ST.to_string())
                    }
                    Verdict::Fail => {
                        nfail += 1;
                        (Ev::RecheckFail, format!("没过（{}）", self.why(k)))
                    }
                }
            };
            self.append_chain(&format!("{}\t{k}\t{}\t{r}\n", now_ts(), e.as_str()));
            out(&format!(
                "pi-worker: [只重验] {k}：{r}（验收输出 {}/checks/{k}.log）",
                self.run
            ));
            if e != Ev::RecheckPass {
                let ln = self.lastline(k);
                if !ln.is_empty() {
                    out(&format!("    最后一行：{ln}"));
                }
            }
        }
        if nunk > 0 {
            out(&format!(
                "pi-worker: 只重验——{nunk} 个判不了、{nfail} 个没过 → exit 77"
            ));
            bail_rc(Rc::Unknown);
        }
        if nfail > 0 {
            out(&format!("pi-worker: 只重验——{nfail} 个没过 → exit 71"));
            bail_rc(Rc::Fail);
        }
        out(&format!(
            "pi-worker: 只重验——全部 {} 个验收通过 → exit 0",
            self.targets.len()
        ));
        bail(0)
    }

    // ---- 主循环与终检（装好信号与退出收尾之后） ----
    fn main(&self) -> ! {
        let rfd = sig::install();
        std::thread::scope(|sc| {
            if let Some(rfd) = rfd {
                sc.spawn(move || {
                    let n = sig::wait(rfd);
                    if n <= 0 {
                        return;
                    }
                    let mut done = self.exit_guard.lock().unwrap_or_else(|e| e.into_inner());
                    if *done {
                        return;
                    }
                    *done = true;
                    sig::ignore_all();
                    let rc = 128 + n;
                    self.on_exit(rc, sig::name(n));
                    crate::metrics::finish(rc);
                    let _ = std::io::Write::flush(&mut std::io::stdout());
                    std::process::exit(rc);
                });
            }
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.main_loop()));
            let rc = match r {
                Ok(never) => match never {},
                Err(p) => {
                    if let Some(b) = p.downcast_ref::<Bail>() {
                        b.0
                    } else {
                        1
                    }
                }
            };
            let mut done = self.exit_guard.lock().unwrap_or_else(|e| e.into_inner());
            if *done {
                // 信号线程在收尾，等它退出进程
                drop(done);
                loop {
                    std::thread::park();
                }
            }
            *done = true;
            sig::ignore_all();
            self.on_exit(rc, "");
            crate::metrics::finish(rc);
            let _ = std::io::Write::flush(&mut std::io::stdout());
            // 不等还在收尾的线程（子进程组已杀）
            std::process::exit(rc);
        })
    }

    fn on_exit(&self, rc: i32, sig_name: &str) {
        let signal = !sig_name.is_empty();
        if signal {
            self.aborting.store(true, Ordering::SeqCst);
        }
        let mut redo = false;
        {
            let mut m = self.mu();
            if signal || m.overall == "进行中" {
                m.overall = if sig_name.is_empty() {
                    format!("已中断：链进程中途退出（退出码 {rc}）")
                } else {
                    format!("已中断：链进程中途退出（收到 SIG{sig_name}）")
                };
                m.stop_text = format!(
                    "- 链不在跑了，上表里“进行中 / 待做”的段没有做完；已通过的不受影响。\n- 怎么继续：{RERUN_HINT}"
                );
                redo = true;
            }
        }
        if signal {
            self.kill_all();
        }
        if self.sweep_defs() || redo {
            self.progress_locked(&self.mu());
        }
        if signal {
            // kill_all 在 pi 退出后随即 KILL 会话进程，它多半来不及自己打码；进度已写好，这里补做
            let files: Vec<String> = self
                .live_runs()
                .iter()
                .flat_map(|r| crate::redact::last_files(r))
                .collect();
            crate::redact::files(&self.ctx.self_path, &files);
        }
    }

    fn main_loop(&self) -> std::convert::Infallible {
        let mut base = None;
        for (i, s) in self.names.iter().enumerate() {
            let changes = self.review_changes(base);
            base = self.review_start(i);
            if self.kind[s] == Kind::Serial
                && self
                    .hsum
                    .contains_key(&format!("{}/{s}.pending", self.segs))
            {
                self.intact(s);
                self.pending_stop(s, &changes);
            }
            match self.kind[s] {
                Kind::Par => {
                    self.group(s, &changes);
                    continue;
                }
                Kind::Serial => {}
            }
            let t = self.tg(s);
            t.to(St::Checking);
            self.progress();
            match self.check(s, "precheck") {
                Verdict::Pass => {
                    t.to(St::Skipped);
                    self.pre_pass(s);
                    continue;
                }
                Verdict::Unknown => self.unk(s, "开工前的预检"),
                Verdict::Fail => self.hole_stop(
                    s,
                    "开工前的预检（上次运行里 worker 报了验收漏洞，链没来得及停下就中断了）",
                ),
            }
            self.gate(s, &changes);
            self.work(s);
        }
        let mut fixed: HashMap<String, u64> = HashMap::new();
        loop {
            let mut bad = String::new();
            let mut reused = String::new();
            for k in &self.targets {
                if self.discover(k) {
                    if self.discover_proof(k) {
                        self.ev(
                            k,
                            Ev::Skip,
                            &format!("发现段沿用 contract={}", self.ctx.contract),
                        );
                        continue;
                    }
                    self.ev(k, Ev::FinalFail, "发现段缺少通过记录或契约快照不符");
                    self.stop(
                        71,
                        &format!("停下：发现段核对失败 {k}"),
                        &format!("- {k}：缺少通过记录或契约快照不符"),
                        &format!("fail {k}：发现段缺少通过记录或契约快照不符"),
                        Reason::at(Code::DiscoverMismatch, k),
                    );
                }
                let reuse_fp = self.mu().reuse_fp.clone();
                if *k == self.last_t && !reuse_fp.is_empty() && self.wfp() == reuse_fp {
                    self.intact(k);
                    reused = k.clone();
                    continue;
                }
                match self.check(k, "final") {
                    Verdict::Pass => continue,
                    Verdict::Unknown => self.unk(k, "终检"),
                    Verdict::Fail => bad = k.clone(),
                }
                break;
            }
            if bad.is_empty() {
                if !reused.is_empty() {
                    out(&format!(
                        "pi-worker: 终检沿用 {reused} 刚才的通过结果（之后工作目录指纹未变），没有重跑它的验收"
                    ));
                }
                let mut note = format!("全部 {} 段验收通过", self.total());
                if !reused.is_empty() {
                    note += &format!("（{reused} 沿用刚才的通过结果：工作目录指纹未变，没有重跑）");
                }
                self.ev(&self.names[self.total() - 1], Ev::FinalPass, &note);
                self.finish_progress("已完成：终检全部通过", "");
                out("pi-worker: 终检全部通过 → exit 0");
                self.ctx.say_verdict("pass", &Reason::new(Code::Passed));
                bail_rc(Rc::Ok);
            }
            let t = self.tg(&bad);
            t.to(St::FinalFixing);
            self.ev(&bad, Ev::FinalFail, &self.why(&bad));
            let mut ok = false;
            while fixed.get(&bad).copied().unwrap_or(0) < self.retries {
                let n = fixed.get(&bad).copied().unwrap_or(0) + 1;
                fixed.insert(bad.clone(), n);
                self.ev(
                    &bad,
                    Ev::Retry,
                    &format!("终检修复，{}，第 {n}/{} 次", self.why(&bad), self.retries),
                );
                self.call(&bad, &self.msg_retry(&bad, n, true));
                match self.check(&bad, "check") {
                    Verdict::Pass => ok = true,
                    Verdict::Unknown => self.unk(&bad, "终检修复后的验收"),
                    Verdict::Fail => self.hole_stop(&bad, "终检修复后的验收"),
                }
                if ok {
                    break;
                }
            }
            if !ok {
                self.give_up(&bad, "终检修复");
            }
            t.to(St::PassedFinal);
            self.ev(&bad, Ev::Pass, "终检修复后通过，重新终检");
        }
    }
}

/// 内容没变就不重写（bash 版 put）。
fn put(p: &str, content: &str) {
    let want = format!("{content}\n");
    if read_text(p).is_some_and(|t| t == want) {
        return;
    }
    let _ = fs::write(p, want);
}

pub fn chain_main(mut ctx: Ctx, o: Opts, rest: &[String]) -> ! {
    if !ctx.vfile.is_empty() {
        // 同一个任务里先前的命令留下的结论不算本次的
        crate::core::rm(&ctx.vfile);
        crate::core::rm(&format!("{}.src", ctx.vfile));
    }
    if !ctx.report.is_empty() {
        ctx.die2("--report 只用于不带验收的一次会话与 resume（带验收时产物由验收命令判）");
    }
    if o.has_check && o.has_segs {
        ctx.die2("--check 与 --segs 不能同时给（--check 是只有一段的简写；按段做就把验收写成段目录里的 .check）");
    }
    if rest.is_empty() {
        err(crate::cli::usage());
        ctx.say_verdict("fail 用法错误：缺 run_dir", &Reason::new(Code::Usage));
        bail_rc(Rc::Usage);
    }
    let mut o = o;
    if o.timeout.is_empty() {
        o.timeout = "3600".into();
    }
    if !(isnum(&o.timeout) && isnum(&o.check_timeout) && isnum(&o.retries)) {
        ctx.die2("--timeout / --check-timeout / --retries 须为非负整数");
    }
    if !(isnum(&o.jobs) && o.jobs.parse::<u64>().is_ok_and(|j| j >= 1)) {
        ctx.die2("--jobs 须为正整数");
    }
    let (run0, files) = (&rest[0], &rest[1..]);
    if files.iter().any(|f| f == "--") {
        ctx.die2("带验收模式不接 -- \"附加指令\"：要说的话写进契约或段说明");
    }
    let mut segs = String::new();
    let mut user_segs = String::new();
    if o.has_check {
        if files.is_empty() {
            ctx.die2("--check 至少要一个契约文件（pi-worker --check '<验收命令>' <run_dir> <契约.md>...）");
        }
    } else {
        if !is_dir(&o.segs) {
            ctx.die2(&format!("段目录不存在：{}", o.segs));
        }
        segs = cd_pwd(&o.segs);
        user_segs = segs.clone();
    }
    let mut workdir = logical_cwd();
    if !o.d.is_empty() {
        if !is_dir(&o.d) {
            ctx.die2(&format!("--dir 不存在：{}", o.d));
        }
        workdir = cd_pwd(&o.d);
    }
    let mut contracts: Vec<String> = Vec::new();
    for f in files {
        if is_dir(f) && o.has_check {
            ctx.die2(&format!(
                "契约要的是文件，{f} 是目录（--check 与段目录不能同时给；按段做用 --segs <段目录>）"
            ));
        }
        if !is_file(f) {
            ctx.die2(&format!("契约文件不存在：{f}"));
        }
        contracts.push(file_abs(f));
    }
    if std::env::var("PI_WORKER_ALLOW_CONTROL_IN_DIR").unwrap_or_else(|_| "0".into()) != "1" {
        let wd_p = realpath(&workdir);
        let mut inside: Vec<String> = Vec::new();
        let mut cands: Vec<String> = Vec::new();
        if !user_segs.is_empty() {
            cands.push(user_segs.clone());
        }
        cands.extend(contracts.iter().cloned());
        for f in cands {
            let fp = if is_dir(&f) {
                realpath(&f)
            } else {
                format!(
                    "{}/{}",
                    realpath(&crate::core::dirname(&f)),
                    crate::core::basename(&f)
                )
            };
            if format!("{fp}/").starts_with(&format!("{wd_p}/")) {
                inside.push(fp[wd_p.len() + 1..].to_string());
            }
        }
        if !inside.is_empty() {
            ctx.die2(&format!(
                "控制面在工作目录里（{}）：移到 --dir 之外（dispatch §2「目录分层」：从零产出建 work/ 当 --dir；改仓库时任务目录放仓库外），或设 PI_WORKER_ALLOW_CONTROL_IN_DIR=1；--dir={workdir}",
                inside.join(" ")
            ));
        }
    }
    let _ = fs::create_dir_all(run0);
    let run = cd_pwd(run0);
    ctx.run = run.clone();
    if !try_lock(&format!("{run}/.chain.lock")) {
        err(&format!(
            "pi-worker: {run} 上已有一条链在跑（.chain.lock 被占），稍后再试 → exit 75"
        ));
        ctx.say_verdict(
            &format!(
                "fail run_dir 上已有另一个带验收的 pi-worker 在跑（{run}/.chain.lock 被占），稍后再试"
            ),
            &Reason::new(Code::Busy),
        );
        bail_rc(Rc::Busy);
    }
    crate::metrics::attach(&run);
    if !ctx.verify_only {
        crate::core::rm(&format!("{run}/open-holes"));
        crate::core::rm(&format!("{run}/open-holes.tmp"));
    }
    ctx.chain_locked = true;
    holes::check_hole_re(&format!(
        "{}/../config/hole-re.txt",
        res_dir(&ctx.self_path)
    ));
    if o.has_check {
        let _ = fs::create_dir_all(format!("{run}/one-segs"));
        segs = cd_pwd(&format!("{run}/one-segs"));
        put(&format!("{segs}/01-all.md"), "按契约完成全部工作。");
        put(&format!("{segs}/01-all.check"), &o.check);
    }
    let retries = o.retries.parse::<u64>().unwrap_or(2);
    let jobs = o.jobs.parse::<usize>().unwrap_or(4).max(1);
    let check_timeout = o.check_timeout.clone();
    let mut c = Chain {
        ctx,
        o,
        run: run.clone(),
        segs,
        workdir: workdir.clone(),
        contracts,
        names: Vec::new(),
        kind: HashMap::new(),
        units: HashMap::new(),
        t: HashMap::new(),
        idx: HashMap::new(),
        targets: Vec::new(),
        t_begin: wall(),
        retries,
        check_timeout,
        no_merge_note: String::new(),
        worker: Vec::new(),
        worker_arg0: None,
        last_t: String::new(),
        jobs,
        hsum: HashMap::new(),
        pinned: false,
        aborting: AtomicBool::new(false),
        spawn_lock: Mutex::new(()),
        live_runs: Mutex::new(Default::default()),
        live_slot: Mutex::new(()),
        exit_guard: Mutex::new(false),
        m: Mutex::new(ChainMut {
            overall: "进行中".into(),
            stop_text: String::new(),
            reuse_fp: String::new(),
        }),
        wlock: Mutex::new(()),
    };
    c.scan();
    let last = c.names[c.total() - 1].clone();
    if std::env::var("PI_WORKER_FINAL_REUSE").unwrap_or_else(|_| "1".into()) != "0"
        && c.kind[&last] == Kind::Serial
    {
        c.last_t = last.clone();
    }
    if !c.ctx.verify_only && c.kind[&last] == Kind::Par {
        c.no_merge_note = format!(
            "最后一段（{last}）是并行段，没有后续合拢段，本次运行无整体验收——各单位只验了各自产物；需要整体验收就在段目录末尾加一个串行合拢段"
        );
    }
    let _ = fs::create_dir_all(format!("{run}/checks"));
    let _ = fs::create_dir_all(format!("{run}/gates"));
    let cfg = match resolve(false, &c.o.model, &c.o.thinking) {
        Ok(cfg) => cfg,
        // 只重验不调模型：配置写错不该让验收判不过
        Err(_) if c.ctx.verify_only => Default::default(),
        Err(e) => c.ctx.die2(&e),
    };
    let (mut model, mut thinking, mut msrc, mut tsrc) =
        (cfg.model, cfg.thinking, cfg.model_src, cfg.thinking_src);
    let resumed = !crate::session::sessions_of(&run).is_empty();
    if is_file(&format!("{run}/meta.tsv"))
        && (model.is_empty() || resumed || meta_field(&run, "model_src") == "astra-fallback")
    {
        model = meta_field(&run, "model");
        msrc = meta_field(&run, "model_src");
        // 已有会话就是续问，档位也沿用 meta.tsv，与命令行、本机配置现在写什么无关
        if thinking.is_empty() || resumed {
            thinking = meta_field(&run, "thinking");
            tsrc = meta_field(&run, "thinking_src");
        }
    }
    let l_thinking = if !model.is_empty() && thinking.is_empty() {
        "default".to_string()
    } else {
        thinking
    };
    let mode = if c.o.has_check { "check" } else { "segs" };
    let sc = std::env::var("PI_WORKER_SESSION_CMD").unwrap_or_default();
    if !sc.is_empty() {
        c.worker = if which(&sc).is_some() {
            vec![OsString::from(&sc)]
        } else {
            sc.split_whitespace().map(OsString::from).collect()
        };
    } else {
        // 调自己：同一个二进制，argv[0] 用调用路径（找须知 / dispatch 生成命令都按它，与 bash 版 "$BASH" "$self" 一致）
        let exe = std::env::current_exe()
            .map(|p| p.into_os_string())
            .unwrap_or_else(|_| OsString::from(&c.ctx.self_path));
        c.worker = vec![exe];
        c.worker_arg0 = Some(OsString::from(&c.ctx.self_path));
    }
    let chain_link = |ctx: &Ctx| {
        ctx.emit_link(
            mode,
            &run,
            &workdir,
            &user_segs,
            &model,
            &l_thinking,
            &msrc,
            &tsrc,
        );
    };
    c.tamper_start(|| chain_link(&c.ctx));
    c.pin();
    if c.ctx.verify_only {
        c.verify_only_run();
    }
    if !c.no_merge_note.is_empty() {
        err(&format!("pi-worker: ⚠ 提示：{}", c.no_merge_note));
    }
    c.ctx.contract =
        contracts::snapshot(&c.run, &c.segs, &c.workdir, &c.contracts).unwrap_or_else(|e| {
            chain_link(&c.ctx);
            c.ctx.die_evidence(&format!("契约快照写入失败：{e}"))
        });
    chain_link(&c.ctx);
    c.main()
}

#[cfg(test)]
mod group_reason_tests {
    use super::*;

    fn why(worst: i32, units: &[(&str, i32, Code)], oob: bool) -> Reason {
        let v: Vec<_> = units
            .iter()
            .map(|(k, rc, c)| (k.to_string(), *rc, *c))
            .collect();
        assert_eq!(
            v.iter()
                .fold(if oob { 71 } else { 0 }, |a, x| worse(a, x.1)),
            worst
        );
        group_reason("01-g", worst, &v, oob)
    }

    #[test]
    fn heaviest_exit_code_wins() {
        let (x, y, z) = ("01-g/x", "01-g/y", "01-g/z");
        let tired = Code::RetriesExhausted;
        assert_eq!(why(71, &[(x, 71, tired)], false), Reason::at(tired, x));
        assert_eq!(
            why(71, &[(x, 71, tired), (y, 71, tired)], false),
            Reason::at(tired, "01-g")
        );
        assert_eq!(why(71, &[], true), Reason::at(Code::OutOfBounds, "01-g"));
        assert_eq!(why(71, &[(x, 71, tired)], true), Reason::at(tired, x));
        assert_eq!(
            why(77, &[(x, 71, tired), (y, 77, Code::Hole)], true),
            Reason::at(Code::Hole, y)
        );
        assert_eq!(
            why(
                77,
                &[(x, 77, Code::Hole), (y, 77, Code::CheckUnknown)],
                false
            ),
            Reason::at(Code::CheckUnknown, y)
        );
        let four = [
            (x, 77, Code::CheckUnknown),
            (y, 75, Code::Busy),
            (z, 2, Code::StartFailed),
        ];
        assert_eq!(why(75, &four[..2], false), Reason::at(Code::Busy, y));
        assert_eq!(why(2, &four, false), Reason::at(Code::StartFailed, z));
        assert_eq!(
            why(73, &[four[2], (x, 73, Code::Tampered)], false),
            Reason::at(Code::Tampered, x)
        );
    }

    #[test]
    fn crashed_unit_is_not_a_counterexample() {
        let (x, y) = ("01-g/x", "01-g/y");
        let crash = (x, 1, Code::StartFailed);
        assert_eq!(why(71, &[crash], false), Reason::at(Code::StartFailed, x));
        assert_eq!(
            why(71, &[crash], true),
            Reason::at(Code::OutOfBounds, "01-g")
        );
        assert_eq!(
            why(71, &[crash, (y, 71, Code::RetriesExhausted)], false),
            Reason::at(Code::RetriesExhausted, y)
        );
    }
}
