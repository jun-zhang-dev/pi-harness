// pi-worker 选模型：不写 --model 时继承主会话；主会话是 anthropic/claude-opus-5-5 时可以换成 openai-codex/gpt-6.3-astra（来源 astra-default，
// 要设 PI_WORKER_OPUS_DEFAULT=swap 才换）；显式 --model / --thinking 保留；--check 起的会话同样适用；续问沿用 meta.tsv 里记下的模型。
// Astra 没干活就失败（空流、非零、没用过工具）时回退一次到 Opus，之后粘住。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { installFakePi, meta, option, piCalls } from "./lib/fake-pi.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const ASTRA = "openai-codex/gpt-6.3-astra", OPUS = "anthropic/claude-opus-5-5", FABLE = "anthropic/claude-fable-5-2";
const box = sandbox("pi-worker-model");
installFakePi(box, `
# FAIL_ASTRA=empty / nonzero / tool：换到 Astra 时不干活就退（新起的不留会话文件），tool 是用过一次工具之后才退
if [ -n "\${FAIL_ASTRA:-}" ] && [[ " \${args[*]} " = *" --model ${ASTRA} "* ]]; then
  [[ " \${args[*]} " = *" --session "* ]] || rm "$file"
  case $FAIL_ASTRA in empty) exit 0;; nonzero) exit 9;; tool) echo '{"type": "tool_execution_start"}'; exit 0;; esac
fi
# FAKE_TOUCH=<文件>：干的活
[ -z "\${FAKE_TOUCH:-}" ] || touch "$FAKE_TOUCH"
`);
const prompt = box.write("c.md", "x\n");
box.write("wd/.keep", "");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

type Env = Record<string, string>;
/** 主会话用的模型与档位。 */
const main = (model: string, level?: string): Env => ({ PI_WORKER_OPUS_DEFAULT: "swap", PI_PROVIDER: model.split("/")[0] ?? "", PI_MODEL: model.split("/")[1] ?? "", ...(level ? { PI_REASONING_LEVEL: level } : {}) });
let logs = 0;
/** 起一次。models、thinking 是假 pi 依次收到的，source 是 meta.tsv 记下的模型、档位来源。 */
async function launch(name: string, args: string[], env: Env) {
	const log = box.path(`pi-${++logs}`), r = await box.run([PI_WORKER, ...args], { env: { FAKE_PI_LOG: log, ...env } });
	const calls = piCalls(log), recorded = box.exists(`${name}/meta.tsv`) ? meta(box.path(name)) : {};
	return { rc: r.rc, out: r.out, models: calls.map((c) => option(c, "--model")), thinking: calls.map((c) => option(c, "--thinking")), source: [recorded.model_src, recorded.thinking_src] };
}
const fresh = (name: string, env: Env, ...flags: string[]) => launch(name, [...flags, box.path(name), prompt], env);
const resume = (name: string, env: Env = {}) => launch(name, ["resume", box.path(name), "追问"], env);

test.each<[label: string, env: Env, flags: string[], want: { models: string[]; thinking?: string[]; source: (string | undefined)[] }]>([
	["M1 Fable 照常继承模型与档位", main(FABLE, "high"), [], { models: [FABLE], thinking: ["high"], source: ["inherited", "inherited"] }],
	["M2 显式 --model 不被换", main(OPUS, "medium"), ["--model", OPUS, "--thinking", "high"], { models: [OPUS], thinking: ["high"], source: ["explicit", "explicit"] }],
	["M3 只写 --thinking：换 Astra，档位保留", main(OPUS, "high"), ["--thinking", "low"], { models: [ASTRA], thinking: ["low"], source: ["astra-default", "explicit"] }],
	["M7 radius/claude-opus-5-5 照常继承", main("radius/claude-opus-5-5"), [], { models: ["radius/claude-opus-5-5"], source: ["inherited", expect.anything()] }],
	["M8 PI_WORKER_OPUS_DEFAULT=inherit 照常继承 Opus", { ...main(OPUS), PI_WORKER_OPUS_DEFAULT: "inherit" }, [], { models: [OPUS], source: ["inherited", expect.anything()] }],
])("%s", async (label, env, flags, want) => {
	expect(await fresh(label.split(" ")[0] ?? "", env, ...flags), label).toMatchObject({ rc: 0, ...want });
});

test("M4、M5 Opus 主会话换成 Astra 并打印来源；续问沿用记下的模型，不看现在的主会话", async () => {
	expect(await fresh("m4", main(OPUS, "high")), "M4 anthropic/claude-opus-5-5 → Astra（astra-default）")
		.toMatchObject({ rc: 0, models: [ASTRA], thinking: ["high"], source: ["astra-default", "inherited"], out: expect.stringContaining("astra-default") });
	expect(await resume("m4", main(FABLE)), "M5 续问沿用 meta.tsv 的模型与档位").toMatchObject({ rc: 0, models: [ASTRA], thinking: ["high"] });
});

test("M12 本机配置的默认模型：没写 --model 时用它（不看主会话），写了 --model 以命令行为准", async () => {
	const local = "anthropic/claude-sonnet-5-6";
	box.write("agent-local/pi-worker.json", `${JSON.stringify({ model: local })}\n`);
	const env = { ...main(OPUS, "high"), PI_CODING_AGENT_DIR: box.path("agent-local") };
	expect(await fresh("m12", env)).toMatchObject({ rc: 0, models: [local], source: ["config", expect.anything()] });
	expect(await fresh("m12-explicit", env, "--model", OPUS)).toMatchObject({ rc: 0, models: [OPUS], source: ["explicit", expect.anything()] });
});

test("M6 带验收模式起的会话同样换", async () => {
	expect(await fresh("m6", { ...main(OPUS, "high"), FAKE_TOUCH: box.path("wd/done") }, "--dir", box.path("wd"), "--check", "test -e done"), "M6 --check 模式：Opus 主会话同样换 Astra，验收通过")
		.toMatchObject({ rc: 0, models: [ASTRA], thinking: ["high"], source: ["astra-default", "inherited"] });
});

const links = (file: string): unknown[] => box.read(file).trimEnd().split("\n").map((line) => JSON.parse(line) as unknown);

test("M9 续问时 Astra 没干活就失败：原编号内回退一次到 Opus，之后粘住", async () => {
	expect(await fresh("m9", main(OPUS), "--thinking", "low")).toMatchObject({ rc: 0, models: [ASTRA] });
	const file = box.write("links", "{}\n"), label = "M9 resume 无工具非零回退一次、links 同步"; // 先有别人的一行，不能动
	expect(await resume("m9", { FAIL_ASTRA: "nonzero", BGJOB_LINKS_FILE: file }), label).toMatchObject({ rc: 0, models: [ASTRA, OPUS], source: ["astra-fallback", "explicit"] });
	expect(meta(box.path("m9")).model, label).toBe(OPUS);
	expect([box.exists("m9/resume-1.jsonl"), box.exists("m9/resume-2.jsonl")], label).toEqual([true, false]);
	expect(links("links"), label).toMatchObject([{}, { mode: "resume", model: OPUS, model_src: "astra-fallback" }]);
	expect(links("links")[0], label).toEqual({});
	expect(await resume("m9"), "M9 后续粘住 Opus").toMatchObject({ rc: 0, models: [OPUS] });
});

test("M10 空流回退不占验收重试，关联声明仍只有一行", async () => {
	const label = "M10 --check 空流回退且同步 links", done = box.path("m10.done");
	expect(await fresh("m10", { ...main(OPUS), FAIL_ASTRA: "empty", BGJOB_LINKS_FILE: box.path("links-10"), FAKE_TOUCH: done }, "--dir", box.path("wd"), "--retries", "0", "--check", `test -f ${done}`), label)
		.toMatchObject({ rc: 0, models: [ASTRA, OPUS], source: ["astra-fallback", expect.anything()] });
	expect(links("links-10"), label).toMatchObject([{ mode: "check", model: OPUS, model_src: "astra-fallback" }]);
});

test("M11 用过工具、或 Astra 是显式指定的：不回退", async () => {
	expect(await fresh("m11-tool", { ...main(OPUS), FAIL_ASTRA: "tool" }), "M11 tool 不回退").toMatchObject({ rc: 70, models: [ASTRA], source: ["astra-default", expect.anything()] });
	expect(await fresh("m11-explicit", { ...main(OPUS), FAIL_ASTRA: "empty" }, "--model", ASTRA), "M11 explicit 不回退").toMatchObject({ rc: 70, models: [ASTRA], source: ["explicit", expect.anything()] });
});
