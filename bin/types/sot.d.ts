declare module "node:fs" {
  export function symlinkSync(target: string, path: string): void;
  export function chmodSync(path: string, mode: number): void;
}
declare function clearTimeout(handle: unknown): void;
