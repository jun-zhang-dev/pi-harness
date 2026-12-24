/**
 * guard-log — 守卫类扩展共用的 JSONL 日志写入（共享库，不是扩展：本目录不放 index.ts）。
 *
 * 为什么：守卫日志原来只有时间和动作，事后分不清记录来自哪个会话/目录/模型、是不是 worker，
 * 改动前后对账时测试会话的噪声剔不掉。这里统一补上归属字段。
 *
 * 一次调用写一行到 ${PI_GUARD_LOG_DIR:-~/.pi/agent}/<name>.jsonl（目录不存在就建），字段顺序：
 *   ts（entry 给了就原样保留，否则 ISO 字符串）、session、cwd、model（"<provider>/<id>"）、
 *   worker（PI_WORKER === "1"）、run_dir（仅 PI_WORKER_RUN_DIR 非空时有此键），再展开 entry 其余字段
 *   （键冲突时 entry 优先，保持各扩展原有字段语义不变；entry 里值为 undefined 的不覆盖）。
 * ctx 缺失或取值抛错时对应字段为 null；整个函数绝不向外抛（守卫的 tool_call 处理器抛错会阻断工具）。
 * 环境变量在每次调用时读取，便于测试切目录。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type CtxLike = {
	sessionManager?: { getSessionId?: () => string | undefined };
	cwd?: string;
	model?: { provider?: string; id?: string };
};

function pick<T>(f: () => T): T | null {
	try {
		const v = f();
		return v === undefined ? null : v;
	} catch {
		return null;
	}
}

export function guardLogDir(): string {
	return process.env.PI_GUARD_LOG_DIR || join(homedir(), ".pi", "agent");
}

export function guardLog(name: string, ctx: unknown, entry: Record<string, unknown>): void {
	try {
		const c = (ctx ?? undefined) as CtxLike | undefined;
		const { ts, ...rest } = (entry ?? {}) as Record<string, unknown>;
		const line: Record<string, unknown> = {
			ts: ts !== undefined ? ts : new Date().toISOString(),
			session: c ? pick(() => c.sessionManager?.getSessionId?.()) : null,
			cwd: c ? pick(() => c.cwd) : null,
			model: c
				? pick(() => {
						const m = c.model;
						return m ? `${m.provider}/${m.id}` : undefined;
					})
				: null,
			worker: process.env.PI_WORKER === "1",
		};
		const runDir = process.env.PI_WORKER_RUN_DIR;
		if (runDir) line.run_dir = runDir;
		// entry 里值为 undefined 的键不覆盖归属字段（否则 JSON 里该键整个消失）
		for (const [k, v] of Object.entries(rest)) if (v !== undefined || !(k in line)) line[k] = v;
		const dir = guardLogDir();
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, `${name}.jsonl`), `${JSON.stringify(line)}\n`);
	} catch {
		/* 日志失败不影响主流程 */
	}
}
