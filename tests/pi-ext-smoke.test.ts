// bin/pi-ext-smoke：真 pi 离线起一次，看扩展加载得了没有。扩展与 agent 目录都在沙箱里，不调模型，不碰真实 ~/.pi/agent。
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { type Done, REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(300_000);
const box = sandbox("pi-ext-smoke"), LOADED = box.path("loaded");
mkdirSync(box.env.TMPDIR = box.path("tmp")); // 被测程序自己的临时目录也放进沙箱，半路被杀时一起清
const smoke = (...args: string[]): Promise<Done> => box.run([join(REPO, "bin/pi-ext-smoke"), ...args], { env: { LOADED, PI_EXT_SMOKE_TIMEOUT: "90" } }, 280_000); // 机器满载时 pi 起得慢
/** 好扩展被真的执行时留下记号。 */
const GOOD = 'import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(process.env.LOADED ?? "", "x"); }\n';

test("好扩展：--extensions-dir、位置参数、--dir 三种写法都通过", async () => {
	const dir = box.path("good"), label = "好扩展：--extensions-dir、位置参数、--dir 三种写法都通过";
	box.write("good/good.ts", GOOD);
	for (const args of [["--extensions-dir", dir], [dir], ["--dir", dir]]) {
		rmSync(LOADED, { force: true });
		expect(await smoke(...args), `${label}：${args.join(" ")}`).toMatchObject({ rc: 0, out: `PASS pi-ext-smoke: 1 个入口加载成功（${dir}）\n` });
		expect(box.exists(LOADED), `${label}：扩展真的跑了`).toBe(true);
	}
});

test("坏扩展被拒并点名，不连累好的", async () => {
	const dir = box.path("mixed"), label = "坏扩展被拒并点名 extension=bad.ts";
	box.write("mixed/good.ts", GOOD);
	box.write("mixed/bad.ts", "export default function () {\n");
	const r = await smoke("--extensions-dir", dir);
	expect(r, label).toMatchObject({ rc: 1, stdout: "", out: expect.stringContaining(`FAIL pi-ext-smoke: 扩展集加载失败（${dir}）\n`) });
	expect(r.out.match(/^ {2}FAIL extension=\S+/gm), label).toEqual(["  FAIL extension=bad.ts"]);
});

test("没有 timeout 和 python3 的机器（干净的 Mac）也能跑，卡住的扩展照样到点结束", async () => {
	const bin = box.path("bare-bin"), pi = Bun.which("pi");
	if (!pi) throw new Error("PATH 里没有 pi");
	mkdirSync(bin);
	for (const c of ["bash", "sh", "env", "node", "perl", "find", "sort", "grep", "sed", "mktemp", "mkdir", "ln", "rm", "basename", "dirname", "readlink", "uname", "cat"]) {
		const p = Bun.which(c);
		if (p) symlinkSync(p, join(bin, c));
	}
	const bare = (dir: string, limit: string): Promise<Done> => box.run([join(REPO, "bin/pi-ext-smoke"), "--pi", pi, dir], { env: { LOADED, PATH: bin, PI_EXT_SMOKE_TIMEOUT: limit } }, 280_000);
	box.write("bare/good.ts", GOOD);
	expect(await bare(box.path("bare"), "90")).toMatchObject({ rc: 0, out: `PASS pi-ext-smoke: 1 个入口加载成功（${box.path("bare")}）\n` });
	box.write("hang/hang.ts", "export default async function () { setInterval(() => {}, 1000); await new Promise(() => {}); }\n");
	const t0 = Date.now(), r = await bare(box.path("hang"), "8");
	expect(r).toMatchObject({ rc: 1, out: expect.stringContaining("FAIL extension=hang.ts") });
	expect(Date.now() - t0).toBeLessThan(60_000);
});

test("逐个都正常、放在一起才失败的，也要以失败结束", async () => {
	for (const n of ["a", "b"]) box.write(`clash/${n}.ts`, 'export default function () { const g = globalThis as { clash?: boolean }; if (g.clash) throw new Error("clash"); g.clash = true; }\n');
	const r = await smoke(box.path("clash"));
	expect(r).toMatchObject({ rc: 1, out: expect.stringContaining("放在一起才失败") });
	expect(r.out).not.toContain("FAIL extension=");
});
