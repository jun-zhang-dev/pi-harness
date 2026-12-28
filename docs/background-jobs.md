# 后台任务与派活

这里讲三个命令：`bgjob`（把一条命令放到后台）、`pi-worker`（派一个独立的 Pi 会话去干活）、`pmap`（同一个问题问几百条数据）。平时用不着记，在 Pi 里说“放到后台跑”“派出去做”就行；想自己敲、或想知道它在做什么时看这里。

先认两个词：

- **验收命令**：一条能判断“做完没有、做对没有”的命令。退出码（每个命令结束时留下的一个数字）是 0 算过，77 算“判不了”，其他算没过。断网、缺凭证这类没法判断的情况，让验收命令 `exit 77`。
- **任务目录**：每个后台任务的记录放在 `~/tmp/agent-jobs/<任务名>/`，里面有命令、日志和结论。

## bgjob：把一条命令放到后台

```bash
bgjob --check 'test -s out.csv' export 'python3 export.py > out.csv'
```

意思是：起一个叫 `export` 的任务，跑 `python3 export.py > out.csv`，跑完检查 `out.csv` 不是空的。选项写在名字前面。

| 想做什么 | 命令 |
|---|---|
| 看全部任务 | `bgjob ls` |
| 看一个任务的状态、结论 | `bgjob status export`、`bgjob result export` |
| 看日志 | `cat ~/tmp/agent-jobs/export/log` |
| 停掉 | `bgjob stop export` |
| 重新检查一遍结果还对不对 | `bgjob recheck export` |
| 命令有好几步，任何一步失败就停 | 加 `--strict` |
| 等某件事发生（比如文件出现） | `bgjob --until 'test -e done.txt' wait-done` |
| 删掉两周前结束的任务记录 | `bgjob gc` |

- 在 Pi 里派出去的任务，结束时对话里会自动冒出通知；十分钟没有任何动静也会提醒一次。在普通终端里派的没有通知，自己看状态。
- 任务在 tmux（一个让程序脱离窗口继续跑的工具）里运行，关掉终端窗口不影响它，**关机会中断它，合上盖子会让它暂停**。
- 验收命令要查内容，不要只查文件在不在。比如比较行数：`test $(wc -l < out.csv) -eq 301`。
- 全部用法：`bgjob help`。

## pi-worker：派一个会话去干活

适合要改很多文件、能写清楚“怎样算做完”的活。它另起一个 Pi 会话，没人盯着，验收没过就把验收的输出给它看、让它接着修，直到通过或者用完重试次数。

```bash
mkdir -p ~/tmp/tasks/primes/work && cd ~/tmp/tasks/primes
cat > spec.md <<'END'
在当前目录写 primes.txt：100 以内的全部质数，从小到大，一行一个。
END
pi-worker dispatch primes --dir ~/tmp/tasks/primes/work --model 厂商/模型 \
  --check 'test "$(wc -l < primes.txt)" -eq 25 && test "$(tail -1 primes.txt)" = 97' run spec.md
```

- `--dir` 是它干活的目录；说明文件和 `run`（运行记录目录）放在这个目录外面，免得它顺手改掉。
- `厂商/模型` 是占位，换成你自己的，比如 `anthropic/claude-sonnet-5-6`。不写 `--model` 时，先用 `~/.pi/agent/pi-worker.json` 里写的（`{"model": "厂商/模型", "thinking": "high"}`）；没有这个文件，在 Pi 里派就跟当前会话用同一个，在普通终端里派必须写。
- 看进度：`cat run/PROGRESS.md`。结论同样用 `bgjob status primes`、`bgjob result primes` 看。
- 结论常见四种：`pass` 过了；`fail` 没过：多半是重试用完仍没过，也可能是参数写错、运行目录被占用、改了不该改的文件；`waiting` 停下来等你看；`unknown` 验收自己判不了（退出码 77，比如断网）。没过时先看 `run/PROGRESS.md` 最后写的原因，再看 `run/checks/` 里的输出，分清是活没做对还是验收写错了。
- 它有和你一样的权限，会改文件、会花模型的钱。第一次先派小的，看过产物再放大。
- 分段接力、几个会话同时做、中途停下等人确认，见 `skills/dispatch/SKILL.md`；全部用法：`pi-worker -h`；每次用了多少时间和 token：[pi-worker/metrics.md](pi-worker/metrics.md)。

## pmap：同一个问题问几百条数据

```bash
pmap run --prompt 分类要求.md --in items.jsonl --out result --model 厂商/模型 --fields '类别=咨询|投诉|其他'
pmap verify result
```

`items.jsonl` 每行一条：`{"id": "1", "text": "内容"}`。它分批去问，核对每条都有答案、没有编造的编号、类别在给定范围里，缺的自动补问。`pmap verify` 再核一遍，可以直接当 bgjob 的验收命令。它只管“齐不齐、格式对不对”，**答案对不对要自己抽查**。

## 出了问题

| 现象 | 怎么办 |
|---|---|
| `command not found: bgjob` | 运行 `./install --check`，按提示把 `~/.local/bin` 加进 PATH；没装 Rust 或 tmux 的先补装 |
| `没有 Rust 工具链` | 安装时有、现在找不到了。装回 Rust，或把它加回 PATH |
| 任务状态是 `lost` | 电脑重启过或进程被强行结束。确认没有做到一半的副作用后，加 `--attach` 重派同一条命令 |
| 退出码是 0，结论却不是通过 | 没过的是验收，看日志里 `--- bgjob check` 那一段 |
| 想知道每次都跑了什么 | `~/tmp/agent-jobs/ledger.jsonl`，每个任务一行，只增不删 |
