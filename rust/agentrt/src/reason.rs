//! 任务结论的原因代码（词表 proto/vocab/result-reason.txt）与 `<结论文件>.src` 的格式。
//! pi-worker 写、bgjob 读，两边用同一个枚举和同一对格式化 / 解析函数：归因靠代码，不靠匹配判词文案。
//! 代码对应哪几个分面（run / acceptance / attention…）只在 rust/bgjob/src/result.rs 里定。

macro_rules! codes {
    ($($name:ident => $word:literal,)+) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum Code { $($name,)+ }

        impl Code {
            pub const ALL: &'static [Code] = &[$(Code::$name,)+];

            pub fn word(self) -> &'static str {
                match self { $(Code::$name => $word,)+ }
            }
        }
    };
}

codes! {
    Passed => "passed",
    SelfPass => "self-pass",
    NoCheck => "no-check",
    TaskExit => "task-exit",
    CheckFailed => "check-failed",
    CheckUnknown => "check-unknown",
    CheckChanged => "check-changed",
    SelfPassMismatch => "self-pass-mismatch",
    Stopped => "stopped",
    Killed => "killed",
    TimedOut => "timed-out",
    RetriesExhausted => "retries-exhausted",
    DiscoverMismatch => "discover-mismatch",
    OutOfBounds => "out-of-bounds",
    Gate => "gate",
    Pending => "pending",
    Hole => "hole",
    Tampered => "tampered",
    EvidenceWrite => "evidence-write",
    Usage => "usage",
    StartFailed => "start-failed",
    Busy => "busy",
    Reported => "reported",
}

impl Code {
    pub fn parse(s: &str) -> Option<Code> {
        Code::ALL.iter().copied().find(|c| c.word() == s)
    }
}

/// 原因：代码，加上它发生在哪一段 / 哪个并行单位（整条链的原因没有键）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reason {
    pub code: Code,
    pub key: Option<String>,
}

impl Reason {
    pub fn new(code: Code) -> Reason {
        Reason { code, key: None }
    }

    pub fn at(code: Code, key: &str) -> Reason {
        Reason {
            code,
            key: Some(key.to_string()).filter(|k| !k.is_empty()),
        }
    }
}

/// `<结论文件>.src` 的一行：结论文件内容的 sha256、run_dir、pid、原因代码、原因键（没有键为空）。
/// 哈希把原因与那一份结论绑在一起；一次原子写，读者看不到只有一半的原因。
pub fn src_line(hash: &str, run_dir: &str, pid: u32, why: &Reason) -> String {
    let flat = |s: &str| s.replace(['\t', '\n'], " ");
    format!(
        "{hash}\t{}\t{pid}\t{}\t{}\n",
        flat(run_dir),
        why.code.word(),
        flat(why.key.as_deref().unwrap_or(""))
    )
}

/// 解析出的 .src。旧版只有前三列：reason 为 None。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Src {
    pub hash: String,
    pub run_dir: String,
    pub reason: Option<Reason>,
}

pub fn parse_src(text: &str) -> Src {
    let f: Vec<&str> = text.split('\n').next().unwrap_or("").split('\t').collect();
    let col = |i: usize| f.get(i).copied().unwrap_or("");
    Src {
        hash: col(0).to_string(),
        run_dir: col(1).to_string(),
        reason: Code::parse(col(3)).map(|c| Reason::at(c, col(4))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_match_vocab_file() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../proto/vocab/result-reason.txt"
        );
        let text = std::fs::read_to_string(p).expect("读 proto/vocab/result-reason.txt");
        let words: Vec<&str> = Code::ALL.iter().map(|c| c.word()).collect();
        assert_eq!(text.lines().collect::<Vec<_>>(), words);
        for c in Code::ALL {
            assert_eq!(Code::parse(c.word()), Some(*c));
        }
        assert_eq!(Code::parse(""), None);
    }

    #[test]
    fn src_roundtrip_and_old_format() {
        let why = Reason::at(Code::Gate, "04-g");
        let s = parse_src(&src_line("ab", "/r", 7, &why));
        assert_eq!((s.hash.as_str(), s.run_dir.as_str()), ("ab", "/r"));
        assert_eq!(s.reason, Some(why));
        let none = Reason::new(Code::Usage);
        assert_eq!(parse_src(&src_line("ab", "", 7, &none)).reason, Some(none));
        assert_eq!(parse_src("ab\t/r\t7\n").reason, None);
        assert_eq!(parse_src("ab\t/r\t7\t没有这个代码\tk\n").reason, None);
        assert_eq!(parse_src("").hash, "");
    }
}
