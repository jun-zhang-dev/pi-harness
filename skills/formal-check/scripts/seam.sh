#!/usr/bin/env bash
# seam.sh <shim目录> <命令名> [--when '<参数 glob>'] [--if-file <路径>] [--once] [--before '<动作>…'] [--after '<动作>…']
#   在 PATH 上生成同名包装，把真实代码的某次调用钉在指定时刻：用来确定性复现/固化一个状态交错（回归测试同样可用）。
#   用法：seam.sh S tmux --when '*has-session*' --before 'touch:/t/go sleep:1'；然后 PATH=S:$PATH <被测命令>
#   动作（空格分隔，按序执行）：touch:<文件>  wait:<文件>[:<秒，默认 30>]（等文件出现，超时 rc=124 退出包装）  sleep:<秒>  rm:<文件>
#   --when    只拦参数（"$*"）匹配 glob 的调用，其余直接 exec 真命令；默认全部拦
#   --if-file 仅当该文件存在时生效（被测程序启动阶段也会调同一命令时，用它把接缝推迟到需要的时刻）
#   --once    只在第一次匹配时生效
#   每次被拦的调用在 <shim目录>/seam.log 追加 "epoch.纳秒 before|after 命令 参数"——事件时间线，复盘交错顺序用。
#   真命令按包装生成时去掉 shim 目录后的 PATH 解析并写死，避免包装递归调用自己。
set -euo pipefail
[ $# -ge 2 ] || { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
dir=$1 cmd=$2; shift 2
when='*' iffile= once= before= after=
while [ $# -gt 0 ]; do
  case $1 in
    --when) when=$2; shift 2;; --if-file) iffile=$2; shift 2;; --once) once=1; shift;;
    --before) before=$2; shift 2;; --after) after=$2; shift 2;;
    *) echo "seam.sh: 未知参数 $1" >&2; exit 2;;
  esac
done
mkdir -p "$dir"; dir=$(cd "$dir" && pwd)
real=$(PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep -vxF "$dir" | paste -sd: -) command -v "$cmd") \
  || { echo "seam.sh: PATH 上找不到 $cmd" >&2; exit 2; }
for a in $before $after; do
  [[ $a =~ ^(touch|rm):.+$|^wait:[^:]+(:[0-9.]+)?$|^sleep:[0-9.]+$ ]] || { echo "seam.sh: 动作格式不对：$a" >&2; exit 2; }
done
gen() { # 把动作列表转成 bash 语句
  local a out=
  for a in $1; do
    case $a in
      touch:*) out+="touch $(printf %q "${a#touch:}"); ";;
      rm:*) out+="rm -f $(printf %q "${a#rm:}"); ";;
      sleep:*) out+="sleep ${a#sleep:}; ";;
      wait:*) local f=${a#wait:} t=30; [[ $f == *:* ]] && { t=${f##*:}; f=${f%:*}; }
        out+="_w=0; until [ -e $(printf %q "$f") ]; do sleep 0.05; _w=\$((_w+1)); [ \$_w -ge \$(awk 'BEGIN{print int($t/0.05)}') ] && { echo 'seam: 等待超时 $f' >&2; exit 124; }; done; ";;
    esac
  done
  printf '%s' "${out:-:}"
}
log=$(printf %q "$dir/seam.log") mark=$(printf %q "$dir/.once-$cmd")
cat >"$dir/$cmd" <<EOF
#!/usr/bin/env bash
# seam.sh 生成：$cmd when='$when' if-file='$iffile' once=${once:-0} before='$before' after='$after'
real=$(printf %q "$real")
_seam() {
  [[ "\$*" == $when ]] || return 1
  $( [ -n "$iffile" ] && printf '[ -e %q ] || return 1' "$iffile" || printf ':' )
  $( [ -n "$once" ] && printf '[ -e %s ] && return 1; : >%s' "$mark" "$mark" || printf ':' )
  return 0
}
if _seam "\$@"; then
  printf '%s before %s %s\n' "\${EPOCHREALTIME:-\$(date +%s)}" $(printf %q "$cmd") "\$*" >>$log
  $(gen "$before")
  "\$real" "\$@"; rc=\$?
  printf '%s after %s %s rc=%s\n' "\${EPOCHREALTIME:-\$(date +%s)}" $(printf %q "$cmd") "\$*" "\$rc" >>$log
  $(gen "$after")
  exit \$rc
fi
exec "\$real" "\$@"
EOF
chmod +x "$dir/$cmd"
echo "seam: $dir/$cmd → $real（PATH=$dir:\$PATH 生效；时间线 $dir/seam.log）"
