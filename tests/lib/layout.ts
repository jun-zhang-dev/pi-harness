// 被测程序的副本：改源码、改入口壳的测试在副本上做，不碰仓库。
import { cpSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "./sandbox.ts";

/** 按仓库布局拷到 to：入口壳靠 bin/../rust 找源码，所以两边都要。files 是相对仓库根的路径；crates 是 rust/ 下的目录名（不拷 target）。源码没变，编译缓存的键也不变，不会重编。 */
export function copyRepo(to: string, files: string[], crates: string[]): void {
	for (const file of [...files, ...crates.flatMap((c) => ["Cargo.toml", "Cargo.lock", "src"].map((f) => `rust/${c}/${f}`))]) cpSync(join(REPO, file), join(to, file), { recursive: true });
}
