# 71 定位与验收自报

`R` 是 run_dir。先从 `chain.tsv` 最后失败行取 `key`：串行填段名，单个 `--check` 填 `01-all`，并行单位如 `01-build/api`，组越界填段名。在 dispatch 目录可选跑：

```bash
python3 -I scripts/diagnose.py "$R" "$key"
```

脚本取同键**最近事件**，不是最后失败。重跑后若显示 pass、skip 或 final-pass，回到失败行对时间，另查当轮留档；脚本不枚举留档。`.fail-N.log` 也可能来自超时或 77，编号不是重试次数。

**71 先定位，不先改实现**：脚本只读 Rust 版同键证据（文本各取末尾 1 MiB），不执行日志。先核对轮次：`chain.tsv` 追加，`PROGRESS.md` 和 `checks/<键>.log` 可能已更新；缺证据按未知处理，必要时人工对照同键 `.fail-N.log` 留档。发现段查通过记录与快照；`oob` 查整组范围；超时查预算；其余按 SKILL.md §2 用同一输入复核基线、验收与产物。日志自报如 `断言：stable-order；期望：0；观察：1；复现：unique-unsorted` 只定位用例，不证明谁错。

## 用合法反例固定输入范围

兼容、迁移、优化先写**必须保持的输入范围 / 行为保证 / 环境假设**，从旧契约选一个新实现容易排除的合法输入，固定进验收。例如：

- 正例：优化 `unique(xs)`，仍接收任意顺序的整数列表（含空、负数、重复），按首次出现顺序去重、不改入参；Python 3.10 纯标准库，无预排序步骤。旧套件外再验 `xs = [2, -1, 2]; assert unique(xs) == [2, -1] and xs == [2, -1, 2]`，性能另测。
- 反例：为省内存只比较相邻元素，新增「必须升序」并对上述输入抛错。即便旧测试（全是升序）绿、性能达标也拒绝；保留乱序路径，不能改调用方或夹具迁就。

## CHECK_FAIL 包装

可选：在 `.check` 或 `--check 'bash ../verify.sh'` 指向的脚本末尾包最后一条验收命令，失败输出一行供诊断；替换示例路径和两个公开 ID（小写字母开头，限小写字母、数字、连字符，最多 24 字符）。期望/观察是退出码，`repro` 对应契约里的用例，不填命令、实参或密钥。

```bash
if bash ../checks/unique-unsorted.sh; then
  exit 0
else
  rc=$?
  printf '\nCHECK_FAIL assertion=stable-order expected=0 observed=%d repro=unique-unsorted\n' "$rc" >&2 || :
  exit "$rc"  # 包括 77；引擎仍按原码判断
fi
```


