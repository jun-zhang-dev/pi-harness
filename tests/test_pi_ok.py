#!/usr/bin/env python3
"""bin/pi-ok 的回归：合成事件流覆盖每种判定；真实流形状取自 2026-11-02 实测（deepseek-flash ok / 400 错模型名 / timeout 杀）。"""
import gzip, json, subprocess, tempfile, unittest
from pathlib import Path

PI_OK = Path(__file__).resolve().parent.parent / "bin" / "pi-ok"


def ev(t, **kw):
    return json.dumps({"type": t, **kw})


def asst(stop, err=None):
    m = {"role": "assistant", "content": [{"type": "text", "text": "x"}], "stopReason": stop}
    if err:
        m["errorMessage"] = err
    return ev("message_end", message=m)


USER = ev("message_end", message={"role": "user", "content": [{"type": "text", "text": "q"}]})
UPD = ev("message_update", message={"role": "assistant", "content": []})
CASES = {
    "ok": [ev("session"), USER, UPD, asst("stop"), ev("agent_end"), ev("agent_settled", aborted=False)],
    # provider 报错：aborted 仍 false、rc 仍 0
    "error": [ev("session"), USER, asst("error", "400 bad model"), ev("agent_end"), ev("agent_settled", aborted=False)],
    "length": [USER, asst("length"), ev("agent_end"), ev("agent_settled", aborted=False)],
    "aborted": [USER, asst("stop"), ev("agent_end"), ev("agent_settled", aborted=True)],
    # timeout 杀：流停在 message_update
    "unsettled": [ev("session"), USER, UPD, UPD],
    "empty": [],
    # 工具调用中间轮是 toolUse，以最后一条 assistant 为准
    "ok_multi": [USER, asst("toolUse"), ev("message_end", message={"role": "toolResult"}), asst("stop"), ev("agent_settled", aborted=False)],
    "error_after_tool": [USER, asst("stop"), asst("error", "429"), ev("agent_settled", aborted=False)],
}


class PiOkTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        for name, lines in CASES.items():
            (self.d / f"{name}.jsonl").write_text("\n".join(lines) + ("\n" if lines else ""))

    def tearDown(self):
        self.tmp.cleanup()

    def run_ok(self, *args):
        return subprocess.run([str(PI_OK), *args], capture_output=True, text=True, cwd=self.d)

    def verdict(self, f, *extra):
        p = self.run_ok("--json", *extra, f)
        return json.loads(p.stdout.splitlines()[0])["verdict"], p.returncode

    def test_each_verdict(self):
        want = {"ok": "ok", "error": "error", "length": "length", "aborted": "aborted", "unsettled": "unsettled",
                "empty": "empty", "ok_multi": "ok", "error_after_tool": "error"}
        for name, v in want.items():
            got, rc = self.verdict(f"{name}.jsonl")
            self.assertEqual(got, v, name)
            self.assertEqual(rc, 0 if v == "ok" else 1, name)

    def test_expect_count(self):
        self.assertEqual(self.run_ok("--expect", "2", "ok.jsonl", "ok_multi.jsonl").returncode, 0)
        p = self.run_ok("--expect", "3", "ok.jsonl", "ok_multi.jsonl")
        self.assertEqual(p.returncode, 1)
        self.assertIn("缺 1", p.stdout)

    def test_missing_file_and_usage(self):
        self.assertEqual(self.run_ok("nope.jsonl").returncode, 1)
        self.assertEqual(self.run_ok().returncode, 2)

    def test_gz_and_stdin(self):
        with gzip.open(self.d / "ok.jsonl.gz", "wt") as f:
            f.write((self.d / "ok.jsonl").read_text())
        self.assertEqual(self.verdict("ok.jsonl.gz")[0], "ok")
        p = subprocess.run([str(PI_OK), "-"], input=(self.d / "error.jsonl").read_text(), capture_output=True, text=True)
        self.assertEqual(p.returncode, 1)

    def test_accept_agent_end_only_for_filtered_archives(self):
        lines = [USER, asst("stop"), ev("agent_end")]  # 过滤时丢了 agent_settled
        (self.d / "arch.jsonl").write_text("\n".join(lines) + "\n")
        self.assertEqual(self.verdict("arch.jsonl")[0], "unsettled")
        self.assertEqual(self.verdict("arch.jsonl", "--accept-agent-end")[0], "ok")
        # 被杀的流没有 agent_end，放宽后仍判失败
        self.assertEqual(self.verdict("unsettled.jsonl", "--accept-agent-end")[0], "unsettled")


if __name__ == "__main__":
    unittest.main()
