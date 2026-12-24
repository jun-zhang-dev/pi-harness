//! 任务结论：带类型的 `Verdict` 是唯一的值，`verdict` 文件是它的文字投影，`result.json` 是它的结构投影
//! （字段与词义见 proto/result/）。“过没过、为什么”只在这里判一次，读者只读结构。
//!
//! - 提交点、被停 / 被杀、没启动成（runner.rs）构造 `Verdict`，用 `write` 落 result.json，再写 verdict、账本、rc。
//! - `bgjob result <名>` / `--backfill`：没有结论记录的旧任务由 `from_disk` 从盘上文件推回 `Verdict`；
//!   只能靠文字的部分全在 `from_text` 里，判不准的归 `reported`。

use agentrt::reason::{Code, Reason, Src, parse_src};

use crate::json::{self, Value};
use crate::ledger::links_values;
use crate::runner::Word;
use crate::status::{Ctx, valid_name};
use crate::util::{
    append, cat, cut_sp, exists, is_dir, is_file, list_dirs, read, rm, write_atomic,
};

const FILE: &str = "result.json";

/// 命令的自报结论是谁写的
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reporter {
    /// pi-worker 写的（.src 的哈希与结论文件一致）；旧版 pi-worker 没有原因
    Worker {
        run_dir: String,
        why: Option<Reason>,
    },
    /// 命令自己写的，或 .src 对不上
    Other,
}

/// pass 凭什么成立
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PassBy {
    /// --check exit 0
    Check,
    /// 自报 pass，且这个带验收的 pi-worker run_dir 里有本次执行的 final-pass
    Worker(String),
    /// 自报 pass，没有可核对的 run_dir
    SelfOnly,
}

/// 一次任务怎样结束的
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Pass(PassBy),
    /// --check exit N
    CheckFail(i32),
    /// 钉住的验收文件被改
    CheckChanged,
    /// --check exit 77
    CheckUnknown,
    /// 自报 pass 但这些 run_dir 没有匹配本次执行的 final-pass
    SelfPassMismatch(Vec<String>),
    /// rc≠0、命令自报 fail / waiting / unknown：采用那一行原文
    Reported(Word, String, Reporter),
    /// 命令 rc≠0，没有可采用的自报（有 --check 则没跑）
    TaskExit(i32),
    /// 验收前被发起会话停
    Stopped,
    /// 验收前被信号终止（信号名）
    Killed(String),
    /// 没有 --check、rc=0，也没有可采用的自报
    NoCheck,
    /// 执行体没能启动命令
    NotStarted,
}

impl Verdict {
    /// verdict 文件的那一行；None = 这种结束方式不写 verdict（没设验收，或命令没启动）。
    pub fn text(&self, has_check: bool) -> Option<String> {
        let line = |w: Word, rest: String| Some(format!("{}{rest}", w.word()));
        match self {
            Verdict::Pass(_) => line(Word::Pass, String::new()),
            Verdict::CheckFail(x) => line(Word::Fail, format!(" exit={x}")),
            Verdict::CheckChanged => line(Word::Fail, " check-changed".into()),
            Verdict::CheckUnknown => line(Word::Unknown, " check-exit=77".into()),
            Verdict::SelfPassMismatch(bad) => line(
                Word::Fail,
                format!(
                    " 自报 pass，但 {} 个带验收的 run_dir 没有匹配本次执行的 final-pass（自报 pass 与 run_dir 记录不符：{}）",
                    bad.len(),
                    bad.join(" ")
                ),
            ),
            Verdict::Reported(_, l, _) => Some(l.clone()),
            Verdict::TaskExit(rc) if has_check => line(Word::Skipped, format!(" task-exit={rc}")),
            Verdict::Stopped if has_check => line(Word::Skipped, " stopped".into()),
            Verdict::Killed(s) if has_check => line(Word::Skipped, format!(" killed sig={s}")),
            Verdict::TaskExit(_)
            | Verdict::Stopped
            | Verdict::Killed(_)
            | Verdict::NoCheck
            | Verdict::NotStarted => None,
        }
    }
}

// ---------------- 结论表 ----------------

/// proto/vocab/result-run.txt 里已结束任务用得到的词
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ran {
    Completed,
    Failed,
    TimedOut,
    Interrupted,
}

impl Ran {
    fn word(self) -> &'static str {
        match self {
            Ran::Completed => "completed",
            Ran::Failed => "failed",
            Ran::TimedOut => "timed_out",
            Ran::Interrupted => "interrupted",
        }
    }
}

/// proto/vocab/attention.txt 里结论表用得到的词
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Attn {
    Input,
    Approval,
    Failure,
    Interruption,
    Unverifiable,
    RootCompletion,
}

impl Attn {
    fn word(self) -> &'static str {
        match self {
            Attn::Input => "input",
            Attn::Approval => "approval",
            Attn::Failure => "failure",
            Attn::Interruption => "interruption",
            Attn::Unverifiable => "unverifiable",
            Attn::RootCompletion => "root_completion",
        }
    }
}

/// 结论表的一行
#[derive(Debug, Clone, PartialEq, Eq)]
struct Row {
    run: Ran,
    acceptance: Word,
    held: bool,
    why: Reason,
    attention: Attn,
}

fn row(run: Ran, acceptance: Word, code: Code, attention: Attn) -> Row {
    Row {
        run,
        acceptance,
        held: false,
        why: Reason::new(code),
        attention,
    }
}

/// pi-worker 自报的原因 → 结论表的行；不该由它报的代码为 None（按没给代码处理）。
fn worker_row(why: &Reason) -> Option<Row> {
    use {Attn as A, Ran as R, Word as W};
    let (run, acceptance, attention) = match why.code {
        Code::RetriesExhausted | Code::DiscoverMismatch | Code::OutOfBounds => {
            (R::Completed, W::Fail, A::Failure)
        }
        Code::Gate => (R::Completed, W::Waiting, A::Approval),
        Code::Pending => (R::Completed, W::Waiting, A::Input),
        Code::Hole | Code::Tampered | Code::EvidenceWrite => {
            (R::Completed, W::Unknown, A::Unverifiable)
        }
        Code::CheckUnknown => (R::Completed, W::Unknown, A::Input),
        Code::Usage => (R::Failed, W::Unknown, A::Input),
        Code::StartFailed => (R::Failed, W::Unknown, A::Failure),
        Code::Busy => (R::Failed, W::Unknown, A::Interruption),
        Code::Passed
        | Code::SelfPass
        | Code::NoCheck
        | Code::TaskExit
        | Code::CheckFailed
        | Code::CheckChanged
        | Code::SelfPassMismatch
        | Code::Stopped
        | Code::Killed
        | Code::TimedOut
        | Code::Reported => return None,
    };
    Some(Row {
        run,
        acceptance,
        held: matches!(why.code, Code::Gate | Code::Pending),
        why: why.clone(),
        attention,
    })
}

fn table(v: &Verdict, rc: i32, has_check: bool) -> Row {
    use {Attn as A, Ran as R, Word as W};
    let unrun = if has_check { W::Skipped } else { W::Unknown };
    let timed_out = || row(R::TimedOut, unrun, Code::TimedOut, A::Interruption);
    match v {
        Verdict::Pass(PassBy::Check | PassBy::Worker(_)) => {
            row(R::Completed, W::Pass, Code::Passed, A::RootCompletion)
        }
        Verdict::Pass(PassBy::SelfOnly) => {
            row(R::Completed, W::Unknown, Code::SelfPass, A::RootCompletion)
        }
        Verdict::NoCheck => row(R::Completed, W::Unknown, Code::NoCheck, A::RootCompletion),
        Verdict::CheckFail(_) => row(R::Completed, W::Fail, Code::CheckFailed, A::Failure),
        Verdict::CheckUnknown => row(R::Completed, W::Unknown, Code::CheckUnknown, A::Input),
        Verdict::CheckChanged => row(
            R::Completed,
            W::Unknown,
            Code::CheckChanged,
            A::Unverifiable,
        ),
        Verdict::SelfPassMismatch(_) => row(
            R::Completed,
            W::Unknown,
            Code::SelfPassMismatch,
            A::Unverifiable,
        ),
        Verdict::TaskExit(_) if rc == 124 => timed_out(),
        Verdict::TaskExit(_) => row(R::Failed, unrun, Code::TaskExit, A::Failure),
        Verdict::NotStarted => row(R::Failed, W::Unknown, Code::StartFailed, A::Failure),
        Verdict::Stopped => row(R::Interrupted, unrun, Code::Stopped, A::Interruption),
        Verdict::Killed(_) => row(R::Interrupted, unrun, Code::Killed, A::Interruption),
        Verdict::Reported(_, _, Reporter::Other) if rc == 124 => timed_out(),
        Verdict::Reported(w, _, by) => {
            let why = match by {
                Reporter::Worker { why, .. } => why.as_ref(),
                Reporter::Other => None,
            };
            why.and_then(worker_row).unwrap_or_else(|| {
                let attention = match w {
                    W::Waiting => A::Approval,
                    W::Unknown => A::Unverifiable,
                    W::Pass | W::Fail | W::Skipped => A::Failure,
                };
                // 没核对过的自报不能让验收变成 pass
                let acceptance = if *w == W::Pass { W::Unknown } else { *w };
                row(R::Completed, acceptance, Code::Reported, attention)
            })
        }
    }
}

// ---------------- 任务目录里的证据 ----------------

/// 命令自报的结论行与出处
pub struct SelfReport {
    pub line: String,
    pub word: Option<Word>,
    pub by: Reporter,
}

/// 读 cmd-verdict（只有声明了 selfverdict 的任务才算数）。
pub fn self_report(d: &str) -> SelfReport {
    let cv = format!("{d}/cmd-verdict");
    if !is_file(&format!("{d}/selfverdict")) || !is_file(&cv) {
        return SelfReport {
            line: String::new(),
            word: None,
            by: Reporter::Other,
        };
    }
    let line = crate::runner::cmd_verdict_line(&cv);
    SelfReport {
        word: Word::parse(line.split(' ').next().unwrap_or("")),
        line,
        by: worker_src(d).map_or(Reporter::Other, |s| Reporter::Worker {
            run_dir: s.run_dir,
            why: s.reason,
        }),
    }
}

/// cmd-verdict.src 与 cmd-verdict 对得上（哈希一致）才返回：结论确实是 pi-worker 写的。
pub fn worker_src(d: &str) -> Option<Src> {
    let hash = crate::hash::sha256(&std::fs::read(format!("{d}/cmd-verdict")).ok()?);
    let src = parse_src(&read(&format!("{d}/cmd-verdict.src"))?);
    (src.hash == hash).then_some(src)
}

/// links.jsonl 里带验收（mode=check|segs）的 pi-worker 关联：(run_dir, attempt 字段)。
pub fn checked_links(d: &str) -> Vec<(String, Option<Value>)> {
    links_values(d)
        .into_iter()
        .filter_map(|v| {
            let s = |k: &str| v.get(k).and_then(|x| x.as_str());
            let run = s("run_dir").filter(|r| !r.is_empty())?;
            (s("kind") == Some("pi-worker") && matches!(s("mode"), Some("check" | "segs")))
                .then(|| (run.to_string(), v.get("attempt").cloned()))
        })
        .collect()
}

/// 关联的 run_dir 里还有没处理的验收漏洞
fn open_holes(d: &str) -> bool {
    links_values(d).iter().any(|v| {
        v.get("kind").and_then(|x| x.as_str()) == Some("pi-worker")
            && v.get("run_dir")
                .and_then(|x| x.as_str())
                .and_then(|r| read(&format!("{r}/open-holes")))
                .is_some_and(|t| !t.trim().is_empty())
    })
}

/// pi-worker 的证据只引到 run_dir：里面怎么记是它自己的事，bgjob 不认它的内部文件。
fn run_ref(d: &str, run_dir: &str) -> String {
    if run_dir.is_empty() {
        return "cmd-verdict".into();
    }
    let rel = run_dir.strip_prefix(&format!("{d}/"));
    rel.unwrap_or(run_dir).to_string()
}

/// 验收分面的证据（相对任务目录；目录外的用绝对路径）
fn acceptance_evidence(
    d: &str,
    v: &Verdict,
    has_check: bool,
    text: Option<&str>,
) -> Option<String> {
    let e: String = match v {
        Verdict::Pass(PassBy::Check)
        | Verdict::CheckFail(_)
        | Verdict::CheckChanged
        | Verdict::CheckUnknown => "check.log".into(),
        Verdict::Pass(PassBy::Worker(run)) => run_ref(d, run),
        Verdict::Pass(PassBy::SelfOnly) | Verdict::NoCheck | Verdict::NotStarted => return None,
        Verdict::SelfPassMismatch(_) => "links.jsonl".into(),
        Verdict::Reported(_, _, Reporter::Worker { run_dir, .. }) => run_ref(d, run_dir),
        Verdict::Reported(_, _, Reporter::Other) => "cmd-verdict".into(),
        // 没跑验收的依据就是命令怎么结束的；rc 要到最后才写，不查在不在
        Verdict::TaskExit(_) => return has_check.then(|| "rc".into()),
        Verdict::Stopped | Verdict::Killed(_) => return has_check.then(|| "state".into()),
    };
    let p = if e.starts_with('/') {
        e.clone()
    } else {
        format!("{d}/{e}")
    };
    // 旧任务的检查输出或 run_dir 可能已经清掉：还剩判词可引
    if exists(&p) {
        Some(e)
    } else {
        text.map(|_| "verdict".into())
    }
}

// ---------------- 生成与写入 ----------------

/// `text` 是 verdict 文件的内容（不含末尾换行；没有该文件为 None），`attempt` 是本次执行编号。
fn render(d: &str, attempt: &str, rc: i32, v: &Verdict, text: Option<&str>) -> String {
    let has_check = is_file(&format!("{d}/check.sh"));
    let own = self_report(d);
    let r = table(v, rc, has_check);
    let s = |x: &str| Value::Str(x.into());
    let selfcheck = match own.word {
        Some(w @ (Word::Pass | Word::Fail | Word::Skipped)) => w.word(),
        Some(Word::Unknown | Word::Waiting) | None => Word::Unknown.word(),
    };
    let mut attention = vec![s(r.attention.word())];
    if open_holes(d) && r.attention != Attn::Unverifiable {
        attention.push(s(Attn::Unverifiable.word()));
    }
    let acc = acceptance_evidence(d, v, has_check, text);
    let mut evidence: Vec<(String, Value)> = vec![(
        "run".into(),
        s(if r.run == Ran::Interrupted {
            "state"
        } else {
            "rc"
        }),
    )];
    if own.word.is_some() {
        evidence.push(("selfcheck".into(), s("cmd-verdict")));
    }
    if let Some(e) = &acc {
        evidence.push(("acceptance".into(), s(e)));
        if r.held {
            evidence.push(("release".into(), s(e)));
        }
    }
    let mut reason: Vec<(String, Value)> = vec![("code".into(), s(r.why.code.word()))];
    if let Some(k) = &r.why.key {
        reason.push(("key".into(), s(k)));
    }
    let opt = |x: Option<&str>| x.map_or(Value::Null, s);
    let name = crate::util::basename(d);
    let mut o: Vec<(String, Value)> = vec![
        ("taskId".into(), s(&name)),
        ("attemptId".into(), s(attempt)),
        ("revision".into(), Value::Num("1".into())),
        ("run".into(), s(r.run.word())),
        ("selfcheck".into(), s(selfcheck)),
        ("acceptance".into(), s(r.acceptance.word())),
        ("release".into(), s(if r.held { "held" } else { "unknown" })),
        ("reason".into(), Value::Obj(reason)),
        ("attention".into(), Value::Arr(attention)),
        (
            "verdict".into(),
            Value::Obj(vec![
                (
                    "word".into(),
                    opt(text.and_then(|t| t.split_whitespace().next())),
                ),
                ("text".into(), opt(text)),
            ]),
        ),
        ("evidence".into(), Value::Obj(evidence)),
    ];
    if let (Word::Pass | Word::Fail, Some(e)) = (r.acceptance, &acc) {
        let checker = match v {
            Verdict::Pass(PassBy::Check) | Verdict::CheckFail(_) => "check.sh",
            Verdict::Pass(PassBy::Worker(_) | PassBy::SelfOnly)
            | Verdict::CheckChanged
            | Verdict::CheckUnknown
            | Verdict::SelfPassMismatch(_)
            | Verdict::Reported(..)
            | Verdict::TaskExit(_)
            | Verdict::Stopped
            | Verdict::Killed(_)
            | Verdict::NoCheck
            | Verdict::NotStarted => e,
        };
        o.push(("artifactId".into(), s("log")));
        o.push(("checkerId".into(), s(checker)));
    }
    format!("{}\n", json::dump_jaq(&Value::Obj(o)))
}

/// 没有 attempt 文件的旧任务用这个编号
pub const LEGACY: &str = "legacy";

/// 提交结论：先 result.json、再 verdict，都原子写（账本与 rc 由调用方随后写）。
/// result.json 写不进只在 log 里说明，不改变 verdict 与退出码。
pub fn commit(d: &str, attempt: &str, rc: i32, v: &Verdict) {
    let vp = format!("{d}/verdict");
    let text = v.text(is_file(&format!("{d}/check.sh")));
    let body = render(d, attempt, rc, v, text.as_deref());
    if !write_atomic(&format!("{d}/{FILE}"), body.as_bytes()) {
        append(
            &format!("{d}/log"),
            "bgjob: result.json 写入失败（结论仍见 verdict 与 rc；修好后可用 bgjob result --backfill 补）\n".as_bytes(),
        );
        rm(&format!("{d}/{FILE}.tmp"));
    }
    if let Some(t) = text {
        write_atomic(&vp, format!("{t}\n").as_bytes());
    }
}

// ---------------- 旧任务：从盘上文件推回来 ----------------

/// 已结束（有 rc）而没有结论记录的任务。
fn from_disk(d: &str) -> String {
    let p = |f: &str| format!("{d}/{f}");
    // rc 读不出数字：不能当成功
    let rc = cat(&p("rc")).trim().parse::<i32>().unwrap_or(1);
    let text = read(&p("verdict")).map(|t| t.strip_suffix('\n').unwrap_or(&t).to_string());
    let has_check = is_file(&p("check.sh"));
    let state = read(&p("state"));
    let ended = state.as_deref().map(|s| cut_sp(s, 2, false));
    let skipped = text
        .as_deref()
        .is_none_or(|t| t.split_whitespace().next() == Some(Word::Skipped.word()));
    let v = match (ended.as_deref(), &text) {
        (Some("stopped"), _) if skipped => Verdict::Stopped,
        (Some("killed"), _) if skipped => {
            if is_file(&p("stopped")) {
                Verdict::Stopped
            } else {
                Verdict::Killed(String::new())
            }
        }
        (_, Some(t)) => from_text(d, rc, has_check, t),
        // 执行体没走到发布 state 就写了 rc
        (None, None) if rc != 0 => Verdict::NotStarted,
        (_, None) if rc != 0 => Verdict::TaskExit(rc),
        (_, None) if has_check => Verdict::Reported(Word::Unknown, String::new(), Reporter::Other),
        (_, None) => Verdict::NoCheck,
    };
    render(d, &attempt_of(d), rc, &v, text.as_deref())
}

/// 旧任务的判词文字 → Verdict。全仓库只有这里从判词文字推结论，也只用于没有结论记录的旧任务；
/// 认的是当时 bgjob 与 pi-worker 写死的句式，认不出的不猜，归 reported。
fn from_text(d: &str, rc: i32, has_check: bool, text: &str) -> Verdict {
    /// pi-worker 旧版（.src 里没有原因）的判词：`<首词> <键>：<句子>`
    fn worker_reason(rc: i32, text: &str) -> Option<Reason> {
        let (word, rest) = text.split_once(' ')?;
        if word == "unknown" && rest.starts_with("结论证据写入失败") {
            return Some(Reason::new(Code::EvidenceWrite));
        }
        if word == "fail" && rest.starts_with("run_dir 上已有另一个带验收的 pi-worker 在跑")
        {
            return Some(Reason::new(Code::Busy));
        }
        if let Some((key, say)) = rest.split_once('：').filter(|(k, _)| !k.contains(' ')) {
            let starts = |v: &[&str]| v.iter().any(|x| say.starts_with(x));
            // `<N> 个…`（并行段的汇总句）
            let counted = say
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .strip_prefix(' ')
                .filter(|_| say.starts_with(|c: char| c.is_ascii_digit()))
                .unwrap_or("");
            let code = match word {
                "waiting" if starts(&["等人放行"]) => Some(Code::Gate),
                "waiting" if starts(&["等主会话补契约"]) => Some(Code::Pending),
                "unknown"
                    if starts(&["验收判不了（"]) || counted.starts_with("个单位验收判不了") =>
                {
                    Some(Code::CheckUnknown)
                }
                "unknown"
                    if starts(&["worker 报告验收漏洞"])
                        || counted.starts_with("个单位 worker 报告验收漏洞") =>
                {
                    Some(Code::Hole)
                }
                "fail" if starts(&["验收定义在运行中被改", "停下：验收定义在运行中被改"]) => {
                    Some(Code::Tampered)
                }
                "fail" if starts(&["会话没跑起来", "停下：worker 没跑起来"]) => {
                    Some(Code::StartFailed)
                }
                "fail" if starts(&["run_dir 被另一个", "停下：worker 报 run_dir 被占用"]) => {
                    Some(Code::Busy)
                }
                "fail" if starts(&["验收未过（", "做这一段时验收未过（", "终检修复验收未过（"]) => {
                    Some(Code::RetriesExhausted)
                }
                "fail" if starts(&["发现段缺少通过记录或契约快照不符"]) => {
                    Some(Code::DiscoverMismatch)
                }
                "fail" if counted.starts_with("个文件越界") => Some(Code::OutOfBounds),
                _ => None,
            };
            if let Some(c) = code {
                return Some(Reason::at(c, key));
            }
            // 多个单位没过：各自的原因没写在判词里
            if counted.starts_with("个单位没过") {
                return None;
            }
        }
        // 用法错与契约缺失以 2 退出、没有固定句式；同样以 2 退出的写入失败不算
        let io = [
            "契约快照写入失败",
            "无法记录工作目录",
            "无法比较工作目录",
            "无法隔离伪造放行",
            "写不进 ",
        ];
        (word == "fail" && rc == 2 && !io.iter().any(|x| rest.starts_with(x)))
            .then(|| Reason::new(Code::Usage))
    }

    let word = Word::parse(text.split_whitespace().next().unwrap_or(""));
    let own = self_report(d);
    let linked = || checked_links(d).into_iter().next().map(|(run, _)| run);
    if let Some(w @ (Word::Fail | Word::Waiting | Word::Unknown)) = word
        && own.line == text
    {
        let by = match own.by {
            Reporter::Worker { run_dir, why } => Reporter::Worker {
                run_dir,
                why: why.or_else(|| worker_reason(rc, text)),
            },
            // 更早的 pi-worker 不写 .src：有它的关联声明且句式认得出，才算它写的
            Reporter::Other if !exists(&format!("{d}/cmd-verdict.src")) => linked()
                .zip(worker_reason(rc, text))
                .map_or(Reporter::Other, |(run_dir, why)| Reporter::Worker {
                    run_dir,
                    why: Some(why),
                }),
            Reporter::Other => Reporter::Other,
        };
        return Verdict::Reported(w, text.into(), by);
    }
    let exit = text.strip_prefix("fail exit=").and_then(|x| x.parse().ok());
    match word {
        Some(Word::Pass) if has_check => Verdict::Pass(PassBy::Check),
        Some(Word::Pass) => Verdict::Pass(linked().map_or(PassBy::SelfOnly, PassBy::Worker)),
        Some(Word::Fail) if exit.is_some() => Verdict::CheckFail(exit.unwrap_or(1)),
        Some(Word::Fail) if text == "fail check-changed" => Verdict::CheckChanged,
        Some(Word::Fail) if text.starts_with("fail 自报 pass，但 ") => {
            Verdict::SelfPassMismatch(Vec::new())
        }
        Some(Word::Unknown) if text == "unknown check-exit=77" => Verdict::CheckUnknown,
        Some(Word::Skipped) if text == "skipped stopped" => Verdict::Stopped,
        Some(Word::Skipped) if text.starts_with("skipped killed") => Verdict::Killed(String::new()),
        Some(Word::Skipped) if text.starts_with("skipped task-exit=") => Verdict::TaskExit(rc),
        Some(w) => Verdict::Reported(w, text.into(), Reporter::Other),
        None => Verdict::Reported(Word::Unknown, text.into(), Reporter::Other),
    }
}

fn attempt_of(d: &str) -> String {
    Some(cat(&format!("{d}/attempt")))
        .filter(|a| !a.is_empty())
        .unwrap_or_else(|| LEGACY.into())
}

/// 盘上属于当前 attempt 的结论记录原文；没有为 None。
/// job-notify 影子期写的草案（attemptId 是数字）不是这个写者的记录，不算。
fn current(d: &str) -> Option<String> {
    let raw = read(&format!("{d}/{FILE}"))?;
    let v = json::parse(&raw)?;
    (v.get("attemptId")?.as_str()? == attempt_of(d)).then_some(raw)
}

// ---------------- 命令 ----------------

/// bgjob result <名> | --backfill
pub fn main(cx: &Ctx, args: &[String]) -> i32 {
    match args {
        [a] if a == "--backfill" => backfill(cx),
        [n] if !n.starts_with('-') => show(cx, n),
        _ => crate::subcmd::Sub::Result.misuse(),
    }
}

fn show(cx: &Ctx, n: &str) -> i32 {
    let d = cx.dir(n);
    if !valid_name(n) || !is_dir(&d) {
        eprintln!("bgjob result: 没有任务 {n}（{}）", cx.root);
        return 1;
    }
    if !is_file(&format!("{d}/rc")) {
        eprintln!(
            "bgjob result: {n} 没有结束（{}），还没有结论",
            cx.status(n).word()
        );
        return 1;
    }
    print!("{}", current(&d).unwrap_or_else(|| from_disk(&d)));
    0
}

fn backfill(cx: &Ctx) -> i32 {
    let (mut wrote, mut had, mut failed) = (0, 0, 0);
    for n in list_dirs(&cx.root) {
        let d = cx.dir(&n);
        let ended = || is_file(&format!("{d}/rc"));
        if !ended() {
            continue;
        }
        if current(&d).is_some() {
            had += 1;
            continue;
        }
        // 同名重派在清空旧目录前拿这把锁：持锁期间目录还是这一代，不会把旧结论写进新任务
        let lock = crate::util::flock_nb(&format!("{d}/.recheck.lock"));
        if lock.is_ok() && !ended() {
            continue;
        }
        if lock.is_ok() && write_atomic(&format!("{d}/{FILE}"), from_disk(&d).as_bytes()) {
            wrote += 1;
        } else {
            failed += 1;
            let why = if lock.is_ok() {
                "写不进"
            } else {
                "正在重验或重派，锁不上"
            };
            eprintln!("bgjob result: {n} 没有补写（{why}）");
        }
    }
    println!("补写 {wrote} 个，已有 {had} 个，失败 {failed} 个");
    i32::from(failed > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(String);

    impl Dir {
        fn new(name: &str, files: &[(&str, &str)]) -> Dir {
            let d = std::env::temp_dir().join(format!("bgjob-res-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            let d = Dir(d.to_string_lossy().into_owned());
            files.iter().for_each(|(f, t)| d.put(f, t));
            d
        }

        fn put(&self, f: &str, text: &str) {
            std::fs::write(format!("{}/{f}", self.0), text).unwrap();
        }

        /// pi-worker 写结论的样子：cmd-verdict 加带哈希的 .src
        fn worker(&self, line: &str, why: Option<&Reason>) {
            let body = format!("{line}\n");
            let hash = crate::hash::sha256(body.as_bytes());
            self.put("selfverdict", "");
            self.put("cmd-verdict", &body);
            let src = match why {
                Some(w) => agentrt::reason::src_line(&hash, "/run", 1, w),
                None => format!("{hash}\t/run\t1\n"),
            };
            self.put("cmd-verdict.src", &src);
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn str_of(v: &Value, k: &str) -> String {
        v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string()
    }

    /// `run selfcheck acceptance release code[@key] attention`
    fn brief(raw: &str) -> String {
        let v = json::parse(raw).unwrap();
        let why = v.get("reason").unwrap();
        let mut code = str_of(why, "code");
        if why.get("key").is_some() {
            code = format!("{code}@{}", str_of(why, "key"));
        }
        let Some(Value::Arr(a)) = v.get("attention") else {
            panic!("没有 attention")
        };
        let attn: Vec<&str> = a.iter().filter_map(|x| x.as_str()).collect();
        format!(
            "{} {} {} {} {code} {}",
            str_of(&v, "run"),
            str_of(&v, "selfcheck"),
            str_of(&v, "acceptance"),
            str_of(&v, "release"),
            attn.join(",")
        )
    }

    fn committed(d: &Dir, rc: i32, v: &Verdict) -> String {
        commit(&d.0, "ab", rc, v);
        let raw = read(&format!("{}/{FILE}", d.0)).unwrap();
        let j = json::parse(&raw).unwrap();
        assert_eq!(str_of(&j, "attemptId"), "ab");
        // verdict 文件与结构是同一个值
        let text = read(&format!("{}/verdict", d.0));
        let got = j.get("verdict").unwrap();
        assert_eq!(
            got.get("text")
                .and_then(|x| x.as_str())
                .map(|t| format!("{t}\n")),
            text
        );
        assert_eq!(
            got.get("word").and_then(|x| x.as_str()),
            text.as_deref().and_then(|t| t.split_whitespace().next())
        );
        brief(&raw)
    }

    #[test]
    fn table_without_check() {
        let cases = [
            (
                0,
                Verdict::NoCheck,
                "completed unknown unknown unknown no-check root_completion",
            ),
            (
                3,
                Verdict::TaskExit(3),
                "failed unknown unknown unknown task-exit failure",
            ),
            (
                124,
                Verdict::TaskExit(124),
                "timed_out unknown unknown unknown timed-out interruption",
            ),
            (
                129,
                Verdict::Stopped,
                "interrupted unknown unknown unknown stopped interruption",
            ),
            (
                129,
                Verdict::Killed("HUP".into()),
                "interrupted unknown unknown unknown killed interruption",
            ),
            (
                1,
                Verdict::NotStarted,
                "failed unknown unknown unknown start-failed failure",
            ),
        ];
        for (rc, v, want) in cases {
            let d = Dir::new("nocheck", &[]);
            assert_eq!(committed(&d, rc, &v), want);
            assert!(!is_file(&format!("{}/verdict", d.0)), "{v:?} 不写 verdict");
        }
    }

    #[test]
    fn table_with_check() {
        let cases = [
            (
                0,
                Verdict::Pass(PassBy::Check),
                "pass",
                "completed unknown pass unknown passed root_completion",
            ),
            (
                0,
                Verdict::CheckFail(3),
                "fail exit=3",
                "completed unknown fail unknown check-failed failure",
            ),
            (
                0,
                Verdict::CheckUnknown,
                "unknown check-exit=77",
                "completed unknown unknown unknown check-unknown input",
            ),
            (
                0,
                Verdict::CheckChanged,
                "fail check-changed",
                "completed unknown unknown unknown check-changed unverifiable",
            ),
            (
                3,
                Verdict::TaskExit(3),
                "skipped task-exit=3",
                "failed unknown skipped unknown task-exit failure",
            ),
            (
                124,
                Verdict::TaskExit(124),
                "skipped task-exit=124",
                "timed_out unknown skipped unknown timed-out interruption",
            ),
            (
                129,
                Verdict::Stopped,
                "skipped stopped",
                "interrupted unknown skipped unknown stopped interruption",
            ),
            (
                143,
                Verdict::Killed("TERM".into()),
                "skipped killed sig=TERM",
                "interrupted unknown skipped unknown killed interruption",
            ),
        ];
        for (rc, v, text, want) in cases {
            let d = Dir::new("check", &[("check.sh", "true\n"), ("check.log", "")]);
            assert_eq!(committed(&d, rc, &v), want);
            assert_eq!(cat(&format!("{}/verdict", d.0)), text);
        }
    }

    #[test]
    fn table_self_reported() {
        let pass = &[("selfverdict", ""), ("cmd-verdict", "pass\n")];
        for (v, want) in [
            (
                Verdict::Pass(PassBy::SelfOnly),
                "completed pass unknown unknown self-pass root_completion",
            ),
            (
                Verdict::Pass(PassBy::Worker("/run".into())),
                "completed pass pass unknown passed root_completion",
            ),
            (
                Verdict::SelfPassMismatch(vec!["/run".into()]),
                "completed pass unknown unknown self-pass-mismatch unverifiable",
            ),
        ] {
            assert_eq!(committed(&Dir::new("selfpass", pass), 0, &v), want);
        }
        for (line, code, key, want) in [
            (
                "fail a：x",
                Code::RetriesExhausted,
                "a",
                "completed fail fail unknown retries-exhausted@a failure",
            ),
            (
                "fail a：x",
                Code::DiscoverMismatch,
                "a",
                "completed fail fail unknown discover-mismatch@a failure",
            ),
            (
                "fail g：x",
                Code::OutOfBounds,
                "g",
                "completed fail fail unknown out-of-bounds@g failure",
            ),
            (
                "waiting g：x",
                Code::Gate,
                "g",
                "completed unknown waiting held gate@g approval",
            ),
            (
                "waiting p：x",
                Code::Pending,
                "p",
                "completed unknown waiting held pending@p input",
            ),
            (
                "unknown a：x",
                Code::Hole,
                "a",
                "completed unknown unknown unknown hole@a unverifiable",
            ),
            (
                "unknown a：x",
                Code::CheckUnknown,
                "a",
                "completed unknown unknown unknown check-unknown@a input",
            ),
            (
                "fail a：x",
                Code::Tampered,
                "a",
                "completed fail unknown unknown tampered@a unverifiable",
            ),
            (
                "unknown x",
                Code::EvidenceWrite,
                "a",
                "completed unknown unknown unknown evidence-write@a unverifiable",
            ),
            (
                "fail x",
                Code::Usage,
                "",
                "failed fail unknown unknown usage input",
            ),
            (
                "fail a：x",
                Code::StartFailed,
                "a",
                "failed fail unknown unknown start-failed@a failure",
            ),
            (
                "fail a：x",
                Code::Busy,
                "a",
                "failed fail unknown unknown busy@a interruption",
            ),
            // 不该由 pi-worker 报的代码不采信
            (
                "fail a：x",
                Code::Passed,
                "a",
                "completed fail fail unknown reported failure",
            ),
        ] {
            let d = Dir::new("worker", &[]);
            // 124 也不改判：结论是 pi-worker 报的
            d.worker(line, Some(&Reason::at(code, key)));
            let own = self_report(&d.0);
            let v = Verdict::Reported(own.word.unwrap(), own.line, own.by);
            assert_eq!(committed(&d, 124, &v), want);
        }
    }

    #[test]
    fn reports_without_a_usable_reason() {
        let gate = Reason::at(Code::Gate, "g");
        for (line, rc, want) in [
            ("fail x", 1, "completed fail fail unknown reported failure"),
            (
                "unknown x",
                1,
                "completed unknown unknown unknown reported unverifiable",
            ),
            (
                "waiting x",
                1,
                "completed unknown waiting unknown reported approval",
            ),
            (
                "fail x",
                124,
                "timed_out fail unknown unknown timed-out interruption",
            ),
        ] {
            let d = Dir::new("other", &[]);
            // .src 是给另一份结论写的
            d.worker("waiting g：等人放行", Some(&gate));
            d.put("cmd-verdict", &format!("{line}\n"));
            let own = self_report(&d.0);
            assert_eq!(own.by, Reporter::Other);
            let v = Verdict::Reported(own.word.unwrap(), own.line, own.by);
            assert_eq!(committed(&d, rc, &v), want);
        }
        // 旧版 pi-worker：哈希对得上，没有代码
        let d = Dir::new("oldpw", &[]);
        d.worker("waiting g：等人放行", None);
        let own = self_report(&d.0);
        let v = Verdict::Reported(Word::Waiting, own.line, own.by);
        assert_eq!(
            committed(&d, 78, &v),
            "completed unknown waiting unknown reported approval"
        );
    }

    #[test]
    fn open_holes_are_appended_once() {
        let d = Dir::new("holes", &[("open-holes", "k\t验收漏洞：x\n")]);
        let link = format!("{{\"kind\":\"pi-worker\",\"run_dir\":\"{}\"}}\n", d.0);
        d.put("links.jsonl", &link);
        assert!(committed(&d, 0, &Verdict::NoCheck).ends_with(" root_completion,unverifiable"));
        let changed = committed(&d, 0, &Verdict::CheckChanged);
        assert!(changed.ends_with(" check-changed unverifiable"));
        d.put("open-holes", "\n");
        rm(&format!("{}/verdict", d.0));
        assert!(committed(&d, 0, &Verdict::NoCheck).ends_with(" root_completion"));
    }

    #[test]
    fn unwritable_result_is_logged_and_verdict_still_written() {
        let d = Dir::new("ro", &[("check.sh", ""), ("log", "输出\n")]);
        std::fs::create_dir(format!("{}/{FILE}.tmp", d.0)).unwrap();
        commit(&d.0, "ab", 0, &Verdict::CheckFail(1));
        assert!(!exists(&format!("{}/{FILE}", d.0)));
        assert_eq!(cat(&format!("{}/verdict", d.0)), "fail exit=1");
        assert!(cat(&format!("{}/log", d.0)).contains("result.json 写入失败"));
    }

    #[test]
    fn only_records_of_this_attempt_count() {
        let d = Dir::new("cur", &[("rc", "0\n")]);
        assert_eq!(current(&d.0), None);
        d.put(FILE, "{\"attemptId\":12,\"run\":\"completed\"}\n");
        assert_eq!(current(&d.0), None, "影子草案不算");
        d.put(FILE, "{\"attemptId\":\"legacy\"}\n");
        assert!(current(&d.0).is_some());
        d.put("attempt", "ab\n");
        assert_eq!(current(&d.0), None);
    }

    /// 旧任务（没有结论记录）：bgjob 自己的判词
    #[test]
    fn old_jobs_from_bgjob_text() {
        for (rc, state, check, verdict, want) in [
            (
                "0",
                "done",
                true,
                "pass",
                "completed unknown pass unknown passed root_completion",
            ),
            (
                "0",
                "done",
                true,
                "fail exit=9",
                "completed unknown fail unknown check-failed failure",
            ),
            (
                "0",
                "done",
                true,
                "unknown check-exit=77",
                "completed unknown unknown unknown check-unknown input",
            ),
            (
                "0",
                "done",
                true,
                "fail check-changed",
                "completed unknown unknown unknown check-changed unverifiable",
            ),
            (
                "1",
                "done",
                true,
                "skipped task-exit=1",
                "failed unknown skipped unknown task-exit failure",
            ),
            (
                "124",
                "done",
                true,
                "skipped task-exit=124",
                "timed_out unknown skipped unknown timed-out interruption",
            ),
            (
                "129",
                "stopped",
                true,
                "skipped stopped",
                "interrupted unknown skipped unknown stopped interruption",
            ),
            (
                "129",
                "killed",
                true,
                "skipped killed sig=HUP",
                "interrupted unknown skipped unknown killed interruption",
            ),
            (
                "129",
                "stopped",
                false,
                "",
                "interrupted unknown unknown unknown stopped interruption",
            ),
            (
                "0",
                "done",
                false,
                "",
                "completed unknown unknown unknown no-check root_completion",
            ),
            (
                "4",
                "done",
                false,
                "",
                "failed unknown unknown unknown task-exit failure",
            ),
            (
                "1",
                "",
                false,
                "",
                "failed unknown unknown unknown start-failed failure",
            ),
            (
                "0",
                "done",
                true,
                "",
                "completed unknown unknown unknown reported unverifiable",
            ),
            (
                "0",
                "done",
                false,
                "pass",
                "completed unknown unknown unknown self-pass root_completion",
            ),
            (
                "0",
                "done",
                true,
                "fail 没见过的句式",
                "completed unknown fail unknown reported failure",
            ),
        ] {
            let d = Dir::new("old", &[("rc", rc)]);
            if check {
                d.put("check.sh", "");
            }
            if !state.is_empty() {
                d.put(
                    "state",
                    &format!("2026-01-01T00:00:00+0800 {state} rc={rc}\n"),
                );
            }
            if !verdict.is_empty() {
                d.put("verdict", &format!("{verdict}\n"));
            }
            assert_eq!(brief(&from_disk(&d.0)), want, "{verdict:?} {state} {rc}");
        }
    }

    /// 旧任务：pi-worker 没写原因代码时的判词
    #[test]
    fn old_jobs_from_worker_text() {
        for (rc, line, want) in [
            (
                71,
                "fail 01-a：做这一段时验收未过（验收退出码 1，重试 2 次后仍不过）",
                "retries-exhausted@01-a",
            ),
            (
                71,
                "fail a：终检修复验收未过（验收超时（600s），重试 1 次后仍不过）",
                "retries-exhausted@a",
            ),
            (
                71,
                "fail 01-g/x：验收未过（验收退出码 1，重试用尽）",
                "retries-exhausted@01-g/x",
            ),
            (
                71,
                "fail a：发现段缺少通过记录或契约快照不符",
                "discover-mismatch@a",
            ),
            (
                71,
                "fail 01-g：3 个文件越界（不在任何单位的 .paths 里）：a b c",
                "out-of-bounds@01-g",
            ),
            (71, "fail 01-g：2 个单位没过（x y）", "reported"),
            (
                78,
                "waiting 04-g：等人放行（见 gates/04-g.review.md；touch x）",
                "gate@04-g",
            ),
            (78, "waiting p：等主会话补契约；见 /r", "pending@p"),
            (
                77,
                "unknown 01-all：worker 报告验收漏洞（验收漏洞：fail exit=1）",
                "hole@01-all",
            ),
            (
                77,
                "unknown a：验收判不了（验收 exit 77）",
                "check-unknown@a",
            ),
            (
                77,
                "unknown 01-g：2 个单位验收判不了（x y）、1 个单位 worker 报告验收漏洞（z）",
                "check-unknown@01-g",
            ),
            (
                77,
                "unknown 01-g：2 个单位 worker 报告验收漏洞（x y）",
                "hole@01-g",
            ),
            (77, "unknown 结论证据写入失败", "evidence-write"),
            (73, "fail 02-b：验收定义在运行中被改", "tampered@02-b"),
            (
                2,
                "fail a：会话没跑起来（返回 2，模型没有被调起；报错见 log）",
                "start-failed@a",
            ),
            (2, "fail 契约文件不存在：../spec.md", "usage"),
            (2, "fail 01-g：2 个单位没过（x y）", "reported"),
            (2, "fail 写不进 /r/gates/a.review.md", "reported"),
            (
                75,
                "fail a：run_dir 被另一个 pi-worker 会话占用（/r），等它结束后重发",
                "busy@a",
            ),
            (
                75,
                "fail run_dir 上已有另一个带验收的 pi-worker 在跑（/r/.chain.lock 被占），稍后再试",
                "busy",
            ),
            (71, "fail 改写过的句子", "reported"),
        ] {
            let d = Dir::new("oldw", &[("rc", &rc.to_string()), ("state", "t done\n")]);
            d.worker(line, None);
            d.put("verdict", &format!("{line}\n"));
            let got = brief(&from_disk(&d.0));
            assert_eq!(got.split(' ').nth(4), Some(want), "{line}");
            // 有代码就不看文字
            d.worker(line, Some(&Reason::at(Code::Gate, "k")));
            let got = brief(&from_disk(&d.0));
            assert_eq!(got.split(' ').nth(4), Some("gate@k"));
            // .src 对不上：不认
            d.put("cmd-verdict.src", "0\t/r\t1\tgate\tk\n");
            let got = brief(&from_disk(&d.0));
            assert_eq!(got.split(' ').nth(4), Some("reported"));
        }
    }
}
