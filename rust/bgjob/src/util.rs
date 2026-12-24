//! 共用小件：时间、文件（tmp+mv 原子写、账本一次 write、flock）、路径（bash 的逻辑 $PWD）、
//! 引号、`cut -d' '` 式取词、tmux 调用（按任务目录的 tmux_socket）、进程树（ps）、测试停点。

use std::ffi::CString;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, SystemTime};

pub use agentrt::file::{
    LockErr, exists, flock_nb, is_dir, is_exec_file, is_file, read_text as read, rm,
};
pub use agentrt::path::{logical_cwd, normpath, which, which_in};
use agentrt::proc::Command;
pub use agentrt::time::now;

/// tmp+mv：先写 `<p>.tmp` 再 rename（同目录，原子）。
pub fn write_atomic(p: &str, data: &[u8]) -> bool {
    agentrt::file::write_atomic(p, data).is_ok()
}

/// 追加（`>>`）。
pub fn append(p: &str, data: &[u8]) -> bool {
    agentrt::file::append(p, data).is_ok()
}

/// `date +%Y-%m-%dT%H:%M:%S%z`（本地时区）。
pub fn ts() -> String {
    let tm = agentrt::time::local_tm(now());
    let off = tm.tm_gmtoff;
    let (sign, a) = if off < 0 { ('-', -off) } else { ('+', off) };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}{:02}{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        sign,
        a / 3600,
        (a % 3600) / 60
    )
}

/// UTC 的 YYYY-MM-DDTHH:MM:SS（后面可带小数与 Z）→ epoch 秒（jaq 的 fromdateiso8601）。
pub fn parse_utc(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let n = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (
        n(0..4)?,
        n(5..7)?,
        n(8..10)?,
        n(11..13)?,
        n(14..16)?,
        n(17..19)?,
    );
    // days_from_civil（Howard Hinnant）
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + h * 3600 + mi * 60 + se)
}

// ---------------- 文件 ----------------

/// `[ -s f ]`
pub fn nonempty(p: &str) -> bool {
    fs::metadata(p).map(|m| m.len() > 0).unwrap_or(false)
}

/// `$(cat f)`：去掉末尾全部换行；读不了为空。
pub fn cat(p: &str) -> String {
    read(p)
        .map(|s| s.trim_end_matches('\n').to_string())
        .unwrap_or_default()
}

pub fn mtime(p: &str) -> Option<i64> {
    fs::metadata(p).ok().map(|m| m.mtime())
}

pub fn mtime_full(p: &str) -> Option<SystemTime> {
    fs::metadata(p).ok().and_then(|m| m.modified().ok())
}

pub fn inode(p: &str) -> Option<u64> {
    fs::metadata(p).ok().map(|m| m.ino())
}

/// `[ a -nt b ]`：a 在且（b 不在或 a 的修改时间更新）。
pub fn newer(a: &str, b: &str) -> bool {
    match (mtime_full(a), mtime_full(b)) {
        (Some(x), Some(y)) => x > y,
        (Some(_), None) => true,
        (None, Some(_)) | (None, None) => false,
    }
}

/// 60 秒内写过（`_young`）。
pub fn young(p: &str) -> bool {
    is_file(p) && mtime(p).is_some_and(|m| now() - m < 60)
}

/// 直接写（`>`）。
pub fn write(p: &str, data: &[u8]) -> bool {
    fs::write(p, data).is_ok()
}

/// 账本追加：整行（含 \n）对 O_APPEND 打开的 fd 做一次 write(2)。
pub fn ledger_append(p: &str, line: &[u8]) -> bool {
    if line.is_empty() {
        return false;
    }
    let Ok(c) = CString::new(p) else {
        return false;
    };
    // SAFETY: open/write/close 只作用于本函数打开的 fd；缓冲区在调用期间有效。
    unsafe {
        let fd = libc::open(
            c.as_ptr(),
            libc::O_WRONLY | libc::O_APPEND | libc::O_CREAT | libc::O_CLOEXEC,
            0o644 as libc::c_uint,
        );
        if fd < 0 {
            return false;
        }
        let n = libc::write(fd, line.as_ptr().cast(), line.len());
        libc::close(fd);
        n >= 0 && n as usize == line.len()
    }
}

/// 以 0600 新建（`umask 077` 下的 `>`）。
pub fn write_private(p: &str, data: &[u8]) -> bool {
    rm(p);
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(p)
        .and_then(|mut f| f.write_all(data))
        .is_ok()
}

/// `"$root"/*/` 的名字：目录（含指向目录的 symlink），不含点开头的；按 locale 排序（同 bash 的 glob）。
pub fn list_dirs(root: &str) -> Vec<String> {
    let Ok(rd) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut v: Vec<String> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.') && is_dir(&format!("{root}/{n}")))
        .collect();
    v.sort_by(|a, b| collate(a, b));
    v
}

fn collate(a: &str, b: &str) -> std::cmp::Ordering {
    static INIT: std::sync::Once = std::sync::Once::new();
    // SAFETY: setlocale 只在第一次比较前调用一次；strcoll 读两个以 NUL 结尾的串。
    INIT.call_once(|| unsafe {
        libc::setlocale(libc::LC_COLLATE, c"".as_ptr());
    });
    match (CString::new(a), CString::new(b)) {
        (Ok(x), Ok(y)) => {
            let r = unsafe { libc::strcoll(x.as_ptr(), y.as_ptr()) };
            r.cmp(&0).then_with(|| a.cmp(b))
        }
        (Ok(_), Err(_)) | (Err(_), Ok(_)) | (Err(_), Err(_)) => a.cmp(b),
    }
}

// ---------------- 文本 ----------------

/// `cut -d' ' -f<from>[-]`：逐行取第 from 个字段（to_end 时取到行尾）；行里没有空格时整行原样；结果去掉末尾换行（`$(…)`）。
pub fn cut_sp(text: &str, from: usize, to_end: bool) -> String {
    let mut out = Vec::new();
    for line in text.split_terminator('\n') {
        if !line.contains(' ') {
            out.push(line.to_string());
            continue;
        }
        let f: Vec<&str> = line.split(' ').collect();
        let s = if to_end {
            f.get(from - 1..).map(|x| x.join(" ")).unwrap_or_default()
        } else {
            f.get(from - 1).map(|x| x.to_string()).unwrap_or_default()
        };
        out.push(s);
    }
    out.join("\n").trim_end_matches('\n').to_string()
}

/// `cut -d' ' -f1 f`（读不了为空）。
pub fn word1(p: &str) -> String {
    read(p).map(|s| cut_sp(&s, 1, false)).unwrap_or_default()
}

/// 前 n 个字符（`${v:0:n}`）。
pub fn head_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// bash 的 `printf %q`（可打印字符的反斜杠写法；含控制字符时退回单引号写法——bash 读回来同样是原值）。
pub fn shq(s: &str) -> String {
    if s.is_empty() {
        return "''".into();
    }
    if s.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}') {
        return format!("'{}'", s.replace('\'', "'\\''"));
    }
    let mut o = String::new();
    for (i, c) in s.chars().enumerate() {
        let special = matches!(
            c,
            ' ' | '!'
                | '"'
                | '$'
                | '&'
                | '\''
                | '('
                | ')'
                | '*'
                | ','
                | ';'
                | '<'
                | '>'
                | '?'
                | '['
                | '\\'
                | ']'
                | '^'
                | '`'
                | '{'
                | '|'
                | '}'
        ) || (i == 0 && (c == '#' || c == '~'));
        if special {
            o.push('\\');
        }
        o.push(c);
    }
    o
}

/// shq 的反向（只认 shq 写出的形状：裸词、'…'、\' 拼接）。
pub fn unshq(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars();
    while let Some(c) = it.next() {
        match c {
            '\'' => {
                for q in it.by_ref() {
                    if q == '\'' {
                        break;
                    }
                    out.push(q);
                }
            }
            '\\' => {
                if let Some(n) = it.next() {
                    out.push(n);
                }
            }
            c => out.push(c),
        }
    }
    out
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-'
}

/// bash 正则 `(^|[^[:alnum:]_-])<word>` 的每个命中位置（返回 word 之后的偏移）。
pub fn word_hits<'a>(s: &'a str, word: &str) -> Vec<&'a str> {
    let mut v = Vec::new();
    let mut from = 0;
    while let Some(i) = s[from..].find(word) {
        let at = from + i;
        let ok = s[..at].chars().next_back().is_none_or(|p| !is_word_char(p));
        if ok {
            v.push(&s[at + word.len()..]);
        }
        from = at + word.len().max(1);
        if from > s.len() {
            break;
        }
    }
    v
}

/// pi-worker 命令名之后的部分：`pi-worker(-py|-go|-rs)?` 匹配后剩下的（每个变体都试）。
pub fn piworker_tails(s: &str) -> Vec<&str> {
    let mut v = Vec::new();
    for rest in word_hits(s, "pi-worker") {
        v.push(rest);
        for suf in ["-py", "-go", "-rs"] {
            if let Some(r) = rest.strip_prefix(suf) {
                v.push(r);
            }
        }
    }
    v
}

pub fn starts_space(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_whitespace())
}

/// `([^[:alnum:]_-]|$)`
pub fn starts_boundary(s: &str) -> bool {
    s.chars().next().is_none_or(|c| !is_word_char(c))
}

/// `pi[[:space:]]+-p`（返回之后的部分）
pub fn pi_dash_p(s: &str) -> Vec<&str> {
    let mut v = Vec::new();
    for rest in word_hits(s, "pi") {
        let t = rest.trim_start_matches(|c: char| c.is_whitespace());
        if t.len() < rest.len()
            && let Some(r) = t.strip_prefix("-p")
        {
            v.push(r);
        }
    }
    v
}

// ---------------- 路径 ----------------

pub fn dirname(p: &str) -> String {
    let t = p.trim_end_matches('/');
    if t.is_empty() {
        return if p.is_empty() { ".".into() } else { "/".into() };
    }
    match t.rfind('/') {
        Some(i) => {
            let d = t[..i].trim_end_matches('/');
            if d.is_empty() { "/".into() } else { d.into() }
        }
        None => ".".into(),
    }
}

pub fn basename(p: &str) -> String {
    let t = p.trim_end_matches('/');
    if t.is_empty() {
        return if p.is_empty() {
            String::new()
        } else {
            "/".into()
        };
    }
    match t.rfind('/') {
        Some(i) => t[i + 1..].to_string(),
        None => t.to_string(),
    }
}

/// `$(cd "$d" && pwd)`：逻辑路径。
pub fn cd_pwd(d: &str) -> String {
    let p = if d.starts_with('/') {
        d.to_string()
    } else {
        format!("{}/{}", logical_cwd(), d)
    };
    normpath(&p)
}

/// realpath（跟 symlink）；失败原样。
pub fn realpath(p: &str) -> String {
    fs::canonicalize(p)
        .map(|c| c.to_string_lossy().into_owned())
        .unwrap_or_else(|_| p.to_string())
}

/// 写死的 bash：`PATH=/opt/homebrew/bin:/usr/local/bin:$PATH command -v bash`（launchd 的精简 PATH 下也不落到 3.2）。
pub fn bash_bin() -> String {
    let p = format!(
        "/opt/homebrew/bin:/usr/local/bin:{}",
        std::env::var("PATH").unwrap_or_default()
    );
    which_in("bash", &p).unwrap_or_else(|| "bash".into())
}

// ---------------- 进程 ----------------

/// 退出码（被信号杀 → 128+n，同 bash 的 $?）。
pub fn code_of(st: ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    match (st.code(), st.signal()) {
        (Some(c), _) => c,
        (None, Some(s)) => 128 + s,
        (None, None) => 1,
    }
}

/// 跑一条命令拿 stdout（失败为 None）。
pub fn output(cmd: &mut Command) -> Option<(i32, Vec<u8>)> {
    let o = cmd
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    Some((code_of(o.status), o.stdout))
}

/// `ps -A -o pid=,ppid=`：(pid, ppid) 表；拿不到为空。另返回 ps 自己的 pid（排除它）。
pub fn ps_table(cols: &str) -> (Vec<(i32, i32, String)>, i32) {
    let Ok(child) = Command::new("ps")
        .args(["-A", "-o", cols])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return (Vec::new(), -1);
    };
    let me = child.id() as i32;
    let Ok(o) = child.wait_with_output() else {
        return (Vec::new(), me);
    };
    let text = String::from_utf8_lossy(&o.stdout);
    let mut v = Vec::new();
    for line in text.lines() {
        let mut it = line.split_whitespace();
        let (Some(a), Some(b)) = (it.next(), it.next()) else {
            continue;
        };
        let (Ok(pid), Ok(ppid)) = (a.parse::<i32>(), b.parse::<i32>()) else {
            continue;
        };
        let rest: Vec<&str> = it.collect();
        v.push((pid, ppid, rest.join(" ")));
    }
    (v, me)
}

/// r 的全部子孙（不含 r 与 ps 自己）。
pub fn descendants(r: i32) -> Vec<i32> {
    let (t, me) = ps_table("pid=,ppid=");
    tree_of(r, &t, me)
}

pub fn tree_of(r: i32, t: &[(i32, i32, String)], me: i32) -> Vec<i32> {
    let mut set = vec![r];
    loop {
        let mut grew = false;
        for (p, pp, _) in t {
            if *p != me && !set.contains(p) && set.contains(pp) {
                set.push(*p);
                grew = true;
            }
        }
        if !grew {
            break;
        }
    }
    set.retain(|p| *p != r);
    set
}

pub fn alive(pid: i32) -> bool {
    // SAFETY: kill(pid, 0) 只探测。
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

/// 进程确实不在（ESRCH）；无权探测的算在。
pub fn gone(pid: i32) -> bool {
    // SAFETY: kill(pid, 0) 只探测。
    pid > 0
        && unsafe { libc::kill(pid, 0) } != 0
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

pub fn kill(pid: i32, sig: i32) {
    if pid > 0 {
        // SAFETY: 向指定进程发信号。
        unsafe {
            libc::kill(pid, sig);
        }
    }
}

/// `ps -p <pid> -o command=`
pub fn ps_command(pid: i32) -> Option<String> {
    let (rc, out) = output(Command::new("ps").args(["-p", &pid.to_string(), "-o", "command="]))?;
    if rc != 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

pub fn sleep_s(s: f64) {
    std::thread::sleep(Duration::from_secs_f64(s.max(0.0)));
}

/// 测试接缝：BGJOB_TEST_HOLD=<目录> 且 <目录>/<点>.hold 在 → 写 <点>.held，等 .hold 被删（至多 1800s）。
pub fn test_hold(point: &str) {
    let Some(dir) = std::env::var("BGJOB_TEST_HOLD")
        .ok()
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let hold = format!("{dir}/{point}.hold");
    if !exists(&hold) {
        return;
    }
    write(&format!("{dir}/{point}.held"), b"");
    let mut i = 0;
    while exists(&hold) && i < 18000 {
        sleep_s(0.1);
        i += 1;
    }
}

// ---------------- tmux ----------------

/// 测试接缝 BGJOB_TEST_TMUX：所有 tmux 调用改调它。
pub fn tmux_cmd() -> Command {
    match std::env::var("BGJOB_TEST_TMUX") {
        Ok(t) if !t.is_empty() => Command::new(t),
        Ok(_) | Err(_) => Command::new("tmux"),
    }
}

/// 任务目录记录的 socket 名（tmux_socket）；None = 旧任务，走默认 server。
pub fn tm_socket(d: &str) -> Option<String> {
    let sock = format!("{d}/tmux_socket");
    is_file(&sock).then(|| cat(&sock))
}

/// 有 socket 名 → -L <名>；没有 → 默认 server，并去掉 TMUX。
fn tm_cmd(sock: Option<&str>, args: &[&str]) -> Command {
    let mut c = tmux_cmd();
    if let Some(s) = sock {
        c.arg("-L").arg(s);
    } else {
        c.env_remove("TMUX");
    }
    c.args(args);
    c
}

/// 按任务目录记录的 socket 调 tmux（`_tm`），只要成败。
pub fn tm(d: &str, args: &[&str]) -> bool {
    tm_cmd(tm_socket(d).as_deref(), args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// 同 `tm`，但起了就返回、不等它。
pub fn tm_spawn(d: &str, args: &[&str]) -> Option<std::process::Child> {
    tm_cmd(tm_socket(d).as_deref(), args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

/// 调 tmux 拿 stdout；失败（含 server 没开）为 None。
pub fn tm_out(sock: Option<&str>, args: &[&str]) -> Option<String> {
    let (rc, out) = output(&mut tm_cmd(sock, args))?;
    (rc == 0).then(|| String::from_utf8_lossy(&out).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shq_matches_printf_q_and_roundtrips() {
        assert_eq!(shq("/a/b/pi-worker"), "/a/b/pi-worker");
        assert_eq!(shq(""), "''");
        assert_eq!(shq("a b'c"), "a\\ b\\'c");
        assert_eq!(shq("#x~"), "\\#x~");
        for s in [
            "", "plain", "a b", "it's", "x\ny", "$(rm)", "é 中", "~/q", "\\",
        ] {
            assert_eq!(unshq(&shq(s)), s);
        }
    }

    #[test]
    fn cut_and_words() {
        assert_eq!(cut_sp("2026 done rc=0\n", 2, false), "done");
        assert_eq!(cut_sp("2026 done rc=0\n", 2, true), "done rc=0");
        assert_eq!(cut_sp("nospace\n", 2, false), "nospace");
        assert!(
            piworker_tails("x pi-worker --check")
                .iter()
                .any(|t| starts_space(t))
        );
        assert!(
            !piworker_tails("mypi-worker --check")
                .iter()
                .any(|t| starts_space(t))
        );
        assert!(
            piworker_tails("pi-worker-rs x")
                .iter()
                .any(|t| starts_space(t))
        );
        assert!(
            pi_dash_p("echo pi  -p x")
                .iter()
                .any(|r| starts_boundary(r))
        );
        assert!(!pi_dash_p("echo pi -px").iter().any(|r| starts_boundary(r)));
    }

    #[test]
    fn utc_parse() {
        assert_eq!(parse_utc("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_utc("2026-12-14T03:02:04.314Z"), Some(1797217324));
    }
}
