// 在一个假 pi 会话里跑 job-notify 扩展本体，直到点名的标记文件都出现、之后又整轮扫描过一次，再打印它发过的通知。
//   bun job-notify-session.ts <会话 id> <任务>/<标记>…   输出 JSON：[{ name, text }]，text 是通知的第一行
// 任务根等由环境变量给（AGENT_JOBS_DIR、BGJOB_BIN、BGJOB_HB_SEC）。用它的测试：bgjob-readers-job-notify.test.ts
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import jobNotify from "../../pi-extensions/job-notify/index.ts";

const [owner = "", ...marks] = process.argv.slice(2);
const root = process.env.AGENT_JOBS_DIR ?? "";
type Handler = (event: unknown, ctx?: unknown) => unknown;
interface Message { customType: string; content: string; details: unknown }

const handlers = new Map<string, Handler>();
const sent: { name: string; text: string }[] = [];
let scans = 0; // 扩展每轮扫描先问一次会话 id，之后一口气扫完，中间不会让出
const pi = {
	on: (event: string, handler: Handler) => { handlers.set(event, handler); },
	sendMessage: ({ customType, content, details }: Message) => {
		sent.push({ name: /^\[bgjob ([^\]]+)\]/.exec(content)?.[1] ?? "?", text: content.split("\n")[0] ?? "" });
		// 真 pi 把消息放进会话后发 message_end，扩展据此才记 notified
		handlers.get("message_end")?.({ type: "message_end", message: { role: "custom", customType, details } });
	},
	events: { emit: () => {} },
};
jobNotify(pi as unknown as ExtensionAPI);
handlers.get("session_start")?.({}, { cwd: root, sessionManager: { getSessionId: () => { scans++; return owner; } } });

const deadline = Date.now() + 80_000;
let after: number | undefined;
while (after === undefined || scans <= after) {
	const missing = marks.filter((mark) => !existsSync(join(root, mark)));
	if (missing.length === 0) after ??= scans;
	if (Date.now() > deadline) {
		console.error(`扫描了 ${scans} 轮，还没等到：${missing.join(" ") || "再扫一轮"}\n${JSON.stringify(sent, null, 1)}`);
		process.exit(1);
	}
	await Bun.sleep(50);
}
console.log(JSON.stringify(sent));
process.exit(0);
