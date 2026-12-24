// bgjob 与 pi-worker 的下游读者测试共用的任务：真 bgjob、真 pi-worker 写出来的任务目录、run_dir 与账本（只有会话是假的），每种结局一个。读者各挑自己要读的。
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { Chain } from "./chain.ts";
import { installFakePi } from "./fake-pi.ts";
import { Jobs } from "./jobs.ts";
import { BGJOB, PI_WORKER, REPO, type Sandbox, until, word } from "./sandbox.ts";

interface Scene {
	box: Sandbox;
	/** 以 owner-A 的身份派发。 */
	jobs: Jobs;
	/** 本任务自己的工作目录，已建好。 */
	dir: string;
	/** b-lost 已经对过账。别的任务要等它，否则崩溃会被同一次 gc 标成 lost。 */
	reconciled: Promise<unknown>;
}

const GIT = ["-c", "user.name=bj", "-c", "user.email=bj@local", "-c", "core.hooksPath=/dev/null"];
const LONG = "sleep 600";
/** 改成旧版（2026-12 以前）的指纹写法：fp.sh 里没有 watch-nogit-v2，watch.fp 按旧算法重算。 */
async function legacyWatch({ box, jobs, dir }: Scene, job: string): Promise<void> {
	box.write(`${dir}/kept`, "x\n"); // 空目录的新旧指纹一样，读者用错算法也看不出来
	await jobs.finish("--check", "true", "--watch", dir, job, "true");
	const r = await box.run([`${REPO}/bin/bgjob-rs`, "__fp", "--watch-v1", dir]);
	if (r.rc !== 0) throw new Error(`算不出旧指纹：${r.out}`);
	box.write(jobs.path(job, "fp.sh"), "# legacy directory hash\n");
	box.write(jobs.path(job, "watch.fp"), `${r.stdout.trim()}\t${dir}\n`);
}

/** 在 cwd 下用 pi-worker dispatch 派进 bgjob，等它结束。args 从验收参数写起。 */
async function relay({ box, jobs }: Scene, name: string, cwd: string, env: Record<string, string>, ...args: string[]): Promise<void> {
	const r = await box.run([PI_WORKER, "dispatch", name, "--model", "x/y", ...args], { cwd, env: { ...env, AGENT_JOBS_DIR: jobs.root, PI_SESSION_ID: "owner-A" } });
	if (r.rc !== 0) throw new Error(`pi-worker dispatch ${name} 退出 ${r.rc}：${r.out}`);
	await jobs.done(name);
}
/** rd-* 的公共部分：工作目录是 git 仓库，会话是 tests/lib/chain.ts 的假 worker，做 act。run_dir 与段目录按相对路径给。 */
async function chained(s: Scene, name: Relayed, act: string, flags: string[], build: (c: Chain) => void = () => {}): Promise<void> {
	const c = new Chain(s.box, `work/${name}`);
	c.repo({ README: "keep\n" });
	build(c);
	await relay(s, name, c.work, c.round(act).env, ...flags, "../run", c.spec);
}

/** 名字 → 怎么造。注释是造好之后的样子：`bgjob status`，结论。 */
const SCENES = {
	/** done，pass（带 --watch，之后没动过） */
	"b-pass": ({ jobs, dir }: Scene) => jobs.with({ cwd: dir }).finish("--check", "grep -q hello out.txt", "--watch", dir, "b-pass", "echo hello >out.txt"),
	/** done，pass·stale */
	"b-stale": async ({ box, jobs, dir }: Scene) => { await jobs.finish("--check", "true", "--watch", dir, "b-stale", "true"); box.write(`${dir}/f`, "changed\n"); },
	/** 旧指纹写法，done，pass·stale */
	"b-old-stale": async (s: Scene) => { await legacyWatch(s, "b-old-stale"); s.box.write(`${s.dir}/f`, "changed\n"); },
	/** 旧指纹写法，done，pass */
	"b-old-clean": (s: Scene) => legacyWatch(s, "b-old-clean"),
	/** done，fail exit=1 */
	"b-fail": ({ jobs }: Scene) => jobs.finish("--check", "echo 缺东西; exit 1", "b-fail", "echo working"),
	/** done，unknown check-exit=77 */
	"b-unk": ({ jobs }: Scene) => jobs.finish("--check", "echo 判不了; exit 77", "b-unk", "true"),
	/** done，rc=3，没有结论 */
	"b-rc3": ({ jobs }: Scene) => jobs.finish("b-rc3", "echo boom; exit 3"),
	/** done，rc=78，命令自报停在放行点 */
	"b-wait": ({ jobs }: Scene) => jobs.finish("--self-verdict", "b-wait", 'echo "waiting 03-g：等人放行（touch 03-g.ok 后原样重发）" >"$BGJOB_VERDICT_FILE"; exit 78'),
	/** done，rc=71，命令自报 fail */
	"b-svfail": ({ jobs }: Scene) => jobs.finish("--self-verdict", "b-svfail", 'echo "fail 02-b：验收未过" >"$BGJOB_VERDICT_FILE"; exit 71'),
	/** done，命令自报 pass（不是 pi-worker 写的），links 一行有效、一行坏的 */
	"b-svpass": ({ jobs }: Scene) => jobs.finish("--self-verdict", "b-svpass", `echo pass >"$BGJOB_VERDICT_FILE"; printf '%s\\n' '{"kind":"note","t":1,"what":"x"}' "这一行不是 JSON" >>"$BGJOB_LINKS_FILE"`),
	/** done，pass·recheck-fail */
	"b-rk": async ({ box, jobs, dir }: Scene) => {
		const flag = box.write(`${dir}/flag`, "");
		await jobs.finish("--check", `test -f ${flag}`, "b-rk", "true");
		rmSync(flag);
		await jobs.run("recheck", "b-rk"); // 该是 exit 1；结果由读者判
	},
	/** done，没有结论；命令提交了一次 */
	"b-git": ({ box, jobs, dir }: Scene) => {
		const git = (...args: string[]) => execFileSync("git", [...GIT, ...args], { cwd: dir, env: box.env });
		git("init", "-q");
		git("commit", "-qm", "init", "--allow-empty");
		return jobs.with({ cwd: dir }).finish("b-git", `echo a >a.txt && git add a.txt && git ${GIT.join(" ")} commit -qm "b-git 的提交"`);
	},
	/** 跑完后整个目录被删，只剩账本一行 */
	"b-gone": async ({ jobs }: Scene) => { await jobs.finish("b-gone", "echo gone"); rmSync(jobs.path("b-gone"), { recursive: true }); },
	/** done，别的会话（owner-B）派的 */
	"b-other": ({ jobs }: Scene) => jobs.with({ env: { PI_SESSION_ID: "owner-B" } }).finish("b-other", "true"),
	/** running，--stall 1 */
	"b-running": async ({ jobs }: Scene) => { await jobs.dispatch("--stall", "1", "b-running", "sleep 1800"); await jobs.running("b-running"); },
	/** stopped，skipped stopped：发起会话停的 */
	"b-stopped": async ({ jobs }: Scene) => { await jobs.dispatch("--check", "true", "b-stopped", LONG); await jobs.running("b-stopped"); await jobs.dispatch("stop", "b-stopped"); },
	/** killed，skipped killed sig=HUP：别的会话停的 */
	"b-killed": async ({ jobs }: Scene) => { await jobs.dispatch("--check", "true", "b-killed", LONG); await jobs.running("b-killed"); await jobs.with({ env: { PI_SESSION_ID: "owner-B" } }).dispatch("stop", "b-killed"); },
	/** lost?：宿主崩溃，还没对账 */
	"b-lostq": async ({ jobs, reconciled }: Scene) => { await jobs.dispatch("b-lostq", LONG); await reconciled; await jobs.crash("b-lostq"); },
	/** done：第一次跑到一半崩溃，--attach 重跑；log.prev 是第一次的输出 */
	"b-rerun": async ({ box, jobs, dir, reconciled }: Scene) => {
		const cmd = `echo "rerun=\${BGJOB_RERUN:-无}"; [ -e ${dir}/go ] || ${LONG}`;
		await jobs.dispatch("b-rerun", cmd);
		await until("b-rerun 第一次有了输出", () => jobs.read("b-rerun", "log"));
		await reconciled;
		await jobs.crash("b-rerun");
		box.write(`${dir}/go`, ""); // 第二次不停，拿没拿到 BGJOB_RERUN 都很快结束
		await jobs.finish("--attach", "b-rerun", cmd);
	},
	/** done，pass（pi-worker 写的），links 指向 dir/run；之后重验过一次。假会话是 dir/worker，在 run_dir 旁边记下看到的 BGJOB_ 变量（session-env）和每次被调（calls 一行） */
	"p-pass": async (s: Scene) => {
		const { box, jobs, dir } = s;
		const worker = box.write(`${dir}/worker`, `#!/usr/bin/env bash
[ "\${1:-}" = resume ] && shift
while :; do case \${1:-} in --*) shift 2;; *) break;; esac; done
mkdir -p "$1/session"; : >"$1/session/s.jsonl"
echo x >>"$1/../calls"; env | grep ^BGJOB_ >>"$1/../session-env"; touch made.txt
`, 0o755);
		mkdirSync(`${dir}/work`);
		await relay(s, "p-pass", `${dir}/work`, { PI_WORKER_SESSION_CMD: worker }, "--check", "test -f made.txt", `${dir}/run`, box.write(`${dir}/spec.md`, "契约\n"));
		await jobs.run("recheck", "p-pass"); // 该是 ok；结果由读者判
	},
	/** done：pi-worker 一次会话跑到一半崩溃，--attach 重跑。假 pi 的调用记在 dir/pi */
	"p-rerun": async ({ box, jobs, dir, reconciled }: Scene) => {
		mkdirSync(`${dir}/work`);
		const cmd = `${word(PI_WORKER)} --model x/y --dir ${dir}/work ${dir}/run ${box.write(`${dir}/prompt.md`, "看一下\n")}`;
		const as = (env: Record<string, string>) => jobs.with({ env: { FAKE_PI_LOG: `${dir}/pi`, ...env } });
		await as({ FAKE_HOLD: `${dir}/hold` }).dispatch("p-rerun", cmd);
		await until("p-rerun 的会话跑起来", () => box.exists(`${dir}/hold.up`));
		await reconciled;
		await jobs.crash("p-rerun");
		await as({}).finish("--attach", "p-rerun", cmd);
	},

	// rd-* 是 pi-worker 的各种停法，run_dir 是 dir/run
	/** done，pass；worker 提交了一次、报了一条验收漏洞（open-holes 一行）。之后重验过一次：ok */
	"rd-pass": async (s: Scene) => {
		await chained(s, "rd-pass", `touch made.txt; git add made.txt && git ${GIT.join(" ")} commit -qm "rd-pass 的提交"; hole "验收漏洞：rd-pass 报的一条"`, ["--check", "test -f made.txt"]);
		await s.jobs.run("recheck", "rd-pass"); // 结果由读者判，下同
	},
	/** done，rc=78，waiting 03-g：01-a 串行（worker 往 run_dir/gates/ 写了 zz.ok）、02-par/{x,y} 并行、03-g 没放行 */
	"rd-gate": (s: Scene) => chained(s, "rd-gate", 'finish; [ "$seg" != 01-a ] || { mkdir -p "$run/gates"; : >"$run/gates/zz.ok"; }', ["--segs", "../segs"], (c) => {
		for (const seg of ["01-a", "02-par/x", "02-par/y", "03-g"]) c.seg(seg);
		c.write("segs/03-g.gate", "看一眼再放行\n");
	}),
	/** done，rc=77，unknown 01-all：验收没过，worker 报了验收漏洞 */
	"rd-hole": (s: Scene) => chained(s, "rd-hole", 'hole "验收漏洞：要的 never.txt 契约里没提"', ["--check", "test -f never.txt"]),
	/** done，rc=71，fail 01-all：一次都没过，不重试 */
	"rd-fail": (s: Scene) => chained(s, "rd-fail", "true", ["--retries", "0", "--check", "echo 缺 never.txt; test -f never.txt"]),
	/** done，pass；验收要的标记之后没了，重验过一次：判不了（exit 77） */
	"rd-rk": async (s: Scene) => {
		const flag = s.box.write(`${s.dir}/flag`, "");
		await chained(s, "rd-rk", "touch made.txt", ["--check", `[ -f ${flag} ] || { echo 标记不在，判不了; exit 77; }; test -f made.txt`]);
		rmSync(flag);
		await s.jobs.run("recheck", "rd-rk");
	},
	/** done，rc=73，fail 01-all：worker 改了验收定义 */
	"rd-tamper": (s: Scene) => chained(s, "rd-tamper", 'finish; echo true >"$run/one-segs/01-all.check"', ["--check", "[ -f 01-all.done ]"]),
};
type Relayed = `rd-${string}`;
/** pi-worker 的读者共同要读的五个任务。 */
export const RELAYED = ["rd-pass", "rd-gate", "rd-hole", "rd-fail", "rd-rk"] as const;
export type Name = keyof typeof SCENES | "b-lost";

/** 编好程序，再同时造出点名的任务；放进 beforeAll，限时用 BUILD_MS。b-lost 是 lost：宿主崩溃后 gc 对过账。 */
export async function readerJobs(box: Sandbox, ...names: Name[]): Promise<Jobs> {
	Object.assign(box.env, { BGJOB_BIN: BGJOB, PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
	installFakePi(box, 'if [ -n "${FAKE_HOLD:-}" ]; then touch "$FAKE_HOLD.up"; while [ ! -e "$FAKE_HOLD" ]; do sleep 0.05; done; fi');
	await box.build(BGJOB, PI_WORKER);
	const jobs = new Jobs(box, { env: { PI_SESSION_ID: "owner-A" } });
	const lost = async () => { await jobs.dispatch("b-lost", LONG); await jobs.crash("b-lost"); await jobs.dispatch("gc"); };
	const reconciled = names.includes("b-lost") ? lost() : Promise.resolve();
	await Promise.all([reconciled, ...names.map((name) => {
		if (name === "b-lost") return reconciled;
		mkdirSync(workOf(box, name), { recursive: true });
		return SCENES[name]({ box, jobs, dir: workOf(box, name), reconciled });
	})]);
	return jobs;
}
/** 任务自己的工作目录。 */
export const workOf = (box: Sandbox, name: Name): string => box.path("work", name);
/** rd-* 任务的 run_dir。 */
export const runOf = (box: Sandbox, name: Name): string => box.path("work", name, "run");
