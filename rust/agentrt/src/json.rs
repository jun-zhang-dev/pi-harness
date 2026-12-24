//! 最小 JSON：解析（pi 的事件流、settings.json、meta.json、links.jsonl、git trace2 事件）与紧凑序列化。
//! 解析规则对齐 Python json（strict：字符串里不许裸控制字符；接受 NaN / Infinity）。
//! 序列化两种写法（键序保持插入顺序、数字原样、非 ASCII 原样），只差 DEL（U+007F）：
//! `dump` 按 Python json.dumps(ensure_ascii=False, separators=(",", ":"))，DEL 原样（pi-worker 用）；
//! `dump_jaq` 按 jaq -c，DEL 也写成 \u007f（bgjob 用，与 bash 版的 jaq 输出逐字节一致）。

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Arr(Vec<Value>),
    Obj(Vec<(String, Value)>),
}

impl Value {
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Obj(kv) => kv.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            Value::Null | Value::Bool(_) | Value::Num(_) | Value::Str(_) | Value::Arr(_) => None,
        }
    }

    /// jaq 的 `. + {k: v}`：键已在则原位替换，不在则追加到末尾。
    pub fn set(&mut self, key: &str, v: Value) {
        if let Value::Obj(kv) = self {
            if let Some(slot) = kv.iter_mut().find(|(k, _)| k == key) {
                slot.1 = v;
            } else {
                kv.push((key.to_string(), v));
            }
        }
    }

    pub fn is_obj(&self) -> bool {
        matches!(self, Value::Obj(_))
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::Str(s) => Some(s),
            Value::Null | Value::Bool(_) | Value::Num(_) | Value::Arr(_) | Value::Obj(_) => None,
        }
    }
}

pub struct Parser<'a> {
    s: &'a [u8],
    pub pos: usize,
}

impl<'a> Parser<'a> {
    pub fn new(s: &'a str) -> Self {
        Parser {
            s: s.as_bytes(),
            pos: 0,
        }
    }

    /// 跳过空白（Python str.isspace 的 ASCII 部分加常见 Unicode 空白）；到末尾返回 false。
    pub fn skip_ws(&mut self) -> bool {
        while self.pos < self.s.len() {
            let c = self.s[self.pos];
            if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' || c == 0x0b || c == 0x0c {
                self.pos += 1;
                continue;
            }
            if c >= 0x80 {
                let rest = std::str::from_utf8(&self.s[self.pos..]).ok();
                if let Some(ch) = rest.and_then(|r| r.chars().next())
                    && ch.is_whitespace()
                {
                    self.pos += ch.len_utf8();
                    continue;
                }
            }
            break;
        }
        self.pos < self.s.len()
    }

    fn ws(&mut self) {
        while self.pos < self.s.len() && matches!(self.s[self.pos], b' ' | b'\t' | b'\n' | b'\r') {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.s.get(self.pos).copied()
    }

    fn lit(&mut self, w: &str, v: Value) -> Result<Value, ()> {
        if self.s[self.pos..].starts_with(w.as_bytes()) {
            self.pos += w.len();
            Ok(v)
        } else {
            Err(())
        }
    }

    /// 读一个 JSON 值（前面的空白先跳过）；不合法返回 None。
    pub fn value(&mut self) -> Option<Value> {
        self.val().ok()
    }

    fn val(&mut self) -> Result<Value, ()> {
        self.ws();
        match self.peek().ok_or(())? {
            b'{' => {
                self.pos += 1;
                let mut kv = Vec::new();
                self.ws();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return Ok(Value::Obj(kv));
                }
                loop {
                    self.ws();
                    if self.peek() != Some(b'"') {
                        return Err(());
                    }
                    let k = self.string()?;
                    self.ws();
                    if self.peek() != Some(b':') {
                        return Err(());
                    }
                    self.pos += 1;
                    let v = self.val()?;
                    kv.push((k, v));
                    self.ws();
                    match self.peek() {
                        Some(b',') => self.pos += 1,
                        Some(b'}') => {
                            self.pos += 1;
                            return Ok(Value::Obj(kv));
                        }
                        _ => return Err(()),
                    }
                }
            }
            b'[' => {
                self.pos += 1;
                let mut a = Vec::new();
                self.ws();
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return Ok(Value::Arr(a));
                }
                loop {
                    a.push(self.val()?);
                    self.ws();
                    match self.peek() {
                        Some(b',') => self.pos += 1,
                        Some(b']') => {
                            self.pos += 1;
                            return Ok(Value::Arr(a));
                        }
                        _ => return Err(()),
                    }
                }
            }
            b'"' => Ok(Value::Str(self.string()?)),
            b't' => self.lit("true", Value::Bool(true)),
            b'f' => self.lit("false", Value::Bool(false)),
            b'n' => self.lit("null", Value::Null),
            b'N' => self.lit("NaN", Value::Num("NaN".into())),
            b'I' => self.lit("Infinity", Value::Num("Infinity".into())),
            b'-' if self.s[self.pos..].starts_with(b"-Infinity") => {
                self.lit("-Infinity", Value::Num("-Infinity".into()))
            }
            b'-' | b'0'..=b'9' => self.number(),
            _ => Err(()),
        }
    }

    fn number(&mut self) -> Result<Value, ()> {
        let st = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(()),
        }
        if self.peek() == Some(b'.') && matches!(self.s.get(self.pos + 1), Some(b'0'..=b'9')) {
            self.pos += 1;
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            let save = self.pos;
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if matches!(self.peek(), Some(b'0'..=b'9')) {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            } else {
                self.pos = save;
            }
        }
        Ok(Value::Num(
            String::from_utf8_lossy(&self.s[st..self.pos]).into_owned(),
        ))
    }

    fn hex4(&mut self) -> Result<u32, ()> {
        let h = self.s.get(self.pos..self.pos + 4).ok_or(())?;
        let t = std::str::from_utf8(h).map_err(|_| ())?;
        let v = u32::from_str_radix(t, 16).map_err(|_| ())?;
        self.pos += 4;
        Ok(v)
    }

    fn string(&mut self) -> Result<String, ()> {
        self.pos += 1; // 开头的 "
        let mut out: Vec<u8> = Vec::new();
        loop {
            let c = self.peek().ok_or(())?;
            match c {
                b'"' => {
                    self.pos += 1;
                    return Ok(String::from_utf8_lossy(&out).into_owned());
                }
                b'\\' => {
                    self.pos += 1;
                    let e = self.peek().ok_or(())?;
                    self.pos += 1;
                    let ch: char = match e {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let u = self.hex4()?;
                            if (0xD800..0xDC00).contains(&u)
                                && self.s[self.pos..].starts_with(b"\\u")
                            {
                                let save = self.pos;
                                self.pos += 2;
                                let lo = self.hex4()?;
                                if (0xDC00..0xE000).contains(&lo) {
                                    char::from_u32(0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00))
                                        .unwrap_or('\u{FFFD}')
                                } else {
                                    self.pos = save;
                                    '\u{FFFD}'
                                }
                            } else {
                                char::from_u32(u).unwrap_or('\u{FFFD}')
                            }
                        }
                        _ => return Err(()),
                    };
                    let mut b = [0u8; 4];
                    out.extend_from_slice(ch.encode_utf8(&mut b).as_bytes());
                }
                0..=0x1f => return Err(()),
                _ => {
                    out.push(c);
                    self.pos += 1;
                }
            }
        }
    }
}

/// 整段文本里只有一个 JSON 值（前后可有空白）。
pub fn parse(s: &str) -> Option<Value> {
    let mut p = Parser::new(s);
    let v = p.value()?;
    if p.skip_ws() {
        return None;
    }
    Some(v)
}

/// 两种紧凑序列化写法（只差 DEL 的转义）。
#[derive(Clone, Copy)]
enum Style {
    Python,
    Jaq,
}

/// 紧凑序列化（Python json.dumps(ensure_ascii=False, separators=(",", ":"))）。
pub fn dump(v: &Value) -> String {
    let mut o = String::new();
    write_val(&mut o, v, Style::Python);
    o
}

/// 紧凑序列化（jaq -c：控制字符与 DEL 写成 \u00XX）。
pub fn dump_jaq(v: &Value) -> String {
    let mut o = String::new();
    write_val(&mut o, v, Style::Jaq);
    o
}

fn write_val(o: &mut String, v: &Value, st: Style) {
    match v {
        Value::Null => o.push_str("null"),
        Value::Bool(b) => o.push_str(if *b { "true" } else { "false" }),
        Value::Num(n) => o.push_str(n),
        Value::Str(s) => write_str(o, s, st),
        Value::Arr(a) => {
            o.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                write_val(o, x, st);
            }
            o.push(']');
        }
        Value::Obj(kv) => {
            o.push('{');
            for (i, (k, x)) in kv.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                write_str(o, k, st);
                o.push(':');
                write_val(o, x, st);
            }
            o.push('}');
        }
    }
}

fn write_str(o: &mut String, s: &str, st: Style) {
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            '\u{8}' => o.push_str("\\b"),
            '\u{c}' => o.push_str("\\f"),
            c if (c as u32) < 0x20 || (c == '\u{7f}' && matches!(st, Style::Jaq)) => {
                o.push_str(&format!("\\u{:04x}", c as u32))
            }
            c => o.push(c),
        }
    }
    o.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let v =
            parse(r#"{"a":[1,2.5,-3e2,true,null],"b":"x\"\n\u00e9\ud83d\ude00","c":{}}"#).unwrap();
        assert_eq!(
            dump(&v),
            "{\"a\":[1,2.5,-3e2,true,null],\"b\":\"x\\\"\\né😀\",\"c\":{}}"
        );
        assert!(parse("{\"a\":1} x").is_none());
        let del = Value::Str("a\u{7f}\u{1}".into());
        assert_eq!(dump(&del), "\"a\u{7f}\\u0001\"");
        assert_eq!(dump_jaq(&del), "\"a\\u007f\\u0001\"");
        assert!(parse("\"a\u{1}\"").is_none());
    }
}
