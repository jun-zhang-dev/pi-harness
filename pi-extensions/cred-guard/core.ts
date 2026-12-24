/**
 * cred-guard 的纯函数部分（不碰 pi / 文件系统，便于测试）。
 * 识别文本里"像真密钥"的字面量，以及本机已知密钥的值（值从哪来见 known.ts）；占位符（sk-xxxx、sk-...、sk-${KEY}、Bearer $TOKEN、正则字面量）放行。
 */
export type Finding = {
	kind: string;
	/** 整个命中的起点（Bearer 含 "Bearer " 前缀） */
	index: number;
	/** 该换掉的区间 [start, end)：Bearer 只含后面的值，PEM 含到 END 行（没有 END 就到文本末尾） */
	start: number;
	end: number;
};

type Rule = {
	kind: string | ((hit: string) => string);
	/** 密钥前缀（正则片段，含前置边界） */
	head: string;
	/** 正文允许的字符与长度 */
	chars: string;
	len: string;
	/** 正文之后的边界（可省） */
	tail?: string;
	/** 打码时前缀要保留（Bearer 是协议词，不是密钥的一部分） */
	keepHead?: true;
};

// 前置边界：避免 risk-…、mask-… 这类单词中间的 "sk-" 命中
const B = "(?<![A-Za-z0-9_])";

/** 识别规则只有这一份：拦参数（findSecrets）与输出打码（redactText）共用。 */
const RULES: Rule[] = [
	{
		kind: (hit) => (hit.startsWith("sk-proj-") ? "openai-project-key(sk-proj-)" : hit.startsWith("sk-ant-") ? "anthropic-key(sk-ant-)" : "sk-key(sk-)"),
		head: `${B}sk-`, chars: "[A-Za-z0-9_-]", len: "{24,}",
	},
	{ kind: "github-token(ghp_)", head: `${B}ghp_`, chars: "[A-Za-z0-9]", len: "{30,}" },
	{ kind: "github-fine-grained-pat(github_pat_)", head: `${B}github_pat_`, chars: "[A-Za-z0-9_]", len: "{30,}" },
	{ kind: "slack-token(xox?-)", head: `${B}xox[abposr]-`, chars: "[A-Za-z0-9-]", len: "{10,}" },
	{ kind: "aws-access-key(AKIA)", head: "(?<![0-9A-Za-z])AKIA", chars: "[0-9A-Z]", len: "{16}", tail: "(?![0-9A-Za-z])" },
	// 真 key 是 AIza + 35 位；放宽到 ≥30（验收样例只有 34 位，宽一点也不会误伤占位符）
	{ kind: "google-api-key(AIza)", head: `${B}AIza`, chars: "[0-9A-Za-z_-]", len: "{30,}" },
	{ kind: "bearer-literal(Bearer …)", head: "\\bBearer[ \\t]+(?![$<])", chars: "[A-Za-z0-9._~+/=-]", len: "{24,}", keepHead: true },
];
const FULL = RULES.map((r) => new RegExp(`${r.head}(${r.chars}${r.len})${r.tail ?? ""}`, "g"));
// 被上游截成半截的同一批密钥：前缀 + ≥8 个字符，且紧跟截断标记（见 CUT）
const HALF = RULES.map((r) => new RegExp(`${r.head}(${r.chars}{8,})`, "g"));

const PEM_KIND = "private-key(PEM)";
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/** 宿主与扩展截断时留下的标记：grep 的 `... [truncated]`、bash 的 `[... N bytes omitted ...]`、codemode 与本仓库的 `…`。 */
const CUT_ANY = /…|\.\.\. ?\[truncated\]|\[\.\.\. \d/;
const CUT_HERE = /…|\.\.\. ?\[truncated\]|\s{0,2}\[\.\.\. \d/y;

/** 不同字符是否达到 n 个；够了就停，正文可能有 1 MB。 */
function distinct(body: string, n: number): boolean {
	const seen = new Set<string>();
	for (const c of body) if (seen.add(c).size >= n) return true;
	return false;
}

/** 占位符判定：真密钥正文同时含数字和字母，且不同字符 ≥8 个。 */
function looksReal(body: string): boolean {
	return /[0-9]/.test(body) && /[A-Za-z]/.test(body) && distinct(body, 8);
}

/** 半截正文太短，凑不齐 looksReal 的条件；只排除 xxxx 占位和全小写的普通单词。 */
function looksRealHalf(body: string): boolean {
	return /[0-9A-Z]/.test(body) && distinct(body, 5);
}

function* matches(re: RegExp, text: string): Generator<RegExpExecArray> {
	re.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) yield m;
}

function finding(r: Rule, m: RegExpExecArray, body: string): Finding {
	const bodyAt = m.index + m[0].length - m[1]!.length;
	return { kind: typeof r.kind === "string" ? r.kind : r.kind(m[0]), index: m.index, start: r.keepHead ? bodyAt : m.index, end: bodyAt + body.length };
}

// ---------- 已知密钥（按值） ----------

export type Known = { name: string; value: string };
/** halves = 连同"被上游截断、只剩前半截"的一起找。 */
export type KnownMatcher = (text: string, halves: boolean) => Finding[];

const HEAD = 8;
/** 名字本身就说明是密钥的（环境变量只取这些）。 */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/;

/** 这个值要不要按值匹配。宁可漏掉不像密钥的：误收一个路径或网址，会把正常输出到处打码。 */
export function isKnownSecret({ name, value }: Known): boolean {
	if (value.length < 16 || value.includes("$") || /_(ID|URL|HOST|REGION)$/.test(name)) return false;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/|^(~|\.{1,2})?\//.test(value)) return false;
	if (looksReal(value)) return true;
	if (value.length < 24) return false;
	// looksReal 要求同时有数字和字母，漏两种真密钥：纯数字或字符重复较多的十六进制串（distinct 排除全 0 之类的占位）；
	// 全是大小写字母的 token（Hugging Face 就是），这种只在名字也说明是密钥时才收
	if (/^[0-9a-f]+$/i.test(value)) return distinct(value, 5);
	return SECRET_NAME.test(name) && /^\w+$/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) && distinct(value, 12);
}

/** 用各值开头 8 个字符拼成一条正则扫一遍，命中处再比全值；逐个值 indexOf 在 1 MB 上慢几倍。 */
export function compileKnown(entries: Known[]): KnownMatcher {
	const byHead = new Map<string, Known[]>();
	const seen = new Set<string>();
	for (const k of [...entries].sort((a, b) => b.value.length - a.value.length)) {
		if (seen.has(k.value)) continue; // 同一个值有多个名字时用先读到的
		seen.add(k.value);
		const head = k.value.slice(0, HEAD);
		byHead.set(head, [...(byHead.get(head) ?? []), k]);
	}
	if (!byHead.size) return () => [];
	const re = new RegExp([...byHead.keys()].map((h) => h.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join("|"), "g");
	return (text, halves) => {
		const out: Finding[] = [];
		for (const m of matches(re, text)) {
			const at = m.index;
			const group = byHead.get(m[0])!; // 已按长度从长到短
			const full = group.find((k) => text.startsWith(k.value, at));
			const hit = full ? { k: full, n: full.value.length } : halves ? halfKnown(group, text, at) : undefined;
			re.lastIndex = at + (hit?.n ?? 1);
			if (hit) out.push({ kind: `known:${hit.k.name}`, index: at, start: at, end: at + hit.n });
		}
		return out;
	};
}

function halfKnown(group: Known[], text: string, at: number): { k: Known; n: number } | undefined {
	for (const k of group) {
		let n = HEAD;
		while (n < k.value.length && text[at + n] === k.value[n]) n++;
		CUT_HERE.lastIndex = at + n;
		if (CUT_HERE.test(text) && looksRealHalf(k.value.slice(0, n))) return { k, n };
	}
	return undefined;
}

// ---------- 查找与替换 ----------

/** 有重叠的区间合成一处。起点相同时：已知密钥 > 自身前缀也在区间里的规则（sk-…）> Bearer。 */
function merge(found: Finding[]): Finding[] {
	const rank = (f: Finding) => (f.kind.startsWith("known:") ? 0 : 1);
	found.sort((a, b) => a.start - b.start || rank(a) - rank(b) || b.index - a.index);
	const spans: Finding[] = [];
	for (const f of found) {
		const last = spans[spans.length - 1];
		if (last && f.start < last.end) last.end = Math.max(last.end, f.end);
		else spans.push({ ...f });
	}
	return spans;
}

/** 按格式识别，给了 known 时再按值识别。 */
export function findSecrets(text: string, known?: KnownMatcher): Finding[] {
	return merge([...findByFormat(text), ...(known?.(text, false) ?? [])]);
}

function findByFormat(text: string): Finding[] {
	const out: Finding[] = [];
	if (!text) return out;
	RULES.forEach((r, i) => {
		for (const m of matches(FULL[i]!, text)) if (looksReal(m[1]!)) out.push(finding(r, m, m[1]!));
	});
	PEM_BEGIN.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = PEM_BEGIN.exec(text))) {
		PEM_END.lastIndex = PEM_BEGIN.lastIndex;
		const end = PEM_END.exec(text) ? PEM_END.lastIndex : text.length;
		out.push({ kind: PEM_KIND, index: m.index, start: m.index, end });
		PEM_BEGIN.lastIndex = end;
	}
	return out;
}

/** 只在打码时用：拦参数不看半截，免得改变拦截范围。 */
function findHalves(text: string): Finding[] {
	const out: Finding[] = [];
	if (!CUT_ANY.test(text)) return out;
	RULES.forEach((r, i) => {
		for (const m of matches(HALF[i]!, text)) {
			const body = m[1]!;
			// Bearer 的字符集含 "."，会把截断标记的省略号吞进来
			let n = body.length;
			while (n > 0 && body[n - 1] === ".") n--;
			const f = finding(r, m, body.slice(0, n));
			CUT_HERE.lastIndex = f.end;
			if (n >= 8 && CUT_HERE.test(text) && looksRealHalf(body.slice(0, n))) out.push(f);
		}
	});
	return out;
}

/**
 * 把密钥换成 [REDACTED-<类别>]，前后文字原样保留；没有命中时返回同一个字符串。重复调用结果不变。
 * keepLines：跨行的命中（PEM）换掉后补回同样多的换行，行数不变。
 */
export function redactText(text: string, known?: KnownMatcher, keepLines = false): { text: string; kinds: string[] } {
	const spans = merge([...findByFormat(text), ...findHalves(text), ...(known?.(text, true) ?? [])]);
	if (!spans.length) return { text, kinds: [] };
	let out = "", at = 0;
	for (const s of spans) {
		out += `${text.slice(at, s.start)}[REDACTED-${s.kind}]`;
		if (keepLines) out += "\n".repeat(text.slice(s.start, s.end).split("\n").length - 1);
		at = s.end;
	}
	return { text: out + text.slice(at), kinds: spans.map((s) => s.kind) };
}

/** 拦截理由：只报类别和出路，绝不回显密钥正文。 */
/** 把文字发给别人的工具 → 要查的参数。发到群里、别的会话就收不回了。 */
export const SEND_TOOLS: Readonly<Record<string, readonly string[]>> = {
	feishu_send: ["text"],
	session_send: ["text", "quote"],
};

export function blockReason(findings: Finding[], tool: string): string {
	const kinds = [...new Set(findings.map((f) => f.kind))].join("、") || "未知";
	if (tool in SEND_TOOLS)
		return (
			`[cred-guard] 没有发出：${tool} 的正文里有疑似明文密钥（类别：${kinds}，共 ${findings.length} 处）。发出去对方就看得到，收不回来。` +
			`出路：去掉密钥，只说它放在哪、叫什么名字；对方确实要用，请用户本人用别的方式给。` +
			`不要换个写法（拆分、编码、放进附件或文档）再发——这条守卫没有放行标记；若确属误判（占位符、测试数据），改成 \`<token>\` 这类占位符。`
		);
	return (
		`[cred-guard] 已拦截这次 ${tool} 调用：参数里有疑似明文密钥（类别：${kinds}，共 ${findings.length} 处）。` +
		`工具调用的命令和参数会原样进 session 日志，bash 命令还会出现在进程表（ps）和远端 shell history 里，写进去就算泄露。` +
		`出路：请用户自己把 key 写进文件（如 ~/.config/… 下 chmod 600 的文件）；或让用户复制 key 后用 \`pbpaste > 文件\` / \`pbpaste | 命令\` 落地，` +
		`密钥不经过你的上下文；脚本和命令里一律用 \`$VAR\` / \`$(cat 文件)\` 引用。` +
		`不要换个写法（拆分、编码）再试——这条守卫没有放行标记；若确属误判（占位符、测试数据），把字面量改成拼接或占位符。`
	);
}
