// 运行中入口壳被原地改写（git pull、编辑器、agent 改文件）不影响这次运行：bash 边读边执行，文件变了会读到错位的片段，
// 所以每个壳都整个包在花括号里（或被 source，一次读完）。壳很快就 exec 走了，要在它还在执行时改才算数：
// 让它停在自己调的一个外部命令上，改完再放行。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { installFakePi, piCalls } from "./lib/fake-pi.ts";
import { copyRepo } from "./lib/layout.ts";
import { BUILD_MS, type Env, REPO, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-edit"), SHELLS = ["bin/pi-worker", "bin/pi-worker-rs", "bin/bgjob-launch-rs.sh"];
delete box.env.PI_WORKER_IMPL; // 设了它，入口壳就不去读会话目录的配置
box.env.PI_WORKER_NO_NOTE = "1";
/** 停点：HOLD 是这个命令名就报到，等放行。只停第一次。 */
const stop = (name: string) => `if [ "$HOLD" = ${name} ] && mkdir "$AT" 2>/dev/null; then while [ ! -e "$AT/go" ]; do sleep 0.02; done; fi`;
for (const name of ["jaq", "readlink", "rustc"]) {
	const real = Bun.which(name);
	if (!real) throw new Error(`没有 ${name}`);
	box.fake(name, `#!/usr/bin/env bash\n${stop(name)}\nexec '${real}' "$@"\n`);
}
installFakePi(box, stop("pi"));
const prompt = box.write("p.md", "x\n");
box.write("session/.pi/pi-worker.json", '{"impl":"rs"}');
const session = box.write("session.jsonl", `${JSON.stringify({ type: "session", cwd: box.path("session") })}\n`);
beforeAll(() => box.build(`${REPO}/bin/pi-worker-rs`), BUILD_MS);

/** 哪个壳、停在它的哪一步、怎么调才走到那一步。 */
const CASES: [name: string, hold: string, shells: string[], program: string, env: Env][] = [
	["入口壳正在读会话目录的配置", "jaq", ["bin/pi-worker"], "bin/pi-worker", { PI_SESSION_FILE: session }],
	["Rust 壳正在解软链", "readlink", ["bin/pi-worker-rs"], "link", {}],
	["编译缓存壳正在算哈希", "rustc", ["bin/pi-worker-rs", "bin/bgjob-launch-rs.sh"], "bin/pi-worker", { PI_WORKER_NO_FASTPATH: "1" }],
	["会话在跑", "pi", SHELLS, "bin/pi-worker", {}],
];
test.each(CASES)("运行中被改写仍 exit=0：%s", async (name, hold, shells, program, env) => {
	const dir = box.path(hold), at = `${dir}/at`, log = `${dir}/pi`, label = `运行中被改写仍 exit=0：${name}`;
	copyRepo(dir, SHELLS, ["piworker", "agentrt"]);
	symlinkSync(`${dir}/bin/pi-worker-rs`, `${dir}/link`);
	const args = ["--model", "x/y", `${dir}/run`, prompt], run = box.start([`${dir}/${program}`, ...args], { env: { ...env, HOLD: hold, AT: at, FAKE_PI_LOG: log } });
	await until(`停在 ${hold}`, () => box.exists(at));
	for (const shell of shells) {
		const file = `${dir}/${shell}`, { ino, size } = statSync(file);
		const line = "exit 97 # 运行中换上的内容\n";
		writeFileSync(file, "#!/usr/bin/env bash\n" + line.repeat(Math.ceil((size * 2) / line.length))); // 原地改，比原来长：从哪个位置接着读都是它
		expect(statSync(file).ino, "是原地改写，不是换了个文件").toBe(ino);
	}
	box.write(`${at}/go`, "");
	const r = await run.done;
	expect(r, label).toMatchObject({ rc: 0, out: expect.stringContaining("pi rc=0") });
	expect(piCalls(log), label).toHaveLength(1);
	expect(readFileSync(`${dir}/run/meta.tsv`, "utf8"), label).toContain("model=x/y");
	expect(await box.run([`${dir}/${program}`, ...args], { env }), "改写是有效的：下一次运行就用上了").toMatchObject({ rc: 97 });
}, BUILD_MS);
