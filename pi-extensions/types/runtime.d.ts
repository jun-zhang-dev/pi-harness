// pi-extensions 用到、而正在用的那份 pi 安装里没有的类型：只写现在用到的，宁窄勿宽（多用一个接口就在这里加一个）。
// pi 的包、typebox、node:* 的类型不在这里，由 bin/typecheck 指到 PI_HOST_ROOT 那份 pi。

declare module "bun:test" {
	type Hook = (() => void) | (() => Promise<void>);
	interface Matchers<R> {
		toBe(v: unknown): R;
		toEqual(v: unknown): R;
		toMatchObject(v: object): R;
		toContain(v: unknown): R;
		toStartWith(v: string): R;
		toEndWith(v: string): R;
		toMatch(v: RegExp | string): R;
		toHaveLength(n: number): R;
		toBeGreaterThan(v: number): R;
		toBeGreaterThanOrEqual(v: number): R;
		toBeLessThan(v: number): R;
		toBeLessThanOrEqual(v: number): R;
		toBeTruthy(): R;
		toBeFalsy(): R;
		toBeNull(): R;
		toBeDefined(): R;
		toBeUndefined(): R;
		toThrow(v?: RegExp | string): R;
		not: Matchers<R>;
	}
	export const expect: {
		(v: unknown, message?: string): Matchers<void> & { rejects: Matchers<Promise<void>> };
		any(type: NumberConstructor): unknown;
		stringContaining(s: string): unknown;
	};
	export const test: {
		(name: string, fn: Hook, timeout?: number): void;
		each<T extends string | number>(rows: readonly T[]): (name: string, fn: (row: T) => void | Promise<void>, timeout?: number) => void;
	};
	export const mock: { module(name: string, factory: () => object): void };
	export function setSystemTime(now?: Date): void;
	export function describe(name: string, fn: () => void): void;
	export function beforeAll(fn: Hook): void;
	export function afterAll(fn: Hook): void;
	export function beforeEach(fn: Hook): void;
	export function afterEach(fn: Hook): void;
}

declare namespace Bun {
	function sleep(ms: number): Promise<void>;
	function file(path: string): { readonly size: number };
	function spawnSync(
		cmd: string[],
		opts: { env?: Record<string, string | undefined>; stdin?: Uint8Array; stdout?: "pipe"; stderr?: "pipe" },
	): { exitCode: number; stdout: Buffer; stderr: Buffer };
}

interface ImportMeta {
	/** Bun：本文件所在目录、本文件路径 */
	readonly dir: string;
	readonly path: string;
}

// 测试用 ?后缀 取独立的模块实例；类型就是不带后缀的那个模块。通配只认后缀、不认目录，所以每个后缀只给一个扩展用
declare module "*/index.ts?leftover" {
	const mod: typeof import("../job-notify/index.ts");
	export = mod;
}
declare module "*/index.ts?job-forward" {
	const mod: typeof import("../job-notify/index.ts");
	export = mod;
}

declare module "xxhash-wasm" {
	export default function xxhash(): Promise<{ h64Raw(input: Uint8Array, seed?: bigint): bigint }>;
}

// fetch 与 WebSocket 的全局类型名：@types/node 有实现却没给名字，扩展和 pi 依赖的 SDK 声明都在用
type RequestInfo = Parameters<typeof fetch>[0];
type HeadersInit = NonNullable<ConstructorParameters<typeof Headers>[0]>;
interface ErrorEvent extends Event {
	readonly message: string;
	readonly error: unknown;
}
interface CloseEvent extends Event {
	readonly code: number;
	readonly reason: string;
	readonly wasClean: boolean;
}
