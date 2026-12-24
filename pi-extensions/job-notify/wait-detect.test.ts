// bun test pi-extensions/job-notify/wait-detect.test.ts
import { expect, test } from "bun:test";
import { dispatchesToBackground, foregroundSleepSeconds } from "./wait-detect.ts";

test("单位与多参数相加", () => {
	expect(foregroundSleepSeconds("sleep 1d")).toBe(86400);
	expect(foregroundSleepSeconds("sleep 1m 30s")).toBe(90);
	expect(foregroundSleepSeconds("sleep .5")).toBe(0.5);
	expect(foregroundSleepSeconds("sleep 5x")).toBe(0);
});
test("$(…) 与注释里的 sleep 不算；/bin/sleep 算", () => {
	expect(foregroundSleepSeconds("x=$(sleep 60)")).toBe(0);
	expect(foregroundSleepSeconds("ls # sleep 60")).toBe(0);
	expect(foregroundSleepSeconds("/bin/sleep 60")).toBe(60);
	expect(foregroundSleepSeconds("(sleep 100) &")).toBe(0);
	expect(foregroundSleepSeconds("while ! test -f x; do sleep 40; done")).toBe(40);
});
test("派发判定只看顶层", () => {
	expect(dispatchesToBackground("cat <<EOF\nbgjob t x\nEOF")).toBe(false);
	expect(dispatchesToBackground("ls && ~/bin/bgjob t 'x'")).toBe(true);
	expect(dispatchesToBackground("tmux -L s new -d 'x'")).toBe(true);
	expect(dispatchesToBackground("sleep 120; bgjob status t")).toBe(false);
	expect(dispatchesToBackground("sleep 120; bgjob status --json --marks --all")).toBe(false);
	expect(dispatchesToBackground("bgjob ls")).toBe(false);
	expect(dispatchesToBackground("bgjob --strict t 'x'")).toBe(true);
});
