/**
 * lark-cli 调用与返回解析：子进程、宽松 JSON、按内容找字段。
 */
import { spawn } from "node:child_process";

type RunResult = { code: number; stdout: string; stderr: string };

export function larkRunner(bin: string) {
	return function run(args: string[], input = "", timeoutMs = 60_000): Promise<RunResult> {
		return new Promise((resolve) => {
			const p = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
			let out = "";
			let err = "";
			const t = setTimeout(() => p.kill("SIGTERM"), timeoutMs);
			p.stdout.on("data", (d) => (out += d));
			p.stderr.on("data", (d) => (err += d));
			p.on("error", (e) => {
				clearTimeout(t);
				resolve({ code: 127, stdout: out, stderr: String(e) });
			});
			p.on("close", (c) => {
				clearTimeout(t);
				resolve({ code: c ?? 1, stdout: out, stderr: err });
			});
			p.stdin.on("error", () => {});
			p.stdin.end(input);
		});
	};
}

export type Run = ReturnType<typeof larkRunner>;

export function parseJson(s: string): any {
	try {
		return JSON.parse(s);
	} catch {
		const i = s.indexOf("{");
		if (i < 0) return null;
		try {
			return JSON.parse(s.slice(i));
		} catch {
			return null;
		}
	}
}

/** 在任意嵌套的响应里找第一个满足条件的值（lark-cli 输出外层信封不固定，按内容找而不是按路径找）。 */
export function deepFind(o: any, pred: (k: string, v: any) => boolean, depth = 0): any {
	if (!o || typeof o !== "object" || depth > 6) return undefined;
	for (const [k, v] of Object.entries(o)) if (pred(k, v)) return v;
	for (const v of Object.values(o)) {
		const r = deepFind(v, pred, depth + 1);
		if (r !== undefined) return r;
	}
	return undefined;
}
