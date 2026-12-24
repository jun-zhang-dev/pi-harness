//! 只在下一段可能等待时取基线；固定起点 HEAD，避免段内提交吃掉差异。
use super::{Chain, Code, Ev, Reason, St};
use crate::core::{is_file, read_text, sha256_file, shq, write_atomic};
use agentrt::proc::Command;
use std::os::unix::fs::MetadataExt;
use std::{collections::BTreeMap, fs, io};

type Files = BTreeMap<String, String>;
pub(super) struct Base {
    head: String,
    files: Files,
}
impl Chain {
    fn review_git(&self, args: &[&str]) -> io::Result<String> {
        let result = Command::new("git")
            .args(args)
            .current_dir(&self.workdir)
            .output()?;
        if !result.status.success() {
            return Err(io::Error::other(String::from_utf8_lossy(&result.stderr)));
        }
        Ok(String::from_utf8_lossy(&result.stdout).into_owned())
    }
    fn review_snap(&self, head: &str) -> io::Result<Files> {
        let mut files = Files::new();
        let mut names = Vec::new();
        if !head.is_empty() {
            for n in self
                .review_git(&["ls-tree", "-rz", "--name-only", head, "--", "."])?
                .split_terminator('\0')
            {
                files.insert(n.into(), "clean".into());
            }
            for paths in [
                self.review_git(&[
                    "diff",
                    "--relative",
                    "--no-renames",
                    "--name-only",
                    "-z",
                    head,
                    "--",
                    ".",
                ])?,
                self.review_git(&["ls-files", "-oz", "--exclude-standard", "--", "."])?,
            ] {
                names.extend(paths.split_terminator('\0').map(String::from));
            }
        } else {
            let mut stack = vec![self.workdir.clone()];
            while let Some(d) = stack.pop() {
                for e in fs::read_dir(d)? {
                    let e = e?;
                    let p = e.path().to_string_lossy().into_owned();
                    if e.file_name() == ".git" || p == self.run || p == self.segs {
                        continue;
                    }
                    if e.file_type()?.is_dir() {
                        stack.push(p)
                    } else {
                        names.push(p[self.workdir.trim_end_matches('/').len() + 1..].to_owned());
                    }
                }
            }
        }
        for n in names {
            let p = format!("{}/{n}", self.workdir);
            match fs::symlink_metadata(&p) {
                Ok(m) if m.is_symlink() => {
                    files.insert(n, format!("L{}", fs::read_link(&p)?.display()));
                }
                Ok(m) if m.is_file() => {
                    let hash = sha256_file(&p).ok_or_else(|| io::Error::other(p.clone()))?;
                    files.insert(n, format!("{hash}{}", m.mode() & 0o111));
                }
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    files.remove(&n);
                }
                Err(e) => return Err(e),
            }
        }
        Ok(files)
    }
    pub(super) fn review_start(&self, i: usize) -> Option<Base> {
        let next = self.names.get(i + 1)?;
        if !["gate", "pending"]
            .iter()
            .any(|ext| is_file(&format!("{}/{next}.{ext}", self.segs)))
        {
            return None;
        }
        let head = self
            .review_git(&["rev-parse", "--verify", "HEAD"])
            .unwrap_or_default()
            .trim()
            .to_owned();
        let files = self
            .review_snap(&head)
            .unwrap_or_else(|e| self.ctx.die_evidence(&format!("无法记录工作目录：{e}")));
        Some(Base { head, files })
    }
    pub(super) fn review_changes(&self, base: Option<Base>) -> String {
        let Some(base) = base else {
            return "无".into();
        };
        let after = self
            .review_snap(&base.head)
            .unwrap_or_else(|e| self.ctx.die_evidence(&format!("无法比较工作目录：{e}")));
        let mut lines = Vec::new();
        for n in Self::ctl_diff(&base.files, &after) {
            let kind = if !base.files.contains_key(&n) {
                "A"
            } else if !after.contains_key(&n) {
                "D"
            } else {
                "M"
            };
            lines.push(format!("{kind}\t{}", n.replace('\n', "\\n")));
        }
        if lines.is_empty() {
            "无".into()
        } else {
            lines.join("\n")
        }
    }
    pub(super) fn write_review(&self, s: &str, changes: &str, action: &str) -> String {
        let path = format!("{}/gates/{s}.review.md", self.run);
        let note = read_text(&format!("{}/{s}.gate", self.segs)).unwrap_or_default();
        let text = format!(
            "{note}\n## 上一段工作目录变更（A 新增 / M 修改 / D 删除）\n{changes}\n\n## 放行\n{action}\n"
        );
        if write_atomic(&path, text.as_bytes()).is_err() {
            self.ctx.die_evidence(&format!("写不进 {path}"))
        }
        path
    }
    pub(super) fn pending_stop(&self, s: &str, changes: &str) -> ! {
        let mut action = format!(
            "补齐 {} 后执行 rm {}",
            shq(&format!("{}/{s}.check", self.segs)),
            shq(&format!("{}/{s}.pending", self.segs))
        );
        if is_file(&format!("{}/{s}.gate", self.segs)) {
            action.push_str(&format!(
                "；人确认后 touch {}",
                shq(&format!("{}/gates/{s}.ok", self.run))
            ));
        }
        action.push_str("，原样重发");
        self.tg(s).to(St::Pending);
        let review = self.write_review(s, changes, &action);
        self.ev(s, Ev::Gate, &format!("等主会话补契约：{s}.pending"));
        self.stop(
            78,
            &format!("停下：等主会话补契约 {s}"),
            &format!("- {action}；见 {review}"),
            &format!("waiting {s}：等主会话补契约；见 {review}"),
            Reason::at(Code::Pending, s),
        )
    }
    pub(super) fn quarantine(&self, k: &str, changes: &[String]) {
        for rel in changes {
            if !rel
                .strip_prefix("gates/")
                .is_some_and(|n| !n.contains('/') && n.ends_with(".ok"))
            {
                continue;
            }
            let dest = format!("{rel}.forged-{}", crate::core::unix_now_f());
            match fs::rename(
                format!("{}/{rel}", self.run),
                format!("{}/{dest}", self.run),
            ) {
                Ok(()) => self.ev(k, Ev::Forged, &format!("伪造放行：{rel} → {dest}")),
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => self.stop(
                    2,
                    "无法隔离伪造放行",
                    &e.to_string(),
                    &format!("fail 无法隔离伪造放行 {rel}"),
                    Reason::at(Code::EvidenceWrite, k),
                ),
            }
        }
    }
}
