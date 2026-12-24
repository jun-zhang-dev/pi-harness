import { expect, mock, test } from "bun:test";
mock.module("typebox", () => ({ Type: { Object: (p: any) => ({ type: "object", properties: p }), String: (o: any = {}) => ({ type: "string", ...o }), Boolean: (o: any = {}) => ({ type: "boolean", ...o }), Optional: (x: any) => x } }));
const mod = await import("./index.ts");

test("feishu_send 结果三值分类：message_id=sent，明确拒绝=not_sent，其余未知", () => {
	expect(mod.explicitNotSent(1, '{"ok":false,"error":{"code":999,"message":"invalid parameter"}}', "", { ok: false, error: { code: 999 } })).toBe(true);
	expect(mod.explicitNotSent(1, "", "connect ETIMEDOUT", null)).toBe(false);
});

test("结果未知先按正文指纹、本人发送者和时间对账；找到才按 sent", () => {
	const m = { id: "om-audit", ms: 10_005, senderId: "ou-me", senderName: "我", type: "text", content: "同一正文", deleted: false };
	expect(mod.findReconciledMessage([m], "同一正文", "ou-me", 10_000)?.id).toBe("om-audit");
	expect(mod.findReconciledMessage([m], "同一正文", "ou-other", 10_000)).toBeUndefined();
	expect(mod.findReconciledMessage([m], "不同正文", "ou-me", 10_000)).toBeUndefined();
});

test("幂等键由目标、reply_to、in_thread、正文推导，重复内容同键且不使用 toolCallId", () => {
	const a = mod.feishuIdempotencyKey("oc-x", "om-r", true, "正文");
	expect(a).toBe(mod.feishuIdempotencyKey("oc-x", "om-r", true, "正文"));
	expect(a).not.toBe(mod.feishuIdempotencyKey("oc-x", "om-r", false, "正文"));
	expect(a).toHaveLength(50);
});
