---
name: dispatch
description: >
  派活、委托后台 worker：写契约与验收，bgjob + pi-worker 单个任务、长任务切段、并行扇出、放行点、多波接力、只读评审，处理通知、失败恢复、续问和发布前过闸。派不派及纯命令后台看全局 AGENTS；脚本调模型（pi -p / pmap / pi-ok）走 headless-cli。
---

# 派活：bgjob × pi-worker

## 1. 选哪种跑法

```bash
# 在仓库外的任务目录下，W 是工作目录绝对路径。二选一：
pi-worker dispatch <名> --dir "$W" --check '<验收命令>' run spec.md 单位.md
pi-worker dispatch <名> --dir "$W" --segs segs run spec.md
```

- 单个活用 `--check`（至少一份契约）。预计一小时以上用 `--segs` 接力；独立模块在段目录里建子目录并行，后接合拢段（§3）。对照实验例外：每版各派一单、独立父目录，`--dir` 上一级只放自己的契约、验收和产物，避免互看；不是权限隔离。
- 部分可验就验能判的，用户要看设放行点，目标模糊先派发现段（§3）；看实测定下一波走 §6。持续纠偏留主会话。
- 只读评审/调查：直接 `pi-worker --tools read,grep,find,ls --report <报告> --dir <仓库> <run_dir> <提示.md>`，不带 worker 验收，外层 bgjob 验报告。看[只读评审](references/review.md)的多路、重做与追问；跨家族显式选模型。加 bash 就能写，另核对可写 MCP。

### 传参

`dispatch` 自动包 `bgjob --strict --self-verdict --verify-env PI_WORKER_VERIFY_ONLY=1 --watch <工作目录绝对路径>`，参数分开传，不把整串包成一个参数。名字**前**仅放 `--attach`、`--stall N`、`--watch <目录>`（可重复，给了就替换默认）、`--no-watch`；名字**后**是 worker 参数。`--check` / `--segs` 必选其一，不能带 `--report` 或 `-- "附加指令"`，要求写进文件。手写 `bgjob --strict --watch <单位> <名> 'pi-worker --check …'` 也能识别。

验收只写一处；另设隐藏总验收或钉间接依赖才手写：

```bash
bgjob --strict --check '<总验收>' --pin <脚本或目录> --watch <单位> <名> \
  'pi-worker --dir <单位> --segs <段目录> <run_dir> spec.md'
```

`--pin` 须配外层 `--check`，间接依赖逐个显式钉。内层不过看自报；内层过后以外层为准，**recheck 有外层 check 就跑外层**，确保它覆盖全部交付。

把 `<run_dir>/PROGRESS.md` 路径给用户。主会话可退出，中途不能插话，通知见 §4。

## 2. 写契约与验收

### 目录分层：控制面不进 `--dir`

任务目录放仓库外（`~/tmp/tasks/…`），存契约、段、验收及依赖、冻结清单、run_dir、波次计划、日志与前波结论。

`--dir`、`--watch` 指仓库或新建的任务子目录 `work/`（查越界可在任务目录 `git init`）。验收在 `--dir` 跑，绝对路径或 `../` 引控制面。

越界基线取 `--dir` 下的 git 文件，混放会把主会话写入也算越界。带验收模式只强制检查契约和段目录在外，否则 exit 2（确需例外 `PI_WORKER_ALLOW_CONTROL_IN_DIR=1`）。**移出去不等于 worker 读写不到**，间接依赖用 §1 的 `--pin`。

### 契约落文件

- `spec.md`：目标、范围与禁区、交付和验收；指定做法列硬约束，其余标「可偏离」或省略。探索验实质差异与可比证据，不预设赢家；优化定输入、基线、预算和不可退化项，禁 push、发布、改共享件、编造。共用要求只写一次。`NOTES.md` 记改动、遗留与未改疑点。
- **契约点名 skill**：活要用到某个 skill，就写「先读 `<SKILL.md 绝对路径>`」，别指望 worker 自己挑中。
- `<单位>.md` 固定 **为什么 / 必做 / 不做 / 验收 / 交付**。验收只写命令真能判的，其余如笔记内容、未自动测的性能目标列在交付，注明人工看。
- 范围内修根因、同类一起修；范围外才补丁并记录 `补丁：<文件:行> — 根因在 <位置>；<原因>`。预知根因可能在 X 就在必做明确允许改 X，并行时同步 `.paths` 且兄弟不碰 X，不用“最小改动”代替边界。
- 共享样式、基线、接口先冻结，验收比对；中途变动收回后统一同步、全部重验。跨模块先定接口再展开或主会话做；建表、迁移、服务层这类不同产物拆开。批量先试最小一个，看产物和遗留，修 spec 再展开。
- 无人值守时 worker 按合理默认处理歧义并写明。发布、删除、权限变更、push 留主会话。

兼容、迁移、优化定输入域、行为与环境，验易漏合法输入。

例：乱序按首次去重且不改入参：`xs = [2, -1, 2]; assert unique(xs) == [2, -1] and xs == [2, -1, 2]`。旧测试全绿也拒绝「必须升序」，不改调用方或夹具迁就。

### 义务表：先列要求，再写验收

有段目录或契约较长的活，派前在契约旁写 `obligations.tsv`（TAB 分隔），首行固定：`编号 出处 义务 状态 验收位置 缺口或交给谁`。逐份契约拆成一句话一条，状态四选一：

- `checked`：验收完整判到；`partial`：只判到一部分，写缺口；`delegated`：交给别处或人看，写谁在哪验；`uncovered`：没人验，写原因。
- 出处、验收位置写 `文件:行`，多处用分号隔开。`partial` / `uncovered` 要么补检查，要么改成 `delegated`，剩下的收回时逐条人工看并告诉用户。

`obligations-check obligations.tsv spec.md 段.md…` 查形状；`pi-worker dispatch` 会自动查并列出缺口，只提醒不拦。它判不了要求有没有拆全。worker 会读这份表：收回后另有抽查（如藏着的改坏版本）时只写「主会话复核」，抽查的内容和存在都不写进它看得到的文件。

### 验收脚本：先快后慢

77 条真实漏洞里六成是“没检查”或“写对字就能过”，写之前先看[常见写坏](references/check-pitfalls.md)。

**先问：拿什么当标准答案？** 写进 `spec.md`。有现成的（旧实现、原始单据、官方工具的输出）就逐项对，并数清真比到了几条；没有但能写成规则的，先写规则和反例；都没有的（好不好用、文案、口径）不全自动，先出样子设放行点给人看。

1. 判产物的内容保全、结构、运行、一致性，不只数文件。范围、干净工作区、本地提交等也实查，如 `test -z "$(git status --porcelain)" && test "$(git rev-list --count origin/<分支>..HEAD)" -ge 1`（检查本地领先，不单凭它证明从未 push）。
2. **判不了就 exit 77**。先探网络、凭证、依赖服务，缺前提打印原因并 `exit 77`，不要让模型迁就环境。用仓库测试时开头先跑 `test-guard --base <派单时基线提交> [--allow <放行文件>]`，原样传出失败码。基线用例/断言只许增加，删改 exit 77，主会话看过合理的列入 `--allow` 再验。
3. **至少一项走真实入口或真实数据**：用户怎么启动就怎么启动（装好的命令、软链、线上只读接口），数据取真实样本。worker 碰不到的（凭证、生产）在义务表标 `delegated`，主会话合入前亲自跑。
4. **实验和批量任务要数真跑成了几个**：有效结果数等于任务清单数，没启动、报错、限流、空输出都不算；只看“脚本结束了”不算验收。评分器先拿已知对错的样例各试一次。
5. 先跑本段新行为的廉价 oracle、grep、小基准，失败即非零。中间段只判本段；全量回归只放最后一段及外层总验收的末尾，避免预检、终检重复跑。独立实现/套件用 `ptest`（stdin 每行 `名字<TAB>命令`），任一失败整体非零，不写只看末项的循环。
6. 契约写明内循环只跑相关的测试，正式验收照跑全量。`--live-check` 在变更稳定后后台试验（`PI_WORKER_LIVE_SEC` 默认 20 秒），参考 `live/<键>.md`；全量部分放 `if [ -z "${PI_WORKER_LIVE:-}" ]; then …; fi`，后台 `PI_WORKER_LIVE=1` 只跑快检。

### 派出前自验

未做须红，合格须绿；多解另测其他合法解防误拒。

疑误判留原输出，worker 报反例不改验收；主会话确认后另存修订版，说明原因并重判全部可比样本。

无样本也在临时仓库正反测提交、范围、干净等，失败打印原因。

冻结测试用无前缀冲突的任务名，断言修复值，不只验“没复现”（可能中途退出），沙箱放 `${TMPDIR}`。

预检已过就跳过，bgjob 仍报 pass。过快时查 `chain.tsv` / PROGRESS 的 `skip`，未做就过先修验收（条件分支例外见 §3）。

## 3. 段目录与运行参数

```text
segs/
  01-模块/
    a.md  a.check  a.paths
    b.md  b.check  b.paths
  01-模块.gate
  02-合拢.md  02-合拢.check
  03-终渲.md  03-终渲.check  03-终渲.gate
```

- **串行**：`NN-名.md` 写本段特有要求，同名 `.check` 是 bash 脚本，exit 0 为完成。文件名补零排序。按中间产物只加验收点，不改任务内容，通常 2–5 段、每段约一小时以内。
- **并行**：一个子目录一组，每单位 `.md` + `.check`，各起会话。单位不写同一文件，只验自己（全局 import 会撞上兄弟改到一半），缓存临时文件放各自 `$PI_WORKER_UNIT_DIR`。所有验收可读 `PI_WORKER_RUN_DIR`、`PI_WORKER_SEG`。
- **越界**：Git 工作区每单位配 `.paths`，每行一个 glob。只配部分或非 Git 用此检查 exit 2；全不配不查。检查整组允许范围的**并集**，不是逐人归责，忽略 `__pycache__`、`node_modules` 等副产物。接普通合拢段做整体验收，过则跳过，有接缝才调 worker 修。
- **带验收参数**：默认每会话 `--timeout 3600`、每次验收 `--check-timeout 600`（超时算没过，全量慢就调大）、每段/单位重试与终检修复 `--retries 2`、并行 `--jobs 4`（编译、渲染、训练按资源调小）。链级一套 `--model` / `--tools`，串行共用会话，换模型或工具另派。

### 放行、占位与发现

- `.gate` 写用户明说要看什么，放在**要暂停执行的那一段**旁（并行组与子目录并列）。先验再问：已过直接跳过，包括放行点；并行全过才跳。派前反测 `.check`。用户说不用问就不设；主会话自己抽查写进验收，不靠 gate 叫回。终检修复与 recheck 不问放行。
- 串行 `.md` + `.pending` 可占位，轮到即停（78），即使有 `.check` 也不跑。补齐 `.check`、移除 `.pending` 后重发；有 gate 仍要确认。放行仅表示可以继续，具体选择须在两次运行之间写回后段契约和验收。
- **发现验收段**：01 交下一段验收草案与条目或 2–3 个有取舍说明的样品，只验齐全、可运行。02 放 `.md` + `.pending`，**把 `.gate` 设在 02 而非 01**，用户选后补齐再放行。允许后段淘汰样品才给 01 加空 `.discover`（并行组标记与目录并列）。最终交付另设普通段。

### 进度、终检与钉住

启动从头预检，跳过已过段，首个失败续原会话，带验收输出尾部重试。会话超时或报错但产物验过仍算过。

最后重验普通段，后段改坏前段就续问修复。
末段串行（含单个活）刚过、`--dir` 指纹未变且未再调 worker 时可沿用，`final-pass` 注明。外部新鲜度靠 §7。

发现段重发仍预检，通过记 `pass`；终检及 recheck 只核带版本的通过记录与定义快照（并行逐单位），不重跑脚本。缺失或不符直接失败，不让 worker 重做样品。

启动钉住段目录 `.md/.check/.paths/.gate/.pending/.discover`，使用时发现改动停 73。

退出前无论成败或信号都全量核对；未用段被改也记 `tamper` 和 `tampered`，本次不改码，下次拦。

命令行契约如 spec **仅快照不钉**，外部验收依赖既不自动钉也不入快照，另存副本并用 `--pin`。恢复见 §4。

### 组合写法

[条件跳段、串接生成器、单单位评审段](references/composition.md)：条件不成立会跳过 gate，recheck 也重跑生成器，串行评审并非独立会话。

## 4. 通知来了怎么办

`fail / 71` 先查 `chain.tsv` 最后失败行、`PROGRESS.md` 和 `checks/<键>.log`，别先改实现。可选：在本 skill 目录跑 `python3 -I scripts/diagnose.py "$R" "$key"`，见[轮次核对与验收自报](references/diagnose.md)。

**验收漏洞随任意结论交一次**：持链锁写结论时，新行列入 `open-holes`（键 + TAB + 原行）并记 `holes-delivered.tsv`。pass 或外层改判失败也逐条看。中断无结论留到下次；只重验不交。成立改验收重发或收回补验，否则收回时说明原因。

| 结论 | 处理 |
|---|---|
| `pass` / 0 | 只代表当时终检通过，按 §7 收回。漏洞提示不改 pass 字符串。 |
| `fail` / 71 | 段或单位重试耗尽（后段未做）、终检修复耗尽或发现证据不符。分清产物错还是验收错，修对应产物、契约或检查再发。越界则还原，确认无害才补 `.paths`；基线跨重跑保留，删 `oob/<段>.json` 会以当前工作区重置。 |
| `waiting` / 78 | 看 `gates/<段>.review.md` 的要求、上段或整组 diff 和放行命令。给用户看，确认后在两次运行间 `touch <run_dir>/gates/<段>.ok` 再发。等补契约先处理 `.pending`，不能只 touch。 |
| `unknown` / 77 | 验收判不了即停，不再调模型、不重试；并行其他单位做完，77 优先于普通失败。查日志修环境重发，缺权限等报用户。漏洞见下。 |
| 定义被改 / 73 | 对照 `tampered` 的前后哈希及 `contracts/` 快照，按下文处理。 |
| 启动/用法 / 2；占用 / 75 | 检查传参、段目录、会话启动（2/126/127 不重试）；占用等链或会话结束，不抢锁。 |
| bgjob 自验 `fail exit=N`、`check-changed` 或 `skipped` | 验收失败、pin 不符或任务非零/停止/被杀，查 log、check.log。一次会话 pi 非零原样返回；pi 为 0 但事件流没过 pi-ok 是 70，再查 err.log。评审重做换 run_dir。 |

**漏洞停链**：调起前后按内容比 `holes/<键>.md`，新增 `验收漏洞：` 且验收不过即报 unknown；与 exit 77 并存优先报 77，PROGRESS 附漏洞。还没停就被杀，重跑预检也拦；交过一次重发不再拦。不能核实作者（兄弟也能写）。成立改检查，不成立把判断写进段说明再发。

**篡改恢复**：重发逐文件看，仍是被改成的版本就继续 73；还原、改成另一认可版本或文件已不在则自动解除，留 `tampered.resolved-<时间>` 和 `tamper-cleared`。只重验同判但不清标记。明确接受原改动或旧格式标记才人工删 `tampered`。`contracts/index.tsv`、`NNN/` 内容变才新增版本；`pass/final-pass/final-fail` 的 `contract=NNN` 对账本 `links[].contract`。

**重发**：有退出码（含已中断）原样再派，**不要 `--attach`**，否则只取旧结果。通过段只预检，没过续原会话，重试重新计。`bgjob status <名>` 仍 starting/finishing 就等。崩溃、断电任务消失且无退出码才 `pi-worker dispatch --attach <名> <同样参数>` 或 `bgjob --attach <名> '<同一命令>'`。

## 5. 续问

跑完再问。追加或改要求先写回 spec、单位说明与验收，再续问或派新 worker，别只发消息。串行续 `<run_dir>`，并行续 `<run_dir>/units/<段>/<单位>`，只读续评审目录。全并行链根目录无会话，续它 exit 2。重做换新目录。

一次会话与续问默认限时 7200 秒，续问沿用 meta 的模型、档位、工具与目录。链锁 `.chain.lock` 与会话锁 `.lock` 不同；链跑验收的间隙续问可能抢到会话锁，反让原链 exit 75。确认整链结束后：

```bash
bgjob <名>-r1 "pi-worker resume <会话目录> '第 2 条遗留按 X 改'"
# 收到完成通知后，重验原任务，不是 -r1
bgjob recheck --timeout <秒> <名>
```

续问本身不带验收，另给不同 `--check` 清不掉原任务 stale。按前缀匹配，命名避开其他任务。发布闸门和同类错误升级见 §7。

## 6. 多波接力

下一波取决于实测时由主会话接（保持会话开着，不必人守）。任务目录写 `WAVE-PLAN.md`（目标、停止条件、不变决定、已做结论、下一波打算、更远只写方向）和 `WAVE-LOG.md`（波次、结论、一句话结果、在跑任务名、下一步），首波告知用户路径，别和 run_dir 的 PROGRESS 混用。

每波结束读结论、NOTES、产物，必要时 bgjob 纯命令测量，更新两份文件。未过不派下一波；通过才写下一波契约，“为什么”引实测数字及出处，派出时冻结。跨波共用 spec，笔记结论留控制面，代码可同仓接改。单波约一小时内，长活按 §3 切；自写长循环到里程碑退出，每段独立 bgjob 和验收。

## 7. 收回与发布

主会话收回后是唯一写者。核产物、模板数字和 NOTES：`验收漏洞：` 即使 holes 没报也按 §4 处理；`存疑：` 逐条判；`补丁：` 能修根因就修，否则记下来。同类错误出现第二次，除了修产物，再把它变成机器能拦的检查：守卫、验收脚本或仓库测试。

**仅主会话发布，先核任务集合再看退出码**：

```bash
bgjob recheck --timeout <秒> <前缀> && bgjob stale <前缀>
```

- 逐项核对每个预期任务都有一行且全 `ok`。给前缀零匹配两者都 exit 1；无已结束 pass 可验时 recheck 也 exit 1。无前缀全量空集仍可 exit 0；只匹配部分旧任务漏新任务也能过。
- recheck 重验已结束 pass，不调 worker 模型。外部结果（部署、线上文档/数据）目录没变也必须重验。默认 600 秒按整条命令计，至少给所有段验收耗时之和。期间不改 watch 目录、不抢 run_dir、不同名重派。`fail/unknown/busy` 会显示 `pass·recheck-*` 并阻塞 stale，修好再验 ok 重算指纹。
- 续问、手改、兄弟任务改 watch 目录都可能 `pass·stale`。原样重派或重验恢复；更新任务以相同命令或逐字节相同的 check 通过且目录未再变，旧单 `pass·superseded` 不拦。stale 看退出码，不看有没有汇总行。
- ls、stale 跨调用复用已重新验证的指纹，recheck 现算。新非 Git 任务还查 inode、ctime；旧单只看路径、大小、秒级 mtime，等长还原时间可能漏判，换新判据须重派。

### 成本与耗时

Rust：`jaq '{invocation_id,wall_ms,phase_ms,usage}' "$R/metrics.json"` 只看 run_dir 最近一次调用（续问、只重验会更新）。原单查 `~/tmp/agent-jobs/ledger.jsonl` 的 `links[].metrics`，按 invocation_id 对 `metrics.jsonl`，勿重复加事件和摘要。wall_ms 是总墙钟，phase_ms 分预检、worker 含工具、段验收、终检、后台验收、只重验，重叠不能加总。

usage 分输入、输出、缓存读写 token，models 按实际模型拆；cost_usd 是估算非实付，complete=false 不完整，null 不是零。旧单无摘要就汇总 `run.jsonl`、`resume-[0-9]*.jsonl` 的 assistant `message_end.message.usage`（含 units，排除 resume-last 软链）。详见仓库 `docs/pi-worker/metrics.md`。

## 8. 模型

- 取值顺序：`--model` / `--thinking` > 本机配置 `~/.pi/agent/pi-worker.json`（`{"model":"provider/id","thinking":"high"}`，两键可省，来源记 `config`）> 继承主会话。配了就不必每单手写 `--model`，pi 外也能派；文件写错 exit 2。续问沿用 `meta.tsv`；`config` 的模型失败不自动换。
- 没配时继承派出时主会话的模型和思考档位；pi 外要显式 `--model`。实际用的模型记在 `meta.tsv`，不会自动换。
- 查 `meta.tsv`（单位在 `units/<段>/<单位>/`）或账本 links 的 `model/model_src`；带验收启动先写关联记录，任务结束才入账；首次会话才有 meta，全 skip 则无。换模型先试一单。短时突发不代表持续容量；重活从低并发开始，避免争抢资源或耗尽交互订阅。
- 实现固定为 Rust：入口读取 `PI_WORKER_IMPL` / `BGJOB_IMPL` 与会话目录配置中的历史值；生产路径只认 `rs`，无会话时也默认 Rust。选 Go、bash、py、未知值或缺壳都 exit 2，不会回退到别的实现。直接调用、续问、只重验也遵守这一规则；新派发固定 Rust 路径供重验。`pi-worker verdict`、`bgjob status <名>…` 固定由 Rust 默认实现回答。

## 9. 坑

- **约束只是文字**：默认同用户权限、完整 bash。会话期间新增或改 `gates/*.ok` 会隔离并记 `gate-forged`，不是身份认证。收回查该段 `gate` 事件；`gates/`、`oob/`、`one-segs/`、`contracts/` 有 `ctl-write` 就别信该段放行或越界检查。账本 `verdict_src=other` 表示不是 worker 写的那版。终检修复不查越界，单位尽量独立目录，收回查 `git status`、`git diff --stat` 和 `.paths`。要限工具用 `--tools` 白名单。
- worker 不再派、不起后台，验收跑前台。worker-guard 对 bgjob 只放行 ls/status/stale 与 `result <名>`；会话退出会终止其后台任务。脚本用 `#!/usr/bin/env bash`，带验收需 bash ≥4.3。bgjob 只挡空闲睡眠，不挡合盖断电。
