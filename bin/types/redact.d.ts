declare module "node:fs" {
  export interface FileStat { ino: number; size: number; mode: number; mtimeMs: number; ctimeMs: number; isFile(): boolean; }
  export function readdirSync(path: string): string[];
  export function openSync(path: string, flags: string, mode?: number): number;
  export function closeSync(fd: number): void;
  export function fstatSync(fd: number): FileStat;
  export function fchmodSync(fd: number, mode: number): void;
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  export function writeSync(fd: number, buffer: Uint8Array, offset: number): number;
}
