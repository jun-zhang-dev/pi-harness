import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readForwardRecord, resolveForwardChain, writeForwardRecord } from "../proc-identity/index.ts";

const dirs: string[] = [];
const old = process.env.PI_SESSION_FORWARD_DIR;
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	if (old === undefined) delete process.env.PI_SESSION_FORWARD_DIR;
	else process.env.PI_SESSION_FORWARD_DIR = old;
});

test("handoff 转寄记录按旧会话直接落盘，支持 A→B→C 链", () => {
	const d = mkdtempSync(join(tmpdir(), "forward-")); dirs.push(d); process.env.PI_SESSION_FORWARD_DIR = d;
	writeForwardRecord({ fromSessionId: "A", toSessionId: "B", createdAt: "2026-12-21T00:00:00.000Z", reason: "handoff", fromFile: "/a.jsonl", toFile: "/b.jsonl" });
	writeForwardRecord({ fromSessionId: "B", toSessionId: "C", createdAt: "2026-12-21T00:01:00.000Z", reason: "handoff", fromFile: "/b.jsonl", toFile: "/c.jsonl" });
	expect(readForwardRecord("A")?.toSessionId).toBe("B");
	expect(resolveForwardChain("A").current).toBe("C");
	expect(resolveForwardChain("A").records.map((x) => x.reason)).toEqual(["handoff", "handoff"]);
});
