// 够 proto/ 用的 JSON Schema 2020-12 子集校验器（不引依赖）；遇到没实现的关键字直接抛错，不会悄悄放过。
type Schema = Record<string, unknown>;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

export function validate(root: Schema, value: unknown): string[] {
	const walk = (s: Schema, v: unknown, at: string): string[] => {
		const e: string[] = [];
		const bad = (m: string) => e.push(`${at || "$"} ${m}`);
		for (const [k, a] of Object.entries(s)) {
			switch (k) {
				case "$schema": case "title": case "$defs": case "then": case "else": break;
				case "$ref": {
					const hit = String(a).replace("#/", "").split("/").reduce<unknown>((o, p) => (isObj(o) ? o[p] : undefined), root);
					if (!isObj(hit)) throw new Error(`$ref 找不到：${a}`);
					e.push(...walk(hit, v, at)); break;
				}
				case "type": if (![a].flat().some((t) => t === typeOf(v) || (t === "number" && typeof v === "number"))) bad(`类型不是 ${a}`); break;
				case "enum": if (!(a as unknown[]).some((x) => same(x, v))) bad(`不在枚举里：${JSON.stringify(v)}`); break;
				case "const": if (!same(a, v)) bad(`不等于 ${JSON.stringify(a)}`); break;
				case "minLength": if (typeof v === "string" && [...v].length < Number(a)) bad("太短"); break;
				case "minimum": if (typeof v === "number" && v < Number(a)) bad("太小"); break;
				case "maximum": if (typeof v === "number" && v > Number(a)) bad("太大"); break;
				case "required": if (isObj(v)) for (const n of a as string[]) if (!(n in v)) bad(`缺 ${n}`); break;
				case "properties": if (isObj(v)) for (const [n, p] of Object.entries(a as Record<string, Schema>)) if (n in v) e.push(...walk(p, v[n], `${at}.${n}`)); break;
				case "additionalProperties": {
					if (a !== false) throw new Error("additionalProperties 只支持 false");
					if (isObj(v)) for (const n of Object.keys(v)) if (!(n in ((s.properties ?? {}) as object))) bad(`多出 ${n}`);
					break;
				}
				case "items": if (Array.isArray(v)) v.forEach((x, i) => e.push(...walk(a as Schema, x, `${at}[${i}]`))); break;
				case "uniqueItems": if (a && Array.isArray(v) && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) bad("有重复项"); break;
				case "contains": if (Array.isArray(v) && !v.some((x) => !walk(a as Schema, x, at).length)) bad(`不含 ${JSON.stringify(a)}`); break;
				case "not": if (!walk(a as Schema, v, at).length) bad("命中 not"); break;
				case "allOf": for (const x of a as Schema[]) e.push(...walk(x, v, at)); break;
				case "if": {
					const next = (walk(a as Schema, v, at).length ? s.else : s.then) as Schema | undefined;
					if (next) e.push(...walk(next, v, at));
					break;
				}
				default: throw new Error(`没实现的关键字 ${k}`);
			}
		}
		return e;
	};
	return walk(root, value, "");
}
