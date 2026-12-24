// pi-worker 告诉 worker 它是 worker：新跑与续问调 pi 时都带 PI_WORKER=1 和 --append-system-prompt <bin/pi-worker-note.md>；
// PI_WORKER_NO_NOTE=1 时两样都不加；meta.tsv 首行 note=1|0；经 symlink 调用也找得到须知；须知文件缺失 exit 2。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { installFakePi, meta, option, piCalls } from "./lib/fake-pi.ts";
import { BUILD_MS, PI_WORKER, REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-note");
installFakePi(box);
const prompt = box.write("c.md", "x\n"), NOTE = readFileSync(join(REPO, "bin/pi-worker-note.md"), "utf8");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 跑一条命令；pi 是假 pi 这次收到的参数与环境（没被调就是 undefined），note 是其中须知文件的路径。 */
async function run(name: string, cmd: string[], env: Record<string, string> = {}) {
	const log = box.path(`${name}.pi`), r = await box.run(cmd, { env: { FAKE_PI_LOG: log, ...env } }), calls = piCalls(log);
	expect(calls.length).toBeLessThanOrEqual(1);
	return { rc: r.rc, out: r.out, pi: calls[0], note: option(calls[0], "--append-system-prompt") };
}
const fresh = (name: string, env?: Record<string, string>, program = PI_WORKER, ...flags: string[]) => run(name, [program, ...flags, "--model", "x/y", box.path(name), prompt], env);

test("N1、N2 新跑与续问都带须知和 PI_WORKER=1", async () => {
	const first = await fresh("n1"), path = "N1 新跑：带 --append-system-prompt，文件含不是主会话，是绝对路径";
	expect(first, path).toMatchObject({ rc: 0, note: expect.any(String) });
	expect(isAbsolute(first.note ?? ""), path).toBe(true);
	const text = readFileSync(first.note ?? "", "utf8");
	for (const words of ["不是主会话", "不要再往下派活"]) expect(text, path).toContain(words);
	const env = "N1 新跑：环境里 PI_WORKER=1，meta.tsv 首行 note=1 且 files 仍读得回";
	expect(first.pi?.env.PI_WORKER, env).toBe("1");
	expect(meta(box.path("n1")), env).toMatchObject({ note: "1", files: `@${prompt}` });
	const same = "N1 须知内容与仓库里的 bin/pi-worker-note.md 一致";
	expect(text, same).toBe(NOTE);
	expect(NOTE.split("\n"), same).toHaveLength(7); // 六行，末尾有换行
	for (const start of [/^修根因，不修症状/m, /^跑测试先窄后宽/m]) expect(NOTE, same).toMatch(start);

	const label = "N2 续问：同样带须知与 PI_WORKER=1", again = await run("n2", [PI_WORKER, "resume", box.path("n1"), "追问"]);
	expect(again, label).toMatchObject({ rc: 0, note: first.note, pi: { env: { PI_WORKER: "1" } } });
	expect(option(again.pi, "--session"), label).toStartWith(box.path("n1/session/"));
});

test("N3 PI_WORKER_NO_NOTE=1：都不加，继承来的 PI_WORKER 也清掉", async () => {
	const off = { PI_WORKER_NO_NOTE: "1", PI_WORKER: "1" }, first = await fresh("n3", off), label = "N3 NO_NOTE 新跑：没有 --append-system-prompt、没有 PI_WORKER、note=0";
	expect(first, label).toMatchObject({ rc: 0, pi: { args: expect.any(Array) }, note: undefined });
	expect(first.pi?.env, label).not.toHaveProperty("PI_WORKER");
	expect(meta(box.path("n3")), label).toMatchObject({ note: "0" });
	const again = await run("n3b", [PI_WORKER, "resume", box.path("n3"), "追问"], off), same = "N3 NO_NOTE 续问：同样都没有";
	expect(again, same).toMatchObject({ rc: 0, pi: { args: expect.any(Array) }, note: undefined });
	expect(again.pi?.env, same).not.toHaveProperty("PI_WORKER");
});

test("N4 经 symlink 调用（~/bin/pi-worker 就是），又用 --dir 换了工作目录", async () => {
	const link = box.path("link-pi-worker"), label = "N4 经 symlink 调用仍找到须知";
	symlinkSync(PI_WORKER, link);
	box.write("wd/.keep", "");
	const r = await fresh("n4", {}, link, "--dir", box.path("wd"));
	expect(r, label).toMatchObject({ rc: 0, note: expect.any(String) });
	expect(readFileSync(r.note ?? "", "utf8"), label).toBe(NOTE);
});

test("N5 须知文件缺失：exit 2，不调 pi；NO_NOTE 时不需要它", async () => {
	// 副本保持仓库布局 bin/ + rust/（薄壳转给同目录的 pi-worker-rs，源码在 bin/../rust），只是不带须知；被测的是编译好的二进制时只拷它
	const from = dirname(PI_WORKER), copy = box.path("copy/bin", basename(PI_WORKER));
	cpSync(PI_WORKER, copy);
	for (const f of ["bin/pi-worker-rs", "bin/bgjob-launch-rs.sh", ...["piworker", "agentrt"].flatMap((c) => ["Cargo.toml", "Cargo.lock", "src"].map((f) => `rust/${c}/${f}`))])
		if (existsSync(join(from, "..", f))) cpSync(join(from, "..", f), box.path("copy", f), { recursive: true });
	expect(await fresh("n5", {}, copy), "N5 须知缺失：exit 2、没调 pi").toMatchObject({ rc: 2, out: expect.stringContaining("pi-worker-note.md"), pi: undefined });
	expect(await fresh("n5b", { PI_WORKER_NO_NOTE: "1" }, copy), "N5 须知缺失但 NO_NOTE：照常跑").toMatchObject({ rc: 0, pi: { args: expect.any(Array) } });
}, BUILD_MS); // 副本可能要重新编译
