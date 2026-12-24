// bun test pi-extensions/timeout-guard
import { afterEach, describe, expect, test } from "bun:test";
import { decideTimeout } from "./core.ts";

afterEach(() => delete process.env.PI_TIMEOUT_GUARD_SECONDS);

describe("注入", () => {
	for (const c of [
		"cd x && ssh h 'sleep 9' | tail -3",
		"X=1 sftp h",
		"telnet h 25",
		"env A=1 /opt/homebrew/bin/wget x",
		"curl -s a | jq . && echo ok",
		"if ssh h true; then echo up; fi",
		"(curl a &)",
		"pi -p --model x 'hi'",
		"timeout 5 ls && ssh h",
	]) test(JSON.stringify(c), () => expect(decideTimeout(c, false)).toBe(600));
});

describe("不注入", () => {
	for (const c of [
		"curl -sm 10 a",
		"curl -m10 a",
		"curl --max-time=10 a",
		"timeout --foreground 9 pi -p hi",
		"X=$(ssh h uptime) && echo $X",
		"ls # ssh h",
		"echo `ssh h`",
		"bash -c 'ssh h'",
		"\"$SSH\" h",
		"pip -p",
		"pi-worker --check x run c.md",
	]) test(JSON.stringify(c), () => expect(decideTimeout(c, false)).toBeUndefined());
});

test("--help 也注入（不区分子命令，代价只是一个宽松上限）", () => expect(decideTimeout("ssh -V", false)).toBe(600));
test("非正数与超上限", () => {
	process.env.PI_TIMEOUT_GUARD_SECONDS = "0";
	expect(decideTimeout("ssh h", false)).toBe(600);
	process.env.PI_TIMEOUT_GUARD_SECONDS = "-5";
	expect(decideTimeout("ssh h", false)).toBe(600);
	process.env.PI_TIMEOUT_GUARD_SECONDS = "1e12";
	expect(decideTimeout("ssh h", false)).toBe(2_147_483);
	process.env.PI_TIMEOUT_GUARD_SECONDS = "1.5";
	expect(decideTimeout("ssh h", false)).toBe(1.5);
});
