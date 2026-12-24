"""pmap verify 的正反例（不调模型、不联网）。run 路径用 PMAP_PI 桩跑一遍，确认它的摘要与 verify 一致。"""
import hashlib, json, os, stat, subprocess, sys, tempfile, unittest

PMAP = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bin", "pmap")

STUB = r'''#!/usr/bin/env python3
import json, os, re, sys
ids = re.findall(r"^- id=(.*)$", sys.argv[-1], re.M)
drop = set(filter(None, os.environ.get("STUB_DROP", "").split(",")))
text = "\n".join(json.dumps({"id": i, "role": "a"}) for i in ids if i not in drop)
print(json.dumps({"type": "message_end", "message": {"role": "assistant",
      "content": [{"type": "text", "text": text or "none"}], "usage": {"input": 1, "output": 1}}}))
'''


def wr(path, text):
    with open(path, "w") as f:
        f.write(text)


def rd_json(path):
    with open(path) as f:
        return json.load(f)


def tree_digest(d):
    h = hashlib.sha256()
    for root, dirs, files in sorted(os.walk(d)):
        dirs.sort()
        for f in sorted(files):
            p = os.path.join(root, f)
            with open(p, "rb") as fh:
                h.update(p.encode()); h.update(fh.read()); h.update(str(os.stat(p).st_mtime_ns).encode())
    return h.hexdigest()


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = self._tmp.name
        self.addCleanup(self._tmp.cleanup)

    def make(self, inputs, results, fields="", accepted=None, raw_input=None):
        """inputs: id 列表；results: 原样写入 results.jsonl 的文本行列表（dict 会被序列化）。"""
        out = os.path.join(self.tmp, "out"); os.makedirs(out, exist_ok=True)
        src = os.path.join(self.tmp, "items.jsonl")
        with open(src, "w") as f:
            f.write(raw_input if raw_input is not None else
                    "".join(json.dumps({"id": i, "text": "t"}) + "\n" for i in inputs))
        with open(os.path.join(out, "results.jsonl"), "w") as f:
            for r in results:
                f.write((r if isinstance(r, str) else json.dumps(r, ensure_ascii=False)) + "\n")
        report = {"input": src, "fields": fields, "expected": len(inputs),
                  "accepted": len(inputs) if accepted is None else accepted, "n_missing": 0, "missing": [],
                  "rejected": 0, "failed_batches": [], "calls": 1, "cached_batches": 0, "usage": {}}
        wr(os.path.join(out, "report.json"), json.dumps(report))
        return out

    def verify(self, out):
        p = subprocess.run([PMAP, "verify", out], capture_output=True, text=True)
        return p.returncode, p.stdout, p.stderr

    def assertPass(self, out, n):
        rc, so, se = self.verify(out)
        self.assertEqual(rc, 0, so + se)
        self.assertTrue(so.startswith(f"pmap PASS: {n}/{n} 收齐, "), so)
        self.assertNotIn("FAIL", so)
        return so

    def assertFail(self, out, head, *needles):
        rc, so, se = self.verify(out)
        self.assertNotEqual(rc, 0, so)
        self.assertTrue(so.startswith(f"pmap FAIL: {head} 收齐, "), so)
        self.assertNotIn("PASS", so)
        self.assertNotIn("Traceback", so + se)
        for n in needles:
            self.assertIn(n, so)
        return so


class Accepts(Base):
    def test_exact(self):
        self.assertPass(self.make(["a", "b"], [{"id": "a"}, {"id": "b"}]), 2)

    def test_out_of_order(self):
        self.assertPass(self.make(["a", "b", "c"], [{"id": "c"}, {"id": "a"}, {"id": "b"}]), 3)

    def test_number_and_string_ids(self):
        out = self.make([], [{"id": "1"}, {"id": 2}, {"id": "x"}],
                        raw_input='{"id": 1, "text": "t"}\n{"id": "2", "text": "t"}\n{"id": "x", "text": "t"}\n')
        self.assertPass(out, 3)

    def test_blank_lines(self):
        out = self.make([], ['', '{"id": "a"}', '   ', '{"id": "b"}', ''],
                        raw_input='\n{"id": "a", "text": "t"}\n\n{"id": "b", "text": "t"}\n  \n')
        self.assertPass(out, 2)

    def test_fields_ok(self):
        out = self.make(["a", "b"], [{"id": "a", "role": "x", "why": "w"}, {"id": "b", "role": "y", "why": ""}],
                        fields="role=x|y;why")
        self.assertPass(out, 2)

    def test_empty_input_empty_results(self):
        self.assertPass(self.make([], []), 0)

    def test_stale_report_counts_ignored(self):
        # report.json 里的旧数字不参与判定
        self.assertPass(self.make(["a"], [{"id": "a"}], accepted=0), 1)


class Rejects(Base):
    def test_missing(self):
        self.assertFail(self.make(["a", "b", "c"], [{"id": "a"}]), "1/3", "缺 2", "缺失 2 个", "b, c")

    def test_empty_results_not_reported_as_complete(self):
        so = self.assertFail(self.make(["a"], [], accepted=1), "0/1", "缺 1", "缺失 1 个")
        self.assertNotIn("1/1", so)

    def test_duplicate(self):
        self.assertFail(self.make(["a"], [{"id": "a"}, {"id": "a"}]), "1/1", "重复 1", "重复 1 个 id", ": a")

    def test_duplicate_number_and_string(self):
        self.assertFail(self.make(["1", "2"], [{"id": 1}, {"id": "1"}, {"id": "2"}]), "2/2", "重复 1 个 id")

    def test_extra(self):
        self.assertFail(self.make(["a"], [{"id": "a"}, {"id": "zz"}]), "1/1", "多余 1", "多余 1 个 id", "zz")

    def test_extra_replacing_missing(self):
        self.assertFail(self.make(["a", "b"], [{"id": "a"}, {"id": "zz"}]), "1/2", "缺失 1 个", "多余 1 个")

    def test_field_missing(self):
        out = self.make(["a", "b"], [{"id": "a", "role": "x"}, {"id": "b"}], fields="role=x|y")
        self.assertFail(out, "1/2", "缺 0", "字段不合法 1 行", "b（role）")

    def test_field_enum(self):
        out = self.make(["a"], [{"id": "a", "role": "q"}], fields="role=x|y")
        self.assertFail(out, "0/1", "字段不合法 1 行")

    def test_no_id(self):
        self.assertFail(self.make(["a"], [{"id": "a"}, {"x": 1}, {"id": None}]), "1/1", "字段不合法 2 行", "缺 id")

    def test_corrupt_line(self):
        out = self.make(["a", "b"], ['{"id": "a"}', '{"id": "b"', 'not json', '[1]'])
        self.assertFail(out, "1/2", "行损坏 3 行", "行号: 2, 3, 4", "缺失 1 个")

    def test_corrupt_bytes(self):
        out = self.make(["a"], [{"id": "a"}])
        with open(os.path.join(out, "results.jsonl"), "ab") as f:
            f.write(b"\xff\xfe\x00{\n")
        self.assertFail(out, "1/1", "行损坏 1 行")

    def test_unreadable_pieces_fail_without_traceback(self):
        out = self.make(["a"], [{"id": "a"}])
        os.remove(os.path.join(out, "results.jsonl"))
        self.assertFail(out, "0/?", "无法核对")
        wr(os.path.join(out, "report.json"), "{")
        self.assertFail(out, "0/?", "无法核对")
        self.assertFail(os.path.join(self.tmp, "nope"), "0/?", "无法核对")

    def test_readonly(self):
        for results in ([{"id": "a"}], [{"id": "a"}, {"id": "a"}, "garbage"]):
            out = self.make(["a"], results)
            before = tree_digest(self.tmp)
            self.verify(out)
            self.assertEqual(before, tree_digest(self.tmp))


class RunPath(Base):
    """run 的摘要没与 verify 共用代码；这里确认 run 的数字和退出码仍对，且与 verify 对同一目录的结论一致。"""

    def run_pmap(self, drop=""):
        stub = os.path.join(self.tmp, "pi-stub")
        wr(stub, STUB); os.chmod(stub, os.stat(stub).st_mode | stat.S_IXUSR)
        src = os.path.join(self.tmp, "items.jsonl")
        wr(src, "".join(json.dumps({"id": i, "text": "t"}) + "\n" for i in ("a", "b", "c")))
        prompt = os.path.join(self.tmp, "p.md"); wr(prompt, "p")
        out = os.path.join(self.tmp, "out")
        env = dict(os.environ, PMAP_PI=stub, STUB_DROP=drop)
        p = subprocess.run([PMAP, "run", "--prompt", prompt, "--in", src, "--out", out,
                            "--model", "x/y", "--fields", "role=a|b", "--rounds", "2"],
                           capture_output=True, text=True, env=env)
        return out, p

    def test_run_pass_then_verify(self):
        out, p = self.run_pmap()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertTrue(p.stdout.startswith("pmap PASS: 3/3 收齐, 缺 0, 拒收 0 行, 失败批次 0, 调用 1（缓存命中 0）"), p.stdout)
        r = rd_json(os.path.join(out, "report.json"))
        self.assertEqual((r["expected"], r["accepted"], r["n_missing"], r["missing"]), (3, 3, 0, []))
        self.assertPass(out, 3)

    def test_run_fail_then_verify(self):
        out, p = self.run_pmap(drop="b")
        self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
        self.assertTrue(p.stdout.startswith("pmap FAIL: 2/3 收齐, 缺 1, "), p.stdout)
        r = rd_json(os.path.join(out, "report.json"))
        self.assertEqual((r["accepted"], r["n_missing"], r["missing"]), (2, 1, ["b"]))
        self.assertFail(out, "2/3", "缺 1", "缺失 1 个", ": b")


if __name__ == "__main__":
    unittest.main()
