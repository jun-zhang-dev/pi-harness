# pi-harness

> **English.** A set of extensions, skills and command-line tools for the [Pi coding agent](https://github.com/earendil-works/pi).
> It adds guard rails around shell commands, keeps secrets out of the transcript, runs long jobs in the background with acceptance checks, hands work to unattended sessions, and carries context from one session to the next. Optional: a Feishu (Lark) bridge.
> Installed as symlinks, so `git pull` is the upgrade; `./uninstall` restores what was there. Docs and most messages are in Chinese. MIT licensed.

**没用过终端、不写代码？** 直接看[从零开始的安装和使用指南](docs/start-here.md)，每一步都写了敲什么、会看到什么。

## 这是什么

[Pi](https://pi.dev) 是一个在终端里用的 AI 助手：你用自然语言交代事情，它读写文件、执行命令。pi-harness 是给它加的一套扩展（往 Pi 里加功能的插件）、技能（教它怎么做某类事的说明文件）和命令。装上后照常用 Pi，多数功能自动生效。

它能帮你：

| 能力 | 例子 |
|---|---|
| **拦住常见的坑** | Pi 要跑 `npm test \| tail` 时自动改写，避免测试失败了却显示成功 |
| **不让密钥进对话** | 命令输出里带出一个 API key，进对话前换成 `[REDACTED-…]` |
| **不让长输出塞满对话** | 一条命令打印了两万行，只把开头和结尾给模型，全文存成文件 |
| **长任务放后台，做完叫你** | “把这三百个文件转成 PDF，放后台跑”，关掉窗口也不断，跑完对话里自动冒出结果 |
| **按验收标准判断做没做完** | 任务附带一条检查命令，“程序结束了”和“结果对了”分开告诉你 |
| **派一个会话独立干活** | 写清要求和验收，另起一个会话去做，没过就自己接着修 |
| **同一个问题问几百条数据** | 给一千条客服留言分类，自动补漏、拒收编造的编号 |
| **换新会话不丢进度** | `/handoff --new` 先写交接单再开新会话，旧会话的内容还能搜到 |
| **把经验记在项目里** | `/memo` 把这次弄明白的事整理进项目的 `memory/` 文件夹，下次接着用 |
| **几个会话互相传话** | 让做前端的会话给做后端的会话写信，问接口改了什么 |
| **接飞书**（可选） | 绑定一个群，新消息进 Pi，由它起草或代你回复 |

它**不是**安全沙箱。守卫只拦认得出的写法，Pi 仍然有和你一样的权限。处理不可信的内容或无人值守时，请看 Pi 文档里的[隔离运行](https://docs.earendil.com/pi/latest/containerization)。

## 依赖

macOS 或 Linux。Windows 没有验证过。`./install` 会检查下面这些（Python 3 除外，要自己确认），缺了就一次列全，并给出能直接复制的安装命令，不会替你装。

| 软件 | 谁要它 | 版本 | macOS 怎么装 |
|---|---|---|---|
| [Pi](https://pi.dev) | 必须 | 在 1.11.0 上验证过，更旧的没试过 | `curl -fsSL https://pi.dev/install.sh \| sh` |
| [Bun](https://bun.sh)（运行 TypeScript 脚本的程序） | 必须 | 1.3.0 以上（安装器和命令在 1.3.0 和 1.5.0 上跑过）；跑本仓库的全部测试要 1.5.0 | `curl -fsSL https://bun.sh/install \| bash` |
| Rust | 后台任务、派活 | 1.88 以上（1.87 编译不过）；在 1.88.0 和 1.100.1 上编译过 | `brew install rust` |
| tmux | 后台任务、派活 | 在 3.8a 上验证过 | `brew install tmux` |
| bash | 后台任务、派活 | 4.3 以上，在 5.3 上验证过；macOS 自带的 3.2 不够 | `brew install bash` |
| git | 下载和升级；派活时查有没有改到范围外的文件 | 在 2.50 上验证过 | `brew install git` |
| coreutils、[jaq](https://github.com/01mf02/jaq) | 规则模板和技能里的示例命令会用到 | 没有要求 | `brew install coreutils jaq` |
| Python 3 | 派活技能的诊断脚本、跑本仓库的全部测试 | 没有要求 | 装 Homebrew 时会带上 |
| [lark-cli](https://www.npmjs.com/package/@larksuite/cli) | 只有接飞书要 | 在 1.0.100、1.0.101 上验证过 | `npm install -g @larksuite/cli` |

Node.js 由 Pi 要求（22.19 以上），Pi 的安装程序会处理。还要有一个模型账号，见[入门指南第 3 步](docs/start-here.md#第-3-步让-pi-连上你的模型账号)。

**没有 Rust、tmux 或新版 bash 也能装**：守卫、会话交接、`pmap` 等照常可用，只少后台任务和派活。以后装齐了再跑一次 `./install`，会自动补上。

### 用到的第三方包

| 包 | 类型 | 要不要 |
|---|---|---|
| `libc` | Rust 库，编译时自动下载 | 用后台任务和派活时才需要 |
| `@sting8k/pi-vcc` | Pi 插件，用来搜本次对话被压缩掉的原文 | 可选。只有你用 `/memo --vcc`、`/handoff --vcc` 或开了自动整理时，才会装到当前项目里 |

没有 npm 依赖。各自的许可证见 [THIRD_PARTY.md](THIRD_PARTY.md)。

## 安装

```bash
git clone https://github.com/jun-zhang-dev/pi-harness ~/pi-harness
cd ~/pi-harness
./install
```

放在哪个目录都行，路径里有空格也可以，不需要 `sudo`。装完不要移动或删除这个目录：装上的是指向它的链接。真要移动，移完在新位置再跑一次 `./install`。

| 命令 | 作用 |
|---|---|
| `./install` | 先列出要做什么，问过你再装 |
| `./install --dry-run` | 只看，不动手 |
| `./install --with feishu,skills` | 加装可选部分，见下 |
| `./install --yes` | 不问，直接装 |
| `./install --check` | 检查装得对不对 |

**可选部分**：`feishu` 是接飞书，要先准备应用和登录，见[接飞书](docs/feishu.md)；`skills` 是三份写代码和做评测的技能（coding-discipline 写代码的纪律、formal-check 查并发问题、anchor-audit 设计评测）。

**它会动哪些地方**：

- `~/.pi/agent/extensions/`、`~/.pi/agent/skills/`、`~/.local/bin/` 里放链接。那里已经有同名东西的，跳过并告诉你，不覆盖。
- 你没有全局规则文件时，放一份 `~/.pi/agent/AGENTS.md`；有的话不动，模板放在旁边叫 `AGENTS.pi-harness.md`。
- 不改 `settings.json`、`models.json` 和 shell 的配置文件。
- 装了什么记在 `~/.pi/agent/pi-harness.json`，卸载时按它拆。

### 怎么确认装好了

`./install --check` 最后一行是“检查通过。”。然后打开 Pi（已经开着的输入 `/reload`），输入 `/handoff`，能看到这个命令，就说明扩展加载了。

如果安装时提示“还差一步”，照着把 `~/.local/bin` 加进 PATH（终端找命令的目录列表），再重新打开终端，否则 Pi 找不到 `bgjob`、`pmap` 这些命令。

## 五分钟上手

**1. 起一个带验收的后台任务。** 在任意目录执行：

```bash
bgjob --check 'test "$(cat hello.txt)" = done' hello 'sleep 5; echo done > hello.txt'
bgjob ls
```

第一条把 `sleep 5; echo done > hello.txt` 放到后台，跑完检查文件内容对不对。五秒后再看 `bgjob ls`，状态是 `done`，结论是 `pass`。也可以直接对 Pi 说：“把 `…` 放到后台跑，跑完检查 hello.txt 的内容是 done”，这样结束时对话里会有通知。

**2. 派一个活。** 在 Pi 里说：

> 用 pi-worker 派一个活：在 ~/tmp/tasks/primes/work 里写 primes.txt，列出 100 以内的全部质数，一行一个。验收：一共 25 行，最后一行是 97。

它会写好说明和验收命令，另起一个会话去做，做完通知你。想看进度，问它“派出去的活怎么样了”。这一步会用你的模型额度。

完整用法、手写命令和排错见[后台任务与派活](docs/background-jobs.md)。

**3. 换新会话。** 对话很长时输入 `/handoff --new`。它先把进度写进当前目录的 `.pi/handoff.md`，再开一个新会话读它。

## 环境变量与配置文件

都不用设也能用。环境变量要在启动 Pi 之前设，例如 `PI_TIMEOUT_GUARD_SECONDS=1200 pi`；想一直生效就写进 shell 的配置文件。

| 环境变量 | 作用 | 缺省 |
|---|---|---|
| `PI_CODING_AGENT_DIR` | Pi 的配置目录，安装器也按它放链接 | `~/.pi/agent` |
| `AGENT_JOBS_DIR` | 后台任务的记录放哪 | `~/tmp/agent-jobs` |
| `PI_JOB_STALL_SEC` | 后台任务多久没动静就提醒（秒） | `600` |
| `PI_JOB_NOTIFY=0` | 关掉完成通知和“不要干等”的拦截 | 开 |
| `PI_JOB_WAIT_GUARD=0` | 只关“不要干等”的拦截，保留通知 | 开 |
| `PI_TIMEOUT_GUARD_SECONDS` | 给容易卡住的命令自动加的时限（秒） | `600` |
| `PI_COMPACT_MAX_TOTAL`、`PI_COMPACT_MAX_LINE` | 命令输出超过多少字符就截短：总量、单行 | `12000`、`400` |
| `PI_CRED_GUARD_SOURCES` | 去哪些文件里读“已知的密钥”，冒号分隔 | `~/.config/secrets/` 里的文件和 Pi 的 `auth.json` |
| `PI_GUARD_LOG_DIR` | 守卫的日志放哪 | `~/.pi/agent` |
| `PI_HANDOFF_SIZE_HINT_MB` | 会话文件每长多少 MB 提醒一次换新会话 | `300` |
| `PI_BUN` | 指定用哪个 bun | 自动找 |

关掉某个守卫的变量见下面“规则”一节。飞书的设置见[接飞书](docs/feishu.md)。

| 配置文件 | 作用 | 例子 |
|---|---|---|
| `~/.pi/agent/pi-worker.json` | 派活缺省用哪个模型、想多深。写了就用它，**优先于当前会话的模型**；没有这个文件才跟当前会话一样。命令里的 `--model` 最优先 | `{"model": "厂商/模型", "thinking": "high"}` |
| `<项目>/.pi/handoff.json` | 交接的习惯：压缩后继续用本会话、自动提交交接单、给旧会话建搜索 | `{"compact": false, "commit": true, "hist": true}` |
| `<项目>/.pi/auto-checkpoint.json` | 有这个文件才启用：对话占满多少时自动整理记忆或写交接单，并压缩对话 | `{"threshold": 70, "action": "handoff", "vcc": false}` |
| `<项目>/memory/MEMORY.md` | 有这个文件，`/memo` 才在这个项目里生效；用 `/memo init` 创建 | |

## 规则

### AGENTS.md 模板在讲什么

`AGENTS.md` 是 Pi 每次开会话都会读的说明。这里带的[模板](AGENTS.md)只有一页，讲六件事：什么时候该停下来问、什么时候接着做；没有实际验证不能说做完；改文件不顺手扩大范围；几条命令行经验；哪些活放后台或派出去；怎么交接。每条都写了为什么。

**改成你自己的**：直接编辑 `~/.pi/agent/AGENTS.md`。你改过之后，升级不会覆盖它，卸载也会留着。好用的办法是，每当你第二次纠正 Pi 同一件事，就加一条；一段时间没起过作用的，删掉。文字规则会被忽略，真正不能出错的事靠下面的守卫，或者靠不给它权限。

### 每个守卫会拦什么

守卫是在命令执行之前或之后检查一遍的小扩展。“改写”是悄悄换成等价的正确写法并告诉模型，“拦下”是不执行并说明原因。

| 守卫 | 做什么 | 单条放行 | 关掉 |
|---|---|---|---|
| cred-guard | **拦下**写着明文密钥的命令、文件和要发出去的消息；命令输出里的密钥**打码** | 没有，改用文件或环境变量引用 | `PI_CRED_GUARD=0` |
| timeout-guard | `ssh`、`curl`、`pi -p` 等没写时限的，自动**加上**时限 | 调用时写明 timeout | `PI_TIMEOUT_GUARD=0` |
| pipefail-guard | 构建、测试接 `\| tail` 时**改写**，让失败能看出来 | 命令里写 `set +o pipefail` | `PI_PIPEFAIL_GUARD=0` |
| bash3-guard | 把脚本开头的 `#!/bin/bash` **改写**成 `#!/usr/bin/env bash`，避开 macOS 自带的旧版 | 内容里写 `bash3-ok` | `PI_BASH3_GUARD=0` |
| bsd-guard | 把 macOS 不认的 `cat -A` **改写**成 `cat -vet` | 命令里写 `bsd-ok` | `PI_BSD_GUARD=0` |
| edit-arg-guard | 模型把中文写坏时**修复**，修不了就**拦下**，防止写坏文件 | 没有 | `PI_EDIT_ARG_GUARD=0` |
| browser-guard | **拦下**接管你正在用的浏览器窗口、用你的登录状态自动刷 X/Twitter | 没有 | `PI_BROWSER_GUARD=0`；只关掉 X/Twitter 那条：`PI_BROWSER_GUARD_X=0` |
| worker-guard | 被派出去的会话再往下派活时**拦下** | 没有 | `PI_WORKER_GUARD=0` |
| job-notify | 派出后台任务后又 `sleep` 干等、绕开 `bgjob stop`、用 `tmux kill-session` / `kill-server` 杀任务时**拦下**（`kill`、`pkill` 不拦） | 命令里写 `BGJOB_WAIT_OK=1`（只管干等） | `PI_JOB_WAIT_GUARD=0`（只管干等）；`PI_JOB_NOTIFY=0` 连通知一起关 |
| compact-tool-output | 把太长的命令输出**截短**，全文存成文件给出路径 | 没有 | `PI_COMPACT_TOOL_OUTPUT=0` |

**看它拦了什么**：每个守卫把自己做过的事写进 `~/.pi/agent/<守卫名>.jsonl`，一行一次。例如 `tail -3 ~/.pi/agent/timeout-guard.jsonl`；`job-notify` 的在 `job-notify-guard.jsonl`。

**彻底不要某一个**：删掉 `~/.pi/agent/extensions/` 里对应的链接。下次运行 `./install` 会放回来，所以长期不用的建议设环境变量。

## 数据与隐私

**会发出去的**：Pi 会把对话、它读过的文件内容、命令的输出发给你选的模型厂商，这是 Pi 本来的工作方式。本项目自己不收集、不上传任何数据。装了飞书那一组，它会按你的绑定收发飞书消息。

**留在本机的**：

| 位置 | 内容 |
|---|---|
| `~/.pi/agent/sessions/` | Pi 自己存的完整对话 |
| `~/tmp/agent-jobs/` | 后台任务的命令、日志、结论。启动那一刻会写一份环境变量给任务用（可能含密钥，只有你能读），任务读完就删 |
| 派活的运行目录 | 那个会话的完整记录。结束后只给事件流 `run.jsonl`、`resume-*.jsonl` 和错误日志打码；**`session/` 里的完整对话不打码**，别把整个目录发给别人 |
| `~/.pi/agent/*.jsonl` | 守卫日志，部分带命令的前 120 个字符 |
| `~/.pi/agent/session-mail/`、`feishu-links/` | 会话之间的信件和在线名单、飞书绑定状态 |
| 系统临时目录的 `pi-compact/` | 被截短的命令输出的全文 |
| 项目里的 `.pi/`、`memory/` | 交接单、旧会话的文字版、整理过的记忆 |

**打码不是万无一失**：认的是常见格式，加上 `~/.config/secrets/`、`auth.json` 和环境变量里已有的值。没有特征又不在这些地方的认不出；Pi 自己存的超长输出、命令执行中滚动显示的内容也可能有明文。最可靠的办法是不让 Pi 读到密钥。

交接单、旧会话的文字版会自动写进 git 的忽略名单，`memory/` 不会。**例外**：`handoff.json` 里写了 `"commit": true`，交接单就会提交进 git，不再忽略。把项目推到公开仓库前先看一眼。

## 升级

```bash
cd ~/pi-harness && git pull && ./install
```

链接指向仓库，`git pull` 之后新内容就在了；再跑一次 `./install` 是为了补上新增的部分、重新编译。正开着的 Pi 输入 `/reload`。升级前最好没有在跑的后台任务。

## 卸载

```bash
~/pi-harness/uninstall
```

只拆装上的链接、没改过的规则模板和编译缓存，恢复到装之前的样子。有后台任务在跑时会先停下来告诉你。你改过的文件和用的时候产生的记录会留着，并列出位置。拆完再删掉 `~/pi-harness` 目录即可。Pi 本身不受影响。

## 常见问题

| 现象 | 怎么办 |
|---|---|
| Pi 说找不到 `bgjob` | `~/.local/bin` 不在 PATH 里，运行 `./install --check` 会给出要加的那一行；或者没装 Rust、tmux |
| 装完 Pi 里没变化 | 在 Pi 里输入 `/reload`，或重新打开 |
| 某条命令总被拦 | 拦截理由里写了替代做法；确实要用，按上面的表单条放行或关掉那个守卫 |
| 第一次用 `bgjob` 特别慢 | 在编译。`./install` 时已经编译过一次，之后只有升级或改了源码的第一次才会慢 |
| 编译失败 | `rustc --version` 看是不是低于 1.88；第一次编译要联网 |
| Pi 启动时报某个扩展加载失败 | 在仓库里运行 `bin/pi-ext-smoke`，会点名是哪个扩展。先试 `pi update` |
| 想临时完全不用它 | `pi -ne` 启动，不加载任何扩展 |

还是不行，欢迎提 issue，附上 `./install --check` 的输出（先看一眼里面有没有不想公开的路径）。

## fork 之后怎么改、怎么跟上更新

```bash
git clone 你的仓库地址 ~/pi-harness && cd ~/pi-harness
git remote add upstream https://github.com/jun-zhang-dev/pi-harness
# 以后想跟上更新时：
git fetch upstream && git merge upstream/main
bin/check && ./install
```

- 少改原有文件，冲突就少：自己的扩展放新目录 `pi-extensions/<名字>/`，在 `setup/install.ts` 的 `PIECES` 里加上名字。
- 目录：`pi-extensions/` 扩展，`skills/` 技能，`bin/` 命令，`rust/` 后台任务和派活的程序，`lib/` 共用代码，`proto/` 任务记录的格式，`tests/` 测试。
- 改完运行 `bin/check`：类型检查、测试、敏感词检查。只改了扩展可以用 `bin/check --fast`。它只是一条命令，GitHub、GitLab 或别的流水线里都能直接用。
- **推到公开仓库之前**，把公司名、客户名、同事名、内部网址写进 `.private-words`，一行一个（这个文件不会被提交），`bin/check` 会帮你找出混进来的。
- 仓库里的 `.harness-export.json` 是上游发布时用的文件清单，fork 之后可以不管它。

上游的内容由维护者从另一个仓库生成，所以合并请求不会直接并进来，而是由维护者搬过去再发布。

## 许可证

[MIT](LICENSE)。用到的第三方软件见 [THIRD_PARTY.md](THIRD_PARTY.md)。
