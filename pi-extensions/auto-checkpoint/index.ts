/**
 * auto-checkpoint — 上下文用量到阈值、会话空闲时，自动发一条 `/memo --compact --vcc`（或 `/handoff --compact --vcc`）。
 *
 * 启用：只在 `<cwd>/.pi/auto-checkpoint.json` 存在时生效；没有这个文件 = 完全不做事。
 *   配置：{"threshold": 70, "action": "memo" | "handoff", "vcc": true}，各项缺省 70 / memo / true；
 *   非法值（threshold 不是 1–100 的数、action 不是 memo/handoff、vcc 不是布尔、JSON 坏）提示一次并按缺省。
 * 触发：agent_settled（一轮彻底结束，ctx.isIdle() 为真）且 ctx.getContextUsage().percent >= threshold
 *   → pi.sendUserMessage("/memo --compact --vcc", { expandPromptTemplates: true })。
 *   依据：pi docs/extensions.md「`pi.sendUserMessage()` checks only with `expandPromptTemplates: true`」——
 *   不带这个选项，命令文本会原样当普通用户消息发给模型。
 *   /memo 与 /handoff 都认 `--compact`、`--vcc`（见 ../memory-checkpoint parseMemoArgs、../handoff parseArgs）。
 * 保险：
 *   - 运行中不触发（!ctx.isIdle() 或有排队消息时跳过）；被中断（Escape）的那一轮也不触发。
 *   - 触发后锁住，直到压缩完成（session_compact 事件，或之后某次 percent 为 null / 低于阈值）才解锁。
 *   - PI_WORKER=1 不启用；mode 不是 tui（print/json/rpc）不启用。
 *   - 每次触发写一行 JSONL：$PI_CODING_AGENT_DIR（缺省 ~/.pi/agent）/auto-checkpoint.jsonl，
 *     字段 time、cwd、sessionId、percent、action。
 * 不做：不自己调 ctx.compact()（压缩交给 /memo、/handoff 的 --compact）；不改 /memo、/handoff。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CONFIG_REL = join(".pi", "auto-checkpoint.json");
export type Action = "memo" | "handoff";
export interface Config {
	threshold: number;
	action: Action;
	vcc: boolean;
}
export const DEFAULTS: Config = { threshold: 70, action: "memo", vcc: true };

/** 读配置：无文件 → null；有文件 → 合法项照用，非法项换缺省并记进 errors。 */
export function loadConfig(cwd: string): { config: Config; errors: string[] } | null {
	const file = join(cwd, CONFIG_REL);
	if (!existsSync(file)) return null;
	const errors: string[] = [];
	let raw: unknown = {};
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (e) {
		errors.push(`JSON 解析失败（${(e as Error).message}）`);
		raw = {};
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		if (!errors.length) errors.push("顶层不是对象");
		raw = {};
	}
	const o = raw as Record<string, unknown>;
	const config: Config = { ...DEFAULTS };
	if (o.threshold !== undefined) {
		const t = o.threshold;
		if (typeof t === "number" && Number.isFinite(t) && t > 0 && t <= 100) config.threshold = t;
		else errors.push(`threshold=${JSON.stringify(t)} 不是 (0,100] 的数`);
	}
	if (o.action !== undefined) {
		if (o.action === "memo" || o.action === "handoff") config.action = o.action;
		else errors.push(`action=${JSON.stringify(o.action)} 不是 memo/handoff`);
	}
	if (o.vcc !== undefined) {
		if (typeof o.vcc === "boolean") config.vcc = o.vcc;
		else errors.push(`vcc=${JSON.stringify(o.vcc)} 不是布尔`);
	}
	return { config, errors };
}

export function buildCommand(c: Config): string {
	return `/${c.action} --compact${c.vcc ? " --vcc" : ""}`;
}

export function logFile(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auto-checkpoint.jsonl");
}

function sessionIdOf(ctx: ExtensionContext): string | null {
	try {
		return ctx.sessionManager?.getSessionId?.() ?? null;
	} catch {
		return null;
	}
}

export default function (pi: ExtensionAPI) {
	let fired = false; // 已触发、等压缩完成
	const warned = new Set<string>(); // 已提示过的非法配置（按 cwd+内容），只提示一次

	pi.on("session_compact", async () => {
		fired = false;
	});

	pi.on("agent_settled", async (event: { aborted?: boolean }, ctx: ExtensionContext) => {
		if (process.env.PI_WORKER === "1") return;
		const mode = (ctx as { mode?: string }).mode ?? (ctx.hasUI ? "tui" : "print");
		if (mode !== "tui") return;
		const loaded = loadConfig(ctx.cwd);
		if (!loaded) return;
		const { config, errors } = loaded;
		if (errors.length) {
			const key = `${ctx.cwd}\n${errors.join("\n")}`;
			if (!warned.has(key)) {
				warned.add(key);
				ctx.ui?.notify?.(`auto-checkpoint：${CONFIG_REL} 有非法值，按缺省处理：${errors.join("；")}`, "warning");
			}
		}

		const percent = ctx.getContextUsage()?.percent ?? null;
		if (fired) {
			// 压缩完成后 percent 先变 null，之后回到阈值以下：都算解锁
			if (percent === null || percent < config.threshold) fired = false;
			else return;
		}
		if (event?.aborted) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages?.()) return;
		if (percent === null || percent < config.threshold) return;

		fired = true;
		const cmd = buildCommand(config);
		try {
			const f = logFile();
			mkdirSync(dirname(f), { recursive: true });
			appendFileSync(
				f,
				`${JSON.stringify({ time: new Date().toISOString(), cwd: ctx.cwd, sessionId: sessionIdOf(ctx), percent, action: config.action })}\n`,
			);
		} catch {
			// 日志写不进不影响触发
		}
		ctx.ui?.notify?.(`auto-checkpoint：上下文 ${Math.round(percent)}% ≥ ${config.threshold}%，自动 ${cmd}`, "info");
		pi.sendUserMessage(cmd, { expandPromptTemplates: true });
	});
}
