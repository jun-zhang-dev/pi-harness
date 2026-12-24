# 只读评审 / 调查

没有产物要验收，`pi-worker` 不带 `--check`；每个视角一个 bgjob：

```bash
bgjob --strict --check "test -s $R/reports/$v.md" rev-$v \
  "pi-worker --model <p/id> --tools read,grep,find,ls --report $R/reports/$v.md --dir $REPO $R/$v $R/review-spec.md $R/$v.md -- '报告写到最终回复'"
```

- 只读工具写不了文件，报告就是最后一条回复：`--report <文件>` 让 pi-worker 在会话正常结束后把它写进文件（模型报错、没有文字时不建文件，`test -s` 就不过）。要跑测试再加 `bash`（bash 能改文件，只读靠契约）。
- 追问：`pi-worker resume [--report <文件>] $R/$v "第 3 点的依据是哪一行？"`。
- 评审要重做就换新 run_dir：已有会话的 run_dir 再派一次会 exit 2（只有 `bgjob --attach` 崩溃重跑例外）；接着问用 resume。
- 多路评审至少一路用不同模型家族（显式 `--model`，否则都继承主会话）：两家都报的当强信号，只有一家报的当候选。
