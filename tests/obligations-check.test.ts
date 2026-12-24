// obligations-check：义务表形状、锚点、缺口；pi-worker dispatch 接线（只提醒、不拦）
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkTable, HEADER } from "../bin/obligations-check.ts";

const repo = resolve(import.meta.dir, "..");
const T = realpathSync(mkdtempSync(join(tmpdir(), "obl-")));
afterAll(() => rmSync(T, { recursive: true, force: true }));
const at = (p: string) => join(T, p);
mkdirSync(at("segs")); mkdirSync(at("w"));
writeFileSync(at("spec.md"), "要求一\n要求二\n"); writeFileSync(at("segs/01-a.md"), "段\n"); writeFileSync(at("segs/01-a.check"), "true\n");
writeFileSync(at("bg"), `#!/bin/sh\necho started >"${T}/bg.ran"\n`); chmodSync(at("bg"), 0o755);

const table = at("obligations.tsv");
const write = (...rows: string[][]) => writeFileSync(table, [HEADER, ...rows].map((r) => `${r.join("\t")}\n`).join(""));
const A = ["A", "spec.md:1", "做一", "checked", "segs/01-a.check:1", ""];
const B = ["B", "spec.md:2;segs/01-a.md", "做二", "partial", "segs/01-a.check", "不验性能"];
const b = (col: number, value: string) => B.map((c, i) => (i === col ? value : c));
const errors = (...rows: string[][]) => { write(...rows); return checkTable(table, [at("spec.md"), at("segs/01-a.md")]).errors.join("\n"); };

test("四种状态都合格，缺口列得出来", () => {
	expect(errors(A, B, ["C", "spec.md:2", "做三", "delegated", "", "人看 diff"], ["D", "spec.md:2", "做四", "uncovered", "", "没环境"])).toBe("");
	const r = checkTable(table, []);
	expect(r.counts).toEqual({ checked: 1, partial: 1, delegated: 1, uncovered: 1 });
	expect(r.open).toEqual(["partial B 做二：不验性能", "uncovered D 做四：没环境"]);
});

test.each([
	["整份契约没人引用", [A], "没有一条义务引用它"],
	["partial 没写缺口", [A, b(5, "")], "要写缺口"],
	["状态词不认", [A, b(3, "部分验")], "状态只能是"],
	["出处行号越界", [A, b(1, "spec.md:9;segs/01-a.md")], "行号越界"],
	["验收位置不存在", [A, b(4, "segs/zz.check")], "文件不存在"],
	["编号重复", [A, b(0, "A")], "编号重复"],
	["checked 却有缺口", [[...A.slice(0, 5), "不验"], B], "改成 partial"],
	["列数不对", [A, B.slice(0, 5)], "实际 5 列"],
])("%s → 报错", (_name, rows, want) => expect(errors(...(rows as string[][]))).toContain(want as string));

test("命令行退出码：合格 0、有错 1、没给表 2", () => {
	const run = (...args: string[]) => Bun.spawnSync([join(repo, "bin/obligations-check"), ...args], { cwd: T }).exitCode;
	write(A, B);
	expect(run("obligations.tsv", "spec.md")).toBe(0);
	writeFileSync(table, "x\n");
	expect(run("obligations.tsv")).toBe(1);
	expect(run()).toBe(2);
});

// 外层 bgjob / pi-worker 的上下文不漏进被测命令
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BGJOB_|PI_WORKER|PI_SESSION_FILE)/.test(k) || k === "PI_WORKER_BIN"));
function dispatch(...args: string[]): string {
	rmSync(at("bg.ran"), { force: true });
	const r = Bun.spawnSync([process.env.PI_WORKER_BIN ?? join(repo, "bin/pi-worker"), "dispatch", "o1", "--dir", at("w"), ...args], { env: { ...env, BGJOB_BIN: at("bg") } });
	expect(r.exitCode).toBe(0);
	expect(existsSync(at("bg.ran"))).toBe(true); // 任何情况都照常派出
	return r.stderr.toString();
}

test("dispatch：该写没写才提醒；写了就列缺口；漏了段契约给警告", () => {
	rmSync(table, { force: true });
	const segs = ["--segs", at("segs"), "--model", "x/y", at("run"), at("spec.md")];
	expect(dispatch(...segs)).toContain(`没有义务表 ${table}`);
	expect(dispatch("--check", "true", at("run"), at("spec.md"))).toBe("");
	writeFileSync(at("big.md"), "x".repeat(5000));
	expect(dispatch("--check", "true", at("run"), at("big.md"))).toContain("没有义务表");
	write(A, B);
	const withTable = dispatch(...segs);
	expect(withTable).toContain("partial B 做二");
	expect(withTable).not.toContain("警告");
	write(A);
	expect(dispatch(...segs)).toContain("没有一条义务引用它");
}, 120_000);
