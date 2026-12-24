// bgjob 记下了什么：命令原文与截断、关联（links）并进账本、派发者是谁（meta.json 的 dispatcher）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, type Env, REPO, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-record");
// 跑测试的人自己就在某个 agent 里：它们的标记不能算进被测的派发者
for (const key of Object.keys(box.env)) if (/^(SAND_|CURSOR_|OMPCODE$|CLAUDE|CODEX_)/.test(key)) delete box.env[key];
Object.assign(box.env, { AGENT_DISPATCHERS: `${REPO}/config/agent-dispatchers.tsv` });
const owned = { PI_SESSION_ID: "owner-A" };
const jobs = new Jobs(box, { env: owned });
beforeAll(() => box.build(BGJOB), BUILD_MS);

/** meta.json 与账本里关于命令的字段，两处应当一样。 */
const commandOf = (job: string) => [jobs.meta(job), jobs.row(job)].map(({ cmd, cmd_len, cmd_truncated, cmd_sha256 }) => ({ cmd, cmd_len, cmd_truncated, cmd_sha256 }));

test("T20 命令原文：长的照样完整，超过 32768 字才截断并留下长度与哈希", async () => {
	const long = `echo ${"a".repeat(650)}`, edge = `echo ${"c".repeat(32763)}`, huge = `echo ${"长".repeat(33000)}`;
	await Promise.all([jobs.finish("t20a", long), jobs.finish("t20e", edge), jobs.finish("t20b", huge)]);
	const whole = (cmd: string) => ({ cmd, cmd_len: cmd.length, cmd_truncated: undefined, cmd_sha256: undefined });
	expect(commandOf("t20a"), "T20 >500 字符命令在 meta.json 与账本完整，cmd_len 正确，无截断标记").toEqual([whole(long), whole(long)]);
	expect(jobs.row("t20a"), "没有关联就没有 links 字段").not.toHaveProperty("links");
	expect(commandOf("t20e"), "正好 32768 字不截").toEqual([whole(edge), whole(edge)]);
	const cut = { cmd: huge.slice(0, 32768), cmd_len: huge.length, cmd_truncated: true, cmd_sha256: createHash("sha256").update(huge).digest("hex") };
	expect(commandOf("t20b"), "T20 >32768 字符截断前 32768 + cmd_len + cmd_truncated + cmd_sha256").toEqual([cut, cut]);
});

test("T21 关联：命令子树写进 BGJOB_LINKS_FILE 的有效行并进账本，坏行跳过", async () => {
	const sub = box.path("t21b.sub"), inherited = box.path("inherited-links.jsonl");
	const deep = box.write("t21b.sh", `#!/usr/bin/env bash
bash -c 'echo "$BGJOB_LINKS_FILE" >${sub}; echo "{\\"kind\\":\\"sub\\",\\"t\\":300}" >>"$BGJOB_LINKS_FILE"'
`, 0o755);
	const lines = box.write("t21a.links", ['{"kind":"k1","t":100,"v":1}', "{bad json", "123", "", '{"kind":"k2","t":200,"v":2}', ""].join("\n"));
	await Promise.all([
		jobs.finish("t21a", `cat ${lines} >"$BGJOB_LINKS_FILE"`),
		jobs.with({ env: { BGJOB_LINKS_FILE: inherited } }).finish("--check", 'echo "check=${BGJOB_LINKS_FILE:-none}"', "t21b", deep),
		jobs.finish("t21c", `echo '{broken' >"$BGJOB_LINKS_FILE"`),
	]);
	expect(jobs.row("t21a").links, "T21 写两行有效 links + 坏行/标量/空行 → 账本 links 恰有 2 项").toEqual([{ kind: "k1", t: 100, v: 1 }, { kind: "k2", t: 200, v: 2 }]);
	expect({ sub: box.read(sub), check: jobs.read("t21b", "check.log"), inherited: box.exists(inherited), links: jobs.row("t21b").links }, "T21 继承来的 BGJOB_LINKS_FILE 被 unset；子孙 subshell 拿到本任务文件；验收拿不到")
		.toEqual({ sub: `${jobs.path("t21b", "links.jsonl")}\n`, check: "check=none", inherited: false, links: [{ kind: "sub", t: 300 }] });
	expect(jobs.read("t21c", "links.jsonl")).toBe("{broken");
	expect(jobs.row("t21c"), "T21 只有坏行时账本不写 links 字段").not.toHaveProperty("links");
});

test("T21 被停、丢了的任务，关联也并进账本", async () => {
	await jobs.dispatch("t21stop", `echo '{"kind":"s","t":400}' >"$BGJOB_LINKS_FILE"; sleep 600`);
	await until("关联写下", () => jobs.read("t21stop", "links.jsonl"));
	expect(await jobs.run("stop", "t21stop")).toMatchObject({ rc: 0 });
	expect(jobs.row("t21stop"), "T21 被 stop 时 links 仍并入账本").toMatchObject({ links: [{ kind: "s", t: 400 }], ended_by: "owner-stop" });

	box.write("jobs/t21lost/meta.json", JSON.stringify({ name: "t21lost", dir: jobs.path("t21lost"), cmd: "true", cmd_len: 4 }));
	box.write("jobs/t21lost/links.jsonl", '{"kind":"lostk","t":500}\n{bad\n');
	expect(await jobs.run("gc")).toMatchObject({ rc: 0 });
	expect(jobs.row("t21lost"), "T21 gc 补记 lost 时同样并入 links（坏行跳过）").toMatchObject({ state: "lost", links: [{ kind: "lostk", t: 500 }] });
});

test("提交溯源：成功的提交记进 commits.jsonl；没成的不算，哪怕同一时刻别处有同名提交", async () => {
	const git = "git -c user.name=t -c user.email=t@t", repo = box.path("commits-repo");
	// 提交前的钩子不经溯源在别的分支上造一个同名提交，然后让本次提交失败：时间和标题都对得上，只有退出码说明它没成
	const hook = box.write("commits-hooks/pre-commit", `#!/usr/bin/env bash
[ -e "$FAIL_COMMIT" ] || exit 0
unset GIT_TRACE2_EVENT
git update-ref refs/heads/someone-else "$(${git} commit-tree -p HEAD -m second 'HEAD^{tree}')"
exit 1
`, 0o755).replace(/\/pre-commit$/, "");
	const flag = box.path("fail-commit"), commit = (title: string) => `${git} -c core.hooksPath=${hook} commit -q --allow-empty -m ${title}`;
	await jobs.with({ env: { FAIL_COMMIT: flag } }).finish("commits", `git init -q ${repo} && cd ${repo} && ${commit("first")} && touch ${flag}; ${commit("second")}; echo "rc=$?"; git log --all --format=%s | sort`);
	expect(jobs.read("commits", "log"), "前提：第二次提交失败了，同名提交在别的分支上").toBe("rc=1\nfirst\nsecond");
	expect(jobs.read("commits", "commits.jsonl")?.split("\n").map((line) => (JSON.parse(line) as Row).subject)).toEqual(["first"]);
});

test("用了系统 /tmp 就提醒；名字只是以 /tmp 开头、或 ~/tmp 的不提醒", async () => {
	const said = async (name: string, cmd: string) => (await jobs.finish(name, cmd)).includes("用了系统 /tmp");
	expect(await Promise.all([said("tmp1", "true /tmp/x"), said("tmp2", "true >/tmp/../dev/null"), said("tmp3", "true /private/tmp"), said("tmp4", "true /tmpfoo/x"), said("tmp5", "true ~/tmp/x")]))
		.toEqual([true, true, true, false, false]);
});

interface Agent { kind: string; match: string; depth: number; evidence: string; consistent: boolean; session_id: string; session_file: string; version: string }
interface Dispatcher { owner: string; agent: Agent; host: Row; ancestry: string[]; ancestry_source: string }
type Row = Record<string, unknown>;
const NOBODY: Agent = { kind: "unknown", match: "", depth: -1, evidence: "none", consistent: true, session_id: "", session_file: "", version: "" };
/** host 是 agent 的旧名字，内容一一对应。 */
const hostOf = (a: Agent): Row => ({ kind: a.kind, matched: a.match, evidence: a.evidence, consistent: a.consistent, conversation: a.session_id, app_version: a.version });
/** 祖先进程依次是 ancestry 时派一个任务，返回 meta.json 里的派发者；密钥一律带着，查它没落盘。 */
async function dispatchedBy(name: string, ancestry: string[] | undefined, env: Env = {}): Promise<Dispatcher> {
	const secret = `s3cr3t-${randomUUID()}`;
	const as = new Jobs(box, { env: { ...env, FAKE_SECRET_TOKEN: secret, ...(ancestry ? { BGJOB_TEST_ANCESTRY: ancestry.join("\n") } : {}) } });
	await as.finish(name, 'printf %s "$FAKE_SECRET_TOKEN"');
	expect(as.read(name, "log"), "密钥确实在派发者的环境里，命令读得到").toBe(secret);
	expect(as.read(name, "meta.json"), `${name} 密钥不进 meta.json`).not.toContain(secret);
	expect(JSON.stringify(as.row(name)), `${name} 密钥不进账本`).not.toContain(secret);
	const dispatcher = as.meta(name).dispatcher as Dispatcher;
	expect(dispatcher.host, `${name} host 与 agent 一一对应`).toEqual(hostOf(dispatcher.agent));
	return dispatcher;
}

const WARP = "/Applications/Warp.app/Contents/MacOS/stable", INIT = "/sbin/launchd";
const GROK = ["/opt/homebrew/bin/bash", "/Applications/Grok Bot.app/Contents/Frameworks/Grok Bot Helper.app/Contents/MacOS/Grok Bot Helper", "/Applications/Grok Bot.app/Contents/MacOS/Grok Bot"];
const OMP = ["omp", "/opt/homebrew/bin/bash", "tern", INIT];

test("T22 派发宿主：按进程祖先链和登记表判，光有环境变量不算", async () => {
	const none = box.write("none.tsv", "# empty registry for unknown ps test\n"), custom = box.write("custom.tsv", "# comment\n\nfake-host\t/opt/homebrew/bin/bash\t\n");
	const noPs = box.write("no-ps/ps", "#!/usr/bin/env bash\nexit 1\n", 0o755).replace(/\/ps$/, "");
	const [plain, forged, grok, bare, registered, blind] = await Promise.all([
		dispatchedBy("t22a", undefined, { ...owned, AGENT_DISPATCHERS: none }),
		dispatchedBy("t22b", ["bash", INIT], { ...owned, SAND_LOCAL_EXEC_GENERATION: "7", CURSOR_CONVERSATION_ID: "conv-fake" }),
		dispatchedBy("t22c", GROK, { ...owned, SAND_LOCAL_EXEC_GENERATION: "7", CURSOR_CONVERSATION_ID: "conv-real-123", SAND_CLIENT_APP_VERSION: "1.2.3" }),
		dispatchedBy("t22d", GROK, owned),
		dispatchedBy("t22e", GROK, { ...owned, AGENT_DISPATCHERS: custom }),
		dispatchedBy("t22f", undefined, { ...owned, PATH: `${noPs}:${box.env.PATH}` }),
	]);
	const bun = expect.stringMatching(/(^|\/)bun$/);
	expect(plain, "T22 普通派发：owner-A、kind=unknown、evidence=none、ancestry_source=ps、ancestry 非空且无密钥")
		.toMatchObject({ owner: "owner-A", agent: NOBODY, ancestry_source: "ps", ancestry: expect.arrayContaining([bun]) });
	expect(forged, "T22 仅伪造环境变量：kind=unknown、evidence=env-only、consistent=false、conversation 为空").toMatchObject({ agent: { ...NOBODY, evidence: "env-only", consistent: false } });
	const found: Agent = { kind: "grok-bot", match: "path:/Applications/Grok Bot.app/", depth: 1, evidence: "ancestry+env", consistent: true, session_id: "conv-real-123", session_file: "", version: "1.2.3" };
	expect(grok, "T22 Grok Bot 祖先链+环境齐全：kind=grok-bot、evidence=ancestry+env、consistent=true、conversation/app_version/test-override").toMatchObject({ agent: found, ancestry_source: "test-override", ancestry: GROK });
	expect(bare, "T22 Grok Bot 祖先链但缺环境标记：kind=grok-bot、evidence=ancestry、consistent=false").toMatchObject({ agent: { ...found, evidence: "ancestry", consistent: false, session_id: "", version: "" } });
	expect(registered, "T22 AGENT_DISPATCHERS 自定义登记表匹配 fake-host").toMatchObject({ agent: { ...NOBODY, kind: "fake-host", match: "/opt/homebrew/bin/bash", depth: 0, evidence: "ancestry" } });
	expect(blind, "T22 ps 不可用时降级（kind=unknown、evidence=none、ancestry=[]）且任务照常完成").toMatchObject({ agent: NOBODY, ancestry: [], ancestry_source: "ps" });
	expect(jobs.read("t22f", "rc"), "T22 ps 不可用时任务照常完成").toBe("0");
});

test("T23 五种来源各自认得出，会话 id、会话文件、版本取自对应的变量", async () => {
	const CODEX = "/Users/me/.codex/packages/app-server-daemon/releases/0.162.1-aarch64-apple-darwin/bin/codex";
	const full: Omit<Agent, "kind" | "match" | "depth"> = { evidence: "ancestry+env", consistent: true, session_id: "", session_file: "", version: "" };
	const cases: [name: string, ancestry: string[], env: Env, agent: Agent][] = [
		["t23_grok", [...GROK, INIT], { SAND_LOCAL_EXEC_GENERATION: "7", CURSOR_CONVERSATION_ID: "bot-111", SAND_CLIENT_APP_VERSION: "1.2.3" }, { ...full, kind: "grok-bot", match: "path:/Applications/Grok Bot.app/", depth: 1, session_id: "bot-111", version: "1.2.3" }],
		["t23_pi", ["bash", "pi", "bash", WARP, WARP, INIT], { PI_CODING_AGENT: "true", PI_SESSION_ID: "pi-222", PI_SESSION_FILE: "/tmp/pi.jsonl" }, { ...full, kind: "pi", match: "comm:pi", depth: 1, session_id: "pi-222", session_file: "/tmp/pi.jsonl" }],
		["t23_omp", OMP, { OMPCODE: "1", PI_SESSION_ID: "omp-333", PI_SESSION_FILE: "/tmp/omp.jsonl" }, { ...full, kind: "omp", match: "comm:omp", depth: 0, session_id: "omp-333", session_file: "/tmp/omp.jsonl" }],
		["t23_claude", ["/opt/homebrew/bin/bash", "claude", "bash", WARP, WARP, INIT], { CLAUDE_CODE_SESSION_ID: "cc-444" }, { ...full, kind: "claude-code", match: "comm:claude", depth: 1, session_id: "cc-444" }],
		["t23_codex", [CODEX, INIT], { CODEX_THREAD_ID: "th-555", CODEX_VERSION: "0.162.1" }, { ...full, kind: "codex", match: "path:/.codex/packages/app-server-daemon/", depth: 0, session_id: "th-555", version: "0.162.1" }],
	];
	const got = await Promise.all(cases.map(async ([name, ancestry, env]) => { const { agent, owner } = await dispatchedBy(name, ancestry, env); return { name, agent, owner }; }));
	expect(got, "T23 五种来源 agent 判定、变量提取、host 映射与密钥不落盘").toEqual(cases.map(([name, , env, agent]) => ({ name, agent, owner: env.PI_SESSION_ID ?? "" })));
});

test("T23 最近的祖先优先，comm 要全等；反例与旧登记表", async () => {
	const v1 = box.write("v1.tsv", "grok-bot\t/Applications/Grok Bot.app/\tSAND_LOCAL_EXEC_GENERATION,CURSOR_CONVERSATION_ID\n");
	const agent = async (...args: Parameters<typeof dispatchedBy>) => (await dispatchedBy(...args)).agent;
	const [near, comm, envClaude, envCodex, nothing, noEnv, old] = await Promise.all([
		agent("t23_near", ["bash", "claude", "bash", "pi", INIT], { CLAUDE_CODE_SESSION_ID: "cc-9", PI_CODING_AGENT: "true", PI_SESSION_ID: "pi-9" }),
		agent("t23_comm", ["/usr/local/bin/omp2", "/opt/x/compose", INIT], { OMPCODE: "1" }),
		agent("t23_env_cc", ["bash", INIT], { CLAUDE_CODE_SESSION_ID: "cc-x" }), agent("t23_env_codex", ["bash", INIT], { CODEX_THREAD_ID: "th-x" }),
		agent("t23_none", ["bash", INIT]), agent("t23_omp_noenv", OMP, { PI_SESSION_ID: "omp-6" }),
		agent("t23_v1", [...GROK, INIT], { AGENT_DISPATCHERS: v1, SAND_LOCAL_EXEC_GENERATION: "7", CURSOR_CONVERSATION_ID: "bot-v1" }),
	]);
	const envOnly: Agent = { ...NOBODY, evidence: "env-only", consistent: false };
	expect([near, comm], "T23 最近者优先（claude-code depth=1 > pi）与 comm 全等（omp2/compose 不命中）")
		.toEqual([{ ...NOBODY, kind: "claude-code", match: "comm:claude", depth: 1, evidence: "ancestry+env", session_id: "cc-9" }, envOnly]);
	expect([envClaude, envCodex, nothing, noEnv, old], "T23 反例（env-only / none / 缺 env 不一致）与 v1 三列兼容").toEqual([
		envOnly, envOnly, NOBODY,
		{ ...NOBODY, kind: "omp", match: "comm:omp", depth: 0, evidence: "ancestry", consistent: false, session_id: "omp-6" },
		{ ...NOBODY, kind: "grok-bot", match: "/Applications/Grok Bot.app/", depth: 1, evidence: "ancestry+env" },
	]);
});
