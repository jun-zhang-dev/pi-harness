// 沙箱里的 git 仓库：不读本机配置，也就不触发本机钩子。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GIT } from "./chain.ts";
import type { Sandbox } from "./sandbox.ts";

export class Repo {
	readonly dir: string;
	private constructor(private readonly box: Sandbox, name: string) { this.dir = box.path(name); }
	/** 建仓库并提交这些文件（路径 → 内容）。 */
	static async create(box: Sandbox, name: string, files: Record<string, string>): Promise<Repo> {
		const repo = new Repo(box, name);
		repo.write(files);
		await repo.git("init", "-q");
		await repo.git("add", "-A");
		await repo.git("commit", "-qm", "base");
		return repo;
	}
	path(...parts: string[]): string { return join(this.dir, ...parts); }
	exists(file: string): boolean { return existsSync(this.path(file)); }
	read(file: string): string { return readFileSync(this.path(file), "utf8"); }
	write(files: Record<string, string>, mode?: number): void { for (const [file, text] of Object.entries(files)) this.box.write(this.path(file), text, mode); }
	/** 跑 git，返回标准输出（去掉末尾换行）；失败就抛。 */
	async git(...args: string[]): Promise<string> {
		const r = await this.box.run(["git", ...args], { cwd: this.dir, env: GIT });
		if (r.rc !== 0) throw new Error(`git ${args.join(" ")} 退出 ${r.rc}：${r.out}`);
		return r.stdout.trimEnd();
	}
}
