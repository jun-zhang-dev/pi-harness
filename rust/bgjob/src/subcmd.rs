//! 子命令名与参数形状。这些名字是保留的：第一个参数是它们就按子命令处理，形状不对打一行用法、exit 2，
//! 绝不落到派发（2026-12-16 `bgjob ls <参数>`、12-22 `bgjob status a b` 各误开过一个同名任务）；派发也不准用它们当任务名。

use crate::status::Ctx;
use crate::{USAGE, dispatch, ops, recheck, result, status};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sub {
    Ls,
    Status,
    Stale,
    Recheck,
    Result,
    Stop,
    Gc,
    Run,
    Help,
}

impl Sub {
    const ALL: [Sub; 9] = [
        Sub::Ls,
        Sub::Status,
        Sub::Stale,
        Sub::Recheck,
        Sub::Result,
        Sub::Stop,
        Sub::Gc,
        Sub::Run,
        Sub::Help,
    ];

    pub fn word(self) -> &'static str {
        match self {
            Sub::Ls => "ls",
            Sub::Status => "status",
            Sub::Stale => "stale",
            Sub::Recheck => "recheck",
            Sub::Result => "result",
            Sub::Stop => "stop",
            Sub::Gc => "gc",
            Sub::Run => "run",
            Sub::Help => "help",
        }
    }

    pub fn parse(s: &str) -> Option<Sub> {
        Sub::ALL.into_iter().find(|c| c.word() == s)
    }

    /// 一行正确用法，从 usage.txt 里取（那里是唯一的一份）；一个子命令有几种写法就并在一行。
    pub fn usage(self) -> String {
        let forms: Vec<&str> = USAGE
            .lines()
            .map(|l| l.split('#').next().unwrap_or("").trim())
            .filter(|l| {
                let mut w = l.split_whitespace();
                w.next() == Some("bgjob") && w.next() == Some(self.word())
            })
            .collect();
        format!("用法：{}", forms.join("  或  "))
    }

    /// 参数形状不对：stderr 一行用法，exit 2。
    pub fn misuse(self) -> i32 {
        eprintln!("bgjob {}: 参数不对。{}", self.word(), self.usage());
        2
    }

    pub fn main(self, cx: &Ctx, args: &[String]) -> i32 {
        if self == Sub::Status
            && let Some(a) = status::JsonArgs::parse(args)
        {
            return a.map_or_else(|| self.misuse(), |a| status::cmd_status_json(cx, &a));
        }
        match (self, args) {
            (Sub::Ls, []) => status::cmd_ls(cx),
            (Sub::Status, [n]) => status::cmd_status(cx, n),
            (Sub::Status, [_, ..]) => status::cmd_status_many(cx, args),
            (Sub::Stale, []) => status::cmd_stale(cx, ""),
            (Sub::Stale, [pre]) => status::cmd_stale(cx, pre),
            (Sub::Recheck, _) => recheck::main(cx, args),
            (Sub::Result, _) => result::main(cx, args),
            (Sub::Stop, [flag, id]) if flag == ops::ON_EXIT && !id.is_empty() => {
                ops::cmd_stop_on_exit(cx, id)
            }
            (Sub::Stop, [n]) if n != ops::ON_EXIT => ops::cmd_stop(cx, n),
            (Sub::Gc, _) => ops::cmd_gc(cx, args),
            (Sub::Help, []) => dispatch::help(),
            // run 走到这里说明不是执行体的调用（main 先认过了）
            (Sub::Ls | Sub::Status | Sub::Stale | Sub::Stop | Sub::Run | Sub::Help, _) => {
                self.misuse()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_reserved_name_has_a_one_line_usage() {
        for c in Sub::ALL {
            let u = c.usage();
            assert!(u.starts_with(&format!("用法：bgjob {}", c.word())), "{u}");
            assert!(!u.contains('\n'), "{u}");
        }
        assert!(Sub::Result.usage().contains("--backfill"));
    }

    #[test]
    fn names_match_exactly() {
        assert_eq!(Sub::parse("status"), Some(Sub::Status));
        for n in ["", "Status", "ls2", "status-x", "--help"] {
            assert_eq!(Sub::parse(n), None, "{n}");
        }
    }
}
