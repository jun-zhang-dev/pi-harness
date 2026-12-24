//! 状态判定（`_status` 逐分支、同顺序）与只读命令：status / ls / stale。

use crate::util::{
    cat, cut_sp, exists, gone, head_chars, is_file, list_dirs, mtime, newer, now, ps_command, read,
    tm, tm_out, word1, young,
};
use agentrt::json::{self, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::io::Write;

/// 任务状态（proto/vocab 的 status 词）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Running,
    Finishing,
    Done,
    Stopped,
    Killed,
    Lost,
    LostQ,
    Starting,
}

impl Status {
    pub fn word(self) -> &'static str {
        match self {
            Status::Running => "running",
            Status::Finishing => "finishing",
            Status::Done => "done",
            Status::Stopped => "stopped",
            Status::Killed => "killed",
            Status::Lost => "lost",
            Status::LostQ => "lost?",
            Status::Starting => "starting",
        }
    }
}

/// 带 --watch 的 pass 目录已变时的 ls 标记（proto/vocab/verdict-marks.txt；VR 从 word() 取词）
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mark {
    /// 变了且没有被覆盖：发布前要重验
    Stale,
    /// 变了，但同一验收在更新的任务里重跑通过
    Superseded,
}

impl Mark {
    pub fn word(self) -> &'static str {
        match self {
            Mark::Stale => "stale",
            Mark::Superseded => "superseded",
        }
    }
}

#[derive(Clone, Hash, PartialEq, Eq)]
pub struct WatchKey {
    path: String,
    legacy: bool,
}

pub struct Ctx {
    pub root: String,
    /// 随仓库走的资源目录（bgjob-pin.ts、pi-worker、../config）
    pub lib: String,
    /// 收尾宽限（BGJOB_FINISH_GRACE，默认 120）
    pub grace: i64,
    /// 调用内按路径和算法去重；跨调用只复用重新验证过的缓存。
    pub fp_memo: RefCell<HashMap<WatchKey, String>>,
}

impl Ctx {
    pub fn dir(&self, n: &str) -> String {
        format!("{}/{}", self.root, n)
    }

    pub fn alive(&self, n: &str) -> bool {
        tm(&self.dir(n), &["has-session", "-t", &format!("=job-{n}")])
    }

    /// 一批任务各自的会话在不在，答案同 `alive`；同一个 socket 只问一次 tmux。
    fn alive_many(&self, names: &[&str]) -> Vec<bool> {
        let mut seen: HashMap<Option<String>, HashSet<String>> = HashMap::new();
        names
            .iter()
            .map(|n| {
                let sock = crate::util::tm_socket(&self.dir(n));
                let live = seen.entry(sock).or_insert_with_key(|sock| {
                    let fmt = "#{window_active} #{pane_index} #{session_name}";
                    let out = tm_out(sock.as_deref(), &["list-panes", "-a", "-F", fmt]);
                    live_targets(&out.unwrap_or_default())
                });
                live.contains(&format!("job-{n}"))
            })
            .collect()
    }

    /// 执行体进程还活着：pid 文件 + 命令行含 `<任务目录>/run.sh`（防 pid 复用）。
    pub fn runsh_alive(&self, n: &str) -> bool {
        let d = self.dir(n);
        let pid = cat(&format!("{d}/pid"));
        if pid.is_empty() {
            return false;
        }
        let Ok(p) = pid.trim().parse::<i32>() else {
            return false;
        };
        if gone(p) {
            return false; // 进程不在，不必起 ps
        }
        ps_command(p).is_some_and(|c| c.contains(&format!("{d}/run.sh")))
    }

    /// 收尾中（只在 tmux 已消失时被问到）。
    pub fn finishing(&self, n: &str) -> bool {
        let d = self.dir(n);
        if is_file(&format!("{d}/rc")) {
            return false;
        }
        if is_file(&format!("{d}/pid")) {
            return self.runsh_alive(n);
        }
        let st = format!("{d}/state");
        let Some(s) = read(&st) else {
            return false;
        };
        match cut_sp(&s, 2, false).as_str() {
            "done" | "stopped" | "killed" => {}
            _ => return false,
        }
        mtime(&st).is_some_and(|m| now() - m < self.grace)
    }

    /// 收尾中则等到 rc（最多宽限秒数）；返回是否已有 rc。
    pub fn await_rc(&self, n: &str) -> bool {
        let rc = format!("{}/rc", self.dir(n));
        let t0 = std::time::Instant::now();
        while !is_file(&rc) && self.finishing(n) && (t0.elapsed().as_secs() as i64) < self.grace {
            crate::util::sleep_s(0.2);
        }
        is_file(&rc)
    }

    fn rc_status(&self, n: &str) -> Status {
        let d = self.dir(n);
        let s = read(&format!("{d}/state"))
            .map(|s| cut_sp(&s, 2, false))
            .unwrap_or_default();
        match s.as_str() {
            "stopped" => Status::Stopped,
            "killed" => {
                if is_file(&format!("{d}/stopped")) {
                    Status::Stopped
                } else {
                    Status::Killed
                }
            }
            _ => Status::Done,
        }
    }

    /// 单个任务的状态。
    pub fn status(&self, n: &str) -> Status {
        self.judge(&[n], |ns| ns.iter().map(|n| self.alive(n)).collect())[0]
    }

    /// 一批任务的状态，与逐个 `status` 同一判定；每个 tmux socket 至多问两轮。
    pub fn statuses(&self, names: &[&str]) -> Vec<Status> {
        self.judge(names, |ns| self.alive_many(ns))
    }

    /// 状态判定只有这一处；单个与批量只差 `ask`（会话在不在）怎么问。
    /// 每个任务都是先看 state / rc、再问 tmux、问完在 `settle` 里复核 rc；第二轮只问刚启动的。
    fn judge(&self, names: &[&str], ask: impl Fn(&[&str]) -> Vec<bool>) -> Vec<Status> {
        let mut out: Vec<Option<Status>> = vec![None; names.len()];
        for last in [false, true] {
            let mut open = Vec::new();
            for (i, n) in names.iter().enumerate() {
                if out[i].is_some() {
                    continue;
                }
                let d = self.dir(n);
                let had_state = is_file(&format!("{d}/state"));
                if is_file(&format!("{d}/rc")) {
                    out[i] = Some(self.rc_status(n));
                } else {
                    open.push((i, had_state));
                }
            }
            if open.is_empty() {
                break;
            }
            let alive = ask(&open.iter().map(|(i, _)| names[*i]).collect::<Vec<_>>());
            for ((i, had_state), alive) in open.into_iter().zip(alive) {
                out[i] = self.settle(names[i], had_state, alive, last);
            }
        }
        out.into_iter()
            .map(|s| s.unwrap_or(Status::LostQ))
            .collect()
    }

    /// 查 rc 为假、问过 tmux 之后的判定。None = 要再问一轮（只在第一轮出现）。
    fn settle(&self, n: &str, had_state: bool, alive: bool, last: bool) -> Option<Status> {
        let d = self.dir(n);
        let state = format!("{d}/state");
        if alive {
            Some(Status::Running)
        } else if self.finishing(n) {
            Some(Status::Finishing)
        // 复核 rc：查 rc 为假后、问 tmux / 收尾期间执行体刚好写完 rc 退出，不能滑进 lost?（W7）
        } else if is_file(&format!("{d}/rc")) {
            Some(self.rc_status(n))
        } else if last {
            Some(Status::LostQ)
        } else if is_file(&format!("{d}/lost")) {
            Some(Status::Lost)
        } else if !is_file(&state)
            && (young(&format!("{d}/owner")) || young(&format!("{d}/starting")))
        {
            Some(Status::Starting)
        } else if !had_state && is_file(&state) {
            // 入口时没有 state、现在刚出现：任务在问 tmux 之后刚启动，复核一次
            None
        } else {
            Some(Status::LostQ)
        }
    }

    /// 最后活动时间（不含 lost）
    pub fn mtime(&self, n: &str) -> i64 {
        let d = self.dir(n);
        let mut m = 0;
        for f in ["rc", "log", "state", "meta.json", "cmd.sh"] {
            let p = format!("{d}/{f}");
            if exists(&p)
                && let Some(t) = mtime(&p)
                && t > m
            {
                m = t;
            }
        }
        if m > 0 { m } else { mtime(&d).unwrap_or(0) }
    }

    pub fn fp_script(&self) -> String {
        crate::fp::script(&self.lib)
    }

    fn watches(&self, n: &str) -> Vec<(String, WatchKey)> {
        let d = self.dir(n);
        let wfp = format!("{d}/watch.fp");
        if !is_file(&wfp) || word1(&format!("{d}/verdict")) != "pass" {
            return Vec::new();
        }
        let legacy = read(&format!("{d}/fp.sh")).is_some_and(|s| !s.contains("watch-nogit-v2"));
        read(&wfp)
            .unwrap_or_default()
            .split_terminator('\n')
            .map(|line| {
                let l = line.trim_matches('\t');
                let (fp, p) = l.split_once('\t').unwrap_or((l, ""));
                (
                    fp.into(),
                    WatchKey {
                        path: p.trim_start_matches('\t').into(),
                        legacy,
                    },
                )
            })
            .collect()
    }

    fn fp(&self, key: WatchKey) -> String {
        if let Some(v) = self.fp_memo.borrow().get(&key) {
            return v.clone();
        }
        let v = crate::fpcache::watch(&self.fp_script(), &key.path, key.legacy);
        self.fp_memo.borrow_mut().insert(key, v.clone());
        v
    }

    // 并行验证独立目录；输出顺序、superseded 的判断仍在主线程。
    fn preload(&self, names: &[String]) {
        let paths: std::collections::HashSet<_> = names
            .iter()
            .flat_map(|n| self.watches(n))
            .map(|(_, k)| k)
            .collect();
        if paths.is_empty() {
            return;
        }
        let paths: Vec<_> = paths.into_iter().collect();
        let script = self.fp_script();
        std::thread::scope(|scope| {
            let mut threads = Vec::new();
            for batch in paths.chunks(paths.len().div_ceil(6)) {
                let script = &script;
                if let Ok(t) = std::thread::Builder::new().spawn_scoped(scope, move || {
                    batch
                        .iter()
                        .map(|k| (k.clone(), crate::fpcache::watch(script, &k.path, k.legacy)))
                        .collect::<Vec<_>>()
                }) {
                    threads.push(t);
                }
            }
            for t in threads {
                if let Ok(rows) = t.join() {
                    self.fp_memo.borrow_mut().extend(rows);
                }
            }
        });
    }

    fn samecheck(&self, a: &str, b: &str) -> bool {
        let (ca, cb) = (format!("{a}/check.sh"), format!("{b}/check.sh"));
        if is_file(&ca) || is_file(&cb) {
            match (std::fs::read(&ca), std::fs::read(&cb)) {
                (Ok(x), Ok(y)) => x == y,
                (Ok(_), Err(_)) | (Err(_), Ok(_)) | (Err(_), Err(_)) => false,
            }
        } else {
            is_file(&format!("{a}/selfverdict"))
                && is_file(&format!("{b}/selfverdict"))
                && matches!((std::fs::read(format!("{a}/cmd.sh")), std::fs::read(format!("{b}/cmd.sh"))), (Ok(x), Ok(y)) if x == y)
        }
    }

    fn superseder(&self, n: &str, path: &str) -> Option<String> {
        let d = self.dir(n);
        for e in list_dirs(&self.root) {
            if e == n {
                continue;
            }
            let ed = self.dir(&e);
            if newer(&format!("{ed}/verdict"), &format!("{d}/verdict"))
                && self.samecheck(&ed, &d)
                && self
                    .watches(&e)
                    .into_iter()
                    .any(|(old, key)| key.path == path && self.fp(key) == old)
            {
                return Some(e);
            }
        }
        None
    }

    /// 带 --watch 且 pass 的任务目录已变：Some(("stale"|"superseded", 列表))。
    pub fn stale(&self, n: &str) -> Option<(Mark, String)> {
        let (mut out, mut sup) = (String::new(), String::new());
        for (fp, key) in self.watches(n) {
            let path = key.path.as_str();
            let nowfp = self.fp(key.clone());
            if nowfp == fp {
                continue;
            }
            match self.superseder(n, path) {
                Some(e) => {
                    sup.push_str(&e);
                    sup.push(' ');
                }
                None => {
                    out.push_str(path);
                    out.push(' ');
                }
            }
        }
        if !out.is_empty() {
            Some((Mark::Stale, out))
        } else if !sup.is_empty() {
            Some((Mark::Superseded, sup))
        } else {
            None
        }
    }

    /// ls 的 VERDICT 列里 `pass·` 后面的标记（proto/vocab/verdict-marks.txt，多个用 `·` 连）；没有为 None。
    pub fn mark(&self, n: &str) -> Option<String> {
        let stale = self.stale(n).map(|(k, _)| k.word().to_string());
        let rk = self.recheck_bad(n).map(|w| format!("recheck-{w}"));
        let v: Vec<String> = stale.into_iter().chain(rk).collect();
        (!v.is_empty()).then(|| v.join("·"))
    }

    /// 最近一次 recheck 不是 ok 的 pass 任务 → fail|unknown|busy
    pub fn recheck_bad(&self, n: &str) -> Option<String> {
        let d = self.dir(n);
        let rk = format!("{d}/recheck");
        if word1(&format!("{d}/verdict")) != "pass" || !is_file(&rk) {
            return None;
        }
        let w = read(&rk).map(|s| cut_sp(&s, 2, false)).unwrap_or_default();
        if w.is_empty() || w == "ok" {
            None
        } else {
            Some(w)
        }
    }
}

pub fn valid_name(n: &str) -> bool {
    // "." 与 ".." 字符集合法但会被拼成任务根本身或它的父目录，派发时的 remove_dir_all 会把它们清空（Go 版 nameOK 同样拒绝）
    !n.is_empty()
        && n != "."
        && n != ".."
        && n.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-')
}

/// `list-panes -a` 的输出 → `has-session -t =<目标>` 会答“在”的目标。
/// tmux 把目标里第一个点后面当窗格号（`=job-a.0` 是会话 job-a 当前窗口的 0 号窗格），所以带点的会话名自己问不到。
fn live_targets(out: &str) -> HashSet<String> {
    let mut v = HashSet::new();
    for l in out.lines() {
        let mut f = l.splitn(3, ' ');
        let (Some(active), Some(pane), Some(sess)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        if sess.contains('.') {
            continue;
        }
        if active == "1" {
            v.insert(format!("{sess}.{pane}"));
        }
        v.insert(sess.into());
    }
    v
}

/// bgjob status <名>
pub fn cmd_status(cx: &Ctx, n: &str) -> i32 {
    if !valid_name(n) || !crate::util::is_dir(&cx.dir(n)) {
        println!("none");
        return 1;
    }
    println!("{}", cx.status(n).word());
    0
}

/// bgjob status <名> <名>…：每行 `<名>\t<状态>`，任一不存在 exit 1
pub fn cmd_status_many(cx: &Ctx, names: &[String]) -> i32 {
    let mut rc = 0;
    for n in names {
        print!("{n}\t");
        rc |= cmd_status(cx, n);
    }
    rc
}

/// `bgjob status --json` 的参数。
#[derive(Debug, PartialEq, Eq)]
pub struct JsonArgs {
    marks: bool,
    /// None = --all
    names: Option<Vec<String>>,
}

impl JsonArgs {
    /// 出现 --json / --all / --marks 之一就按这种形状解析：Some(None) = 形状不对；都没出现为 None（老形状）。
    pub fn parse(args: &[String]) -> Option<Option<JsonArgs>> {
        let has = |f: &str| args.iter().any(|a| a == f);
        let (json, all, marks) = (has("--json"), has("--all"), has("--marks"));
        if !(json || all || marks) {
            return None;
        }
        let names: Vec<String> = args
            .iter()
            .filter(|a| !matches!(a.as_str(), "--json" | "--all" | "--marks"))
            .cloned()
            .collect();
        // 要么 --all、要么给名字；不认识的选项不当名字
        if !json || all != names.is_empty() || names.iter().any(|n| n.starts_with('-')) {
            return Some(None);
        }
        let names = (!all).then_some(names);
        Some(Some(JsonArgs { marks, names }))
    }
}

/// bgjob status --json [--marks] (--all | <名>…)：每个任务一行 `{"name","status"[,"mark"]}`；指定的名字任一不存在 exit 1
pub fn cmd_status_json(cx: &Ctx, a: &JsonArgs) -> i32 {
    let names = a.names.clone().unwrap_or_else(|| list_dirs(&cx.root));
    let known: Vec<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|n| a.names.is_none() || (valid_name(n) && crate::util::is_dir(&cx.dir(n))))
        .collect();
    let status: HashMap<&str, Status> = known.iter().copied().zip(cx.statuses(&known)).collect();
    if a.marks {
        cx.preload(&known.iter().map(|n| n.to_string()).collect::<Vec<_>>());
    }
    let mut out = String::new();
    let mut rc = 0;
    for n in &names {
        let st = status.get(n.as_str());
        let word = st.map_or("none", |s| s.word());
        if st.is_none() {
            rc = 1;
        }
        let mut row = vec![
            ("name".into(), Value::Str(n.clone())),
            ("status".into(), Value::Str(word.into())),
        ];
        if a.marks {
            let mark = st.and_then(|_| cx.mark(n));
            row.push(("mark".into(), mark.map_or(Value::Null, Value::Str)));
        }
        out.push_str(&json::dump_jaq(&Value::Obj(row)));
        out.push('\n');
    }
    let _ = std::io::stdout().lock().write_all(out.as_bytes());
    rc
}

fn pad(s: &[u8], w: usize, left: bool) -> Vec<u8> {
    // bash printf 的宽度按字节算
    let mut v = Vec::new();
    let fill = w.saturating_sub(s.len());
    if !left {
        v.extend(std::iter::repeat_n(b' ', fill));
    }
    v.extend_from_slice(s);
    if left {
        v.extend(std::iter::repeat_n(b' ', fill));
    }
    v
}

fn ls_row(cols: [&[u8]; 6]) -> Vec<u8> {
    let mut o = Vec::new();
    o.extend(pad(cols[0], 28, true));
    o.push(b' ');
    o.extend(pad(cols[1], 8, true));
    o.push(b' ');
    o.extend(pad(cols[2], 4, true));
    o.push(b' ');
    o.extend(pad(cols[3], 22, true));
    o.push(b' ');
    o.extend(pad(cols[4], 6, false));
    o.extend_from_slice(b"  ");
    o.extend_from_slice(cols[5]);
    o.push(b'\n');
    o
}

/// bgjob ls
pub fn cmd_ls(cx: &Ctx) -> i32 {
    if !crate::util::is_dir(&cx.root) {
        return 0;
    }
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(&ls_row([
        b"NAME", b"STATUS", b"RC", b"VERDICT", b"AGE_D", b"CMD",
    ]));
    let names = list_dirs(&cx.root);
    cx.preload(&names);
    for n in names {
        let d = cx.dir(&n);
        let st = cx.status(&n).word();
        let rcp = format!("{d}/rc");
        let rc = if is_file(&rcp) { cat(&rcp) } else { "-".into() };
        let verdict = if let Some(m) = cx.mark(&n) {
            format!("pass·{m}")
        } else if is_file(&format!("{d}/verdict")) {
            let v = read(&format!("{d}/verdict")).unwrap_or_default();
            head_chars(v.split('\n').next().unwrap_or(""), 22)
        } else {
            "-".into()
        };
        let age = ((now() - cx.mtime(&n)) / 86400).to_string();
        let mut cmd: Vec<u8> = std::fs::read(format!("{d}/cmd.sh")).unwrap_or_default();
        cmd.truncate(60);
        // 截在半个字符上：去掉末尾不完整的 UTF-8 序列（同 macOS 上 bash 版 `head -c 60 | tr` 的输出：tr 遇到它就停）
        if let Err(e) = std::str::from_utf8(&cmd)
            && e.error_len().is_none()
        {
            cmd.truncate(e.valid_up_to());
        }
        for b in cmd.iter_mut() {
            if *b == b'\n' {
                *b = b' ';
            }
        }
        let _ = out.write_all(&ls_row([
            n.as_bytes(),
            st.as_bytes(),
            rc.as_bytes(),
            verdict.as_bytes(),
            age.as_bytes(),
            &cmd,
        ]));
    }
    0
}

/// bgjob stale [前缀]
pub fn cmd_stale(cx: &Ctx, pre: &str) -> i32 {
    let names: Vec<String> = list_dirs(&cx.root)
        .into_iter()
        .filter(|n| n.starts_with(pre))
        .collect();
    if names.is_empty() {
        if pre.is_empty() {
            return 0;
        }
        eprintln!(
            "bgjob stale: 前缀 {pre} 下没有任何任务——检查前缀是否打错（bgjob ls 看全部任务名）；0 匹配不算通过"
        );
        return 1;
    }
    let (mut hit, mut nsup) = (0, 0);
    for n in &names {
        let d = cx.dir(n);
        if let Some(rk) = cx.recheck_bad(n) {
            hit += 1;
            let rest = read(&format!("{d}/recheck"))
                .map(|s| cut_sp(&s, 3, true))
                .unwrap_or_default();
            let mut b = rest.into_bytes();
            b.truncate(200);
            println!(
                "stale  {n}  （recheck 失败：最近一次 bgjob recheck 结果是 {rk}——{}；见 {d}/recheck.log）",
                String::from_utf8_lossy(&b)
            );
            continue;
        }
        let Some((k, list)) = cx.stale(n) else {
            continue;
        };
        match k {
            Mark::Stale => {
                hit += 1;
                println!("stale  {n}  （验收后已变：{list}）");
            }
            Mark::Superseded => {
                nsup += 1;
                println!("ok     {n}  （已变，但同一验收在更新的任务里重跑通过：{list}）");
            }
        }
    }
    if hit == 0 {
        let p = if pre.is_empty() {
            String::new()
        } else {
            format!("前缀 {pre} 下")
        };
        let s = if nsup > 0 {
            format!("（{nsup} 个已被更新的同验收任务覆盖）")
        } else {
            String::new()
        };
        println!("bgjob stale: {p}没有过期的 pass{s}");
        return 0;
    }
    println!(
        "bgjob stale: {hit} 个任务的 pass 已过期——重跑它们的 check（bgjob recheck）或重派后再做不可逆动作"
    );
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::fs;

    struct Root(String);
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn root(tag: &str) -> (Root, Ctx) {
        let r = std::env::temp_dir().join(format!("bgjob-status-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&r);
        fs::create_dir_all(&r).unwrap();
        let root = r.to_string_lossy().into_owned();
        let cx = Ctx {
            root: root.clone(),
            lib: String::new(),
            grace: 120,
            fp_memo: Default::default(),
        };
        (Root(root), cx)
    }
    fn job(cx: &Ctx, n: &str, files: &[(&str, &str)]) {
        fs::create_dir_all(cx.dir(n)).unwrap();
        for (f, s) in files {
            fs::write(format!("{}/{f}", cx.dir(n)), s).unwrap();
        }
    }
    fn args(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn json_args() {
        assert_eq!(JsonArgs::parse(&args("a b")), None);
        assert_eq!(JsonArgs::parse(&args("-x")), None); // 老形状不变：打印 none
        for bad in [
            "--json",
            "--all",
            "--marks a",
            "--json --all a",
            "--json --zz a",
            "--json --marks",
        ] {
            assert_eq!(JsonArgs::parse(&args(bad)), Some(None), "{bad}");
        }
        let names = Some(args("a b"));
        let want = JsonArgs { marks: true, names };
        assert_eq!(
            JsonArgs::parse(&args("--marks --json a b")),
            Some(Some(want))
        );
    }

    /// 查 rc 为假、问 tmux 期间刚好写完：批量里每一个都要按 rc 复核，不能报 lost?。
    #[test]
    fn rc_written_while_asking() {
        let (_r, cx) = root("rc");
        for n in ["a", "b", "c"] {
            job(&cx, n, &[("state", "t running\n"), ("pid", "999999\n")]);
        }
        let rounds = Cell::new(0);
        let got = cx.judge(&["a", "b", "c"], |ns| {
            rounds.set(rounds.get() + 1);
            job(&cx, "a", &[("state", "t done rc=0\n"), ("rc", "0\n")]);
            job(
                &cx,
                "b",
                &[("state", "t killed sig=HUP\n"), ("rc", "129\n")],
            );
            vec![false; ns.len()]
        });
        assert_eq!(got, [Status::Done, Status::Killed, Status::LostQ]);
        assert_eq!(rounds.get(), 1);
    }

    /// 问 tmux 之后才启动的：只有它们问第二轮；第二轮里写完 rc 的同样复核。
    #[test]
    fn started_while_asking() {
        let (_r, cx) = root("start");
        for n in ["a", "b", "old"] {
            job(&cx, n, &[]);
        }
        job(&cx, "old", &[("state", "t running\n")]);
        let rounds = Cell::new(0);
        let got = cx.judge(&["a", "b", "old"], |ns| {
            rounds.set(rounds.get() + 1);
            if rounds.get() == 1 {
                job(&cx, "a", &[("state", "t running\n")]);
                job(&cx, "b", &[("state", "t running\n")]);
                return vec![false; ns.len()];
            }
            assert_eq!(ns, ["a", "b"]);
            job(&cx, "b", &[("state", "t done rc=0\n"), ("rc", "0\n")]);
            vec![true, false]
        });
        assert_eq!(got, [Status::Running, Status::Done, Status::LostQ]);
        assert_eq!(rounds.get(), 2);
    }

    #[test]
    fn targets_match_has_session() {
        let t = live_targets("1 0 job-a\n0 1 job-a\n1 0 job-b.c\n1 0 my work\n");
        for (n, want) in [
            ("job-a", true),
            ("job-a.0", true),
            ("job-a.1", false),
            ("job-b", false),
            ("job-b.c", false),
            ("my work", true),
        ] {
            assert_eq!(t.contains(n), want, "{n}");
        }
    }
}
