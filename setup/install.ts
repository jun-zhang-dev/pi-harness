// 安装、检查、卸载。经 ./install、./uninstall 进来，不直接跑。
//   install [--with feishu,skills] [--yes] [--dry-run]    install --check    uninstall [--yes]
// 做法：扩展、skill、命令都用软链接指回本仓库，所以 git pull 就是升级。已经有同名东西的位置一律不动、只说明。
// 记账在 <Pi 目录>/pi-harness.json：装了哪些链接、为此新建了哪些目录。先记账再动手，所以中途断了重跑或卸载都收得干净；
//   卸载只删记过账、并且现在还指着我们的那些。账里不写时间，重复安装结果逐字节相同。
// 退出码：0 成了；1 缺必需的软件、检查没过、有任务在跑不能卸；2 用法错。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const REPO = dirname(import.meta.dir), HOME = homedir();
const AGENT = process.env.PI_CODING_AGENT_DIR || join(HOME, ".pi/agent"), BIN = join(HOME, ".local/bin");
const CACHE = process.env.XDG_CACHE_HOME || join(HOME, ".cache");
const LEDGER = join(AGENT, "pi-harness.json"), RULES = join(AGENT, "AGENTS.md"), RULES_BESIDE = join(AGENT, "AGENTS.pi-harness.md");
const PI_TESTED = "1.11.0";

/** background 不用选：Rust、tmux、新 bash 都有就装，没有就跳过并说明。 */
type Group = "core" | "background" | "feishu" | "skills";
const OPTIONAL = ["feishu", "skills"] as const;
const PIECES: Record<Group, { extensions: string[]; skills: string[]; commands: string[] }> = {
	core: {
		extensions: ["auto-checkpoint", "bash3-guard", "browser-guard", "bsd-guard", "compact-tool-output", "cred-guard", "edit-arg-guard", "handoff",
			"memory-checkpoint", "pipefail-guard", "session-mail", "timeout-guard", "worker-guard"],
		skills: ["headless-cli"],
		commands: ["hist", "pi-ok", "pmap"],
	},
	background: { extensions: ["job-notify"], skills: ["dispatch"], commands: ["bgjob", "pi-worker", "obligations-check", "ptest", "test-guard"] },
	feishu: { extensions: ["feishu-link"], skills: [], commands: [] },
	skills: { extensions: [], skills: ["anchor-audit", "coding-discipline", "formal-check"], commands: [] },
};
/** 编译 Rust 程序时会建的缓存目录；装之前没有的，卸载时一起删。 */
const CACHES = ["bgjob", "pi-worker", "pi-harness"].map((n) => join(CACHE, n));

type Link = { path: string; target: string };
type Ledger = { repo: string; groups: Group[]; links: Link[]; dirs: string[]; caches: string[]; rules: { path: string; sha: string } | null };

const say = (line = ""): void => console.log(line);
const short = (path: string): string => (path === HOME || path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path);
const present = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };
const linkOf = (path: string): string | null => { try { return readlinkSync(path); } catch { return null; } };
const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const quoted = (path: string): string => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

function linksOf(group: Group): Link[] {
	const p = PIECES[group];
	return [
		...p.extensions.map((n) => ({ path: join(AGENT, "extensions", n), target: join(REPO, "pi-extensions", n) })),
		...p.skills.map((n) => ({ path: join(AGENT, "skills", n), target: join(REPO, "skills", n) })),
		...p.commands.map((n) => ({ path: join(BIN, n), target: join(REPO, "bin", n) })),
	];
}

function readLedger(): Ledger | null {
	if (!existsSync(LEDGER)) return null;
	const bad = (): never => { console.error(`安装记录 ${short(LEDGER)} 读不懂，可能被改过。为免误删，先停下：请把它改回来，或手工删掉指向 ${REPO} 的链接后再删掉它。`); process.exit(1); };
	try {
		const d = JSON.parse(readFileSync(LEDGER, "utf8")) as Partial<Ledger>;
		if (typeof d.repo !== "string" || ![d.groups, d.links, d.dirs, d.caches].every(Array.isArray)) return bad();
		return { repo: d.repo, groups: d.groups ?? [], links: d.links ?? [], dirs: d.dirs ?? [], caches: d.caches ?? [], rules: d.rules ?? null };
	} catch { return bad(); }
}
function writeLedger(l: Ledger): void {
	writeFileSync(`${LEDGER}.tmp`, `${JSON.stringify(l, null, 2)}\n`);
	renameSync(`${LEDGER}.tmp`, LEDGER);
}

type Dep = { name: string; state: string; version: string; need: string };
function deps(): Dep[] {
	const p = spawnSync(join(REPO, "setup/deps.sh"), ["--tsv"], { encoding: "utf8", timeout: 120_000 });
	return p.stdout.trim().split("\n").map((l) => l.split("\t")).map(([name = "", state = "", version = "", , need = ""]) => ({ name, state, version, need }));
}
const older = (a: string, b: string): boolean => {
	const [x, y] = [a, b].map((v) => v.split(".").map(Number));
	for (let i = 0; i < 3; i++) if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) < (y?.[i] ?? 0);
	return false;
};

/** 少了什么，后台任务就装不上；空串是能装。 */
const backgroundGap = (all: Dep[]): string => all.filter((d) => d.need === "background" && d.state !== "ok").map((d) => (d.name === "rust" ? "Rust" : d.name) + (d.state === "old" ? `（现在的 ${d.version} 太旧）` : "")).join("、");
const fixCommand = (all: Dep[]): string => spawnSync(join(REPO, "setup/deps.sh"), ["--fix", ...all.filter((d) => d.need === "background" && d.state !== "ok").map((d) => d.name)], { encoding: "utf8" }).stdout.trim();
function explainGap(gap: string, all: Dep[]): void {
	say(`没装后台任务和派活（bgjob、pi-worker、完成通知）：缺 ${gap}。`);
	say("  影响：不能把跑很久的活放到后台，也不能派一个会话去独立干活。其余功能照常。");
	say("  以后补装：把下面这段复制到终端里执行，装完再跑一次 ./install。");
	say(`\n${fixCommand(all)}\n`);
}

/** 第一次调用时会编译；已经编好的立刻返回。 */
function compile(): string {
	for (const name of ["bgjob", "pi-worker"]) {
		const p = spawnSync(join(REPO, "bin", name), ["-h"], { encoding: "utf8", timeout: 1_800_000, stdio: ["ignore", "pipe", "pipe"] });
		if (p.status !== 0) return `${name} 没编译成：${(p.stderr || p.error?.message || "没有说明").trim().split("\n").slice(-6).join("\n    ")}`;
	}
	return "";
}

/** 从 path 的上一级往上，现在还不存在的目录，外层在前。 */
function missingDirs(path: string): string[] {
	const out: string[] = [];
	for (let d = dirname(path); !present(d) && d !== dirname(d); d = dirname(d)) out.unshift(d);
	return out;
}

const RULE_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
/** 规则模板放哪：用户没有自己的全局规则就放成 AGENTS.md（复制，好让人改）；有就放旁边（链接，跟着升级）。 */
function rulesPlan(old: Ledger | null): { kind: "copy" | "beside" | "keep"; note: string } {
	if (old?.rules) {
		if (!present(RULES)) return { kind: "keep", note: "你删掉了 AGENTS.md，不再放回去" };
		if (sha(RULES) !== old.rules.sha) return { kind: "keep", note: `${short(RULES)} 你改过，不动；最新的模板在 ${join(REPO, "AGENTS.md")}` };
		return { kind: "copy", note: `${short(RULES)}（规则模板，可以随便改）` };
	}
	const own = RULE_FILES.find((f) => present(join(AGENT, f)));
	if (own === undefined) return { kind: "copy", note: `${short(RULES)}（规则模板，可以随便改）` };
	return { kind: "beside", note: `你已经有 ${short(join(AGENT, own))}，没动它。模板放在旁边：${short(RULES_BESIDE)}，Pi 不会读它；挑用得上的条目复制进你自己的文件就行` };
}

const onPath = (): boolean => (process.env.PATH ?? "").split(":").includes(BIN);
function pathHint(): void {
	if (onPath()) return;
	const shell = basename(process.env.SHELL ?? "zsh"), rc = shell === "zsh" ? "~/.zshrc" : process.platform === "darwin" ? "~/.bash_profile" : "~/.bashrc";
	say("还差一步：让终端找得到新装的命令。把下面这行复制到终端里执行，然后关掉窗口重新打开：\n");
	say(shell === "fish" ? "fish_add_path ~/.local/bin" : `echo 'export PATH="$HOME/.local/bin:$PATH"' >>${rc}`);
	say();
}

function confirm(question: string): boolean {
	if ((process.stdin as { isTTY?: boolean }).isTTY !== true) { console.error("没有人可以确认：加上 --yes 再跑一次。"); process.exit(2); }
	return /^(y|yes|是)$/i.test((prompt(`${question}（输入 y 回车继续，直接回车取消）`) ?? "").trim());
}

function install(o: { with: Group[]; yes: boolean; dry: boolean }): number {
	const all = deps();
	if (all.some((d) => d.need === "required" && d.state !== "ok")) {
		say("这台机器还缺必需的软件，什么都没装：\n");
		say(spawnSync(join(REPO, "setup/deps.sh"), [], { encoding: "utf8" }).stdout);
		say("装完后：关掉这个终端窗口，重新打开一个，再运行 ./install。");
		return 1;
	}
	const pi = all.find((d) => d.name === "pi")?.version ?? "";
	if (older(pi, PI_TESTED)) say(`提醒：你的 Pi 是 ${pi}，本项目只在 ${PI_TESTED} 上验证过。出了怪问题先运行 pi update。\n`);

	const old = readLedger(), gap = backgroundGap(all);
	const groups: Group[] = ["core", ...(gap === "" || old?.groups.includes("background") ? ["background" as const] : []), ...OPTIONAL.filter((g) => o.with.includes(g) || old?.groups.includes(g))];
	const want = groups.flatMap(linksOf), rules = rulesPlan(old);
	if (rules.kind === "beside") want.push({ path: RULES_BESIDE, target: join(REPO, "AGENTS.md") });
	const recorded = new Map((old?.links ?? []).map((l) => [l.path, l.target]));
	/** 这个位置现在指着我们，或者是我们以前放的（比如仓库挪过地方）。 */
	const ours = (l: Link): boolean => { const now = linkOf(l.path); return now !== null && (now === l.target || now === recorded.get(l.path)); };
	const todo = want.filter((l) => !present(l.path) || (ours(l) && linkOf(l.path) !== l.target)), taken = want.filter((l) => present(l.path) && !ours(l));
	/** 本版不再有的旧链接。 */
	const gone = (old?.links ?? []).filter((l) => !want.some((w) => w.path === l.path));

	say(todo.length ? `要放 ${todo.length} 个链接，都指向 ${REPO}：` : "链接都已经在了，没有要放的。");
	for (const [dir, title] of [["extensions", "扩展"], ["skills", "技能"], ["bin", "命令"]] as const) {
		const names = todo.filter((l) => basename(dirname(l.path)) === dir).map((l) => basename(l.path));
		if (names.length) say(`  ${title}（${short(dir === "bin" ? BIN : join(AGENT, dir))}）：${names.join("、")}`);
	}
	say(`规则：${rules.note}`);
	for (const l of taken) say(`跳过 ${short(l.path)}：那里已经有别的东西，没动它。想用本项目的，先把它挪走再装。`);
	if (gap !== "") { say(); if (old?.groups.includes("background")) say(`注意：以前装过后台任务，现在缺 ${gap}，它们暂时用不了。`); else explainGap(gap, all); }
	if (o.dry) { say("\n这是预演，什么都没改。去掉 --dry-run 才会真的装。"); return 0; }
	if (!o.yes && !confirm("\n开始安装？")) { say("取消了，什么都没改。"); return 0; }

	// 先记账再动手
	const dirs = [...new Set([...(old?.dirs ?? []), ...[LEDGER, ...todo.map((l) => l.path)].flatMap(missingDirs)])];
	const ledger: Ledger = {
		repo: REPO, groups, dirs, rules: old?.rules ?? null,
		links: [...want.filter((l) => todo.includes(l) || recorded.has(l.path)), ...gone].map(({ path, target }) => ({ path, target })),
		caches: old?.caches ?? [],
	};
	let failed = "";
	mkdirSync(AGENT, { recursive: true });
	if (groups.includes("background") && gap === "") {
		ledger.caches = [...new Set([...ledger.caches, ...CACHES.filter((c) => !present(c))])];
		ledger.dirs = [...new Set([...ledger.dirs, ...missingDirs(CACHES[0] ?? "")])];
		writeLedger(ledger);
		say("\n准备后台任务的程序（第一次要编译，大约一两分钟，会联网下载一个依赖）……");
		failed = compile();
		if (failed !== "" && !old?.groups.includes("background")) { // 编不出来就当没有这一组，别放下一堆用不了的命令
			const drop = new Set(linksOf("background").map((l) => l.path));
			ledger.groups = groups.filter((g) => g !== "background");
			ledger.links = ledger.links.filter((l) => !drop.has(l.path));
		}
	}
	writeLedger(ledger);
	const keep = new Set(ledger.links.map((l) => l.path));
	for (const l of todo) {
		if (!keep.has(l.path)) continue;
		mkdirSync(dirname(l.path), { recursive: true });
		if (present(l.path)) unlinkSync(l.path);
		symlinkSync(l.target, l.path);
	}
	for (const l of gone) if (linkOf(l.path) === l.target) unlinkSync(l.path);
	if (rules.kind === "copy") {
		const template = join(REPO, "AGENTS.md");
		ledger.rules = { path: RULES, sha: sha(template) };
		writeLedger(ledger); // 同样先记账：正写着断了，内容对不上就当用户的，不会误删
		if (!present(RULES) || sha(RULES) !== sha(template)) writeFileSync(RULES, readFileSync(template));
	}
	ledger.links = ledger.links.filter((l) => !gone.includes(l));
	writeLedger(ledger);

	say("\n装好了。");
	if (failed !== "") say(`\n后台任务和派活没装上：${failed}\n  其余功能照常。解决后再跑一次 ./install 就会补上。`);
	pathHint();
	say(`正开着的 Pi 要输入 /reload 才会用上。\n检查装得对不对：${quoted(join(REPO, "install"))} --check\n想装回原样：${quoted(join(REPO, "uninstall"))}`);
	return 0;
}

function check(): number {
	const l = readLedger();
	if (!l) { say(`还没装过（没有 ${short(LEDGER)}）。运行 ./install 安装。`); return 1; }
	const wrong: string[] = [];
	if (l.repo !== REPO) wrong.push(`装的是另一份：${l.repo}。要换成这一份，在这里再跑一次 ./install`);
	for (const k of l.links) {
		if (linkOf(k.path) !== k.target) wrong.push(`${short(k.path)} 不见了或被换掉了`);
		else if (!existsSync(k.target)) wrong.push(`${short(k.path)} 指向的 ${k.target} 不存在`);
	}
	const all = deps(), gap = backgroundGap(all);
	for (const d of all) if (d.need === "required" && d.state !== "ok") wrong.push(`缺 ${d.name}${d.state === "old" ? `（现在的 ${d.version} 太旧）` : ""}`);
	if (l.groups.includes("background")) {
		const why = gap === "" ? compile() : `缺 ${gap}`;
		if (why !== "") wrong.push(`后台任务用不了：${why}`);
	}
	const label: Record<Group, string> = { core: "基本功能", background: "后台任务和派活", feishu: "飞书", skills: "可选技能" };
	say(`装了：${l.groups.map((g) => label[g]).join("、")}（${l.links.length} 个链接）`);
	if (!l.groups.includes("background")) explainGap(gap || "——软件已经齐了，再跑一次 ./install 就能装上", all);
	pathHint();
	if (wrong.length) { say(`有 ${wrong.length} 处不对：\n${wrong.map((w) => `  - ${w}`).join("\n")}\n多数情况再跑一次 ./install 就能修好。`); return 1; }
	say("检查通过。");
	return 0;
}

/** 在跑的后台任务名；问不出来当作没有。 */
function running(l: Ledger): string[] {
	if (!l.groups.includes("background")) return [];
	const p = spawnSync(join(REPO, "bin/bgjob"), ["status", "--json", "--all"], { encoding: "utf8", timeout: 60_000 });
	if (p.status !== 0) return [];
	return p.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name: string; status: string }).filter((j) => ["running", "starting", "finishing"].includes(j.status)).map((j) => j.name);
}

function uninstall(o: { yes: boolean }): number {
	const l = readLedger();
	if (!l) { say("没有安装记录，没什么要卸的。"); return 0; }
	const busy = running(l);
	if (busy.length) { say(`还有后台任务在跑：${busy.join("、")}。等它们跑完，或用 bgjob stop <名字> 停掉，再卸载。`); return 1; }
	say(`要拆掉 ${l.links.length} 个链接${l.rules ? "、规则模板" : ""}${l.caches.length ? "、编译缓存" : ""}。你自己的文件和 Pi 本身不动。`);
	if (!o.yes && !confirm("\n开始卸载？")) { say("取消了，什么都没改。"); return 0; }
	const left: string[] = [];
	for (const k of l.links) {
		if (!present(k.path)) continue;
		if (linkOf(k.path) === k.target) unlinkSync(k.path);
		else left.push(`${short(k.path)}：不是当初放的那个了，留着`);
	}
	if (l.rules && present(l.rules.path)) {
		if (sha(l.rules.path) === l.rules.sha) unlinkSync(l.rules.path);
		else left.push(`${short(l.rules.path)}：你改过，留着；不要了自己删`);
	}
	for (const c of l.caches) if (present(c)) rmSync(c, { recursive: true });
	rmSync(LEDGER);
	for (const d of [...l.dirs].reverse()) if (present(d) && linkOf(d) === null && readdirSync(d).length === 0) rmdirSync(d);
	say("\n卸好了。");
	for (const line of left) say(`  - ${line}`);
	const data = [...[process.env.AGENT_JOBS_DIR || join(HOME, "tmp/agent-jobs")], ...["session-mail", "session-forward", "feishu-links"].map((n) => join(AGENT, n))].filter(present);
	if (data.length) say(`用的时候留下的记录没删，不要了可以自己删：\n${data.map((d) => `  ${short(d)}`).join("\n")}`);
	return 0;
}

const USAGE = `用法：
  ./install                        装基本功能；后台任务要的软件齐了就一起装
  ./install --with feishu,skills   再加上可选的：feishu（接飞书）、skills（写代码、设计评测用的技能）
  ./install --dry-run              只看会做什么，不动手
  ./install --yes                  不问，直接装
  ./install --check                检查装得对不对
  ./uninstall [--yes]              拆掉装上的东西，恢复原样`;
function main(args: string[]): number {
	const [what, ...rest] = args, extra: Group[] = [];
	let yes = false, dry = false, checking = false;
	const bad = (why: string): number => { console.error(`${why}\n\n${USAGE}`); return 2; };
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i] ?? "";
		if (a === "--yes" || a === "-y") yes = true;
		else if (a === "-h" || a === "--help") { say(USAGE); return 0; }
		else if (what === "install" && a === "--dry-run") dry = true;
		else if (what === "install" && a === "--check") checking = true;
		else if (what === "install" && (a === "--with" || a.startsWith("--with="))) {
			const names = (a === "--with" ? rest[++i] ?? "" : a.slice("--with=".length)).split(",").filter(Boolean);
			if (names.length === 0) return bad("--with 后面要写装哪些，比如 --with feishu,skills");
			for (const n of names) {
				const g = OPTIONAL.find((x) => x === n);
				if (!g) return bad(`没有叫 ${n} 的可选部分，只有 ${OPTIONAL.join("、")}`);
				extra.push(g);
			}
		} else return bad(`不认识的参数：${a}`);
	}
	if (what === "uninstall") return uninstall({ yes });
	return checking ? check() : install({ with: extra, yes, dry });
}
process.exit(main(process.argv.slice(2)));
