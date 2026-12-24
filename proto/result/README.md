# 后台任务的结论：result.json

每个 bgjob 任务结束时，在任务目录里写一份 `result.json`。想在自己的脚本里判断“过没过、为什么”，读它，不要去猜日志里的文字。只有 bgjob 写它。

- 打印一个任务的结论：`bgjob result <名字>`。任务没结束或不存在时退出码是 1。
- 写入顺序是 `result.json` → `verdict`（给人看的一行）→ 总账 → `rc`（退出码）。看到 `rc` 才算结束。

| 字段 | 意思 | 取值 |
|---|---|---|
| `run` | 命令怎么结束的 | [词表](../vocab/result-run.txt) |
| `selfcheck` | 任务自己测过没有 | [词表](../vocab/result-selfcheck.txt)，取自任务自己写的结论，没有就是 `unknown` |
| `acceptance` | 验收结果 | [词表](../vocab/verdict-words.txt) |
| `release` | 有没有人批准对外动作 | [词表](../vocab/result-release.txt)，停下来等人放行时是 `held`，其余是 `unknown` |
| `attention` | 需要谁来处理 | [词表](../vocab/attention.txt)，空数组表示不用管 |
| `reason.code`、`reason.key` | 原因代码；派活时还有是哪一段 | [词表](../vocab/result-reason.txt) |
| `verdict.word`、`verdict.text` | `verdict` 文件的第一个词和全文，没设验收时为 `null` | 只用来显示 |

完整格式见 [result.schema.json](result.schema.json)，例子见 [examples/](examples/)。`proto/vocab/` 里的词表是标准，代码和它不一致就是代码的错；测试会核对两边。`proto/build.sh` 用真的 bgjob 和假的模型造出各种状态的样本，供测试用。
