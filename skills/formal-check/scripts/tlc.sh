#!/usr/bin/env bash
# tlc.sh SPEC.tla [CFG] —— 跑模型检查（默认 everystate 引擎，TLC_ENGINE=java 切回原版 TLC），打印摘要：状态数、每条被破规则的最短路径动作序列。
#   引擎开关：TLC_ENGINE=everystate|java（默认 everystate，Rust 无 Java）。
#   差异与切回 java 时机：
#     - everystate 不实现 -continue，遇到首个违例即停：因此无“N 条反例”计数，有违例时状态数标为“非全量”（全部通过时与 TLC 相同）。
#       被破规则集合仍靠下方“首轮没报的 INVARIANT 各单独补跑”收齐（同一状态同时破多条规则时 TLC 原版也会盖住后面的，同样靠补跑收齐）。
#     - 需要反例条数、有违例时的全量状态数，或 everystate 报解析/语义错误而 TLC 能跑时，设 TLC_ENGINE=java。
#   everystate：首次装 everystate@0.3.1 到 ${XDG_CACHE_HOME:-~/.cache}/everystate/0.3.1/（npm i --prefix，校验 -h 首行含 0.3.1）；
#     已有二进制可用 EVERYSTATE=<bin> 指定。全程不调用 java、不下载 tla2tools jar。
#   java（TLC_ENGINE=java）：首次下载 tla2tools 1.7.4 到 ${XDG_CACHE_HOME:-~/.cache}/tla2tools/1.7.4/ 并校验 sha256；
#     已有 jar 可用 TLA2TOOLS=<path> 指定。Java：JAVA=<bin>，默认 PATH 上的 java。
#   完整输出写 <SPEC 去掉 .tla>.tlc.out（OUT=<path> 可改），摘要只打必要几行，不把原文灌进上下文。
#   最短路径每步附上变了的变量（var: 旧→新，长值截断），对着真实代码逐步重放用。
#   超时：TLC_TIMEOUT 秒（默认 300）；模型状态无界时会一直跑，超时按退出码 2 报并提示加 CONSTRAINT。
#   退出码：0 全部规则成立且无死锁；1 有规则被破或死锁；2 解析/语义/运行错误或超时（看 .tlc.out）。
set -uo pipefail
[ $# -ge 1 ] && [ -f "$1" ] || { echo "用法：tlc.sh SPEC.tla [CFG]（CFG 默认同名 .cfg）" >&2; exit 2; }
spec=$1; cfg=${2:-${spec%.tla}.cfg}; out=${OUT:-${spec%.tla}.tlc.out}
[ -f "$cfg" ] || { echo "tlc.sh: 缺配置文件 $cfg" >&2; exit 2; }
engine=${TLC_ENGINE:-everystate}
case "$engine" in
  everystate|java) ;;
  *) echo "tlc.sh: 未知 TLC_ENGINE=$engine（可选 everystate|java）" >&2; exit 2 ;;
esac
if [ "$engine" = "java" ]; then
  ver=1.7.4 sha=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
  jar=${TLA2TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools/$ver/tla2tools.jar}
  if [ ! -f "$jar" ]; then
    mkdir -p "$(dirname "$jar")"
    timeout -k 5 120 curl -fsSL -o "$jar.tmp" "https://github.com/tlaplus/tlaplus/releases/download/v$ver/tla2tools.jar" || { echo "tlc.sh: 下载 tla2tools 失败" >&2; rm -f "$jar.tmp"; exit 2; }
    [ "$(shasum -a 256 "$jar.tmp" | cut -d' ' -f1)" = "$sha" ] || { echo "tlc.sh: tla2tools sha256 不符，已丢弃" >&2; rm -f "$jar.tmp"; exit 2; }
    mv "$jar.tmp" "$jar"
  fi
  java=${JAVA:-java}
else
  ev_ver=0.3.1
  ev_dir=${XDG_CACHE_HOME:-$HOME/.cache}/everystate/$ev_ver
  ev=${EVERYSTATE:-$ev_dir/node_modules/.bin/everystate}
  if [ -z "${EVERYSTATE:-}" ]; then
    if [ ! -x "$ev" ]; then
      command -v npm >/dev/null || { echo "tlc.sh: 安装 everystate 需要 npm" >&2; exit 2; }
      mkdir -p "$ev_dir"
      if ! npm_out=$(timeout -k 5 120 npm install --prefix "$ev_dir" --no-save --no-audit --no-fund "everystate@$ev_ver" 2>&1); then
        echo "tlc.sh: 安装 everystate@$ev_ver 失败：$npm_out" >&2
        rm -rf "$ev_dir"
        exit 2
      fi
      if [ ! -x "$ev" ] || ! "$ev" -h 2>&1 | head -n 1 | grep -qF "$ev_ver"; then
        echo "tlc.sh: everystate 版本校验失败（期望 $ev_ver），已删除 $ev_dir" >&2
        rm -rf "$ev_dir"
        exit 2
      fi
    fi
  else
    command -v "$ev" >/dev/null 2>&1 || { echo "tlc.sh: 找不到 EVERYSTATE=$ev" >&2; exit 2; }
  fi
fi
dir=$(cd "$(dirname "$spec")" && pwd)
# -metadir 放临时目录：TLC 默认在 spec 旁建 states/，会弄脏工作目录；单规则补跑的临时 cfg 也放这里
meta=$(mktemp -d "${TMPDIR:-/tmp}/tlc-meta.XXXX"); trap 'rm -rf "$meta"' EXIT
run_tlc() { # $1=cfg 绝对路径 $2=输出文件 [$3=everystate 额外参数]
  if [ "$engine" = "java" ]; then
    local m; m=$(mktemp -d "$meta/r.XXXX")
    (cd "$dir" && timeout -k 5 "${TLC_TIMEOUT:-300}" "$java" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -continue -metadir "$m" \
      -config "$1" "$(basename "$spec")") >"$2" 2>&1
  else
    (cd "$dir" && timeout -k 5 "${TLC_TIMEOUT:-300}" "$ev" ${3:+"$3"} -config "$1" "$(basename "$spec")") >"$2" 2>&1
  fi
  if [ $? -eq 124 ]; then echo "超时（${TLC_TIMEOUT:-300}s）：状态可能无界，加 CONSTRAINT 或缩小常量；部分输出见 $2" >&2; exit 2; fi
}
cfg_abs="$(cd "$(dirname "$cfg")" && pwd)/$(basename "$cfg")"
run_tlc "$cfg_abs" "$out"
# 首轮有规则被破 → 列出 cfg 里首轮没报的 INVARIANT，各生成只含它的 cfg 单独跑
extra=()
while IFS= read -r inv; do
  [ -n "$inv" ] || continue
  python3 - "$cfg_abs" "$inv" >"$meta/$inv.cfg" <<'EOF' || { echo "tlc.sh: 生成单规则 cfg 失败（$inv）" >&2; exit 2; }
import re, sys
KW = r"(?:CONSTANTS?|INIT|NEXT|SPECIFICATION|INVARIANTS?|PROPERTY|PROPERTIES|CONSTRAINTS?|ACTION_CONSTRAINTS?|SYMMETRY|VIEW|CHECK_DEADLOCK|ALIAS|POSTCONDITION)"
t = re.sub(r"\\\*[^\n]*", "", open(sys.argv[1], encoding="utf-8").read())
t = re.sub(r"(?m)^[ \t]*INVARIANTS?\b.*?(?=^[ \t]*" + KW + r"\b|\Z)", "", t, flags=re.S)
print(t.rstrip() + "\nINVARIANT " + sys.argv[2])
EOF
  if [ "$engine" = "everystate" ]; then
    # 单规则补跑只查该 invariant，避免浅层死锁挡住更深层 invariant 违例
    run_tlc "$meta/$inv.cfg" "$out.$inv" -deadlock
  else
    run_tlc "$meta/$inv.cfg" "$out.$inv"
  fi
  extra+=("$out.$inv")
done < <(TLC_ENGINE="$engine" python3 - "$cfg_abs" "$out" <<'EOF'
import os, re, sys
KW = r"(?:CONSTANTS?|INIT|NEXT|SPECIFICATION|INVARIANTS?|PROPERTY|PROPERTIES|CONSTRAINTS?|ACTION_CONSTRAINTS?|SYMMETRY|VIEW|CHECK_DEADLOCK|ALIAS|POSTCONDITION)"
cfg = re.sub(r"\\\*[^\n]*", "", open(sys.argv[1], encoding="utf-8").read())
invs = []
for m in re.finditer(r"(?m)^[ \t]*INVARIANTS?\b(.*?)(?=^[ \t]*" + KW + r"\b|\Z)", cfg, re.S):
    invs += m.group(1).split()
out_txt = open(sys.argv[2], encoding="utf-8", errors="replace").read()
broken = set(re.findall(r"Error: Invariant (\w+) is violated\.", out_txt))
deadlock = os.environ.get("TLC_ENGINE") == "everystate" and "Error: Deadlock reached." in out_txt
if (broken and len(invs) > 1) or (deadlock and invs):
    print("\n".join(i for i in dict.fromkeys(invs) if i not in broken))
EOF
)
TLC_ENGINE="$engine" python3 - "$out" ${extra[@]+"${extra[@]}"} <<'EOF'
import os, re, sys
engine = os.environ.get("TLC_ENGINE") or "everystate"
strip = lambda p: "\n".join(l for l in open(p, encoding="utf-8", errors="replace").read().splitlines() if not l.startswith("@!@"))
main = strip(sys.argv[1])
# 补跑的输出只取它自己那条规则的反例（死锁等在首轮已计）；状态数、完成标志、解析错误以首轮为准
t = main
parse_err = re.search(r"\*\*\*Parse Error\*\*\*|Parsing or semantic analysis failed|Semantic errors|TLC threw an unexpected exception|Error: TLC threw", t)
states = re.findall(r"(\d+) distinct states found", main)
best = {}
for text, only in [(main, None)] + [(strip(p), p.rsplit(".", 1)[1]) for p in sys.argv[2:]]:
  blocks = re.split(r"Error: (Invariant (\w+) is violated|Deadlock reached)\.", text)
  for i in range(1, len(blocks), 3):
    name = blocks[i + 1] or "死锁(NoDeadlock)"
    if only and name != only: continue
    steps = []  # [(动作, {var: 值})]
    # 多变量时每行 "/\ x = v"；只有一个变量时 TLC 打印 "x = v"（无 /\ 前缀）
    for m in re.finditer(r"^State \d+: <(\w+)[^\n]*\n((?:/\\ [^\n]*\n?|\w+ = [^\n]*\n?|[ \t]+[^\n]*\n?)*)", blocks[i + 2], re.M):
        vals, cur = {}, None
        for line in m.group(2).splitlines():
            mm = re.match(r"(?:/\\ )?(\w+) = (.*)", line)
            if mm: cur = mm.group(1); vals[cur] = mm.group(2).strip()
            elif cur: vals[cur] += " " + line.strip()
        steps.append((m.group(1), vals))
    n, prev = best.get(name, (0, None))
    if prev is None or len(steps) < len(prev): prev = steps
    best[name] = (n + 1, prev)
st_val = states[-1] if states else "?"
if engine == "everystate" and best:
    print(f"状态数: {st_val}（首个违例即停，非全量）")
else:
    print(f"状态数: {st_val}")
cut = lambda v: v if len(v) <= 40 else v[:37] + "..."
for name, (n, steps) in best.items():
    acts = [a for a, _ in steps if a != "Initial"]
    head = f"破 {name}: 最短 {len(acts)} 步: Init → " if engine == "everystate" else f"破 {name}: {n} 条反例；最短 {len(acts)} 步: Init → "
    print(head + " → ".join(acts))
    for k in range(1, len(steps)):
        a, cur = steps[k]; old = steps[k - 1][1]
        ch = [f"{v}: {cut(old.get(v, '?'))}→{cut(cur[v])}" for v in cur if old.get(v) != cur[v]]
        print(f"  {k}. {a}  " + ("；".join(ch) if ch else "（无变量变化）"))
if parse_err and not best:
    print("运行错误：见 " + sys.argv[1]); sys.exit(2)
if len(sys.argv) > 2:
    print(f"（首轮之外单独补跑了 {len(sys.argv) - 2} 条规则：{' '.join(p.rsplit('.', 1)[1] for p in sys.argv[2:])}；完整输出见 {sys.argv[1]}.<规则名>）")
if best: sys.exit(1)
print("全部规则成立" if "No error has been found" in main else "未见完成标志：见 " + sys.argv[1])
sys.exit(0 if "No error has been found" in main else 2)
EOF
