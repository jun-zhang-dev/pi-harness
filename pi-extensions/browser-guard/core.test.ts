// bun test pi-extensions/browser-guard
import { describe, expect, test } from "bun:test";
import { browserBlockReason } from "./core.ts";

describe("拦", () => {
	for (const c of [
		"~/.bun/bin/playwright-cli -s=work attach --extension=chrome",
		"PW=~/.bun/bin/playwright-cli; $PW -s=w attach --extension=chrome",
		"playwright-cli attach --cdp=http://localhost:9222",
		"timeout -k 5 60 /Users/x/.bun/bin/playwright-cli -s=a attach --extension",
		"opencli browser --session r bind",
		'OC="$HOME/.bun/bin/opencli"; $OC browser --session r bind',
		"PW=~/.bun/bin/playwright-cli && ${PW} attach --extension=chrome",
		'cd ~/tmp/x; PW="timeout 30 $HOME/.bun/bin/playwright-cli -s=fs"; PLUG="MCP"; $PW attach --extension=chrome >/dev/null 2>&1; $PW goto "https://x"',
		"PW='env A=1 /u/playwright-cli'; $PW attach --cdp=http://x",
		"~/.bun/bin/opencli browser bind --session r && echo ok",
	]) test(JSON.stringify(c), () => expect(browserBlockReason(c)).toBeDefined());
});

describe("放", () => {
	for (const c of [
		"~/bin/pw-attach work",
		"~/bin/pw-attach --close work",
		"playwright-cli -s=work goto https://x",
		"playwright-cli -s=tmp open --browser chrome https://x",
		"playwright-cli attach mybrowser",
		"opencli browser --session r open https://x",
		"opencli browser --session r unbind",
		"PW=~/.bun/bin/playwright-cli; $PW -s=w goto https://x",
		"X=foo; $X attach --extension",
		'PW="timeout 30 $HOME/.bun/bin/playwright-cli -s=fs"; $PW goto "https://x"',
		"rg 'attach --extension' skills/",
		"echo playwright-cli attach --extension",
	]) test(JSON.stringify(c), () => expect(browserBlockReason(c)).toBeUndefined());
});

describe("X/Twitter 登录态访问", () => {
	for (const c of [
		"opencli twitter tweets someone --limit 80 -f json > a.json",
		"cd ~/tmp && timeout -k 5 120 opencli twitter search 'grok bot' -f json",
		"opencli browser --session x open https://x.com/someone/status/1",
		"opencli browser --session x open https://twitter.com/home",
		"OC=~/.bun/bin/opencli; $OC twitter replies 123",
	]) test("拦 " + JSON.stringify(c), () => expect(browserBlockReason(c)).toContain("fxtwitter"));
	for (const c of [
		"curl -s https://api.fxtwitter.com/someone/status/1",
		"opencli hackernews search grok",
		"opencli browser --session h open https://news.ycombinator.com",
		"opencli browser --session h open https://help.x.com/forms",
		"playwright-cli -s=xap goto https://help.x.com/forms/account-access/appeals",
		"echo 'opencli twitter search' > notes.md",
	]) test("放 " + JSON.stringify(c), () => expect(browserBlockReason(c)).toBeUndefined());
	test("总开关 PI_BROWSER_GUARD_X=0", () => {
		process.env.PI_BROWSER_GUARD_X = "0";
		try { expect(browserBlockReason("opencli twitter tweets a")).toBeUndefined(); } finally { delete process.env.PI_BROWSER_GUARD_X; }
	});
});
