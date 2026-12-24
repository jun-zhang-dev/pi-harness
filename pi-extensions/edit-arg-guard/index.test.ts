// index.ts wiring with a mocked ExtensionAPI. The extension logs to $HOME/.pi/agent/…, and bun fixes
// os.homedir() at process start, so the outer test re-runs this file in a child with a temp HOME.
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const FF = "\x0c";
const e = (oldText: string, newText: string) => ({ oldText, newText });

if (!process.env.EAG_HOME) {
	test("index.ts wiring (child process, isolated HOME)", () => {
		const home = mkdtempSync(join(tmpdir(), "eag-home-"));
		// 同一 bun test 进程里别的测试文件可能设了 PI_GUARD_LOG_DIR：子进程里去掉，测默认目录
		const env: Record<string, string | undefined> = { ...process.env, HOME: home, EAG_HOME: home };
		delete env.PI_GUARD_LOG_DIR;
		const r = Bun.spawnSync(["bun", "test", import.meta.path], {
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		if (r.exitCode !== 0) console.error(r.stderr.toString());
		expect(r.exitCode).toBe(0);
	});
} else {
	const FAKE_HOME = process.env.EAG_HOME;
	if (homedir() !== FAKE_HOME) throw new Error("HOME must equal EAG_HOME");

	type H = (ev: any, ctx: any) => any;
	async function loadExt(envOff = false) {
		if (envOff) process.env.PI_EDIT_ARG_GUARD = "0";
		else delete process.env.PI_EDIT_ARG_GUARD;
		const mod = await import(`./index.ts?v=${Math.random()}`);
		const handlers: Record<string, H[]> = {};
		mod.default({ on: (n: string, h: H) => (handlers[n] ??= []).push(h) } as any);
		return handlers;
	}

	describe("index.ts wiring", () => {
		const dir = mkdtempSync(join(tmpdir(), "eag-ws-"));
		const ctx = { cwd: dir, model: { provider: "anthropic", id: "claude-opus-5-5" }, sessionManager: { getSessionId: () => "sess-eag" } };
		let H: Record<string, H[]>;
		beforeAll(async () => {
			H = await loadExt();
			writeFileSync(join(dir, "doc.md"), "标题（一）\r\n- 第一项：说明\r\n");
			mkdirSync(join(FAKE_HOME, "proj"), { recursive: true });
			writeFileSync(join(FAKE_HOME, "proj", "t.md"), "价格￥100\n");
		});
		const call = (toolName: string, input: any) => H.tool_call[0]({ toolName, input }, ctx);

		test("repair mutates event.input.edits in place and returns undefined (CRLF file)", () => {
			const input = { path: "doc.md", edits: [e(`标题${FF}f08一`, `标题${FF}f08二`)] };
			expect(call("edit", input)).toBeUndefined();
			expect(input.edits[0]).toEqual(e("标题（一", "标题（二"));
		});
		test("legacy top-level oldText/newText repaired in place", () => {
			const input: any = { path: "doc.md", oldText: `标题${FF}f08一`, newText: "x" };
			call("edit", input);
			expect(input.oldText).toBe("标题（一");
		});
		test("block returns {block, reason}; 2nd consecutive block adds hint; success resets", () => {
			const bad = () => ({ path: "doc.md", edits: [e("- 第一项 \t", "")] });
			const r1 = call("edit", bad());
			expect(r1?.block).toBe(true);
			expect(r1.reason).not.toContain("建议改用 write");
			expect(call("edit", bad()).reason).toContain("建议改用 write");
			H.tool_result[0]({ toolName: "edit", input: { path: "doc.md" }, isError: false }, ctx);
			expect(call("edit", bad()).reason).not.toContain("建议改用 write");
		});
		test("streak key normalizes relative vs absolute path", () => {
			H.tool_result[0]({ toolName: "edit", input: { path: "doc.md" }, isError: false }, ctx);
			const r1 = call("edit", { path: join(dir, "doc.md"), edits: [e("- 第一项 \t", "")] });
			const r2 = call("edit", { path: "./doc.md", edits: [e("- 第一项 \t", "")] });
			expect(r1.block && r2.block).toBe(true);
			expect(r2.reason).toContain("建议改用 write");
		});
		test("'~/' resolves; a leading '@' is part of the name (pi 1.11)", () => {
			writeFileSync(join(dir, "@at.md"), "价格￥");
			const i1 = { path: "~/proj/t.md", edits: [e(`价格${FF}fe5`, "价格$")] };
			const i2 = { path: "@at.md", edits: [e(`价格${FF}fe5`, "价格$")] };
			const i3 = { path: `@${FAKE_HOME}/proj/t.md`, edits: [e(`价格${FF}fe5`, "价格$")] };
			call("edit", i1);
			call("edit", i2);
			expect(call("edit", i3)).toBeUndefined();
			expect(i1.edits[0].oldText).toBe("价格￥");
			expect(i2.edits[0].oldText).toBe("价格￥");
			expect(i3.edits[0].oldText).toBe(`价格${FF}fe5`);
		});
		test("missing file passes through (pi reports)", () => {
			expect(call("edit", { path: "nope.md", edits: [e(`${FF}f08`, "x")] })).toBeUndefined();
		});
		test("write: ctrl into new file blocked; same count as existing file passes", () => {
			expect(call("write", { path: "new.md", content: `a${FF}f08` })?.block).toBe(true);
			writeFileSync(join(dir, "ff.txt"), `x${FF}y`);
			expect(call("write", { path: "ff.txt", content: `z${FF}w` })).toBeUndefined();
		});
		test("other tools and malformed input ignored", () => {
			expect(call("bash", { command: `echo ${FF}` })).toBeUndefined();
			expect(call("edit", { path: "doc.md", edits: [{ oldText: 1 }] })).toBeUndefined();
			expect(call("edit", { edits: [e(`${FF}f08`, "")] })).toBeUndefined();
		});
		test("log goes to $HOME/.pi/agent/edit-arg-guard.jsonl without content", () => {
			const log = join(FAKE_HOME, ".pi/agent/edit-arg-guard.jsonl");
			expect(existsSync(log)).toBe(true);
			const txt = readFileSync(log, "utf8");
			expect(txt).toContain('"event":"repair"');
			expect(txt).toContain('"category":"truncated-midline"');
			expect(txt).not.toContain("第一项");
			expect(txt).not.toContain("标题");
		});
		test("log lines carry session/cwd/model attribution", () => {
			const rows = readFileSync(join(FAKE_HOME, ".pi/agent/edit-arg-guard.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const rep = rows.find((o) => o.event === "repair");
			expect(rep).toMatchObject({ session: "sess-eag", cwd: dir, model: "anthropic/claude-opus-5-5" });
			expect(typeof rep.worker).toBe("boolean");
		});
		describe("shadow detector", () => {
			const LIT = "\\u62a5"; // literal backslash-u escape text
			const logLines = () =>
				readFileSync(join(FAKE_HOME, ".pi/agent/edit-arg-guard.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const byId = (id: string) => logLines().filter((l) => l.toolCallId === id);
			const tc = (toolCallId: string, toolName: string, input: any) => H.tool_call[0]({ toolName, toolCallId, input }, ctx);
			beforeAll(() => writeFileSync(join(dir, "g.md"), "alpha beta\ngamma\n"));

			test("literal escape in newText: logged, call untouched, outcome ok from tool_result", () => {
				const input = { path: "g.md", edits: [e("gamma", `gamma ${LIT}`)] };
				expect(tc("s1", "edit", input)).toBeUndefined();
				expect(input.edits[0].newText).toBe(`gamma ${LIT}`);
				H.tool_result[0]({ toolName: "edit", toolCallId: "s1", input, isError: false }, ctx);
				const [s, o] = byId("s1");
				expect(s.event).toBe("shadow");
				expect(s.signals).toEqual([{ kind: "literal-u", where: "edits[0].newText", detail: "U+62A5" }]);
				expect(JSON.stringify(s)).not.toContain("gamma");
				expect(o).toMatchObject({ event: "shadow-outcome", outcome: "ok" });
			});
			test("stray line + guard block: outcome guard-block", () => {
				const r = tc("s2", "edit", { path: "g.md", edits: [e("alpha \t", "x\ntask\n")] });
				expect(r?.block).toBe(true);
				const [s, o] = byId("s2");
				expect(s.signals).toEqual([{ kind: "stray-line", where: "edits[0].newText", detail: "task" }]);
				expect(o.outcome).toBe("guard-block");
			});
			test("blocked elsewhere / aborted: tool_execution_end settles as not-executed (once)", () => {
				tc("s3", "write", { path: "w.md", content: `hello ${LIT}` });
				H.tool_execution_end[0]({ toolCallId: "s3", isError: true }, ctx);
				H.tool_execution_end[0]({ toolCallId: "s3", isError: true }, ctx);
				const lines = byId("s3");
				expect(lines.map((l) => l.event)).toEqual(["shadow", "shadow-outcome"]);
				expect(lines[1].outcome).toBe("not-executed");
			});
			test("clean call or escape already used by the file: nothing logged", () => {
				writeFileSync(join(dir, "esc.ts"), `const a = '${LIT}';\n`);
				tc("s4", "edit", { path: "g.md", edits: [e("gamma", "delta")] });
				tc("s5", "edit", { path: "esc.ts", edits: [e("const a", `const b = '${LIT}';\nconst a`)] });
				expect(byId("s4").length + byId("s5").length).toBe(0);
			});
		});

		test("PI_EDIT_ARG_GUARD=0 registers no handlers", async () => {
			const h = await loadExt(true);
			expect(Object.keys(h).length).toBe(0);
			delete process.env.PI_EDIT_ARG_GUARD;
		});
	});
}
