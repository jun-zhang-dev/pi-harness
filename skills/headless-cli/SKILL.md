---
name: headless-cli
description: >
  pi 无头模式（headless）：脚本、管道或定时任务中用 pi -p 做分类、提取、结构化推理，批量 pmap，模型 A/B、评测、基准、回放及 bgjob 验收（JSONL、pi-ok）。也用于 @文件/图片多模态、只读工具、技能路由验证、session 导出 HTML。改文件的后台 worker 走 dispatch。
---

# pi 无头调用

## 先选路线

- 一次提取、判断、读图 → `pi -p`；带工具、多模型或多条件实验 → 脚本逐次调 `pi -p`，每次检查进程退出码并用 `pi-ok` 判事件流。
- N 条同构纯文本分类、打标、抽字段 → `pmap`。
- 多轮要保留扩展状态（如 node:vm、codemode `store`）→ 同一个 `pi --mode rpc` 进程逐轮发 prompt，每轮等 `agent_settled`。每次 `-p` 都是新进程。见 Pi 自带文档 `docs/rpc.md`。
- 派改文件的活或只读评审/调查 → 用 dispatch 技能。不确定参数先查 `pi --help`。

## 单条与脚本循环：一次调用一个 id

```bash
# 单条脚本：id 来自本次任务清单，prompt 为本条输入；纯推理才用全裁剪
mkdir -p runs || exit 1
rc=0
timeout -k 10 300 pi -p --mode json -nt -nc --no-skills --no-session \
  --thinking off -- "$prompt" >"runs/$id.jsonl" 2>"runs/$id.err" || rc=$?
pi-ok --json "runs/$id.jsonl" || exit 1
exit "$rc"
```

- 不带工具、技能和上下文文件时，固定开销只剩几百 token，逐条小判断也划算。批处理可要求“只输出结果，不需要解释过程”。
- **测技能路由要保留 read 和 skills**：别用 `-nt`，即使不加 `--no-skills`，无工具也不注入 available_skills。
- 留轨迹用 `--session-dir <任务目录>` 替换 `--no-session`，别污染全局 sessions。文本模式可能全程静默，429 会先自动重试（默认 3 次）。长跑放 bgjob 后另看进度，不把调用直接管给 tail 吞退出码。
- Python 短输出：`subprocess.run(['pi','-p','--mode','json','-nt','-nc','--no-skills','--no-session','--',prompt], capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL)`，stdout 喂 `pi-ok -`，另查进程退出码。

### 跑完不等于成功

provider 报错也可能 exit 0 并生成文件。`pi-ok` 三条同时要求：

1. 有 `agent_settled`。`agent_end` 后仍可能重试或压缩；timeout/SIGTERM 杀掉时通常无 settled（rc 124/143）。
2. `aborted:false`（pi 1.1.0 起有该字段；实测 RPC/SDK 主动 abort 才见 true）。
3. 最后一条 assistant `message_end` 的 `stopReason == "stop"`。provider 错误时 aborted 仍可为 false 但原因是 `error`；`length` 表示截断。

逐条保留 `pi-ok --json` 的 `verdict/stopReason/error`。判失败按基础设施失败重跑或剔除，报告单列，**不算模型失败、不进分母**。可直接读 `.gz`/`.zst`；只有过滤时丢了 settled 的旧存档才加 `--accept-agent-end`（看不到之后的失败）。`pi-ok` 是仓库 `bin/pi-ok.ts` 的严格 TypeScript 实现，由入口壳用 Bun 执行，不引入第三方依赖。

```bash
bgjob --strict --check 'pi-ok --expect $(wc -l < jobs.txt) runs/*.jsonl' <名> '<驱动命令>'
```

每任务独立目录，清单每行一项且末尾换行。`--expect` 只核文件数，另用 `&&` 串 id 集合核对和业务验收（字段、打分等）。

### JSONL：边写边过滤

stderr 警告（如 `No models match`）别混进 JSON。长输出的 `message_update` 反复带完整消息，流量可平方增长。驱动按顶层 type 过滤或用下例，**保留 agent_settled**；分析工具事件或系统提示时另留相应事件。

```bash
set -o pipefail
timeout -k 10 300 pi -p --mode json --no-session -- "$prompt" 2>"runs/$id.err" |
  jaq -c 'select(.type == "message_end" or .type == "session" or .type == "agent_end" or .type == "agent_settled")' >"runs/$id.jsonl"
```

判成功后取最终回复（user 也发 message_end，必须筛角色；usage/cost 同在消息上）：

```bash
jaq -sr '[.[] | select(.type=="message_end" and .message.role=="assistant")][-1].message.content[] | select(.type=="text").text' "runs/$id.jsonl"
```

## 同构 map

```bash
pmap run --prompt P.md --in items.jsonl --out DIR --model M --fields 'k=a|b;k2'
pmap verify DIR
```

每行 `{id,text}`，模型每条回一行 JSON。`pmap` 核 id 集合，拒收编造 id，缺项逐轮缩小批次补；有 schema 拒收区、失败批次报告和 usage 汇总。缓存按模型、提示词、批内容和轮次区分，改提示词不复用旧结果。`bgjob --strict --check 'pmap verify DIR'` 验结果与输入一一对应（缺失、重复、多余、坏行都非零）；标签对错还要异源复标和抽样（anchor-audit）。

**GPT-6.x 显式加 `--thinking low`**：pmap 默认 `--thinking off` 对 OpenAI 传 `none`，这些模型只收 low/medium/high/xhigh/max，会整批报 HTTP 400。

## 模型、工具与传参

- `pi --list-models <关键词>` 查模型；默认走本机 settings。`--model provider/id` 或 `--provider <name> --model <pattern>`，可加 `:thinking` 如 `sonnet:high`。pi 1.0.0 起单给 provider 报错。读图 `pi -p @prompt.md @image.png "问题"`，文件直接进消息，先查 images 列。
- 只读用 `--tools read,grep,find,ls --no-mcp`。grep/find/ls 默认关；白名单限制内置及扩展工具，pi 1.0.4 起默认保留 MCP，别漏掉可写通道。**去掉 write/edit 仍有 bash，绝非只读**。
- 非 GPT（pi 1.1.0+）：`-t +grep` 在默认集上加，`-t -write,-edit` 做减法；`-nt -t +grep` 仅 grep。不可混普通名与增减（`-t read,+grep` rc 1）；重复 `-t` 仅末次有效，错名静默忽略；`-xt`/`--exclude-tools` 黑名单最后生效。
- 某些扩展会给 GPT 换一套工具，减法可能被吞掉，限制工具用白名单。拿不准就看 `--mode json` 里 role=system 的 `message_start` → `.message.sections.tools`。
- `--append-system-prompt <文本或文件路径>` 可重复，`--system-prompt` 整体替换。prompt 以 `-` 开头加 `--` 分隔。仅对可信项目用 `-a/--approve` 放行 project-local 文件；定时任务可加 `--offline` 减少启动联网。
- `pi --export <session.jsonl> [out.html]` 导出 HTML，不调模型；用 `--session-id`、`--fork`、`-c` 做分段可续会话。
