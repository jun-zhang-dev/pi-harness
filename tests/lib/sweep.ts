// 沙箱的收尾：清掉某个沙箱留下的进程、tmux server 与目录。认的是随机生成的沙箱名，不按普通的词找进程。
// 直接运行时是守在旁边的收尾进程（由 sandbox.ts 起）：标准输入给一行沙箱目录，读到 EOF 就收尾。测试进程正常收工、超时被杀、
// 被 kill -9，管道都会断，所以走的是同一条路。目录不放进命令行，免得把自己也算成沙箱里的进程。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

export interface Proc { pid: number; ppid: number; command: string }

/** 命令行里带 mark 的进程（mark 必须含沙箱的随机名）或进程号是 mark 的那个，连同子孙，祖先在前。 */
export function processesOf(mark: string | number): Proc[] {
	const all = processes();
	const hit = new Set(all.filter((p) => (typeof mark === "number" ? p.pid === mark : p.command.includes(mark))).map((p) => p.pid));
	const found = all.filter((p) => hit.has(p.pid) && !hit.has(p.ppid));
	for (const p of found) found.push(...all.filter((c) => c.ppid === p.pid && !found.includes(c))); // 边走边加：一层层往下
	return found;
}
function processes(): Proc[] {
	const ps = spawnSync("ps", ["-Aww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 });
	if (ps.status !== 0) throw new Error(`ps 失败：${ps.error?.message ?? ps.stderr}`);
	return ps.stdout.split("\n").flatMap((line): Proc[] => {
		const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? "" }] : [];
	});
}

/** 一起 kill -9，像宿主崩溃：先全部停住再杀，谁都来不及对别人的死作出反应。到时限还杀不净就抛（满载时一次 ps 就要几秒）。 */
export function killAll(mark: string | number, limit = 60_000): void {
	const signal = (procs: Proc[], sig: NodeJS.Signals) => {
		for (const { pid } of procs) try { process.kill(pid, sig); } catch { /* 已经退出；没退的下一轮还会看到 */ }
	};
	const deadline = Date.now() + limit;
	for (let left = processesOf(mark); left.length > 0; left = processesOf(mark)) {
		if (Date.now() > deadline) throw new Error(`杀不掉：\n${left.map((p) => `${p.pid} ${p.command}`).join("\n")}`);
		signal(left, "SIGSTOP");
		signal(left, "SIGKILL");
		Bun.sleepSync(20);
	}
}

/** 沙箱的 tmux socket 名就是目录名。 */
export const socketOf = (dir: string): string => basename(dir);

/** 沙箱起过的命令，每行 {pid, word}。它们的命令行里不一定有沙箱的名字，收尾时按这份找；word 是命令行里该有的词，防进程号已经换了人。 */
export const startedFile = (dir: string): string => join(dir, "started.jsonl");
function killStarted(dir: string): void {
	if (!existsSync(startedFile(dir))) return;
	const alive = new Map(processes().map((p) => [p.pid, p.command]));
	for (const line of readFileSync(startedFile(dir), "utf8").split("\n").filter(Boolean)) {
		const { pid, word } = JSON.parse(line) as { pid: number; word: string };
		if (alive.get(pid)?.includes(word)) killAll(pid);
	}
}

function sweep(dir: string): void {
	const socket = socketOf(dir);
	killStarted(dir); // 先杀它们：停在半路的派发见目录没了会接着往下走，又起一个 tmux
	killAll(socket, 600_000); // 没有人在等它了，宁可慢也不留下
	spawnSync("tmux", ["-L", socket, "kill-server"]); // Linux 上 tmux server 会改掉自己的命令行，上一步认不出
	rmSync(`/tmp/tmux-${process.getuid?.()}/${socket}`, { force: true });
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 阻塞着读：bun 1.5 的 Bun.stdin.text() 读命名管道等不到 EOF
if (import.meta.main) sweep(readFileSync(0, "utf8").trim());
