#!/usr/bin/env bash
# 查这台机器上有没有要用的软件。install 用它；也可以单独跑：setup/deps.sh
#   setup/deps.sh         给人看：每样有没有、什么版本；缺了就打印能直接复制的安装命令。必需的都在 exit 0，缺必需的 exit 1
#   setup/deps.sh --tsv   给程序看：每行 名字<TAB>ok|old|missing<TAB>版本<TAB>最低版本<TAB>required|background|optional<TAB>用来做什么；最低版本为 - 表示没有查实过下限
#   setup/deps.sh --fix 名字…   只打印装这几样的命令
# 只查、只打印，不装任何东西。要在 macOS 自带的 bash 3.2 上、没有 bun 时也能跑，所以不用 TypeScript 写。
set -u
os=$(uname -s) here=$(cd "$(dirname "$0")/.." && pwd -P)
# 名字|最低版本|谁要它|用来做什么。最低版本要有依据（见 README「依赖」），没有依据的写 -，不拦
table='pi|-|required|本项目是给 Pi 加的一套扩展，没有它就没有可以加的东西
bun|1.3.0|required|运行本项目的脚本（安装器、pmap、hist 等）
bash|4.3|background|后台任务用它执行命令；macOS 自带的是 3.2，太旧
tmux|-|background|让后台任务在你关掉窗口后继续跑
rust|1.88.0|background|把 bgjob、pi-worker 两个程序编译出来（只在第一次和升级后编译）
git|-|optional|下载和升级本项目；派活时检查改动有没有越界
timeout|-|optional|规则模板和技能里的示例命令会用到（coreutils）
jaq|-|optional|技能里处理 JSON 的示例命令会用到
lark-cli|-|optional|只有要接飞书时才需要'
version_of() { # 打印版本号；没装就什么都不打印
  local out=""
  case $1 in
    rust) command -v cargo >/dev/null 2>&1 && out=$(rustc --version 2>/dev/null) ;;
    bun) out=$("$here/bin/_bun-run" --version 2>/dev/null) ;; # 与真正运行时同一种找法
    tmux) out=$(tmux -V 2>/dev/null) ;;
    bash) # 后台任务先找 Homebrew 装的，再找 PATH 上的
      for b in /opt/homebrew/bin/bash /usr/local/bin/bash "$(command -v bash 2>/dev/null)"; do
        [ -x "$b" ] && { out=$("$b" -c 'echo "$BASH_VERSION"' 2>/dev/null); break; }
      done ;;
    *) command -v "$1" >/dev/null 2>&1 && out=$("$1" --version </dev/null 2>/dev/null | head -2) ;;
  esac
  [ -n "$out" ] || return 0
  out=$(printf '%s\n' "$out" | sed -nE 's/^[^0-9]*([0-9]+(\.[0-9]+)*).*/\1/p' | head -1)
  printf '%s' "${out:-0}"
}
older() { # $1 比 $2 旧
  local a b i x y; IFS=. read -r -a a <<<"$1"; IFS=. read -r -a b <<<"$2"
  for i in 0 1 2; do
    x=${a[i]:-0} y=${b[i]:-0}
    [ "$x" -eq "$y" ] || { [ "$x" -lt "$y" ]; return; }
  done
  return 1
}
rows() {
  printf '%s\n' "$table" | while IFS='|' read -r name min need why; do
    v=$(version_of "$name")
    if [ -z "$v" ]; then st=missing; elif [ "$min" != - ] && older "$v" "$min"; then st=old; else st=ok; fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$st" "${v:--}" "$min" "$need" "$why"
  done
}
fix() { # 一条能直接复制的命令：用 && 连着，前一步没成就停；连成一条也是因为 Homebrew 的安装器会读键盘输入，分行粘贴会被它吃掉
  local n c pkgs="" pi="" bun="" rust="" lark="" steps=()
  for n in "$@"; do
    case $n in
      pi) pi=1 ;; bun) bun=1 ;; rust) rust=1 ;; lark-cli) lark=1 ;;
      timeout) pkgs="$pkgs coreutils" ;;
      jaq) [ "$os" = Darwin ] && pkgs="$pkgs jaq" ;; *) pkgs="$pkgs $n" ;;
    esac
  done
  if [ "$os" = Darwin ]; then
    [ -z "$rust" ] || pkgs="$pkgs rust"
    if [ -n "$pkgs" ] && ! command -v brew >/dev/null 2>&1; then
      b=/usr/local; [ "$(uname -m)" != arm64 ] || b=/opt/homebrew
      steps+=('/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"')
      steps+=("echo 'eval \"\$($b/bin/brew shellenv)\"' >>~/.zprofile" "eval \"\$($b/bin/brew shellenv)\"")
    fi
    [ -z "$pkgs" ] || steps+=("HOMEBREW_NO_ASK=1 brew install$pkgs") # 不设它，新版 Homebrew 会列完清单停下来问
    # 不用 brew 装 Bun：它在第三方源里，新版 Homebrew 会停下来问信不信任。先建 ~/.zshrc：新 Mac 没有它，Bun 就不会把自己加进 PATH
    [ -z "$bun" ] || steps+=('touch ~/.zshrc' 'curl -fsSL https://bun.sh/install | bash')
  else # Debian / Ubuntu 的写法；别的发行版换成自己的包管理器
    [ -z "$rust" ] || pkgs="$pkgs build-essential"
    [ -z "$pkgs$bun" ] || steps+=("sudo apt-get update" "sudo apt-get install -y curl unzip$pkgs")
    [ -z "$bun" ] || steps+=('curl -fsSL https://bun.sh/install | bash')
    [ -z "$rust" ] || steps+=("curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y")
  fi
  [ -z "$pi" ] || steps+=('curl -fsSL https://pi.dev/install.sh | sh')
  [ -z "$lark" ] || steps+=('npm install -g @larksuite/cli')
  n=${#steps[@]}
  for ((c = 1; c <= n; c++)); do printf '%s' "${steps[c - 1]}"; [ "$c" -eq "$n" ] || printf ' && \\'; echo; done
}
case ${1:-} in
  "") ;; --tsv) rows; exit 0 ;; --fix) shift; fix "$@"; exit 0 ;;
  *) echo "用法：setup/deps.sh [--tsv | --fix 名字…]" >&2; exit 2 ;;
esac
need="" more="" rc=0
while IFS=$'\t' read -r name st v min level why; do
  case $st in ok) echo "有    $name $v" ;; old) echo "太旧  $name $v（要 $min 以上）——$why" ;; *) echo "没有  $name ——$why" ;; esac
  [ "$st" != ok ] || continue
  case $level in required) need="$need $name" rc=1 ;; background) more="$more $name" ;; esac
done <<<"$(rows)"
if [ -n "$need" ]; then
  printf '\n缺少必须有的：%s。\n把下面整段复制到终端里，按回车。中间可能要你输入开机密码，输入时屏幕上不显示，是正常的；装 Pi 时会问几次，都按回车；只有最后问 Start pi now? 时输入 n 再按回车。\n\n' "${need# }"
  [ -z "$more" ] || printf '（推荐）连后台任务要用的一起装（%s）：\n\n' "${more# }"
  fix $need $more
  [ -z "$more" ] || { printf '\n（或者）只装必须的，以后再补：\n\n'; fix $need; }
elif [ -n "$more" ]; then
  printf '\n想用后台任务和派活，还要：%s。现在不装，别的功能照样能用。\n要装就把下面整段复制到终端里，按回车，装完再跑一次 ./install：\n\n' "${more# }"
  fix $more
fi
exit "$rc"
