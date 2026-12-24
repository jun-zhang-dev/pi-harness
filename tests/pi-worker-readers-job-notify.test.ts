// 下游读者契约：job-notify（pi-extensions/job-notify/index.ts）真实的解析函数读 pi-worker 写的东西——
//   openHoles：links.jsonl 里 kind=pi-worker 的 run_dir → <run_dir>/open-holes（每行 <键>\t<原行>）；
//   progressPath：同上 → <run_dir>/PROGRESS.md；verdictText：bgjob 写的 result.json（原因代码来自 pi-worker 的 .src）。
// 扫描循环、心跳这些读 bgjob 的部分在 bgjob-readers-job-notify.test.ts。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readJobResult } from "../lib/job-result.ts";
import { openHoles, progressPath, verdictText } from "../pi-extensions/job-notify/index.ts?readers"; // 单独一份：它在加载时就定下任务根，同一进程里还有它自己的测试
import type { Jobs } from "./lib/jobs.ts";
import { readerJobs, RELAYED, runOf } from "./lib/reader-jobs.ts";
import { BUILD_MS, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-readers-job-notify");
let jobs: Jobs;
beforeAll(async () => { jobs = await readerJobs(box, ...RELAYED); }, BUILD_MS);
type Relayed = (typeof RELAYED)[number];

test("N1–N3 未交付的验收漏洞", () => {
	const holes = Object.fromEntries(RELAYED.map((name) => [name, openHoles(jobs.path(name))]));
	const one = (name: Relayed, line: string) => ({ count: 1, files: [`${runOf(box, name)}/open-holes`], first: `01-all\t${line}` });
	expect(holes["rd-pass"], "N2 openHoles：rd-pass 1 条，文件是 <run_dir>/open-holes，首条 = 键<TAB>原行").toEqual(one("rd-pass", "验收漏洞：rd-pass 报的一条"));
	expect(holes, "N1 job-notify 的解析函数跑通；N3 openHoles：漏洞停下（77）也附 1 条；没报漏洞的任务为 null")
		.toEqual({ "rd-pass": one("rd-pass", "验收漏洞：rd-pass 报的一条"), "rd-hole": one("rd-hole", "验收漏洞：要的 never.txt 契约里没提"), "rd-gate": null, "rd-fail": null, "rd-rk": null });
});

test("N4 进度文件的位置", () => {
	expect(RELAYED.map((name) => progressPath(jobs.path(name))), "N4 progressPath：links 里的 run_dir 下的 PROGRESS.md").toEqual(RELAYED.map((name) => `${runOf(box, name)}/PROGRESS.md`));
});

test("N5 N6 每种结局的文案", () => {
	const text = (name: Relayed) => { const dir = jobs.path(name); return verdictText(readJobResult(dir), progressPath(dir), openHoles(dir)); };
	const passed = "N5 verdictText：pass + 漏洞 → 先逐条看；pass 无漏洞 → 可自行收尾";
	expect(text("rd-pass"), passed).toContain("验收通过（verdict=pass），但附 1 条验收漏洞");
	expect(text("rd-pass"), passed).toContain("先逐条看再收尾");
	expect(text("rd-pass"), passed).not.toContain("可自行收尾");
	expect(text("rd-rk"), passed).toContain("可自行收尾");
	const others = "N6 verdictText：waiting → 放行点；unknown → 判不了 + 附漏洞；自报 fail → 指向 PROGRESS.md";
	expect(text("rd-gate"), others).toContain("停在放行点");
	expect(text("rd-hole"), others).toMatch(/验收判不了.*另附 1 条验收漏洞/);
	expect(text("rd-fail"), others).toContain(`详见 log 末尾与 ${runOf(box, "rd-fail")}/PROGRESS.md`);
});

test("N7 bgjob status 对结束的任务都答 done", async () => {
	expect(await Promise.all(RELAYED.map((name) => jobs.status(name))), "N7 bgjob status（job-notify 判存活的唯一来源）对这些任务都是 done").toEqual(RELAYED.map(() => "done"));
});
