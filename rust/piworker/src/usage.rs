//! Only values from the current pi stdout stream cross the session boundary.
use crate::core::err;
use crate::json::{self, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;

const KEYS: [&str; 4] = ["input", "output", "cacheRead", "cacheWrite"];
#[derive(Clone, Copy, Default)]
struct Counts {
    tokens: [u64; 4],
    cost: Option<f64>,
    missing: bool,
}
fn number<T: std::str::FromStr>(v: Option<&Value>) -> Option<T> {
    if let Some(Value::Num(s)) = v {
        s.parse().ok()
    } else {
        None
    }
}
impl Counts {
    fn read(v: &Value, cost: Option<&Value>) -> Self {
        let cost = number::<f64>(cost).filter(|x| x.is_finite() && *x >= 0.0);
        let mut missing = cost.is_none();
        let tokens = KEYS.map(|key| {
            number(v.get(key)).unwrap_or_else(|| {
                missing = true;
                0
            })
        });
        Self {
            tokens,
            cost,
            missing,
        }
    }
    fn add(&mut self, v: Self) {
        self.missing |= v.missing;
        for (dst, n) in self.tokens.iter_mut().zip(v.tokens) {
            if let Some(sum) = dst.checked_add(n) {
                *dst = sum
            } else {
                self.missing = true
            }
        }
        if let Some(c) = v.cost {
            let sum = self.cost.unwrap_or_default() + c;
            if sum.is_finite() {
                self.cost = Some(sum)
            } else {
                self.missing = true
            }
        }
    }
    fn json(&self) -> Value {
        let mut v = Value::Obj(
            KEYS.iter()
                .zip(self.tokens)
                .map(|(&k, n)| (k.into(), Value::Num(n.to_string())))
                .collect(),
        );
        v.set(
            "cost_usd",
            self.cost.map_or(Value::Null, |c| Value::Num(c.to_string())),
        );
        v.set("complete", Value::Bool(!self.missing));
        v
    }
}
#[derive(Default)]
pub struct Usage {
    total: Counts,
    models: BTreeMap<String, Counts>,
    seen: BTreeSet<String>, // per pi stdout stream; not serialized
}
impl Usage {
    pub fn incomplete(&mut self) {
        self.total.missing = true;
    }
    fn add(&mut self, key: String, v: Counts) {
        self.models.entry(key).or_default().add(v);
        self.total.add(v);
    }
    pub fn observe(&mut self, line: &[u8]) {
        const EVENT: &[u8] = b"message_end";
        if !line.windows(EVENT.len()).any(|s| s == EVENT) {
            return;
        }
        let Some(e) = std::str::from_utf8(line).ok().and_then(json::parse) else {
            self.incomplete();
            return;
        };
        if e.get("type").and_then(Value::as_str) != Some("message_end") {
            return;
        }
        let Some(m) = e.get("message") else { return };
        if m.get("role").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        if let Some(id) = m.get("id").and_then(Value::as_str)
            && !id.is_empty()
            && !self.seen.insert(id.into())
        {
            return;
        }
        let u = m.get("usage").unwrap_or(&Value::Null);
        let mut c = Counts::read(u, u.get("cost").and_then(|v| v.get("total")));
        let mut label = |key| {
            m.get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    c.missing = true;
                    "unknown"
                })
        };
        let model = format!("{}/{}", label("provider"), label("model"));
        self.add(model, c);
    }
    pub fn merge(&mut self, other: &Self) {
        self.total.missing |= other.total.missing;
        for (name, &c) in &other.models {
            self.add(name.clone(), c);
        }
    }
    pub fn json(&self) -> Value {
        let mut v = self.total.json();
        v.set(
            "models",
            Value::Obj(
                self.models
                    .iter()
                    .map(|(k, c)| (k.clone(), c.json()))
                    .collect(),
            ),
        );
        v
    }
    pub fn finish_call(&mut self) {
        if self.models.is_empty() {
            self.incomplete();
        }
    }
    pub fn send(&self, path: &str, rc: i32) {
        let mut v = self.json();
        v.set("rc", Value::Num(rc.to_string()));
        if let Err(e) = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .and_then(|mut f| f.write_all(json::dump(&v).as_bytes()))
        {
            err(&format!("metrics usage: {e}"));
        }
    }
    pub fn receive(path: &str) -> std::io::Result<(i32, Self)> {
        let mut f = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        if !f.metadata()?.is_file() {
            return Err(std::io::Error::other("invalid usage record"));
        }
        let mut data = String::new();
        let read = f.read_to_string(&mut data);
        drop(f);
        let _ = fs::remove_file(path);
        read?;
        let invalid = || std::io::Error::other("invalid usage record");
        let v = json::parse(&data).ok_or_else(invalid)?;
        let rc = number(v.get("rc")).ok_or_else(invalid)?;
        let Some(Value::Obj(models)) = v.get("models") else {
            return Err(invalid());
        };
        let mut u = Self::default();
        u.total.missing = v.get("complete") != Some(&Value::Bool(true));
        for (name, m) in models {
            let mut c = Counts::read(m, m.get("cost_usd"));
            c.missing |= m.get("complete") != Some(&Value::Bool(true));
            u.add(name.clone(), c);
        }
        Ok((rc, u))
    }
}
