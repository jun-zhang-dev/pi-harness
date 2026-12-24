// bun test pi-extensions/edit-arg-guard/core.test.ts —— 用例取自 2026-09-30 本机会话里的真实坏参数
import { expect, test } from "bun:test";
import { decideEdit, decideWrite, editNeedsContent, repairDroppedU } from "./core.ts";

const LINE = "- ~~CoT 在低成本档位上监控最不可靠~~ 的假设（下一条）09-30 得到部分一手支持：便宜价位";
const DOC = `# t\n\n${LINE}\n- 其他\n最新观察：2026-09-29**（第六样本：Claude Sonnet 5.5）\n`;

test("真实事故：末尾截成 \\t 的 oldText 会被 pi 模糊匹配到行中间 → 拒收", () => {
	const d = decideEdit([{ oldText: "- ~~CoT \t", newText: "" }], DOC);
	expect(d.action).toBe("block");
	if (d.action === "block") {
		expect(d.category).toBe("truncated-midline");
		expect(d.reason).not.toContain("CoT"); // 不回显参数内容
	}
});

test("以换行结尾的截断 oldText：pi 自己会报找不到，放行给 pi", () => {
	expect(decideEdit([{ oldText: "- ~~CoT \t\n", newText: "" }], DOC).action).toBe("pass");
});

test("合法的行尾空白容错（匹配终点在行尾）→ 放行", () => {
	expect(decideEdit([{ oldText: "- 其他  ", newText: "- 改" }], DOC).action).toBe("pass");
});

test("真实事故：丢 u 且被截断（\\x0cf08\\x0cf）→ 还原不完整 → 拒收，只报码位", () => {
	const d = decideEdit([{ oldText: "2026-09-29**\x0cf08\x0cf", newText: "x" }], DOC);
	expect(d.action).toBe("block");
	if (d.action === "block") {
		expect(d.codepoints).toEqual(["U+000C"]);
		expect(d.reason).not.toContain("2026-09-29");
	}
});

test("完整的丢 u（\\x0cf08 → （）且还原后唯一命中 → 还原放行，newText 同步还原", () => {
	const d = decideEdit([{ oldText: "2026-09-29**\x0cf08第六样本", newText: "2026-09-30**\x0cf08第七样本" }], DOC);
	expect(d.action).toBe("repair");
	if (d.action === "repair") {
		expect(d.edits[0].oldText).toBe("2026-09-29**（第六样本");
		expect(d.edits[0].newText).toBe("2026-09-30**（第七样本");
	}
});

test("韩文 \\b 形态：\\x08 + b0b4 之外的 3 位 → U+Bxxx", () => {
	expect(repairDroppedU("\x080b4")).toBe("\ub0b4");
});

test("还原出非字符（\\x0cfff → U+FFFF）→ 不还原", () => {
	expect(repairDroppedU("# \x0cfff")).toBeUndefined();
});

test("oldText 干净、newText 丢 u，且还原字符在文件里出现过 → 还原", () => {
	const d = decideEdit([{ oldText: "- 其他", newText: "- 其他\x0cf1a补充" }], DOC);
	expect(d.action).toBe("repair");
	if (d.action === "repair") expect(d.edits[0].newText).toBe("- 其他：补充");
});

test("newText 丢 u，但还原字符在文件和 oldText 里都没出现 → 拒收（无旁证不猜）", () => {
	expect(decideEdit([{ oldText: "- 其他", newText: "- 其他\x0cf5e" }], DOC).action).toBe("block");
});

test("newText 里裸的 \\x08 退格（非丢 u 形态）→ 拒收", () => {
	const d = decideEdit([{ oldText: "- 其他", newText: "// \x08\x08\n" }], DOC);
	expect(d.action).toBe("block");
});

test("文件里本来就有换页符 ^L，oldText 原样带它 → 放行", () => {
	const src = "int a;\n\x0cdef b;\n";
	expect(decideEdit([{ oldText: "\x0cdef b;", newText: "\x0cdef c;" }], src).action).toBe("pass");
});

test("文件不存在 → 放行交给 pi 报错", () => {
	expect(decideEdit([{ oldText: "\x0cf08", newText: "" }], undefined).action).toBe("pass");
});

test("绝大多数调用不需要读文件", () => {
	expect(editNeedsContent([{ oldText: "foo\n", newText: "bar" }])).toBe(false);
	expect(editNeedsContent([{ oldText: "（中文）", newText: "中文：" }])).toBe(false);
	expect(editNeedsContent([{ oldText: "foo \t", newText: "bar" }])).toBe(true);
});

test("write：新引入控制字符拒收；已有文件里本来就有的放行；ESC 放行", () => {
	expect(decideWrite("a\x08b", undefined).action).toBe("block");
	expect(decideWrite("a\x0cb", "old\x0c").action).toBe("pass");
	expect(decideWrite("\x1b[31mred\x1b[0m\n", undefined).action).toBe("pass");
});
