# pi-worker 单次调用统计

想知道一次派活花了多少时间、多少 token、大概多少钱时看这份；平时用不到。下面命令里的 `$R` 是那次的运行目录（派活时写的 `run`），先 `R=路径` 再照抄。“链”指带验收、可能分几段、会重试的一次派活。

在 `<run_dir>` 看 `metrics.json`（最近一次收尾的摘要，临时文件写完再改名）和 `metrics.jsonl`（按完成顺序追加的事件，最后追加同内容的 `summary`）。每条都有 `kind` 和 `invocation_id`。重派、单独续问、只重验各开新 ID；链内自调的会话由父链计时，不另写一份摘要。统计不从历史回放，不参与验收、重试或返回码判定。

每条 `kind=phase` 和 `kind=summary` 记录还包含 `compaction_end_count` 与 `compaction_unclosed_start_count`。前者是本次事件流中 `compaction_end` 的数量，后者是没有对应 end 的 start 数量；summary 是本次调用内已结束会话的合计。计数只来自本次 pi stdout，不从历史 `metrics.jsonl` 回放。任一计数大于 0 时，worker 会话结束时额外打印 `本段压缩次数：N（未闭合 start：M）`；全为 0 时不打印。

## 耗时

- `kind=summary`：`rc` 是本次退出码。`wall_ms` 从原生进程入口计到收尾，不含外层编译壳。`phase_ms` 按阶段累加本次事件的 `duration_ms`，未执行为 0。均用单调钟，取整毫秒。并行单位及旁路可能重叠，启动、指纹、收尾等也有额外开销，**阶段之和不等于墙钟时间**。
- `kind=phase`：`seq` 是本次调用内按启动次序分配的序号，可用 `(invocation_id, seq)` 去重。`segment` 是段名，`unit` 是并行单位名，不适用时为空串。`attempt` 按段/单位从 1 数 worker 次数；验收关联最近一次 worker，尚未调起时为 0。`rc` 是该阶段退出码，不是链结论。
- `phase` 取 `precheck`（预检）、`worker`（链调起的一次会话，含内部回退；单独运行或续问则按实际 pi 调用计）、`check`（会话后验收，包括终检修复后验收）、`final`（终检扫描）、`live`（旁路验收，不含指纹采样）、`recheck`（只重验）。末段结果沿用、发现段凭证沿用等未执行的验收不记阶段。旁路被取消也记录实际等待结果。

```bash
# 本次各阶段耗时；只看同一 ID 的耗时最长的 5 次执行
jaq '{invocation_id,rc,wall_ms,phase_ms}' "$R/metrics.json"
id=$(jaq -r .invocation_id "$R/metrics.json")
jaq -s --arg id "$id" 'map(select(.invocation_id==$id and .kind=="phase")) | unique_by(.seq) | sort_by(-.duration_ms)[:5]' "$R/metrics.jsonl"
```

## 用量与估算金额

`kind=usage` 每次实际调 pi 写一条。它与 `phase=worker` 用 `(invocation_id, seq)` 关联；按 `(invocation_id, seq, call)` 去重。`call` 从 1 开始，链内 Astra 回退在同一会话下另记 `call=2`，单独运行时两次调用各有一个 `seq`。`rc` 是 pi 退出码。重试、并行单位按各自的 `segment`、`unit`、`attempt` 区分。链内自调通过本次 ID 和序号专用的临时文件交回用量，父链读完移除；不用历史会话或上次摘要补数。

`usage` 既出现在调用事件中，也出现在本次摘要中：

- `input`、`output`、`cacheRead`、`cacheWrite` 为四类 token 的已知小计。后两项是模型提示缓存的读写 token，与验收无关。`models` 按实际返回的 `provider/model` 分组，组内字段同总计（不再嵌套 `models`），缺身份的部分用 `unknown` 标识。
- 只读本次 stdout 的 assistant `message_end`，同一 pi 流中的非空 `message.id` 去重；不再计 `agent_end`。没有 ID 时不按文本或相同 token 数猜重复。`cost_usd` 只加 `usage.cost.total`，是美元估算值，**不是订阅实付**，不自行套价。部分缺费时保留已知小计；没有已知费用则为 `null`，已知零才计 0。
- `complete=false` 表示数据有缺口（如缺 token、金额、模型标识，或调用没有可用消息）。没有模型调用的只重验是空集：四个计数为 0、`models={}`、`cost_usd=null`、`complete=true`。不能用 0 替代未知金额，也不要把 `usage` 事件和 `summary` 相加。

## bgjob 账本

顶层调用在 `BGJOB_LINKS_FILE` 保留原关联行，结束时把摘要作为 `metrics` 对象写回本行。`ledger.jsonl` 的 `links[]` 因而是当时的快照，续问和重派不改旧账。只重验仍不发 link。为兼容其他进程同时追加和中途读取，声明时预留 16 KiB JSON 空白，先填 `invocation_id`；收尾核对原字节后只原位写自己的区间。模型回退改的是另一段等长前缀。写失败或摘要超过预留空间时诊断，直接查运行目录的完整摘要；强杀可能只留下 ID。

```bash
# 每次调用的分模型用量；从私有或默认任务账本取已经结束的任务
jaq -c --arg id "$id" 'select(.invocation_id==$id and .kind=="usage") | [.segment,.unit,.attempt,.call,.usage.models]' "$R/metrics.jsonl"
jaq -c '.links[]? | select(.kind=="pi-worker" and .metrics.kind=="summary") | [.run_dir,.metrics.invocation_id,.metrics.wall_ms,.metrics.usage.cost_usd,.metrics.usage.complete]' "${AGENT_JOBS_DIR:-$HOME/tmp/agent-jobs}/ledger.jsonl"
```

仅拿到运行目录锁后才写。链处理中断时，尚未取得退出码的阶段以中断退出码收尾。强杀或写失败可能缺事件或摘要，不能用上一份摘要推断当前任务已完成。写失败报 stderr，不改业务退出码。事件不记录命令行、环境、契约或会话正文。
