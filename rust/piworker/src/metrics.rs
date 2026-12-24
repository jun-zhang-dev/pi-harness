//! One process per invocation. The chain times its own children; never replay
//! the append-only file to calculate totals (old runs, partial writes).
use crate::core::err;
use crate::json::{self, Value};
use crate::usage::Usage;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{Seek, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

static START: OnceLock<(Instant, String)> = OnceLock::new();
static METRICS: Mutex<Option<Timing>> = Mutex::new(None);

#[derive(Clone, Copy, Default)]
pub struct CompactionStats {
    pub end_count: u64,
    pub unclosed_start_count: u64,
}

impl CompactionStats {
    fn add(&mut self, other: Self) {
        self.end_count = self.end_count.saturating_add(other.end_count);
        self.unclosed_start_count = self
            .unclosed_start_count
            .saturating_add(other.unclosed_start_count);
    }

    fn has_events(self) -> bool {
        self.end_count != 0 || self.unclosed_start_count != 0
    }
}

struct Timing {
    start: Instant,
    run: String,
    id: String,
    seq: u64,
    active: BTreeMap<u64, Span>,
    attempts: BTreeMap<String, u64>,
    usage: Usage,
    link: Option<LinkField>,
    child: Option<String>,
    compactions: BTreeMap<u64, CompactionStats>,
    compaction_totals: CompactionStats,
    totals: BTreeMap<&'static str, u128>,
}
struct Span {
    start: Instant,
    phase: &'static str,
    key: String,
    attempt: u64,
    mailbox: Option<String>,
}

pub fn init(nested: String) {
    let _ = START.set((Instant::now(), nested));
}

pub fn attach(run: &str) {
    let Some((start, token)) = START.get() else {
        return;
    };
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    *METRICS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Timing {
        start: *start,
        usage: Usage::default(),
        link: None,
        child: (!token.is_empty() && token.bytes().all(|b| b.is_ascii_digit() || b == b'-'))
            .then(|| format!("{run}/.usage-{token}")),
        run: run.into(),
        id: format!("{stamp}-{}", std::process::id()),
        seq: 0,
        active: BTreeMap::new(),
        attempts: BTreeMap::new(),
        compactions: BTreeMap::new(),
        compaction_totals: CompactionStats::default(),
        totals: ["precheck", "worker", "check", "final", "live", "recheck"]
            .into_iter()
            .map(|k| (k, 0))
            .collect(),
    });
}

pub fn begin(phase: &'static str, key: &str) -> u64 {
    let mut guard = METRICS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = guard.as_mut() else { return 0 };
    m.seq += 1;
    let attempt = m.attempts.entry(key.into()).or_default();
    if phase == "worker" {
        *attempt += 1;
    }
    m.active.insert(
        m.seq,
        Span {
            start: Instant::now(),
            phase,
            key: key.into(),
            attempt: *attempt,
            mailbox: None,
        },
    );
    m.seq
}

pub fn end(seq: u64, rc: i32) {
    let end = Instant::now();
    if let Some(m) = METRICS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        m.record(seq, rc, end);
    }
}

fn num(n: impl ToString) -> Value {
    Value::Num(n.to_string())
}

pub fn child_token(seq: u64, run: &str) -> String {
    let mut guard = METRICS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = guard.as_mut() else {
        return "1".into();
    };
    let token = format!("{}-{seq}", m.id);
    if let Some(s) = m.active.get_mut(&seq) {
        s.mailbox = Some(format!("{run}/.usage-{token}"));
    }
    token
}

pub fn add_compaction(seq: u64, stats: CompactionStats) {
    if !stats.has_events() {
        return;
    }
    let mut guard = METRICS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = guard.as_mut() else { return };
    m.compactions.entry(seq).or_default().add(stats);
}

fn send_compaction(path: &str, stats: CompactionStats) {
    let value = Value::Obj(vec![
        ("end_count".into(), num(stats.end_count)),
        (
            "unclosed_start_count".into(),
            num(stats.unclosed_start_count),
        ),
    ]);
    if let Err(e) = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut f| f.write_all(json::dump(&value).as_bytes()))
    {
        err(&format!("metrics compaction: {e}"));
    }
}

fn receive_compaction(path: &str) -> std::io::Result<CompactionStats> {
    let data = fs::read_to_string(path)?;
    let _ = fs::remove_file(path);
    let value =
        json::parse(&data).ok_or_else(|| std::io::Error::other("invalid compaction record"))?;
    let number = |key: &str| match value.get(key) {
        Some(Value::Num(s)) => s.parse::<u64>().ok(),
        _ => None,
    };
    Ok(CompactionStats {
        end_count: number("end_count")
            .ok_or_else(|| std::io::Error::other("invalid compaction record"))?,
        unclosed_start_count: number("unclosed_start_count")
            .ok_or_else(|| std::io::Error::other("invalid compaction record"))?,
    })
}

pub fn send_usage(seq: u64, rc: i32, mut usage: Usage) {
    let mut guard = METRICS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = guard.as_mut() else { return };
    usage.finish_call();
    let compaction = m.compactions.get(&seq).copied().unwrap_or_default();
    if let Some(base) = &m.child {
        usage.send(&format!("{base}-{seq}"), rc);
        if compaction.has_events() {
            send_compaction(&format!("{base}-{seq}-compaction"), compaction);
        }
    } else if let Some(s) = m.active.remove(&seq) {
        m.record_call(seq, &s, 1, rc, &usage);
        m.active.insert(seq, s);
    }
}
impl Timing {
    fn record_call(&mut self, seq: u64, s: &Span, call: u64, rc: i32, usage: &Usage) {
        self.usage.merge(usage);
        let (seg, unit) = s.key.split_once('/').unwrap_or((&s.key, ""));
        self.emit(vec![
            ("kind".into(), Value::Str("usage".into())),
            ("seq".into(), num(seq)),
            ("segment".into(), Value::Str(seg.into())),
            ("unit".into(), Value::Str(unit.into())),
            ("attempt".into(), num(s.attempt)),
            ("call".into(), num(call)),
            ("rc".into(), num(rc)),
            ("usage".into(), usage.json()),
        ]);
    }
    fn record(&mut self, seq: u64, rc: i32, end: Instant) {
        let Some(s) = self.active.remove(&seq) else {
            return;
        };
        if self.child.is_some() {
            return;
        }
        if let Some(mailbox) = &s.mailbox {
            for call in 1..=2 {
                match Usage::receive(&format!("{mailbox}-{call}")) {
                    Ok((rc, u)) => {
                        self.record_call(seq, &s, call, rc, &u);
                        if let Ok(compaction) =
                            receive_compaction(&format!("{mailbox}-{call}-compaction"))
                        {
                            self.compactions.entry(seq).or_default().add(compaction);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if call == 1 {
                            self.usage.incomplete();
                        }
                    }
                    Err(e) => {
                        err(&format!("metrics usage: {e}"));
                        self.usage.incomplete();
                    }
                }
            }
        }
        let ms = end.duration_since(s.start).as_millis();
        *self.totals.entry(s.phase).or_default() += ms;
        let compaction = self.compactions.remove(&seq).unwrap_or_default();
        self.compaction_totals.add(compaction);
        let (seg, unit) = s.key.split_once('/').unwrap_or((&s.key, ""));
        self.emit(vec![
            ("kind".into(), Value::Str("phase".into())),
            ("seq".into(), num(seq)),
            ("phase".into(), Value::Str(s.phase.into())),
            ("segment".into(), Value::Str(seg.into())),
            ("unit".into(), Value::Str(unit.into())),
            ("attempt".into(), num(s.attempt)),
            ("duration_ms".into(), num(ms)),
            ("rc".into(), num(rc)),
            ("compaction_end_count".into(), num(compaction.end_count)),
            (
                "compaction_unclosed_start_count".into(),
                num(compaction.unclosed_start_count),
            ),
        ]);
        if compaction.has_events() {
            crate::core::out(&format!(
                "pi-worker: 本段压缩次数：{}（未闭合 start：{}）",
                compaction.end_count, compaction.unclosed_start_count
            ));
        }
    }

    fn emit(&self, mut fields: Vec<(String, Value)>) -> String {
        fields.push(("invocation_id".into(), Value::Str(self.id.clone())));
        let line = format!("{}\n", json::dump(&Value::Obj(fields)));
        if let Err(e) = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(format!("{}/metrics.jsonl", self.run))
            .and_then(|mut f| {
                let meta = f.metadata()?;
                if !meta.is_file() || meta.nlink() != 1 {
                    return Err(std::io::Error::other("expected a private regular file"));
                }
                f.write_all(line.as_bytes())
            })
        {
            err(&format!("metrics.jsonl: {e}"));
        }
        line
    }
}

// Preserve early publication. JSON whitespace gives us room for an in-place
// update without rewriting bytes appended by other producers.
const LINK_SLOT: usize = 16 << 10;

// The append descriptor's current offset is ours even if another process
// appends immediately. Never seek to EOF, truncate or rewrite the whole file.
pub struct LinkField {
    path: String,
    offset: u64,
    pub old: String,
}
impl LinkField {
    pub fn update(&self, data: &str) -> std::io::Result<()> {
        use std::os::unix::fs::FileExt;
        if data.len() > self.old.len() {
            return Err(std::io::Error::other("summary exceeds reserved space"));
        }
        let f = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&self.path)?;
        let mut previous = vec![0; self.old.len()];
        f.read_exact_at(&mut previous, self.offset)?;
        if previous != self.old.as_bytes() {
            return Err(std::io::Error::other("link changed"));
        }
        f.write_all_at(data.as_bytes(), self.offset)
    }
}

pub fn append_link(path: &str, rec: &Value) -> std::io::Result<Option<LinkField>> {
    let mut f = OpenOptions::new().create(true).append(true).open(path)?;
    let mut prefix = json::dump(rec);
    let mut guard = METRICS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(m) = guard.as_mut() else {
        prefix.push('\n');
        f.write_all(prefix.as_bytes())?;
        return Ok(None);
    };
    prefix.pop();
    prefix.push_str(",\"metrics\":");
    let marker = format!(r#"{{"invocation_id":"{}"}}"#, m.id);
    let slot = format!("{marker:<LINK_SLOT$}");
    let line = format!("{prefix}{slot}}}\n");
    f.write_all(line.as_bytes())?;
    let start = f
        .stream_position()?
        .checked_sub(line.len() as u64)
        .ok_or_else(|| std::io::Error::other("invalid links offset"))?;
    m.link = Some(LinkField {
        path: path.into(),
        offset: start + prefix.len() as u64,
        old: slot,
    });
    Ok(Some(LinkField {
        path: path.into(),
        offset: start,
        old: prefix,
    }))
}

pub fn finish(rc: i32) {
    let Some(mut m) = METRICS.lock().unwrap_or_else(|e| e.into_inner()).take() else {
        return;
    };
    if m.child.is_some() {
        return;
    }
    let end = Instant::now();
    // Signal shutdown may beat wait. Close outstanding spans exactly once.
    while let Some(&seq) = m.active.keys().next() {
        m.record(seq, rc, end);
    }
    let totals = Value::Obj(m.totals.iter().map(|(&k, v)| (k.into(), num(v))).collect());
    let compaction = m.compaction_totals;
    let line = m.emit(vec![
        ("kind".into(), Value::Str("summary".into())),
        ("rc".into(), num(rc)),
        (
            "wall_ms".into(),
            num(end.duration_since(m.start).as_millis()),
        ),
        ("phase_ms".into(), totals),
        ("compaction_end_count".into(), num(compaction.end_count)),
        (
            "compaction_unclosed_start_count".into(),
            num(compaction.unclosed_start_count),
        ),
        ("usage".into(), m.usage.json()),
    ]);
    if let Some(field) = &m.link
        && let Err(e) = field.update(line.trim_end())
    {
        err(&format!("metrics links: {e}"));
    }
    let path = format!("{}/metrics.json", m.run);
    let tmp = format!("{path}.{}.tmp", m.id);
    let result = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| {
            let r = f
                .write_all(line.as_bytes())
                .and_then(|_| fs::rename(&tmp, &path));
            if r.is_err() {
                let _ = fs::remove_file(&tmp);
            }
            r
        });
    if let Err(e) = result {
        err(&format!("metrics.json: {e}"));
    }
}
