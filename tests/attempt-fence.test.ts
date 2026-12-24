// 执行编号（attempt）：同一个 run_dir 跑过几次，bgjob 只认本次那条结论。编号由 bgjob 执行体生成，经 BGJOB_ATTEMPT 给 pi-worker，
// pi-worker 写进 chain.tsv 与关联声明；提交点用 `pi-worker verdict --attempt` 核对。证据写不进时不能说通过。
// 两条腿：entry 是入口薄壳 bin/pi-worker 走默认实现，rs 直接用 Rust 壳。不调模型：假 worker 一次都不该被调到。
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { Chain } from "./lib/chain.ts";
import { Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, type Done, type Env, PI_WORKER, REPO, sandbox, word } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("attempt-fence"), RS = `${REPO}/bin/pi-worker-rs`;
delete box.env.PI_WORKER_IMPL; // entry 这条腿不显式选实现
Object.assign(box.env, { PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
beforeAll(() => box.build(PI_WORKER, RS, BGJOB), BUILD_MS);

const LEGS: [leg: string, program: string, env: Env][] = [["entry", PI_WORKER, {}], ["rs", RS, { PI_WORKER_IMPL: "rs" }]];
describe.each(LEGS)("%s", (leg, program, env) => {
	/** `pi-worker verdict` 的退出码：0 有这样的 final-pass，1 没有，2 用法错。 */
	const verdict = async (run: string, ...args: string[]) => (await box.run([program, "verdict", ...args, run], { env })).rc;
	/** 直接写一份 chain.tsv，返回它的 run_dir。 */
	const recorded = (name: string, ...rows: string[]): string => { box.write(`${leg}-${name}/chain.tsv`, rows.map((row) => `${row}\n`).join("")); return box.path(`${leg}-${name}`); };
	const FUTURE = "9999999999";

	test(`${leg} same_second_old_pass：同一秒里两次的结论不混`, async () => {
		const at = "2026-12-19 10:02:22\t01", run = recorded("second", `${at}\tfinal-pass\tcontract=001 attempt=OLD`, `${at}\tfinal-fail\tcontract=002 attempt=NEW`);
		const label = "same_second_old_pass：同一秒里旧编号 pass、新编号 fail，verdict --attempt 只认自己的编号；编号全等、非法字符 exit 2";
		expect({
			new: await verdict(run, "--attempt", "NEW"), old: await verdict(run, "--attempt", "OLD", "--since", "1"), oldButLate: await verdict(run, "--since", FUTURE, "--attempt", "OLD"),
			prefix: await verdict(run, "--attempt", "OL"), longer: await verdict(run, "--attempt", "OLD2"), illegal: await verdict(run, "--attempt", "OLD!"), empty: await verdict(run, "--attempt", ""),
		}, label).toEqual({ new: 1, old: 0, oldButLate: 1, prefix: 1, longer: 1, illegal: 2, empty: 2 });
	});

	test(`${leg} legacy_since：没有编号的旧记录`, async () => {
		const run = recorded("legacy", "2026-12-19 10:02:22\t01\tfinal-pass\tcontract=001"), label = "legacy_since：没有编号的旧记录只能按 --since 认，--attempt 不认";
		expect({ since: await verdict(run, "--since", "1"), late: await verdict(run, "--since", FUTURE), attempt: await verdict(run, "--attempt", "OLD") }, label).toEqual({ since: 0, late: 1, attempt: 1 });
	});

	/** 跑一次带验收的 pi-worker。chain.tsv 可能是坏的，所以不用 Chain.go。 */
	async function run(c: Chain, what: string[], runDir: string, extra: Env = {}): Promise<Done & { err: string; verdict: string | undefined; calls: number }> {
		const round = c.round(), r = await box.run([program, "--dir", c.work, ...what, runDir, ...(what[0] === "--check" ? [c.spec] : [])], { env: { ...env, ...round.env, BGJOB_VERDICT_FILE: round.verdictFile, ...extra } });
		return { ...r, err: r.out.slice(r.stdout.length), verdict: round.verdict(), calls: round.calls().length };
	}
	/** chain.tsv 是个目录：什么都写不进去。 */
	const broken = (c: Chain): string => { mkdirSync(c.path("broken/chain.tsv"), { recursive: true }); return c.path("broken"); };
	const unwritten = { rc: 77, err: expect.stringContaining("结论证据写入失败"), verdict: expect.stringMatching(/^unknown /), calls: 0 };

	test(`${leg} write_fail_not_pass：终检的证据写不进`, async () => {
		const c = new Chain(box, `${leg}-write`), label = "write_fail_not_pass：final-pass 写不进 chain.tsv → 77、结论 unknown、stdout 不说通过；只重验仍 0";
		const good = await run(c, ["--check", "true"], c.run);
		expect(good, "写得进时同一条命令是通过的，也会说出来").toMatchObject({ rc: 0, stdout: expect.stringContaining(" final-pass"), verdict: "pass", calls: 0 });
		const bad = await run(c, ["--check", "true"], broken(c));
		expect(bad, label).toMatchObject(unwritten);
		expect(bad.stdout, label).not.toContain("final-pass");
		expect(bad.stdout, label).not.toContain("终检全部通过");
		expect(await run(c, ["--check", "true"], c.path("broken"), { PI_WORKER_VERIFY_ONLY: "1" }), label).toMatchObject({ rc: 0, err: expect.stringContaining("chain.tsv 写入失败"), verdict: undefined, calls: 0 });
	});

	test(`${leg} discover_pass：发现段的证据写不进、被后段毁掉`, async () => {
		const c = new Chain(box, `${leg}-discover`), label = "discover_pass：发现段的证据写不进 → 77 unknown；后段毁掉证据 → 终检 71，pass 与 final-fail 都带编号";
		c.seg("a", "true");
		c.write("segs/a.discover", "");
		expect(await run(c, ["--segs", c.segs], broken(c)), label).toMatchObject(unwritten);
		c.seg("b", `cp ${c.run}/chain.tsv ${c.path("saved")} && : >${c.run}/chain.tsv`);
		expect(await run(c, ["--segs", c.segs], c.run, { BGJOB_ATTEMPT: "ID.1-x" }), label).toMatchObject({ rc: 71, verdict: expect.stringMatching(/^fail /), calls: 0 });
		expect(c.read("saved"), label).toMatch(/^[^\t]+\ta\tpass\tcontract=001 attempt=ID\.1-x [^\t]*\n$/);
		expect(c.rows().filter((row) => row.event === "final-fail"), label).toEqual([{ key: "a", event: "final-fail", note: expect.stringMatching(/^contract=001 attempt=ID\.1-x /) }]);
	});

	test(`${leg} bgjob_attempt_mismatch：bgjob 提交点按编号核对`, async () => {
		const label = "bgjob_attempt_mismatch：关联里编号不符 → fail；重跑换新编号并核对得上；无编号记录不能遮住编号不符的";
		const jobs = new Jobs(box, { env: { ...env, BGJOB_ATTEMPT: "stale" } }), c = new Chain(box, `${leg}-bgjob`); // 派发方自己的编号不该漏进任务
		const name = (what: string) => `${leg}-${what}`, link = (attempt = "") => `echo '{"kind":"pi-worker","mode":"segs","run_dir":"'"$d"'"${attempt && `,"attempt":"'"${attempt}"'"`}}' >>"$BGJOB_LINKS_FILE"`;
		// 命令自报 pass，run_dir 里也真有一条 final-pass。时间写成未来：错误地退回 --since 就一定会误过
		const selfPass = (...links: string[]) => ["set -eu", "d=${BGJOB_LINKS_FILE%/*}", 'echo "$BGJOB_ATTEMPT" >"$d/saw"', `printf '2099-01-01 00:00:00\\t01\\tfinal-pass\\tcontract=001 attempt=OTHER\\n' >"$d/chain.tsv"`, ...links, 'echo pass >"$BGJOB_VERDICT_FILE"'].join("\n");

		await jobs.finish("--self-verdict", name("other"), selfPass(link("$BGJOB_ATTEMPT")));
		expect({ rc: jobs.read(name("other"), "rc"), saw: jobs.read(name("other"), "saw") }, "任务看到的编号就是执行体生成的那个").toEqual({ rc: "0", saw: expect.stringMatching(/^[0-9a-f]{32}$/) });
		expect(jobs.read(name("other"), "attempt"), label).toBe(jobs.read(name("other"), "saw"));
		expect(jobs.read(name("other"), "verdict"), label).toMatch(/^fail 自报 pass，但 .*没有匹配本次执行的 final-pass/);
		await jobs.finish("--self-verdict", name("since"), selfPass(link()));
		expect(jobs.read(name("since"), "verdict"), "前提：只有无编号的关联时，按 --since 是过的").toBe("pass");
		await jobs.finish("--self-verdict", name("mixed"), selfPass(link(), link("OTHER")));
		expect(jobs.read(name("mixed"), "verdict"), label).toMatch(/^fail .*attempt 不符/);

		// 第一次跑到一半宿主崩溃，--attach 重跑：真 pi-worker 用新编号写结论
		const again = name("again"), cmd = `[ "\${BGJOB_RERUN:-}" = 1 ] || exec tail -f ${box.write(`${again}.wait`, "")}\nexec ${word(program)} --dir ${c.work} --check true ${c.run} ${c.spec}`;
		await jobs.dispatch("--self-verdict", again, cmd);
		await jobs.running(again);
		const first = jobs.read(again, "attempt");
		await jobs.crash(again);
		await jobs.finish("--self-verdict", "--attach", again, cmd);
		const id = jobs.read(again, "attempt") ?? "";
		expect([first, id], label).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)]);
		expect(id, label).not.toBe(first ?? "");
		expect(jobs.read(again, "verdict"), label).toBe("pass");
		expect(jobs.row(again).links, label).toEqual([expect.objectContaining({ run_dir: c.run, attempt: id })]);
		expect([await verdict(c.run, "--attempt", id), await verdict(c.run, "--attempt", first ?? "")], label).toEqual([0, 1]);
	});
});
