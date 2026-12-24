//! 每次会话一条旁路，正式验收和 ctl 指纹核对之前必须收回。
use super::{Chain, hfile, tail_lines};
use crate::core::{dirname, env_with, err, now_ts, read_text, write_atomic};
use crate::runner::{Limits, Phase, Spec, killpg};
use crate::session::parse_duration;
use std::fs;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::time::Duration;

impl Chain {
    pub(super) fn run_worker(&self, k: &str, mut spec: Spec) -> i32 {
        let name = format!("worker:{k}");
        let baseline = self.o.live_check.then(|| self.wfp());
        let seq = crate::metrics::begin("worker", k);
        if self.worker_arg0.is_some() {
            let token = crate::metrics::child_token(seq, &self.tg(k).run);
            spec.env
                .push(("PI_WORKER_METRICS_CHILD".into(), token.into()));
        }
        let Some(baseline) = baseline else {
            let rc = self.run_proc(&name, spec);
            crate::metrics::end(seq, rc);
            return rc;
        };
        let worker = self.start_proc(&name, spec);
        std::thread::scope(|scope| {
            let (tx, rx) = mpsc::channel();
            scope.spawn(move || self.live_loop(k, baseline, rx));
            let rc = self.ctx.runner.wait(&worker).rc();
            drop(tx);
            crate::metrics::end(seq, rc);
            rc
        })
    }

    // 指纹脚本和验收均独立成组。Runner 的 status 用 try_wait 探测；
    // 只有本线程 wait，取消时不等采样间隔或超时，也收掉脚本退出后遗留的子进程。
    fn live_proc(&self, stop: &Receiver<()>, name: &str, spec: Spec) -> Option<i32> {
        if stop.try_recv() != Err(TryRecvError::Empty) {
            return None;
        }
        let seq = name
            .strip_prefix("live:")
            .map(|k| crate::metrics::begin("live", k));
        let h = self.start_proc(name, spec);
        let runner = &self.ctx.runner;
        let mut cancelled = false;
        while matches!(runner.status(&h).phase, Phase::Running | Phase::Starting) {
            if stop.recv_timeout(Duration::from_millis(20)) != Err(RecvTimeoutError::Timeout) {
                cancelled = true;
                break;
            }
        }
        if let Some(pid) = h.pid {
            killpg(pid, libc::SIGKILL);
        }
        let rc = runner.wait(&h).rc();
        if let Some(seq) = seq {
            crate::metrics::end(seq, rc);
        }
        (!cancelled).then_some(rc)
    }

    fn live_loop(&self, k: &str, mut previous: String, stop: Receiver<()>) {
        let interval = parse_duration(&std::env::var("PI_WORKER_LIVE_SEC").unwrap_or_default())
            .ok()
            .flatten()
            .and_then(|s| Duration::try_from_secs_f64(s).ok())
            .filter(|d| !d.is_zero())
            .unwrap_or(Duration::from_secs(20));
        let report = format!("{}/live/{k}.md", self.run);
        let dir = dirname(&report);
        let log = format!(
            "{dir}/.live-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        );
        if let Err(e) = fs::create_dir_all(&dir).and_then(|_| fs::File::create_new(&log)) {
            err(&format!("live: {e}"));
            return;
        }
        let mut dirty = false;
        while stop.recv_timeout(interval) == Err(RecvTimeoutError::Timeout) {
            // Directory hashing uses the shared Rust implementation. Keep the stop check
            // at the loop boundary;
            // the native probe is synchronous and does not leave a child to reap.
            let fp = agentrt::dirhash::watch(&self.workdir, false);
            if fp.is_empty() || fp == "missing" {
                previous.clear();
                continue;
            }
            if fp != previous {
                previous = fp;
                dirty = true;
                continue;
            }
            if dirty && let Ok(_slot) = self.live_slot.try_lock() {
                self.live_check(k, &fp, &log, &report, &stop);
                dirty = false;
            }
        }
        let _ = fs::remove_file(log);
    }

    fn live_check(&self, k: &str, fp: &str, log: &str, report: &str, stop: &Receiver<()>) {
        let t = self.tg(k);
        // 正式流程负责记 tamper 和停链。
        for f in self.def_files(k) {
            if hfile(&f) != self.hsum.get(&f).map_or("", String::as_str) {
                return;
            }
        }
        let env = env_with(&[
            ("PWD", Some(&self.workdir)),
            ("PI_WORKER_RUN_DIR", Some(&self.run)),
            ("PI_WORKER_SEG", Some(k)),
            ("PI_WORKER_LIVE", Some("1")),
            ("PI_WORKER_TCACHE", None),
            (
                "PI_WORKER_UNIT_DIR",
                (!t.udir.is_empty()).then_some(t.udir.as_str()),
            ),
        ]);
        let mut spec = Spec::new(
            vec!["bash".into(), t.chk.clone().into()],
            &self.workdir,
            env,
        );
        spec.log = Some(log.into());
        spec.limits = Some(Limits {
            runtime_s: parse_duration(&self.check_timeout).unwrap_or(None),
            kill_grace_s: 5.0,
            ..Limits::default()
        });
        let Some(rc) = self.live_proc(stop, &format!("live:{k}"), spec) else {
            return;
        };
        let ts = now_ts();
        let output = tail_lines(&read_text(log).unwrap_or_default(), 30);
        let tail = output.strip_suffix('\n').unwrap_or(&output);
        let body = format!(
            "# live {k} — {ts}\n\n工作区指纹 fp={fp}，退出码 rc={rc}\n\n```text\n{tail}\n```\n"
        );
        if let Err(e) = write_atomic(report, body.as_bytes()) {
            err(&format!("live: {e}"));
            return;
        }
        self.append_chain(&format!("{ts}\t{k}\tlive\tfp={fp} rc={rc}\n"));
    }
}
