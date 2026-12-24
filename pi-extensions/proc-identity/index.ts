/** Shared process identity: a pid alone is not an identity; pair it with process start time. */
// This directory is imported by other extensions and is not listed in package pi.extensions.
// The no-op default only keeps pi-ext-smoke (which probes every top-level directory) harmless.
export default function procIdentityNoop(): void {}
// 判断本身在 lib/proc-identity.ts，这里原样转引；本文件自己的只有交接转寄记录。
export {
	canTakeover,
	clearProcessIdentityCache,
	currentProcessStartTime,
	getProcessStartTime,
	isAlive,
	isConfirmedDead,
	leaseState,
	parseLinuxStartTime,
	parseMacStartTime,
	processState,
	SESSION_HEARTBEAT_MS,
	sessionState,
	START_TOLERANCE_MS,
} from "../../lib/proc-identity.ts";
export type { LeaseRecord, ProcessIdentity, ProcessState, SessionRecord } from "../../lib/proc-identity.ts";

export type ForwardRecord = {
	fromSessionId: string;
	toSessionId: string;
	createdAt: string;
	reason: "handoff";
	fromFile?: string;
	toFile?: string;
};

import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync } from "node:fs";

export const forwardDir = () => process.env.PI_SESSION_FORWARD_DIR || join(homedir(), ".pi", "agent", "session-forward");
export const forwardPath = (from: string) => join(forwardDir(), `${encodeURIComponent(from)}.json`);

export function writeForwardRecord(record: ForwardRecord): void {
	const d = forwardDir();
	mkdirSync(d, { recursive: true });
	const p = forwardPath(record.fromSessionId);
	const tmp = `${p}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
	renameSync(tmp, p);
}

export function readForwardRecord(from: string): ForwardRecord | undefined {
	try {
		const x = JSON.parse(readFileSync(forwardPath(from), "utf8"));
		return x?.fromSessionId === from && typeof x?.toSessionId === "string" ? x : undefined;
	} catch {
		return undefined;
	}
}

export function resolveForwardChain(start: string, max = 100): { current: string; records: ForwardRecord[]; cycle: boolean } {
	let current = start;
	const records: ForwardRecord[] = [];
	const seen = new Set<string>();
	while (records.length < max && !seen.has(current)) {
		seen.add(current);
		const r = readForwardRecord(current);
		if (!r) return { current, records, cycle: false };
		records.push(r);
		current = r.toSessionId;
	}
	return { current, records, cycle: seen.has(current) };
}

/** Find old session ids whose forward chain ends at target (used for mailbox/job transfer). */
export function forwardSources(target: string): string[] {
	const out: string[] = [];
	try {
		for (const f of readdirSync(forwardDir())) {
			if (!f.endsWith(".json")) continue;
			try {
				const r = JSON.parse(readFileSync(join(forwardDir(), f), "utf8"));
				if (typeof r?.fromSessionId !== "string") continue;
				const x = resolveForwardChain(r.fromSessionId);
				if (x.records.length && !x.cycle && x.current === target) out.push(r.fromSessionId);
			} catch {}
		}
	} catch {}
	return [...new Set(out)];
}
