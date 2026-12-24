declare module "bun:sqlite" {
  export interface RunResult {
    changes: number;
    lastInsertRowid: number | bigint;
  }
  export interface Statement<Row extends Record<string, unknown> = Record<string, unknown>> {
    all(...params: unknown[]): Row[];
    get(...params: unknown[]): Row | null;
    run(...params: unknown[]): RunResult;
  }
  export interface DatabaseOptions {
    readonly readonly?: boolean;
  }
  export class Database {
    constructor(filename: string, options?: DatabaseOptions);
    exec(sql: string): void;
    run(sql: string, ...params: unknown[]): RunResult;
    query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string): Statement<Row>;
    prepare<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string): Statement<Row>;
    close(): void;
    readonly inTransaction: boolean;
  }
}

declare module "node:fs" {
  export interface BigIntStats {
    readonly size: bigint;
    readonly mtimeNs: bigint;
    isDirectory(): boolean;
  }
  export function statSync(path: string, options: { bigint: true }): BigIntStats;
  export function unlinkSync(path: string): void;
}
