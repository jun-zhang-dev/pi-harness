// pi-worker 的退出码把关：pi 自己 rc=0 但事件流没通过 pi-ok（provider 报错 / 被杀没有 agent_settled）时退出 70；正常结束退出 0；
// PI_WORKER_NO_GATE=1 时关掉把关；resume 同样把关。--report：会话正常结束后把最后一条回复写进文件，报错时不建文件，带验收模式不接受。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { installFakePi } from "./lib/fake-pi.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(120_000);
const box = sandbox("pi-worker-gate");
installFakePi(box);
const prompt = box.write("p.md", "x\n");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 新跑一次会话。flags 放在 run_dir 之前。 */
const fresh = (run: string, env: Record<string, string> = {}, ...flags: string[]) => box.run([PI_WORKER, "--model", "x/y", ...flags, box.path(run), prompt], { env });
const resume = (run: string, env: Record<string, string> = {}, ...flags: string[]) => box.run([PI_WORKER, "resume", ...flags, box.path(run), "追问"], { env });
const passed = { rc: 0, out: expect.stringContaining("pi rc=0，pi-ok 通过") };
const blocked = { rc: 70, out: expect.stringContaining("pi rc=0 但事件流未通过 pi-ok") };

test("正常结束", async () => {
	expect(await fresh("ok"), "正常结束").toMatchObject(passed);
});
test("provider 报错", async () => {
	expect(await fresh("error", { FAKE_PI: "error" }), "provider 报错").toMatchObject(blocked);
});
test("被杀（无 agent_settled）", async () => {
	expect(await fresh("cut", { FAKE_PI: "cut" }), "被杀（无 agent_settled）").toMatchObject(blocked);
});
test("报错但关掉把关", async () => {
	expect(await fresh("no-gate", { FAKE_PI: "error", PI_WORKER_NO_GATE: "1" }), "报错但关掉把关").toMatchObject({ rc: 0 });
});
test("resume 正常；resume 报错", async () => {
	expect(await fresh("resumed")).toMatchObject(passed);
	expect(await resume("resumed"), "resume 正常").toMatchObject(passed);
	expect(await resume("resumed", { FAKE_PI: "error" }), "resume 报错").toMatchObject(blocked);
});

test("--report 正常结束，写下最后一条回复；resume --report 同样", async () => {
	expect(await fresh("report", {}, "--report", box.path("rep/a.md")), "--report 正常结束").toMatchObject(passed);
	expect(box.read("rep/a.md"), "--report 写下最后一条回复").toBe("done\n");
	expect(await resume("report", {}, "--report", box.path("rep/c.md")), "resume --report").toMatchObject(passed);
	expect(box.read("rep/c.md"), "resume --report 写下回复").toBe("done\n");
});
test("--report 报错时不建文件", async () => {
	expect(await fresh("report-error", { FAKE_PI: "error" }, "--report", box.path("rep/b.md")), "--report 报错").toMatchObject(blocked);
	expect(box.exists("rep/b.md"), "--report 报错时不建文件").toBe(false);
});
test("--report 相对路径按调用时的目录", async () => {
	box.write("here/keep", "");
	const r = await box.run([PI_WORKER, "--model", "x/y", "--report", "rel.md", box.path("report-rel"), prompt], { cwd: box.path("here") });
	expect(r).toMatchObject(passed);
	expect(box.read("here/rel.md"), "--report 相对路径按调用时的目录").toBe("done\n");
});
test("--report 与 --check 同给", async () => {
	expect(await fresh("report-check", {}, "--report", box.path("rep/d.md"), "--check", "true"), "--report 与 --check 同给").toMatchObject({ rc: 2, out: expect.stringContaining("--report") });
	expect(box.exists("rep/d.md")).toBe(false);
});
