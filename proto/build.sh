#!/usr/bin/env bash
# 入口壳，逻辑在 build.ts（用法与各金样的造法也在那里）：
#   proto/build.sh <out>            现造金样
#   proto/build.sh --cleanup <out>  杀掉金样留下的进程并删掉 <out>
# proto/ 可以是单独拷出来改着验的副本（tests/proto.test.ts 的 PROTO_DIR），那时旁边没有 bin/，用 PROTO_BIN 里的 _bun-run
here=$(cd "$(dirname "$0")" && pwd)
run=$here/../bin/_bun-run
[ -x "$run" ] || run=${PROTO_BIN:-$here/../bin}/_bun-run
exec "$run" "$here/build.ts" "$@"
