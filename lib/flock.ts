/**
 * 整文件排他锁（BSD flock），与 Python `fcntl.flock`、Rust 侧的 flock 是同一把锁，可以混跑。
 * Bun 没有内建 flock，经 bun:ffi 调系统库。锁跟着 fd：关掉 fd 或进程退出（包括被 kill -9）即释放。
 */
import { dlopen, read } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_EX = 2;
const LOCK_NB = 4;
const EINTR = 4;
const EWOULDBLOCK = process.platform === "darwin" ? 35 : 11;

/** 返回拿没拿到；wait = true 时一直等，只会返回 true */
function lockExclusive(fd: number, wait: boolean): boolean {
	const flock = { args: ["i32", "i32"], returns: "i32" } as const;
	const errno = { args: [], returns: "ptr" } as const;
	const lib = process.platform === "darwin"
		? dlopen("/usr/lib/libSystem.B.dylib", { flock, __error: errno })
		: dlopen("libc.so.6", { flock, __errno_location: errno });
	const { symbols } = lib;
	const errnoAt = "__error" in symbols ? symbols.__error : symbols.__errno_location;
	try {
		while (symbols.flock(fd, wait ? LOCK_EX : LOCK_EX | LOCK_NB) !== 0) {
			const at = errnoAt();
			const code = at === null ? 0 : read.i32(at);
			if (!wait && code === EWOULDBLOCK) return false;
			if (code !== EINTR) throw new Error(`flock 失败（errno ${code}）`);
		}
		return true;
	} finally {
		lib.close();
	}
}

/** 打开（没有就建）锁文件，拿到排他锁后执行 body，结束即放锁。拿不到就一直等。 */
export function withFileLock<T>(path: string, body: (fd: number) => T): T {
	const fd = openSync(path, "a+");
	try {
		lockExclusive(fd, true);
		return body(fd);
	} finally {
		closeSync(fd);
	}
}

/** 同上，但别人正拿着锁时不等、不执行，返回 undefined。锁文件本身留着不删：在不在都不代表有人拿着。 */
export function tryFileLock<T>(path: string, body: (fd: number) => T): { value: T } | undefined {
	const fd = openSync(path, "a+");
	try {
		return lockExclusive(fd, false) ? { value: body(fd) } : undefined;
	} finally {
		closeSync(fd);
	}
}
