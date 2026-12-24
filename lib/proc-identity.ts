/**
 * 进程还在不在、会话在不在线，只在这里判；扩展（经 pi-extensions/proc-identity 转引）都用它，不各写各的。
 * 光有 pid 不算身份：进程退了，pid 会被别的程序占用，所以要连启动时间一起对。
 *
 *   processState   一个进程（pid + 启动时间）。扩展的接管判断用它。
 *   sessionState   名册里的一条会话记录（session-mail/roster/*.json）。
 *   leaseState     一条飞书租约（feishu-links/*.json）。
 *
 * 都是三值。unknown = 判断不了：不当在线，也不当已经退出，由调用方说明。
 * tests/session-liveness.test.ts 扫描源码，lib/ 之外再自己判的会红。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type ProcessState = "alive" | "dead" | "unknown";
export type ProcessIdentity = { pid: number; startTime?: number | undefined };

const cache = new Map<number, { at: number; value: number | undefined }>();
const CACHE_MS = 2_000;
export const START_TOLERANCE_MS = 8_000;
/** 没有 startTime 的旧名册记录：心跳在这么多毫秒内才算在线（插件每 30 秒刷一次）。 */
export const SESSION_HEARTBEAT_MS = 120_000;

export function currentProcessStartTime(now = Date.now(), uptime = process.uptime()): number {
	return Math.max(0, Math.round(now - uptime * 1000));
}

/** Linux /proc/<pid>/stat field 22 (clock ticks since boot) plus btime. */
export function parseLinuxStartTime(stat: string, procStat: string, hz = 100): number | undefined {
	const close = stat.lastIndexOf(")");
	if (close < 0) return undefined;
	const fields = stat.slice(close + 2).trim().split(/\s+/); // field 3 starts here
	const ticks = Number(fields[19]); // field 22 - field 3 = 19
	const boot = /^btime\s+(\d+)/m.exec(procStat)?.[1];
	if (!Number.isFinite(ticks) || !boot || !(hz > 0)) return undefined;
	return Number(boot) * 1000 + (ticks / hz) * 1000;
}

/** macOS `ps -o lstart=` output, English only under LC_ALL=C (the caller sets it); Date.parse understands that. */
export function parseMacStartTime(text: string): number | undefined {
	const t = text.trim();
	if (!t) return undefined;
	const ms = Date.parse(t);
	return Number.isFinite(ms) ? ms : undefined;
}

function uncachedStartTime(pid: number): number | undefined {
	if (pid === process.pid) return currentProcessStartTime();
	try {
		if (process.platform === "linux") return parseLinuxStartTime(readFileSync(`/proc/${pid}/stat`, "utf8"), readFileSync("/proc/stat", "utf8"), 100);
		if (process.platform !== "darwin") return undefined;
	} catch {
		return undefined;
	}
	// lstart 不带时区：ps 与这边都按 UTC，免得两边时区不一样（bun test 固定按 UTC 解析）或落在夏令时重复的那一小时里，差出整点来
	const p = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
	const text = p.status === 0 ? p.stdout.trim() : "";
	return text ? parseMacStartTime(`${text} UTC`) : undefined;
}

export function getProcessStartTime(pid: number, fresh = false): number | undefined {
	if (!validPid(pid)) return undefined;
	const now = Date.now();
	const old = cache.get(pid);
	if (!fresh && old && now - old.at < CACHE_MS) return old.value;
	const value = uncachedStartTime(pid);
	cache.set(pid, { at: now, value });
	return value;
}

export function clearProcessIdentityCache(): void {
	cache.clear();
}

/** 0 = 已释放的记录；负数会让 kill 去问整个进程组，不能放过去。 */
const validPid = (pid: number): boolean => Number.isInteger(pid) && pid > 0;

function killState(pid: number): ProcessState {
	if (!validPid(pid)) return "dead";
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (e) {
		return (e as { code?: string } | null)?.code === "EPERM" ? "unknown" : "dead";
	}
}

// macOS `ps -o lstart` 只到秒、Linux btime 也是整秒，与本进程用 uptime 记下的毫秒值实测差 0–1s（12-21：mac 39–958ms，一台 Linux 约 650ms）。
// 12-22 复测：mac 开机时一起恢复的会话差到 2.2s（ps 记进程创建，uptime 从 node 起来才算，负载高就拉大）。
// 阈值 8s：误判成“死了”会抢走活会话的租约，代价远大于 8s 内 pid 复用的极小概率。
const sameStart = (actual: number, recorded: number): boolean => Math.abs(actual - recorded) < START_TOLERANCE_MS;

/**
 * Three-valued liveness. Old records without startTime deliberately use kill(pid, 0).
 * A failed start-time lookup also uses that fallback; EPERM remains unknown.
 */
export function processState(identity: ProcessIdentity, opts: { fresh?: boolean } = {}): ProcessState {
	const pid = Number(identity?.pid);
	if (!validPid(pid)) return "dead";
	if (identity.startTime === undefined || identity.startTime === null || !Number.isFinite(Number(identity.startTime))) return killState(pid);
	const actual = getProcessStartTime(pid, !!opts.fresh);
	if (actual === undefined) return killState(pid);
	return sameStart(actual, Number(identity.startTime)) ? "alive" : "dead";
}

export const isConfirmedDead = (identity: ProcessIdentity, opts?: { fresh?: boolean }) => processState(identity, opts) === "dead";
export const isAlive = (identity: ProcessIdentity, opts?: { fresh?: boolean }) => processState(identity, opts) === "alive";
/** Only confirmed death permits takeover/claim; unknown must remain untouched. */
export const canTakeover = (state: ProcessState): boolean => state === "dead";

/** 盘上的 JSON 原样传进来，字段是不是数由这里认。 */
export type LeaseRecord = { readonly pid?: unknown; readonly startTime?: unknown };
export type SessionRecord = LeaseRecord & { readonly heartbeat?: unknown };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * 飞书租约：有 startTime 就对 pid + 启动时间；pid 在、启动时间却读不到时无从确认是不是原来那个进程 → unknown。
 * 没有 startTime 的旧租约只看 pid（租约里没有心跳）。
 */
export function leaseState(record: LeaseRecord, opts: { fresh?: boolean } = {}): ProcessState {
	const pid = finite(record.pid) ? record.pid : 0;
	const byPid = killState(pid);
	if (byPid === "dead" || !finite(record.startTime)) return byPid;
	const actual = getProcessStartTime(pid, !!opts.fresh);
	if (actual === undefined) return "unknown";
	return sameStart(actual, record.startTime) ? "alive" : "dead";
}

/**
 * 名册里的会话：有 startTime 就和租约一样判，不看心跳——合盖、卡住时心跳会旧，会话还在。
 * 没有 startTime 的旧记录 pid 可能早被别的程序占用，心跳停了 120 秒以上（或没有心跳）就不算在。
 */
export function sessionState(record: SessionRecord, opts: { now?: number; fresh?: boolean } = {}): ProcessState {
	if (!finite(record.startTime) && !(finite(record.heartbeat) && (opts.now ?? Date.now()) - record.heartbeat <= SESSION_HEARTBEAT_MS)) return "dead";
	return leaseState(record, opts);
}
