/**
 * 本机已知密钥的来源：很多密钥没有特征前缀（自建网关的 token 常这样），按格式认不出，只能按值比对。
 * 这里只负责读来源；哪些值算密钥（isKnownSecret）、怎么匹配（compileKnown）在 core.ts。
 *
 * 来源：~/.config/secrets/ 下普通文件的 `[export ]名=值`；~/.pi/agent/auth.json 任意层级的 key / access / refresh；
 *   本进程名字含 KEY / TOKEN / SECRET / PASSWORD 的环境变量。PI_CRED_GUARD_SOURCES（冒号分隔）替换前两项，空串 = 不读文件。
 * 每次取用都查一遍文件的修改时间，变了才重读。读不到、解析不了就跳过，不抛错；错误信息可能带原文，一律丢弃。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Known, type KnownMatcher, SECRET_NAME, compileKnown, isKnownSecret } from "./core.ts";

/** 总开关：拦截、工具输出打码、文件打码（bin/redact-file）都认它。 */
export const credGuardOff = () => process.env.PI_CRED_GUARD === "0";

const JSON_FIELDS = new Set(["key", "access", "refresh"]);
const ASSIGN = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|["']?([^\s;"']+))/gm;

function files(): string[] {
	const given = process.env.PI_CRED_GUARD_SOURCES;
	if (given !== undefined) return given.split(":").filter(Boolean);
	const dir = join(homedir(), ".config", "secrets");
	let names: string[] = [];
	try {
		names = readdirSync(dir).sort();
	} catch {}
	return [...names.map((n) => join(dir, n)), join(homedir(), ".pi", "agent", "auth.json")];
}

function fromJson(value: unknown, path: string[], out: Known[]): Known[] {
	if (value === null || typeof value !== "object") return out;
	for (const [k, v] of Object.entries(value)) {
		if (typeof v === "string" && JSON_FIELDS.has(k)) out.push({ name: [...path, k].join("."), value: v });
		else fromJson(v, [...path, k], out);
	}
	return out;
}

function parse(text: string): Known[] {
	if (/^\s*[{[]/.test(text)) return fromJson(JSON.parse(text), [], []);
	return Array.from(text.matchAll(ASSIGN), (m) => ({ name: m[1]!, value: (m[2] ?? m[3] ?? m[4])! }));
}

type Cached = { stamp: string; entries: Known[] };
let cache = new Map<string, Cached>();
let compiled: { key: string; matcher: KnownMatcher } | undefined;

function readFile(path: string): Cached | undefined {
	const old = cache.get(path);
	try {
		const st = statSync(path);
		if (!st.isFile()) return undefined; // 目录、FIFO（读它会挂住）
		const stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
		if (old?.stamp === stamp) return old;
		try {
			return { stamp, entries: parse(readFileSync(path, "utf8")) };
		} catch {
			// 正在被改写或暂时读不了：先用上一次的值，stamp 留空，下次再读
			return { stamp: "", entries: old?.entries ?? [] };
		}
	} catch {
		return undefined;
	}
}

/** 当前的已知密钥匹配器；来源没变时返回同一个。 */
export function knownSecrets(): KnownMatcher {
	const next = new Map<string, Cached>();
	for (const p of files()) {
		const c = readFile(p);
		if (c) next.set(p, c);
	}
	cache = next;
	const all = [...next.values()].flatMap((c) => c.entries);
	for (const [name, value] of Object.entries(process.env)) if (value && SECRET_NAME.test(name)) all.push({ name, value });
	const usable = all.filter(isKnownSecret);
	const key = JSON.stringify(usable.map((k) => [k.name, k.value]));
	if (compiled?.key !== key) compiled = { key, matcher: compileKnown(usable) };
	return compiled.matcher;
}
