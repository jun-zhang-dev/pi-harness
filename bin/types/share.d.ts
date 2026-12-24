// harness-export、scan-private 与导出里的安装器多用到的那几样；其余见 runtime.d.ts。
declare module "node:fs" {
  export function lstatSync(path: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean };
  export function rmdirSync(path: string): void;
}
declare function prompt(message?: string): string | null;
