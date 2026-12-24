// Synthetic decision-table cases for core.ts (wiring tests live in index.test.ts).
// bun test pi-extensions/edit-arg-guard/
import { describe, expect, test } from "bun:test";
import { decideEdit, decideWrite, editNeedsContent, repairDroppedU, shadowCandidate, shadowScan, wouldMatchMidLine } from "./core.ts";

const FF = "\x0c", BS = "\x08";
const e = (oldText: string, newText: string) => ({ oldText, newText });

describe("A. dropped-u repair (oldText)", () => {
	const DOC = "标题（一）：说明\n韩文 내용 끝\n价格￥100\n";
	test("A1 two dropped-u in one oldText → repair both", () => {
		const d = decideEdit([e(`标题${FF}f08一${FF}f09`, "x")], DOC);
		expect(d.action).toBe("repair");
		if (d.action === "repair") expect(d.edits[0].oldText).toBe("标题（一）");
	});
	test("A2 Hangul via \\b form (\\ub0b4 → \\x08 0b4) → repair", () => {
		const d = decideEdit([e(`韩文 ${BS}0b4용`, "y")], DOC);
		expect(d.action).toBe("repair");
		if (d.action === "repair") expect(d.edits[0].oldText).toBe("韩文 내용");
	});
	test("A3 uppercase hex digits after the ctrl char → repair", () => {
		expect(repairDroppedU(`${FF}F08`)).toBe("（");
	});
	test("A4 repaired oldText not unique in file → block, not repair", () => {
		const d = decideEdit([e(`${FF}f08`, "x")], "（a（b\n");
		expect(d.action).toBe("block");
	});
	test("A5 multi-edit: only the corrupted one is repaired, indices reported", () => {
		const d = decideEdit([e("说明", "描述"), e(`价格${FF}fe5`, "价格$")], DOC);
		expect(d.action).toBe("repair");
		if (d.action === "repair") {
			expect(d.repaired).toEqual([1]);
			expect(d.edits[0]).toEqual(e("说明", "描述"));
			expect(d.edits[1].oldText).toBe("价格￥");
		}
	});
	test("A6 noncharacter result (\\x0c dd0 → U+FDD0) → no repair → block", () => {
		expect(repairDroppedU(`${FF}dd0`)).toBeUndefined();
		expect(decideEdit([e(`a${FF}dd0`, "b")], "a\ufdd0\n").action).toBe("block");
	});
	test("A7 private-use result (\\x0c... can't reach Exxx; \\x0cfff → U+FFFF) → block", () => {
		expect(decideEdit([e(`# ${FF}fff`, "x")], "# \uffff\n").action).toBe("block");
	});
	test("A8 dropped-u plus a stray \\x01 → residual ctrl → block, reports first bad cp", () => {
		const d = decideEdit([e(`\x01标题${FF}f08`, "x")], DOC);
		expect(d.action).toBe("block");
		if (d.action === "block") expect(d.codepoints).toEqual(["U+0001"]);
	});
	test("A9 ctrl char followed by only 2 hex (truncated mid-escape) → block", () => {
		expect(decideEdit([e(`标题${FF}f0`, "x")], DOC).action).toBe("block");
	});
	test("A10 file legitimately contains \\x0c+hex, oldText exact → pass untouched", () => {
		expect(decideEdit([e(`page${FF}abc`, `page${FF}abd`)], `page${FF}abc\n`).action).toBe("pass");
	});
});

describe("B. newText handling", () => {
	const DOC = "说明（一）\n普通行\n";
	test("B1 newText dropped-u, char grounded only in oldText → repair", () => {
		const d = decideEdit([e("说明（一）", `说明${FF}f08二）`)], "说明（一）\n");
		expect(d.action).toBe("repair");
		if (d.action === "repair") expect(d.edits[0].newText).toBe("说明（二）");
	});
	test("B2 newText dropped-u, char nowhere in file/oldText → block (no guessing)", () => {
		expect(decideEdit([e("普通行", `普通行${FF}f01`)], DOC).action).toBe("block");
	});
	test("B3 oldText and newText both corrupted consistently → both repaired", () => {
		const d = decideEdit([e(`说明${FF}f08一`, `说明${FF}f08三`)], DOC);
		expect(d.action).toBe("repair");
		if (d.action === "repair") expect(d.edits[0]).toEqual(e("说明（一", "说明（三"));
	});
	test("B4 newText with \\x7f DEL → block", () => {
		expect(decideEdit([e("普通行", "普通\x7f行")], DOC).action).toBe("block");
	});
	test("B5 newText keeps tab/CR/ESC → pass without reading", () => {
		const edits = [e("普通行", "普通\t行\r\n\x1b[0m")];
		expect(editNeedsContent(edits)).toBe(false);
	});
	// ---- former policy gaps, fixed 2026-09-30 ----
	test("B6 [policy] form-feed already in FILE but not in oldText, newText adds one → block (now pass: plain ^L)", () => {
		const src = "a = 1\n\x0c\ndef f(): pass\n";
		expect(decideEdit([e("a = 1\n", "a = 1\n\x0c\n")], src).action).toBe("pass");
	});
	test("B7 [policy] corrupted region already in file, newText ADDS more of the same ctrl → pass", () => {
		const src = `// ${BS}\nx\n`;
		expect(decideEdit([e(`// ${BS}\n`, `// ${BS}${BS}${BS}\n`)], src).action).toBe("block");
	});
	test("B8 [policy] heal opportunity: oldText matches corrupted file, newText carries dropped-u → pass (not healed)", () => {
		const src = `# 注意${FF}f1a旧\n`;
		const d = decideEdit([e(`# 注意${FF}f1a旧`, `# 注意${FF}f1a新`)], src);
		expect(d.action).toBe("repair");
		if (d.action === "repair") expect(d.edits[0].newText).toBe("# \u6ce8\u610f\uff1a\u65b0");
		if (d.action === "repair") expect(d.edits[0].oldText).toBe(`# \u6ce8\u610f${FF}f1a\u65e7`);
	});
	test("B9 corrupted region: newText keeps the same count of ctrl (no dropped-u shape) -> pass", () => {
		const src = `// ${BS}${BS}${BS}\nx\n`;
		expect(decideEdit([e(`// ${BS}${BS}${BS}\n`, `// ${BS}\n`)], src).action).toBe("pass");
	});
	test("B10 file has ^L, newText adds a dropped-u shaped ^L (ungrounded) -> block", () => {
		const src = "a = 1\n\x0c\n";
		expect(decideEdit([e("a = 1", `a = 1 ${FF}f01`)], src).action).toBe("block");
	});
	test("B11 file has ^L, newText adds ^L not alone on its line -> block; alone -> pass", () => {
		const src = "x\n\x0c\n";
		expect(decideEdit([e("x\n", `x\n${FF}def f(): pass\n`)], src).action).toBe("block");
		expect(decideEdit([e("x\n", `x\n${FF}\ndef f(): pass\n`)], src).action).toBe("pass");
	});
	test("B15 file already corrupted with \\x0cfff, newText adds another implausible \\x0cfff -> block", () => {
		const src = `a ${FF}fff\n`;
		expect(decideEdit([e("a ", `a ${FF}fff b `)], src).action).toBe("block");
	});
	test("B12 legit ^L+'abc' in file and newText: no heal (U+FABC outside FF00-FFEF) -> pass untouched", () => {
		const src = `p${FF}abc\n`;
		expect(decideEdit([e(`p${FF}abc`, `q${FF}abc`)], src).action).toBe("pass");
	});
	test("B13 heal via \\b form: Hangul corruption already in file -> repaired", () => {
		const src = `k ${BS}0b4\n`;
		const d = decideEdit([e(`k ${BS}0b4`, `j ${BS}0b4`)], src);
		expect(d.action).toBe("repair");
		if (d.action === "repair") expect(d.edits[0].newText).toBe("j \ub0b4");
	});
	test("B14 heal would be ungrounded (seq not in file/oldText) -> falls back to count rule -> block", () => {
		const src = `# a${FF}f1a\n`;
		expect(decideEdit([e(`# a${FF}f1a`, `# a${FF}f1a${FF}f5e`)], src).action).toBe("block");
	});
});

describe("D'. write count rule", () => {
	test("W1 existing corrupted \\b x1, write keeps x1 -> pass; x2 -> block", () => {
		expect(decideWrite(`a${BS}b`, `z${BS}`).action).toBe("pass");
		expect(decideWrite(`a${BS}b${BS}`, `z${BS}`).action).toBe("block");
	});
	test("W2 existing has ^L, write adds more plain ^L -> pass; dropped-u shaped -> block", () => {
		expect(decideWrite(`a\n${FF}\nb\n${FF}\n`, `a\n${FF}\n`).action).toBe("pass");
		expect(decideWrite(`a\n${FF}\n${FF}f08\n`, `a\n${FF}\n`).action).toBe("block");
	});
});

describe("C. truncated oldText / fuzzy mid-line", () => {
	const DOC = "- 第一项：说明文字\n- 第二项\nconst x = 1; // 注释\n";
	test("C1 prefix + space that exists verbatim mid-line → exact match, pass", () => {
		const d = decideEdit([e("- 第一项 ", "")], DOC.replace("第一项：", "第一项 ："));
		// exact match exists here ("- 第一项 " is a substring) → pi exact, not fuzzy → pass
		expect(d.action).toBe("pass");
	});
	test("C2 truncated prefix + \\t, not present verbatim → block", () => {
		const d = decideEdit([e("const x = 1; \t", "")], DOC);
		expect(d.action).toBe("block");
		if (d.action === "block") expect(d.category).toBe("truncated-midline");
	});
	test("C3 multi-line oldText whose LAST line is truncated with trailing ws → block", () => {
		expect(decideEdit([e("- 第二项\nconst x \t", "y")], DOC).action).toBe("block");
	});
	test("C4 trailing ws but match ends at line end (legit tolerance) → pass", () => {
		expect(decideEdit([e("- 第二项   ", "- 2")], DOC).action).toBe("pass");
	});
	test("C5 trailing ws, match at EOF without newline → pass", () => {
		expect(decideEdit([e("tail  ", "t")], "head\ntail").action).toBe("pass");
	});
	test("C6 trailing ws, fuzzy prefix occurs twice → pass (pi reports duplicate itself)", () => {
		expect(decideEdit([e("ab \t", "")], "abc\nabd\n").action).toBe("pass");
	});
	test("C7 trailing ws, nothing matches → pass (pi reports not found)", () => {
		expect(decideEdit([e("zzz \t", "")], DOC).action).toBe("pass");
	});
	test("C8 ideographic space U+3000 as the trailing 'ws' mid-line → block", () => {
		expect(decideEdit([e("- 第一项\u3000", "")], DOC).action).toBe("block");
	});
	test("C9 [edge] NBSP in file vs ASCII space in oldText mid-line → block", () => {
		expect(decideEdit([e("foo ", "X")], "foo\u00a0bar\n").action).toBe("block");
	});
	test("C10 wouldMatchMidLine not triggered when oldText has no trailing ws", () => {
		expect(wouldMatchMidLine(DOC, "- 第一项")).toBe(false);
	});
	test("C11 smart quotes elsewhere + trailing ws ending at line end → pass", () => {
		expect(decideEdit([e('say "hi" ', "x")], "say \u201chi\u201d\n").action).toBe("pass");
	});
	test("C12 reason never echoes the oldText", () => {
		const d = decideEdit([e("const x = 1; \t", "SECRET")], DOC);
		if (d.action === "block") { expect(d.reason).not.toContain("const x"); expect(d.reason).not.toContain("SECRET"); }
	});
});

describe("D. write", () => {
	test("D1 dropped-u in new file content → block with U+000C", () => {
		const d = decideWrite(`标题${FF}f08一）`, undefined);
		expect(d.action).toBe("block");
		if (d.action === "block") expect(d.codepoints).toEqual(["U+000C"]);
	});
	test("D2 NUL byte → block", () => expect(decideWrite("a\x00b", undefined).action).toBe("block"));
	test("D3 existing has \\x08 but new content adds \\x0c → block only U+000C", () => {
		const d = decideWrite(`x${BS}y${FF}z`, `old${BS}`);
		expect(d.action).toBe("block");
		if (d.action === "block") expect(d.codepoints).toEqual(["U+000C"]);
	});
	test("D4 CRLF / tabs / ESC → pass", () => expect(decideWrite("a\r\n\tb\x1b[1m", undefined).action).toBe("pass"));
	test("D5 reason position points at first NEW bad char, not an allowed one", () => {
		const d = decideWrite(`${BS}..${FF}`, `${BS}`);
		if (d.action === "block") expect(d.reason).toContain("第 4 个字符");
	});
});

describe("E. editNeedsContent (fast path)", () => {
	test("E1 CJK / emoji / fullwidth without ctrl → no read", () =>
		expect(editNeedsContent([e("（中文）😀", "：；")])).toBe(false));
	test("E2 trailing ws on a middle line only → no read", () =>
		expect(editNeedsContent([e("a  \nb", "c")])).toBe(false));
	test("E3 ctrl only in newText → read", () => expect(editNeedsContent([e("a", `b${FF}f08`)])).toBe(true));
});

describe("G. shadow detector (log only)", () => {
	const BSL = "\\"; // one backslash
	const esc = (hex: string) => `${BSL}u${hex}`;
	const kinds = (s: { kind: string; detail: string }[]) => s.map((x) => `${x.kind}:${x.detail}`);
	test("G1 CJK written as literal escape, file does not use escapes -> literal-u", () => {
		const t = `label: '${esc("53d1")}${esc("9001")}'`;
		expect(shadowCandidate(t)).toBe(true);
		expect(kinds(shadowScan("n", t, "plain file"))).toEqual(["literal-u:U+53D1", "literal-u:U+9001"]);
	});
	test("G2 ASCII escapes and invisible chars (BOM, ZWSP, NBSP) are ordinary code -> none", () => {
		const t = `x = '${esc("0041")}' + '${esc("FEFF")}' + '${esc("200b")}' + '${esc("00a0")}'`;
		expect(shadowScan("n", t, "")).toEqual([]);
	});
	test("G3 file already contains the same escape (case-insensitive) -> none", () => {
		expect(shadowScan("n", `s = '${esc("4E2D")}'`, `old = '${esc("4e2d")}'`)).toEqual([]);
	});
	test("G4 lone key-like word line absent from ref -> stray-line; present in ref -> none", () => {
		const t = "// note \ncontent \ntask\nreal();";
		expect(kinds(shadowScan("n", t, "real();"))).toEqual(["stray-line:content", "stray-line:task"]);
		expect(shadowScan("n", t, "content\ntask")).toEqual([]);
	});
	test("G5 key-like word inside a line is not a stray line", () => {
		const t = "const task = 1;\nreturn content;\n  task: 3,";
		expect(shadowCandidate(t)).toBe(false);
		expect(shadowScan("n", t, "")).toEqual([]);
	});
	test("G6 candidate check is stable across repeated calls (no lastIndex leak)", () => {
		const t = `a ${esc("62a5")}`;
		for (let i = 0; i < 3; i++) {
			expect(shadowCandidate(t)).toBe(true);
			expect(shadowScan("n", t, "").length).toBe(1);
		}
	});
	test("G7 plain CJK text (no escapes, no stray lines) is not a candidate", () => {
		expect(shadowCandidate(String.fromCodePoint(0x4e2d, 0x6587) + " text")).toBe(false);
	});
	test("G8 hanzi outside GB2312 new to the file -> rare-hanzi (real history cases U+5F7D, U+5226)", () => {
		const cp = (...c: number[]) => String.fromCodePoint(...c);
		const t = cp(0x5173, 0x8054, 0x5f7d, 0x6807) + " " + cp(0x8bbe, 0x5226);
		expect(shadowCandidate(t)).toBe(true);
		expect(kinds(shadowScan("n", t, ""))).toEqual(["rare-hanzi:U+5F7D", "rare-hanzi:U+5226"]);
	});
	test("G9 rare hanzi already used by the file (e.g. traditional text) -> none", () => {
		const trad = String.fromCodePoint(0x5104); // not in GB2312
		expect(shadowScan("n", `${trad}1`, `old ${trad}`)).toEqual([]);
	});
});

