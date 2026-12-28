// 义务表检查：派单前把契约拆成逐条义务，写清每条由谁验、验不到什么。状态词出自已归档的验收规格草案（archive/proto/acceptance）。
// 用法：obligations-check <obligations.tsv> [契约文件…]     表形状有错 → 1；都对 → 0；用法错 → 2
//       obligations-check --dispatch [--segs <段目录>] <契约文件…>   pi-worker dispatch 调用：自己找表，只往 stderr 警告，恒 0
// 只判“每条义务有没有交代清楚”，判不了“义务拆全了没有”；后者只有一个弱信号：整份契约没有一条义务引用它。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const HEADER = ["编号", "出处", "义务", "状态", "验收位置", "缺口或交给谁"] as const;
const STATES = ["checked", "partial", "delegated", "uncovered"] as const;
type State = (typeof STATES)[number];
/** 这么小的单个活不要求写表（写表比验收还费事）。 */
const SMALL_CONTRACT_BYTES = 4096;

export type Report = { errors: string[]; counts: Record<State, number>; open: string[] };

const isState = (s: string): s is State => (STATES as readonly string[]).includes(s);

/** `路径` 或 `路径:行` 或 `路径:起-止`；相对路径按表所在目录算。返回错误，没错返回 null。 */
function badAnchor(anchor: string, base: string): string | null {
	const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(anchor);
	const path = resolve(base, (m?.[1] ?? "").replace(/^~(?=\/)/, process.env.HOME ?? "~"));
	if (!existsSync(path) || !statSync(path).isFile()) return `文件不存在：${anchor}`;
	if (!m?.[2]) return null;
	const lines = readFileSync(path, "utf8").replace(/\n$/, "").split("\n").length;
	const from = Number(m[2]), to = Number(m[3] ?? m[2]);
	return from >= 1 && from <= to && to <= lines ? null : `行号越界（共 ${lines} 行）：${anchor}`;
}

export function checkTable(table: string, contracts: string[]): Report {
	const base = dirname(resolve(table));
	const out: Report = { errors: [], counts: { checked: 0, partial: 0, delegated: 0, uncovered: 0 }, open: [] };
	const lines = readFileSync(table, "utf8").split("\n").map((l) => l.replace(/\r$/, ""));
	if (lines[0]?.split("\t").join("\t") !== HEADER.join("\t")) {
		out.errors.push(`首行必须是（TAB 分隔）：${HEADER.join(" | ")}`);
		return out;
	}
	const ids = new Set<string>();
	const cited = new Set<string>();
	lines.slice(1).forEach((line, i) => {
		if (!line.trim()) return;
		const at = `第 ${i + 2} 行`;
		const cells = line.split("\t").map((c) => c.trim());
		if (cells.length !== HEADER.length) return void out.errors.push(`${at}：要 ${HEADER.length} 列，实际 ${cells.length} 列`);
		const [id, source, text, state, where, gap] = cells as [string, string, string, string, string, string];
		if (!id || !source || !text) out.errors.push(`${at}：编号、出处、义务都不能空`);
		if (ids.has(id)) out.errors.push(`${at}：编号重复 ${id}`);
		ids.add(id);
		for (const a of source.split(/[;；]/).map((x) => x.trim()).filter(Boolean)) {
			const bad = badAnchor(a, base);
			if (bad) out.errors.push(`${at} 出处${bad}`);
			else cited.add(resolve(base, a.replace(/:\d+(-\d+)?$/, "")));
		}
		if (!isState(state)) return void out.errors.push(`${at}：状态只能是 ${STATES.join(" / ")}，实际「${state}」`);
		out.counts[state]++;
		const checked = state === "checked" || state === "partial";
		if (checked && !where) out.errors.push(`${at}：${state} 要写验收位置`);
		if (checked) for (const a of where.split(/[;；]/).map((x) => x.trim()).filter(Boolean)) {
			const bad = badAnchor(a, base);
			if (bad) out.errors.push(`${at} 验收位置${bad}`);
		}
		if (state === "uncovered" && where) out.errors.push(`${at}：uncovered 不该有验收位置`);
		if (state !== "checked" && !gap) out.errors.push(`${at}：${state} 要写${state === "delegated" ? "交给谁、在哪验" : "缺口"}`);
		if (state === "checked" && gap) out.errors.push(`${at}：有缺口就不是 checked，改成 partial`);
		if (state === "partial" || state === "uncovered") out.open.push(`${state} ${id} ${text}：${gap}`);
	});
	if (ids.size === 0) out.errors.push("一条义务都没有");
	for (const c of contracts) if (!cited.has(resolve(c))) out.errors.push(`契约没有一条义务引用它：${c}`);
	return out;
}

const summary = (r: Report): string =>
	`义务 ${STATES.reduce((n, s) => n + r.counts[s], 0)} 条：${STATES.map((s) => `${s} ${r.counts[s]}`).join(" · ")}`;

function segContracts(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = join(dir, e.name);
		if (e.isDirectory()) return segContracts(p);
		// 待补的段（.pending）契约还没定稿，不要求已有义务
		return e.name.endsWith(".md") && !existsSync(p.replace(/\.md$/, ".pending")) ? [p] : [];
	});
}

function dispatchWarn(args: string[]): void {
	const warn = (s: string) => console.error(`pi-worker dispatch: 警告：${s}`);
	const at = args.indexOf("--segs");
	const segs = at >= 0 ? args[at + 1] : undefined;
	const files = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1)).filter((f) => existsSync(f) && statSync(f).isFile());
	const all = [...files, ...(segs && existsSync(segs) ? segContracts(segs) : [])];
	if (all.length === 0) return;
	const dirs = [...new Set([...files.map((f) => dirname(resolve(f))), ...(segs ? [dirname(resolve(segs)), resolve(segs)] : [])])];
	const table = dirs.map((d) => join(d, "obligations.tsv")).find((p) => existsSync(p));
	if (!table) {
		const bytes = all.reduce((n, f) => n + statSync(f).size, 0);
		if (segs || bytes >= SMALL_CONTRACT_BYTES)
			warn(`没有义务表 ${join(dirs[0] ?? ".", "obligations.tsv")}：契约里哪些要求没人验，现在看不出来（写法见 dispatch skill §2「义务表」）`);
		return;
	}
	const r = checkTable(table, all);
	for (const e of r.errors) warn(`${basename(table)} ${e}`);
	console.error(`pi-worker dispatch: ${summary(r)}`);
	for (const o of r.open) console.error(`  ${o}`);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args[0] === "--dispatch") {
		try {
			dispatchWarn(args.slice(1));
		} catch (e) {
			console.error(`pi-worker dispatch: 警告：义务表检查自己出错：${e instanceof Error ? e.message : String(e)}`);
		}
	} else if (!args[0] || args[0].startsWith("-") || !existsSync(args[0])) {
		console.error("用法：obligations-check <obligations.tsv> [契约文件…]");
		process.exitCode = 2;
	} else {
		const r = checkTable(args[0], args.slice(1));
		console.log(summary(r));
		for (const o of r.open) console.log(`  ${o}`);
		for (const e of r.errors) console.error(e);
		process.exitCode = r.errors.length ? 1 : 0;
	}
}
