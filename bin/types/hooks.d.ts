// claude-session-*、pw-attach、proto/build.ts 多用到的那几样；其余见 runtime.d.ts。
declare module "node:fs" {
  export function openSync(path: string, flags: string): number;
  export function closeSync(fd: number): void;
  export function lstatSync(path: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean };
}
declare module "node:child_process" {
  export function spawnSync(cmd: string, args: string[], opts: {
    encoding: "utf8"; timeout?: number; killSignal?: "SIGKILL"; env?: Record<string, string | undefined>; maxBuffer?: number;
    cwd?: string; input?: string; stdio?: [Stdio, Stdio, Stdio];
  }): SpawnSyncResult;
  export interface ChildProcess { readonly pid?: number; unref(): void }
  type Stdio = "ignore" | "pipe" | "inherit" | number;
}
declare const Buffer: { from(text: string): Uint8Array; compare(a: Uint8Array, b: Uint8Array): number };
declare function setTimeout(callback: () => void, ms: number): unknown;
declare module "bun:ffi" {
  type Returned = { i32: number; ptr: number | null };
  type Signature = { readonly args: readonly "i32"[]; readonly returns: keyof Returned };
  export function dlopen<S extends Record<string, Signature>>(path: string, symbols: S): {
    symbols: { [K in keyof S]: (...args: number[]) => Returned[S[K]["returns"]] };
    close(): void;
  };
  export const read: { i32(pointer: number, offset?: number): number };
}
