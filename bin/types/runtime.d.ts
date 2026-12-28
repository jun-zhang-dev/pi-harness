// Minimal declarations for Bun's Node-compatible runtime. Keep this file dependency-free.
declare var process: {
  env: Record<string, string | undefined>;
  argv: string[];
  pid: number;
  platform: string;
  cwd(): string;
  execPath: string;
  uptime(): number;
  chdir(path: string): void;
  kill(pid: number, signal?: number | string): void;
  exit(code?: number): never;
  on(signal: "SIGTERM" | "SIGHUP" | "SIGINT", listener: () => void): unknown;
  exitCode: number | undefined;
  stdout: { write(s: string): boolean };
  stderr: { write(s: string): boolean };
  stdin: unknown;
};
declare var console: { log(...a: unknown[]): void; error(...a: unknown[]): void };
declare class TextDecoder {
  constructor(label?: string, opts?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(input?: Uint8Array): string;
}
declare class TextEncoder { encode(input?: string): Uint8Array; }
declare module "node:fs" {
  export interface Dirent { name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; }
  export function readFileSync(path: string | number, enc: "utf8"): string;
  export function readFileSync(path: string | number): Uint8Array;
  export function readdirSync(path: string, opts: { withFileTypes: true }): Dirent[];
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, opts?: { recursive?: boolean }): string | undefined;
  export function mkdtempSync(prefix: string): string;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
  export function unlinkSync(path: string): void;
  export function appendFileSync(path: string, data: string): void;
  export function renameSync(from: string, to: string): void;
  export function readlinkSync(path: string): string;
  export function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
  export function realpathSync(path: string): string;
  export function statSync(path: string): { ino: number; mode: number; ctimeMs: number; mtimeMs: number; size: number; isDirectory(): boolean; isFile(): boolean };
  export function accessSync(path: string, mode?: number): void;
  export const constants: { X_OK: number };
}
declare module "node:path" {
  export function join(...parts: string[]): string;
  export function basename(p: string): string;
  export function dirname(p: string): string;
  export function resolve(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function normalize(p: string): string;
  export function isAbsolute(p: string): boolean;
}
declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
  export function cpus(): unknown[];
  export function loadavg(): number[];
}
declare module "node:crypto" {
  interface Hash { update(data: string | Uint8Array): Hash; digest(enc: "hex"): string; }
  export function createHash(alg: "sha256" | "sha1"): Hash;
}
declare module "node:child_process" {
  export interface SpawnSyncResult { status: number | null; stdout: string; stderr: string; error?: Error; }
  export function spawnSync(cmd: string, args: string[], opts: {
    encoding: "utf8"; timeout?: number; cwd?: string; env?: Record<string, string | undefined>; input?: string | Uint8Array;
    stdio?: ["ignore" | "pipe" | "inherit", "ignore" | "pipe" | "inherit", "ignore" | "pipe" | "inherit"]; maxBuffer?: number;
  }): SpawnSyncResult;
  export interface ChildProcess {
    on(event: "close", listener: (code: number | null) => void): ChildProcess;
    on(event: "error", listener: (error: Error) => void): ChildProcess;
  }
  export interface TextStream { setEncoding(enc: "utf8"): { on(event: "data", listener: (chunk: string) => void): unknown }; destroy(): void; }
  export function spawn(cmd: string, args: string[], opts: {
    cwd?: string; detached?: boolean; stdio: ["ignore", "pipe", "pipe"];
  }): ChildProcess & { pid?: number; stdout: TextStream; stderr: TextStream };
  export function spawn(cmd: string, args: string[], opts: {
    cwd?: string; stdio?: ["ignore", "ignore", "ignore"];
  }): ChildProcess;
}
declare module "node:util" {
  export function format(...args: unknown[]): string;
}
interface ImportMeta { main: boolean; dir: string; url: string; }
declare module "node:url" { export function fileURLToPath(url: string): string; }
interface ByteStream { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> }; }
declare const Bun: {
  Transpiler: new (options: { loader: "ts" | "tsx" | "js" | "jsx"; define?: Record<string, string> }) => {
    transformSync(code: string): string;
    scanImports(code: string): { kind: string; path: string }[];
  };
  resolveSync(specifier: string, fromDirectory: string): string;
  which(command: string): string | null;
  build(options: { entrypoints: string[]; target: "bun" }): Promise<{ success: boolean; outputs: { text(): Promise<string> }[]; logs: unknown[] }>;
  spawn(command: string[], options: {
    stdin?: "ignore" | "pipe";
    stdout?: "ignore" | "pipe";
    stderr?: "ignore" | "pipe";
  }): {
    stdin: { write(data: string | Uint8Array): void; end(): void };
    stdout: ByteStream;
    stderr: ByteStream;
    exited: Promise<number>;
    kill(): void;
  };
};
