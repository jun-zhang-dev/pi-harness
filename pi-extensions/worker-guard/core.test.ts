// bun test pi-extensions/worker-guard
import { describe, expect, test } from "bun:test";
import { workerBlockReason } from "./core.ts";

describe("拦", () => {
	for (const c of [
		"/Users/x/bin/pmap run j.jsonl",
		"pmap",
		"pi-worker",
		"bgjob status t; bgjob t 'x'",
		"if true; then bgjob t x; fi",
		"FOO=1 env BAR=2 pi-worker r s.md",
		"(bgjob t x &)",
	]) test(JSON.stringify(c), () => expect(workerBlockReason(c)).toBeDefined());
});

describe("放", () => {
	for (const c of [
		"X=$(bgjob t x)",
		"ls # bgjob t x",
		"bash -c 'bgjob t x'",
		"bgjob status",
		"pmap verify",
		"which bgjob pi-worker pmap",
		"pi -p 'run bgjob t x'",
	]) test(JSON.stringify(c), () => expect(workerBlockReason(c)).toBeUndefined());
});

test("bgjob result：只读一个任务的结论放行，补写不放行", () => {
	for (const c of ["bgjob result t1", 'bgjob result "$n" 2>/dev/null | jaq .run', "nohup bgjob result t1"]) expect(workerBlockReason(c), c).toBeUndefined();
	for (const c of ["bgjob result --backfill", "bgjob 'result' '--backfill'", "bgjob result t1 --backfill", "bgjob result", "bgjob result t1; bgjob result --backfill"])
		expect(workerBlockReason(c), c).toBeDefined();
});
test("bgjob status --json：与 status <名> 一样放行，后面再派活照拦", () => {
	for (const c of ["bgjob status t1", "bgjob status --json --all", "bgjob status --json --marks t1 t2 | jaq -r .status", "nohup bgjob status --json --all"]) expect(workerBlockReason(c), c).toBeUndefined();
	expect(workerBlockReason("bgjob status --json --all; bgjob t x")).toBeDefined();
});
test("理由不给放行开关", () => expect(workerBlockReason("bgjob t x")).not.toMatch(/WAIT_OK|GUARD=0/));
test("bgjob 'ls' 去引号后就是 ls，放行", () => expect(workerBlockReason("bgjob 'ls'")).toBeUndefined());

test("nohup / setsid 包一层也拦（收回时补）", () => {
	expect(workerBlockReason("nohup bgjob t 'make' > /dev/null 2>&1 &")).toBeDefined();
	expect(workerBlockReason("setsid nohup pi-worker --check x r s.md")).toBeDefined();
	expect(workerBlockReason("nohup bgjob ls")).toBeUndefined();
	expect(workerBlockReason("nohup ./server &")).toBeUndefined();
});
