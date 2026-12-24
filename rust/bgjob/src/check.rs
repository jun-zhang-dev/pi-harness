//! 验收的两条判定规则，提交点（runner）与 `bgjob recheck` 共用这一份：
//! 钉住的验收文件被改没改、验收命令的退出码算什么。

use crate::util::read;

/// 验收命令退出码的含义：0 过，77 判不了，其他没过。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Judged {
    Pass,
    Unknown,
    Fail(i32),
}

pub fn judge(rc: i32) -> Judged {
    match rc {
        0 => Judged::Pass,
        77 => Judged::Unknown,
        x => Judged::Fail(x),
    }
}

/// 钉住（--pin）的验收文件里，与派发时的指纹不一样的那些；没有 pin 文件为空。
/// 每项后面带一个空格地拼成一串（提示文字沿用的写法）；空串 = 都没改。
pub fn changed_pins(d: &str, fps: &str) -> String {
    let mut bad = String::new();
    for line in read(&format!("{d}/pin"))
        .unwrap_or_default()
        .split_terminator('\n')
    {
        let l = line.trim_matches('\t');
        let (hash, path) = l.split_once('\t').unwrap_or((l, ""));
        if crate::fp::run(fps, &["--pin", path]) != hash {
            bad.push_str(path);
            bad.push(' ');
        }
    }
    bad
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes() {
        assert_eq!(judge(0), Judged::Pass);
        assert_eq!(judge(77), Judged::Unknown);
        for x in [1, 2, 124, 137] {
            assert_eq!(judge(x), Judged::Fail(x));
        }
    }

    #[test]
    fn pins() {
        let d = std::env::temp_dir().join(format!("bgjob-pin-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let d = d.to_string_lossy().into_owned();
        assert_eq!(changed_pins(&d, ""), "");
        let f = format!("{d}/c.sh");
        std::fs::write(&f, "true\n").unwrap();
        let h = crate::fp::run("", &["--pin", &f]);
        std::fs::write(format!("{d}/pin"), format!("{h}\t{f}\n")).unwrap();
        assert_eq!(changed_pins(&d, ""), "");
        std::fs::write(&f, "false\n").unwrap();
        assert_eq!(changed_pins(&d, ""), format!("{f} "));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
