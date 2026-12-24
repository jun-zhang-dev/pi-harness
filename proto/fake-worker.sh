#!/usr/bin/env bash
# 金样用的假 worker：build.ts 拷到 <out>/fake-worker 再用（清理时按命令行里的 <out> 找进程）。照 tests/lib/chain.ts 的假 worker：
# 记调用（n = 本样本第几次调用）、新起时建会话文件，然后 eval FAKE_ACT（默认 touch <段>.done）。
mkdir -p "$FAKE"
until mkdir "$FAKE/.lock" 2>/dev/null; do sleep 0.01; done
n=$(( $(wc -l <"$FAKE/calls" 2>/dev/null || echo 0) + 1 ))
seg=$(printf '%s\n' "$@" | sed -n 's/.*【段 \([^】]*\)】.*/\1/p' | head -1)
mode=start; [ "${1:-}" = resume ] && { mode=resume; shift; }
echo "$mode $seg" >>"$FAKE/calls"
rmdir "$FAKE/.lock"
while :; do case ${1:-} in --*) shift 2;; *) break;; esac; done
run=$1
[ $mode = start ] && { mkdir -p "$run/session"; : >"$run/session/s.jsonl"; }
act=${FAKE_ACT:-}; [ -n "$act" ] || act='touch "$PWD/${seg##*/}.done"'
eval "$act"
exit 0
