// 假 pi：照真 pi 的样子新建（--session-dir）或续写（--session）会话文件、吐事件流，退出码恒为 0。不调模型。
import { existsSync, readFileSync } from "node:fs";
import type { Sandbox } from "./sandbox.ts";

/**
 * 装进沙箱，之后 pi-worker 起的都是它。FAKE_PI 选事件流：ok（缺省，最后一条回复是 done）/ error（说到一半 provider 报错）/ cut（半路被杀）。
 * FAKE_PI_LOG=<目录>：每次被调记下参数与环境，用 piCalls 读。
 * during 是一段 bash，在会话文件写下 session 与 message 两行之间跑；里面可用 "${args[@]}"（收到的参数）与 log <type>（往会话文件添一行）。
 * events 整个换掉末尾按 FAKE_PI 吐事件的那段（要带用量、多条消息的自己写；可用 settled）。
 */
export function installFakePi(box: Sandbox, during = "", events = ""): void {
	box.env.PI_WORKER_TEST_PI = box.fake("pi", `#!/usr/bin/env bash
args=("$@") file=
if [ -n "\${FAKE_PI_LOG:-}" ]; then
  mkdir -p "$FAKE_PI_LOG"; n=1; until mkdir "$FAKE_PI_LOG/$n" 2>/dev/null; do n=$((n+1)); done
  printf '%s\\0' "$@" >"$FAKE_PI_LOG/$n/args"; env -0 >"$FAKE_PI_LOG/$n/env"
fi
while [ $# -gt 0 ]; do case $1 in --session-dir) mkdir -p "$2"; file=$2/$$.jsonl;; --session) file=$2;; esac; shift; done
log() { echo "{\\"type\\":\\"$1\\",\\"pid\\":$$}" >>"$file"; }
end() { echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",$1}}"; }
settled() { echo '{"type":"agent_settled","aborted":false}'; }
log session
${during}
log message
${events || `case \${FAKE_PI:-ok} in
  ok) end '"stopReason":"stop","content":[{"type":"text","text":"done"}]'; settled;;
  error) end '"stopReason":"error","errorMessage":"402","content":[{"type":"text","text":"half"}]'; settled;;
  cut) end '"stopReason":"toolUse","content":[]';;
  *) echo "假 pi 不认识 FAKE_PI=$FAKE_PI" >&2; exit 64;;
esac`}
`);
}

/** 假 pi 被调的一次。 */
export interface PiCall { args: string[]; env: Record<string, string> }
/** FAKE_PI_LOG 目录里记下的调用，按先后；一次都没调过是空的。 */
export function piCalls(log: string): PiCall[] {
	const list = (n: number, name: string): string[] => readFileSync(`${log}/${n}/${name}`, "utf8").split("\0").slice(0, -1);
	const calls: PiCall[] = [];
	for (let n = 1; existsSync(`${log}/${n}`); n++) calls.push({ args: list(n, "args"), env: Object.fromEntries(list(n, "env").map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])) });
	return calls;
}
/** 这次调用里某个选项的值；没给是 undefined。 */
export const option = (call: PiCall | undefined, name: string): string | undefined => (call?.args.includes(name) ? call.args[call.args.indexOf(name) + 1] : undefined);
/** run_dir/meta.tsv 第一行的各个字段。 */
export function meta(run: string): Record<string, string> {
	const fields = (readFileSync(`${run}/meta.tsv`, "utf8").split("\n")[0] ?? "").split("\t").filter((f) => f.includes("="));
	return Object.fromEntries(fields.map((f) => [f.slice(0, f.indexOf("=")), f.slice(f.indexOf("=") + 1)]));
}
