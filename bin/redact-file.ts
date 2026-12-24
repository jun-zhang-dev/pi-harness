// redact-file <文件>…：把文件里的密钥就地换成 [REDACTED-<类别>]。pi-worker 每次会话结束后对事件流与 err.log 调它。
//   起因（实测）：`pi --mode json` 的流式更新（tool_execution_update）不经过 cred-guard 的 tool_result，密钥会以明文留在 run.jsonl 里。
//   规则只用 pi-extensions/cred-guard 那一份（core.ts 识别与替换、known.ts 本机已知密钥）；这里只管按行读写。
//   JSON 行：逐个字符串解码后识别，有命中才重新编码；其余字节（数字写法、键序、空白）原样，仍是合法 JSON。
//   其他行（err.log）：连续的非 JSON 行合在一起识别（PEM 私钥跨行），行数不变。
//   没有命中的文件不写（内容与修改时间不变）；有命中的写同目录临时文件（同权限）再改名替换。
// 退出码：0 都处理完（含没有命中）；1 有文件没处理成（该文件原样，其余照做）；2 用法错。PI_CRED_GUARD=0 时不做事，stderr 说一行。
import { closeSync, fchmodSync, fstatSync, openSync, readSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { redactText } from "../pi-extensions/cred-guard/core.ts";
import { credGuardOff, knownSecrets } from "../pi-extensions/cred-guard/known.ts";

const CHUNK = 4 << 20;
const NL = 10;
const decoder = new TextDecoder(), encoder = new TextEncoder();

function isJson(line: string): boolean {
	if (!/^\s*[{["]/.test(line)) return false;
	try {
		JSON.parse(line);
		return true;
	} catch {
		return false;
	}
}

type Redact = (text: string) => string;

/** 字符串从 open 处的引号开始，返回收尾引号的位置：前面有偶数个反斜杠的才是。 */
function closingQuote(line: string, open: number): number {
	for (let q = line.indexOf('"', open + 1); ; q = line.indexOf('"', q + 1)) {
		let n = q;
		while (line[n - 1] === "\\") n--;
		if ((q - n) % 2 === 0) return q;
	}
}

/** 合法 JSON 里双引号只作字符串的定界，按它切出每个字符串。不用正则：JSC 在几 MB 的字符串上会直接当作不匹配。 */
function redactJson(line: string, redact: Redact): string {
	let out = "", at = 0;
	for (let open = line.indexOf('"'); open >= 0; ) {
		const end = closingQuote(line, open) + 1, raw = line.slice(open, end);
		const text = raw.includes("\\") ? (JSON.parse(raw) as string) : raw.slice(1, -1);
		const clean = redact(text);
		if (clean !== text) {
			out += line.slice(at, open) + JSON.stringify(clean);
			at = end;
		}
		open = line.indexOf('"', end);
	}
	return at ? out + line.slice(at) : line;
}

function concat(parts: Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/** 逐行给出原字节（含行尾换行；最后一行可能没有）；不把整个文件读进内存。 */
function* lines(fd: number): Generator<Uint8Array> {
	let rest: Uint8Array[] = [];
	for (;;) {
		const buf = new Uint8Array(CHUNK);
		const chunk = buf.subarray(0, readSync(fd, buf, 0, CHUNK, null));
		if (!chunk.length) break;
		let at = 0;
		for (let nl = chunk.indexOf(NL); nl >= 0; nl = chunk.indexOf(NL, at)) {
			yield concat([...rest, chunk.subarray(at, nl + 1)]);
			rest = [];
			at = nl + 1;
		}
		if (at < chunk.length) rest.push(chunk.subarray(at));
	}
	if (rest.length) yield concat(rest);
}

function writeAll(fd: number, b: Uint8Array): void {
	for (let at = 0; at < b.length; ) at += writeSync(fd, b, at);
}

/** 第一处命中才建临时文件，并补上前面没变的部分。 */
class Output {
	private fd: number | undefined;
	private pending: Uint8Array[] = [];
	private pendingBytes = 0;
	private same = 0; // 建临时文件之前已确认没变的字节数
	readonly tmp: string;
	constructor(private path: string, private src: number, private mode: number) {
		this.tmp = join(dirname(path), `.${basename(path)}.redact-${process.pid}`);
	}
	put(b: Uint8Array, changed: boolean): void {
		if (this.fd === undefined) {
			if (!changed) {
				this.same += b.length;
				return;
			}
			this.fd = openSync(this.tmp, "wx", 0o600);
			fchmodSync(this.fd, this.mode);
			this.copyHead(this.fd);
		}
		this.pending.push(b);
		this.pendingBytes += b.length;
		if (this.pendingBytes >= CHUNK) this.flush(this.fd);
	}
	private copyHead(fd: number): void {
		const buf = new Uint8Array(CHUNK);
		for (let at = 0; at < this.same; ) {
			const n = readSync(this.src, buf, 0, Math.min(CHUNK, this.same - at), at);
			if (n === 0) throw new Error("读的过程中文件变短了");
			writeAll(fd, buf.subarray(0, n));
			at += n;
		}
	}
	private flush(fd: number): void {
		writeAll(fd, concat(this.pending));
		this.pending = [];
		this.pendingBytes = 0;
	}
	commit(): void {
		if (this.fd === undefined) return;
		this.flush(this.fd);
		closeSync(this.fd);
		this.fd = undefined;
		renameSync(this.tmp, this.path);
	}
	abandon(): void {
		if (this.fd === undefined) return;
		closeSync(this.fd);
		rmSync(this.tmp, { force: true });
	}
}

function redactFile(given: string): void {
	const path = realpathSync(given); // resume-last.jsonl 是软链：换掉它指向的文件，不换软链本身
	const src = openSync(path, "r");
	try {
		const st = fstatSync(src);
		if (!st.isFile()) throw new Error("不是普通文件");
		const known = knownSecrets();
		const out = new Output(path, src, st.mode & 0o7777);
		let block: Uint8Array[] = [];
		const flushText = () => {
			if (!block.length) return;
			const before = block.map((b) => decoder.decode(b));
			const after = redactText(before.join(""), known, true).text.split("\n");
			block.forEach((b, i) => {
				const line = (after[i] ?? "") + (b[b.length - 1] === NL ? "\n" : "");
				const changed = line !== before[i];
				out.put(changed ? encoder.encode(line) : b, changed);
			});
			block = [];
		};
		try {
			for (const b of lines(src)) {
				const line = decoder.decode(b);
				if (!isJson(line)) {
					block.push(b);
					continue;
				}
				flushText();
				const after = redactJson(line, (t) => redactText(t, known).text);
				const changed = after !== line;
				out.put(changed ? encoder.encode(after) : b, changed);
			}
			flushText();
			out.commit();
		} catch (e) {
			out.abandon();
			throw e;
		}
	} finally {
		closeSync(src);
	}
}

const files = process.argv.slice(2);
if (!files.length || files[0]?.startsWith("-")) {
	console.error("用法：redact-file <文件>…");
	process.exit(files[0] === "-h" || files[0] === "--help" ? 0 : 2);
}
if (credGuardOff()) {
	console.error("redact-file: PI_CRED_GUARD=0，没有打码");
	process.exit(0);
}
// 停任务时整棵进程树都会收到信号：已经开始就做完（几秒内），不留下明文和半截临时文件
for (const s of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(s, () => {});
for (const f of files) {
	try {
		redactFile(f);
	} catch (e) {
		const code = (e as { code?: unknown }).code;
		console.error(`redact-file: ${f} 没有打码：${typeof code === "string" ? code : e instanceof Error ? e.message : String(e)}`);
		process.exitCode = 1;
	}
}
