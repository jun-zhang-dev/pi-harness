// pi-worker 的裁决留痕：契约快照（contracts/<NNN>/ 与 index.tsv）、没过的验收输出留档（checks/<键>.fail-<N>.log）、
// 发现段（.discover）凭通过记录与快照沿用结论。全部用假 worker（tests/lib/chain.ts），不调模型。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readdirSync, rmSync } from "node:fs";
import { Chain, PASSED } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-judgments");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

interface Version { ts: string; version: string; changes: string[]; rows: string | undefined }
/** contracts/index.tsv 的每一行；rows 是第 4 列：建这一版时 chain.tsv 有几行。 */
const index = (c: Chain): Version[] => c.read("run/contracts/index.tsv").trimEnd().split("\n").map((line) => {
	const [ts = "", version = "", changes = "", rows, ...more] = line.split("\t");
	if (more.length > 0) throw new Error(`index.tsv 这一行多于四列：${JSON.stringify(line)}`);
	return { ts, version, changes: changes.split(" "), rows };
});
const versions = (c: Chain): string[] => readdirSync(c.path("run/contracts")).filter((name) => name !== "index.tsv").sort();
/** 某一版快照：原路径 → 存下来的内容。清单里的哈希与存下的内容对不上就抛。 */
function snapshot(c: Chain, version: string): Map<string, string> {
	return new Map(c.read(`run/contracts/${version}/manifest.tsv`).trimEnd().split("\n").map((line) => {
		const [sha, path = ""] = line.split("\t"), text = c.read(`run/contracts/${version}/files${path}`);
		if (new Bun.CryptoHasher("sha256").update(text).digest("hex") !== sha) throw new Error(`${version} 的 ${path}：清单里的 sha256 与 files/ 里的内容不符`);
		return [path, text];
	}));
}
const TIME = expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

test("J1–J3 契约快照收哪些文件；没变不新建；变了记下变化", async () => {
	const c = new Chain(box, "j1", "01-a", "02-par/x"), script = (body: string) => `#!/usr/bin/env bash\n${body}\n`;
	const helper = (version: string) => script(`# ${version}\n[ -f 01-a.done ]`);
	box.write(c.path("work/sub/helper.sh"), helper("v1"));
	for (const name of ["with space", "a"]) box.write(c.path(`work/tests/${name}.sh`), script("true"), 0o755);
	box.write(c.path("work/tests/unit x.sh"), script("[ -f 02-par/x.done ]")); // 产物写在脚本里：验收自己提到的文件一出现也算变化
	c.write("work/fit.dat", "x".repeat(1024 * 1024));
	c.write("work/big.dat", "x".repeat(1024 * 1024 + 1));
	c.write("outside/ext.sh", script("true"));
	c.check("01-a", `bash ./sub/helper.sh && bash "tests/with space.sh" && (./tests/a.sh|cat >/dev/null) && test -e ./big.dat && test -e fit.dat`);
	c.check("02-par/x", "bash 'tests/unit x.sh' ../outside/ext.sh /bin/sh ./sub");
	c.write("segs/02-par/x.paths", "02-par/x.done\n");
	c.write("segs/01-a.gate", "");
	c.write("run/gates/01-a.ok", ""); // 已放行
	c.repo({ "02-par/README": "x\n" });

	const made = "J1 初版运行成功且生成 contracts/index.tsv 与 001（4 列且第 4 列为 0）";
	expect(await c.go(), made).toMatchObject({ ...PASSED, calls: ["start 01-a", "start 02-par/x"] });
	const first = { ts: TIME, version: "001", changes: ["初版"], rows: "0" };
	expect(index(c), made).toEqual([first]);
	const kept = "J1 manifest 涵盖 ①②③ 且按路径字节序排序、sha256 精确、files/ 镜像存在"; // ①段目录 ②命令行给的契约 ③验收引用到的工作目录内文件
	const wanted = ["spec.md", ...["01-a.md", "01-a.check", "01-a.gate", "02-par/x.md", "02-par/x.check", "02-par/x.paths"].map((f) => `segs/${f}`), ...["sub/helper.sh", "tests/with space.sh", "tests/a.sh", "tests/unit x.sh", "fit.dat"].map((f) => `work/${f}`)];
	const one = snapshot(c, "001");
	expect([...one.keys()], `${kept}；不收目录、工作目录外的、超过 1MB 的`).toEqual(wanted.map((f) => c.path(f)).sort(byBytes));
	for (const [path, text] of one) expect(text === box.read(path), `${kept}：${path}`).toBe(true);

	rmSync(c.path("work/01-a.done"));
	const same = "J2 未变不新建版本（index.tsv 仍 1 行）";
	expect(await c.go(), same).toMatchObject({ ...PASSED, calls: ["resume 01-a"] });
	expect([index(c), versions(c)], same).toEqual([[first], ["001"]]);

	const before = c.rows().length;
	c.write("work/sub/helper.sh", helper("v2"));
	c.write("work/tests/with space.sh", script("# v2\ntrue"));
	rmSync(c.path("segs/01-a.gate"));
	c.seg("03-c");
	const changed = "J3 改动后新建 002，变化列点名 ~helper.sh、~with%20space.sh、+.md/check、-.gate";
	expect(await c.go(), changed).toMatchObject({ ...PASSED, calls: ["resume 03-c"] });
	const changes = [`-${c.segs}/01-a.gate`, `+${c.segs}/03-c.check`, `+${c.segs}/03-c.md`, `~${c.work}/sub/helper.sh`, `~${c.work}/tests/with%20space.sh`];
	expect(index(c), changed).toEqual([first, { ts: TIME, version: "002", changes, rows: String(before) }]);
	const path = c.path("work/sub/helper.sh");
	expect([snapshot(c, "001").get(path), snapshot(c, "002").get(path)], "J3 002 有新内容，001 保留旧内容").toEqual([helper("v1"), helper("v2")]);
});

test("J1b 验收引用的文件最多收 50 个", async () => {
	const c = new Chain(box, "j1b", "01-a"), files = Array.from({ length: 60 }, (_, i) => `many/f${String(i + 1).padStart(2, "0")}`);
	for (const file of files) c.write(`work/${file}`, `${file}\n`);
	c.check("01-a", `true ${files.join(" ")}`);
	expect(await c.go(), "J1b ③ 类文件总数上限 50").toMatchObject(PASSED);
	expect([...snapshot(c, "001").keys()].filter((path) => path.startsWith(c.work)), "J1b ③ 类文件总数上限 50").toEqual(files.slice(0, 50).map((file) => c.path("work", file)));
});

test("J4 --check 单个活的快照", async () => {
	const c = new Chain(box, "j4"), label = "J4 --check 模式：初版 001、同命令不新建、改命令新建 002";
	c.write("work/ck.sh", "[ -f 01-all.done ]\n");
	const seen: string[][] = [];
	for (const check of ["bash ./ck.sh", "bash ./ck.sh", "bash ./ck.sh && true"]) {
		expect(await c.go({ check }), label).toMatchObject(PASSED);
		seen.push(versions(c));
	}
	expect(seen, label).toEqual([["001"], ["001"], ["001", "002"]]);
	expect(index(c).map((v) => v.changes), label).toEqual([["初版"], [`~${c.run}/one-segs/01-all.check`]]);
	expect(snapshot(c, "001").get(c.path("work/ck.sh")), label).toBe("[ -f 01-all.done ]\n");
});

/** checks/ 下某个目录里留档的文件 → 内容。 */
const logs = (c: Chain, dir = "."): Record<string, string> => Object.fromEntries(readdirSync(c.path("run/checks", dir)).filter((f) => f.endsWith(".log")).sort().map((f) => [f, c.read(`run/checks/${dir}/${f}`)]));

test("J5 没过的验收输出逐次留档，跨运行累加", async () => {
	const c = new Chain(box, "j5", "01-a");
	c.check("01-a", "[ -f 01-a.done ] || { echo ERR-RUN1; exit 1; }");
	const twice = "J5 失败两次后通过：fail-1 与 fail-2 留档、无 fail-3、checks/01-a.log 仍存在"; // 预检一次，第一次 worker 没做成一次
	expect(await c.go({ act: "[ $n = 1 ] || finish" }), twice).toMatchObject({ ...PASSED, calls: ["start 01-a", "resume 01-a"] });
	const first = { "01-a.fail-1.log": "ERR-RUN1\n", "01-a.fail-2.log": "ERR-RUN1\n" };
	expect(logs(c), twice).toEqual({ ...first, "01-a.log": "" });

	c.check("01-a", `echo BEFORE-TIMEOUT; exec tail -f ${c.spec} >/dev/null`); // 自己永远跑不完
	const late = "J5 超时也留档到 fail-3/4.log 并含超时信息", timeout = expect.stringMatching(/^BEFORE-TIMEOUT\n[^]*验收超时/);
	expect(await c.go({ flags: ["--check-timeout", "2", "--retries", "0"] }), late).toMatchObject({ rc: 71, calls: ["resume 01-a"] });
	const second = { ...first, "01-a.fail-3.log": timeout, "01-a.fail-4.log": timeout };
	expect(logs(c), late).toEqual({ ...second, "01-a.log": timeout });

	c.check("01-a", "echo ERR-77; exit 77");
	const unknown = "J5 exit 77 也跨运行累加留档到 fail-5.log";
	expect(await c.go(), unknown).toMatchObject({ rc: 77, calls: [] });
	expect(logs(c), unknown).toEqual({ ...second, "01-a.fail-5.log": "ERR-77\n", "01-a.log": "ERR-77\n" });
});

test("J6 并行单位的留档各在各的名下", async () => {
	const c = new Chain(box, "j6").units("g", "x", "y"), label = "J6 并行单位 fail 留档在 checks/<段>/<单位>.fail-<N>.log";
	for (const u of ["x", "y"]) c.check(`g/${u}`, `[ -f g/${u}.done ] || { echo FAIL-${u}; exit 1; }`);
	// x 第一次不做、第二次做；y 一直不做
	const r = await c.go({ act: "[ $seg = g/y ] || [ $mode = start ] || finish", flags: ["--retries", "1"] });
	expect({ ...r, calls: r.calls.sort() }, label).toMatchObject({ rc: 71, calls: ["resume g/x", "resume g/y", "start g/x", "start g/y"] });
	expect(logs(c, "g"), label).toEqual({ "x.fail-1.log": "FAIL-x\n", "x.fail-2.log": "FAIL-x\n", "x.log": "", "y.fail-1.log": "FAIL-y\n", "y.fail-2.log": "FAIL-y\n", "y.fail-3.log": "FAIL-y\n", "y.log": "FAIL-y\n" });
});

test("J7 只重验不建快照", async () => {
	const c = new Chain(box, "j7", "01-a"), label = "J7 VERIFY_ONLY=1 不新建契约快照（失败输出仍累加）";
	expect(await c.go(), label).toMatchObject(PASSED);
	const before = c.read("run/contracts/index.tsv");
	c.write("spec.md", "改过的契约\n");
	c.check("01-a", "echo VERIFY-FAIL; exit 1");
	expect(await c.verify(), label).toMatchObject({ rc: 71, calls: [] });
	expect([c.read("run/contracts/index.tsv"), versions(c)], label).toEqual([before, ["001"]]);
	expect(logs(c)["01-a.fail-2.log"], label).toBe("VERIFY-FAIL\n"); // fail-1 是第一次运行的预检
	expect(await c.go({ act: "true", flags: ["--retries", "0"] }), "同样的改动，正常跑就会新建").toMatchObject({ rc: 71 });
	expect(versions(c)).toEqual(["001", "002"]);
});

test("J8 第 4 列是建版本时 chain.tsv 的行数；认得三列的旧行", async () => {
	const c = new Chain(box, "j8", "01-a"), label = "J8 fail 后改验收重发：001 第 4 列=0，002 第 4 列等于重发前 chain.tsv 行数";
	c.check("01-a", "exit 1");
	expect(await c.go({ act: "true", flags: ["--retries", "1"] }), label).toMatchObject({ rc: 71, calls: ["start 01-a", "resume 01-a"] });
	const before = c.rows().length;
	expect(before, label).toBeGreaterThan(0);
	c.check("01-a", "exit 0");
	expect(await c.go(), label).toMatchObject({ rc: 0 });
	expect(index(c).map(({ version, rows }) => [version, rows]), label).toEqual([["001", "0"], ["002", String(before)]]);

	const old = c.read("run/contracts/index.tsv").replace(/\t\d+\n$/, "\n"), same = "J8 末行为 3 列旧行且内容未变时不新建版本";
	c.write("run/contracts/index.tsv", old);
	expect(index(c).at(-1)?.rows, "前提：末行真的只剩三列").toBeUndefined();
	expect(await c.go(), same).toMatchObject({ rc: 0 });
	expect([c.read("run/contracts/index.tsv"), versions(c)], same).toEqual([old, ["001", "002"]]);
	c.check("01-a", "exit 0 # 改了");
	expect(await c.go()).toMatchObject({ rc: 0 });
	expect(index(c).at(-1), "接着旧行也能往下记").toMatchObject({ version: "003", changes: [`~${c.segs}/01-a.check`] });
});

/** BGJOB_LINKS_FILE 里最后一行的契约版本。 */
const linked = (c: Chain): unknown => (JSON.parse(c.read("links").trimEnd().split("\n").at(-1) ?? "") as { contract?: unknown }).contract;

test("J9 发现段：终检和只重验凭通过记录沿用，不重跑", async () => {
	const c = new Chain(box, "j9", "b"), env = { BGJOB_LINKS_FILE: c.path("links") }, checked = () => c.read("work/calls");
	c.seg("a", "echo check >>calls; test -e sample"); // 每跑一次验收留一行
	c.write("segs/a.discover", "");
	c.write("work/sample", "");
	const label = "J9 预检 pass、后段删样品、终检和只重验沿用且不重跑";
	expect(await c.go({ act: "rm sample; finish", env, flags: ["--retries", "0"] }), label).toMatchObject({ ...PASSED, calls: ["start b"] });
	expect(c.note("a", "pass"), label).toMatch(/^contract=001( |$)/);
	expect(c.rows().filter((row) => row.key === "a").at(-1), label).toEqual({ key: "a", event: "skip", note: expect.stringMatching(/^发现段沿用/) });
	const reused = { rc: 0, calls: [], events: ["a:recheck-pass", "b:recheck-pass"] };
	expect(await c.verify(), label).toMatchObject(reused);
	expect(c.note("a", "recheck-pass"), label).toBe("发现段沿用");
	expect([c.exists("work/sample"), checked(), linked(c)], label).toEqual([false, "check\n", "001"]);

	const chain = c.read("run/chain.tsv"), copy = `run/contracts/001/files${c.segs}/a.md`, kept = c.read(copy);
	const refusals: [why: string, spoil: () => void, restore: () => void][] = [
		["无 pass", () => c.write("run/chain.tsv", chain.replace(/^.*\ta\tpass\t.*\n/m, "")), () => c.write("run/chain.tsv", chain)],
		["定义新增 paths", () => c.write("segs/a.paths", ""), () => rmSync(c.path("segs/a.paths"))],
		["快照副本被改", () => appendFileSync(c.path(copy), "changed\n"), () => c.write(copy, kept)],
	];
	for (const [why, spoil, restore] of refusals) {
		spoil();
		expect(await c.verify(), `J9 无 pass、定义新增 paths、快照副本被改均不沿用：${why}`).toMatchObject({ rc: 71, calls: [], events: ["a:recheck-fail", "b:recheck-pass"] });
		expect(c.note("a", "recheck-fail"), why).toBe("发现段缺少通过记录或契约快照不符");
		restore();
		expect(await c.verify(), `还原后又能沿用，可见拒绝是因为${why}`).toMatchObject(reused);
	}
	expect(checked(), "J9 从头到尾只验过一次").toBe("check\n");
});

test("J10 并行发现段按单位沿用；通过记录没了，不能靠再调 worker 补", async () => {
	const c = new Chain(box, "j10", "z").units("g", "x", "y"), env = { BGJOB_LINKS_FILE: c.path("links") }, flags = ["--retries", "0"];
	c.write("segs/g.discover", "");
	const reuse = "J10 整组沿用；pass 和 final-pass 同版本";
	expect(await c.go({ act: "[ $seg != z ] || rm g/*.done; finish", env, flags }), reuse).toMatchObject(PASSED);
	const marks = c.rows().filter((row) => ["pass", "final-pass", "skip"].includes(row.event)).map(({ key, event, note }) => `${key} ${event} ${note.split(/[ （]/)[0]}`).sort();
	expect(marks, reuse).toEqual(["g/x pass contract=001", "g/x skip 发现段沿用", "g/y pass contract=001", "g/y skip 发现段沿用", "z final-pass contract=001", "z pass contract=001"]);

	rmSync(c.path("work/z.done"));
	appendFileSync(c.path("segs/z.md"), "v2\n");
	const lost = "J10 终检无 pass：final-fail 与 links 记本轮 002";
	const r = await c.go({ act: "[ $seg != z ] || : >$run/chain.tsv; finish", env, flags });
	expect({ ...r, calls: r.calls.sort() }, lost).toMatchObject({ rc: 71, calls: ["resume g/x", "resume g/y", "resume z"] });
	expect(c.rows().filter((row) => row.event === "final-fail").map(({ key, note }) => `${key} ${note.split(" ")[0]}`), lost).toEqual(["g/x contract=002"]); // 第一个没过就停
	expect(linked(c), lost).toBe("002");
});
