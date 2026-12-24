// 测试接缝的自检：设了接缝变量，替身必须真的被调用；没接上（实现忽略它、回落到 PATH、悄悄换路）→ 这里挂。
//   PI_WORKER_TEST_PI      模型命令：一次会话、续问、带验收模式默认起的会话都调它；PATH 上另放一个“绊线” pi，被调就留痕并以 99 失败
//   PI_WORKER_SESSION_CMD  带验收模式起会话的命令：设了就不走自己、不碰 pi
// 另做一条静态核对（Z7）：tests/ 里凡是自己放了假 pi 的测试，都必须设 PI_WORKER_TEST_PI。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { Chain, PASSED } from "./lib/chain.ts";
import { installFakePi, option, piCalls } from "./lib/fake-pi.ts";
import { BUILD_MS, type Env, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-seams");
box.env.PI_WORKER_NO_NOTE = "1";
installFakePi(box);
mkdirSync(box.path("seam"));
renameSync(box.path("fake/pi"), box.path("seam/pi")); // 替身挪出 PATH，PATH 上换成绊线
delete box.env.PI_WORKER_TEST_PI;
box.fake("pi", `#!/usr/bin/env bash\necho x >>"$TRIPPED"\nexit 99\n`);
const prompt = box.write("c.md", "x\n");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 一个用例的环境；seen 给出替身与绊线各被调了几次。 */
function seam(name: string, pi: string | undefined = box.path("seam/pi")): { env: Env; seen: () => { pi: number; tripped: number }; calls: () => ReturnType<typeof piCalls> } {
	const log = box.path(`${name}.pi`), trip = box.path(`${name}.tripped`);
	return {
		env: { FAKE_PI_LOG: log, TRIPPED: trip, ...(pi ? { PI_WORKER_TEST_PI: pi } : {}) }, calls: () => piCalls(log),
		seen: () => ({ pi: piCalls(log).length, tripped: box.exists(trip) ? box.read(trip).split("\n").length - 1 : 0 }),
	};
}
const ONLY_SEAM = { pi: 1, tripped: 0 };

test("Z1 Z2 一次会话与续问都调替身", async () => {
	const first = seam("z1"), run = box.path("r1"), fresh = "Z1 一次会话：替身被调用、带 --session-dir、exit 0；PATH 上的 pi 没被调";
	expect(await box.run([PI_WORKER, "--model", "x/y", run, prompt], first), fresh).toMatchObject({ rc: 0 });
	expect(first.seen(), fresh).toEqual(ONLY_SEAM);
	expect(option(first.calls()[0], "--session-dir"), fresh).toBe(`${run}/session`);
	const again = seam("z2"), resumed = "Z2 续问：替身被调用、带 --session、exit 0；PATH 上的 pi 没被调";
	expect(await box.run([PI_WORKER, "resume", run, "追问"], again), resumed).toMatchObject({ rc: 0 });
	expect(again.seen(), resumed).toEqual(ONLY_SEAM);
	expect(option(again.calls()[0], "--session"), resumed).toStartWith(`${run}/session/`);
});

test("Z3 带验收模式默认起的会话也调替身", async () => {
	const z = seam("z3"), c = new Chain(box, "z3"), label = "Z3 带验收模式默认会话：替身被调用、验收通过 exit 0；PATH 上的 pi 没被调";
	expect(await c.go({ check: `[ -d ${box.path("z3.pi")}/1 ]`, flags: ["--model", "x/y", "--retries", "0"], env: { ...z.env, PI_WORKER_SESSION_CMD: "" } }), label).toMatchObject({ ...PASSED, calls: [], events: ["01-all:start", "01-all:pass", "01-all:final-pass"] });
	expect(z.seen(), label).toEqual(ONLY_SEAM);
});

test("Z4 PI_WORKER_SESSION_CMD：设了就调它，不碰任何 pi", async () => {
	const z = seam("z4"), c = new Chain(box, "z4"), label = "Z4 SESSION_CMD：替身 worker 被调 1 次、exit 0；pi 接缝与 PATH 上的 pi 都没被碰";
	expect(await c.go({ check: "[ -f 01-all.done ]", flags: ["--model", "x/y", "--retries", "0"], env: z.env }), label).toMatchObject({ ...PASSED, calls: ["start 01-all"] });
	expect(z.seen(), label).toEqual({ pi: 0, tripped: 0 });
});

test("Z5 接缝路径不存在：失败，不回落；Z6 不设接缝：按 PATH 找", async () => {
	const missing = seam("z5", box.path("nope/pi")), z5 = "Z5 接缝路径不存在：非 0 退出、PATH 上的 pi 没被调";
	expect(await box.run([PI_WORKER, "--model", "x/y", box.path("r5"), prompt], missing), z5).toMatchObject({ rc: 127 });
	expect(missing.seen(), z5).toEqual({ pi: 0, tripped: 0 });
	const unset = seam("z6", ""), z6 = "Z6 不设接缝：调的是 PATH 上的 pi（绊线被触发，rc 原样 99 返回）";
	expect(await box.run([PI_WORKER, "--model", "x/y", box.path("r6"), prompt], unset), z6).toMatchObject({ rc: 99 });
	expect(unset.seen(), z6).toEqual({ pi: 0, tripped: 1 });
});

test("Z8 会话命令不存在：当作 worker 没跑起来，不重试", async () => {
	const z = seam("z8"), c = new Chain(box, "z8"), label = "Z8 会话命令不存在：exit 2、PROGRESS 写“没跑起来”、只记 1 次 start";
	expect(await c.go({ check: "test -f never", flags: ["--model", "x/y", "--retries", "2"], env: { ...z.env, PI_WORKER_SESSION_CMD: box.path("nope/worker") } }), label)
		.toMatchObject({ rc: 2, calls: [], events: ["01-all:start"], state: expect.stringContaining("worker 没跑起来") });
	expect(z.seen(), label).toEqual({ pi: 0, tripped: 0 });
});

/** 这份源码是跑 pi-worker 的测试，自己放了一个假 pi，却没设接缝变量：只靠 PATH 拦，换个实现就会悄悄调到真模型。 */
const unseamed = (source: string): boolean =>
	/pi-worker|import .*\bPI_WORKER\b/.test(source) && /\b(?:fake|fakebin|bin)\/pi["'`]|\bfake\(\s*["'`]pi["'`]|\/ ["']pi["']|\bjoin\([^()]*["']pi["']\)/.test(source) && !source.includes("PI_WORKER_TEST_PI");

test("Z7 每个假 pi 都经接缝接上", () => {
	const label = "Z7 每个假 pi 都经 PI_WORKER_TEST_PI 接上（不只靠 PATH 前置）";
	const ways = ['cat >"$T/fake/pi" <<EOF', 'box.fake("pi", script)', "fake = root / 'pi'", 'writeFileSync(join(root, "pi"), script)'].map((way) => `bin/pi-worker\n${way}`);
	expect([...ways.map(unseamed), unseamed(`${ways[0]}\nPI_WORKER_TEST_PI=x`)], "前提：四种写法都认得出").toEqual([true, true, true, true, false]);
	const files = [...new Bun.Glob("**/*.{sh,ts,py}").scanSync(import.meta.dir)].filter((file) => file !== "pi-worker-seams.test.ts");
	expect(files, "前提：真的扫到了").toContain("lib/fake-pi.ts");
	expect(files.filter((file) => unseamed(readFileSync(`${import.meta.dir}/${file}`, "utf8"))), label).toEqual([]);
});
