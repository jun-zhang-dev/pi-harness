# bin/bgjob-rs 与 bin/pi-worker-rs 共用的编译缓存壳（被 source，不单独执行）：找到与当前源码对应的 release 二进制，没有就编一个，
# 然后 exec 过去（argv[0] 保留调用路径，二进制按它找同目录的资源）。仍用 bash：入口壳不能依赖 bun。
# 入口先设好：pw_d 本目录（绝对路径）；pw_app 缓存目录名；pw_crate rust/ 下的目录名；pw_exe 二进制名，也是报错里的名字；
#   pw_slow 非空跳过快路径；pw_print 非空只打印二进制路径（编译好为止）、不运行。
# 快路径（不算哈希、不跑 rustc）：指针 <缓存>/<app>/fast/rs-<源码目录路径> 记着上次的键；二进制在，且源码（含目录本身：增删文件也算）、
#   依赖的同仓库 crate、rustc、rustup 的 settings.toml / toolchains/* 都不比指针新 → 直接 exec。指针的修改时间取开始算哈希之前，途中改的文件下次走慢路径。
# 慢路径：键 = sha256（rustc --version + 上面那些源码的名字与内容）前 16 位，二进制在 <缓存>/<app>/rs/<键>/<exe>。没有 cargo / rustc、编译失败 → exit 2。
# 文件名：在 bin/bgjob-* 里，改它时提交钩子照跑两个入口的测试；排在两个入口之前，git 按名字顺序更新工作区时不会先换入口、后有这份。
pw_run() { # 用 $pw_hash 对应的二进制；先刷 used 再 exec，清缓存的看它
  : >"$pw_cache/rs/$pw_hash/used" 2>/dev/null || true
  [ -z "$pw_print" ] || { printf '%s\n' "$pw_cache/rs/$pw_hash/$pw_exe"; exit 0; }
  exec -a "$0" "$pw_cache/rs/$pw_hash/$pw_exe" "$@"
}
pw_cache=${XDG_CACHE_HOME:-$HOME/.cache}/$pw_app
# ---- 快路径：全用内建命令（不 fork）；指针按未规范化的绝对路径 <真身目录>/../rust/<crate> 区分源码目录 ----
pw_root=$pw_d/../rust/$pw_crate
pw_ptr=$pw_cache/fast/rs-${pw_root//\//%}
# 本 crate 依赖的同仓库 crate（Cargo.toml 里 path = "../<名>"，如共享运行时 rust/agentrt）：它们的 Cargo.toml 与 src 一样算进快路径判断和缓存键
pw_re='path *= *"\.\./([^"/]+)"'
pw_deps=(); if [ -f "$pw_root/Cargo.toml" ]; then while IFS= read -r pw_l || [ -n "$pw_l" ]; do if [[ $pw_l =~ $pw_re ]]; then pw_deps+=("${BASH_REMATCH[1]}"); fi; done <"$pw_root/Cargo.toml"; fi
pw_dep_t=(); for pw_x in ${pw_deps[@]+"${pw_deps[@]}"}; do pw_dep_t+=("$pw_root/../$pw_x/Cargo.toml" "$pw_root/../$pw_x/src" "$pw_root/../$pw_x"/src/*); done
if [ -z "$pw_slow" ] && [ -f "$pw_ptr" ] && IFS= read -r pw_hash <"$pw_ptr" && [ -n "$pw_hash" ] \
   && [ -x "$pw_cache/rs/$pw_hash/$pw_exe" ] && [ -d "$pw_root/src" ]; then
  pw_ok=1
  for pw_t in "$pw_root/Cargo.toml" "$pw_root/Cargo.lock" "$pw_root/src" "$pw_root"/src/* ${pw_dep_t[@]+"${pw_dep_t[@]}"} \
              "${RUSTUP_HOME:-$HOME/.rustup}/settings.toml" "${RUSTUP_HOME:-$HOME/.rustup}"/toolchains/*; do
    if [ "$pw_t" -nt "$pw_ptr" ]; then pw_ok=; break; fi
  done
  pw_rustc=; IFS=: read -ra pw_pa <<<"$PATH"; for pw_p in "${pw_pa[@]}"; do [ -x "${pw_p:-.}/rustc" ] && { pw_rustc=${pw_p:-.}/rustc; break; }; done
  [ -n "$pw_rustc" ] && ! [ "$pw_rustc" -nt "$pw_ptr" ] || pw_ok=
  [ -z "$pw_ok" ] || pw_run "$@"
fi
# ---- 慢路径 ----
pw_root=$(cd "$pw_d/.." && pwd -P)/rust/$pw_crate
[ -f "$pw_root/Cargo.toml" ] && [ -d "$pw_root/src" ] || { echo "$pw_exe: 找不到 Rust 源码（应在 $pw_root）→ exit 2" >&2; exit 2; }
command -v rustc >/dev/null 2>&1 && command -v cargo >/dev/null 2>&1 \
  || { echo "$pw_exe: 没有 Rust 工具链（PATH 上找不到 cargo / rustc），编不了 Rust 版；装 rustup → exit 2" >&2; exit 2; }
mkdir -p "$pw_cache/fast" "$pw_cache/rs"
pw_ptr_tmp=$pw_ptr.tmp.$$; : >"$pw_ptr_tmp"   # 修改时间 = 算哈希之前
if command -v sha256sum >/dev/null 2>&1; then pw_sha=(sha256sum); else pw_sha=(shasum -a 256); fi
pw_files=(Cargo.toml Cargo.lock); for pw_f in "$pw_root"/src/*; do [ -f "$pw_f" ] && pw_files+=("src/${pw_f##*/}"); done
for pw_x in ${pw_deps[@]+"${pw_deps[@]}"}; do
  pw_files+=("../$pw_x/Cargo.toml"); for pw_f in "$pw_root/../$pw_x"/src/*; do if [ -f "$pw_f" ]; then pw_files+=("../$pw_x/src/${pw_f##*/}"); fi; done
done
pw_hash=$(cd "$pw_root" && { rustc --version; printf '%s\n' "${pw_files[@]}"; cat "${pw_files[@]}"; } | "${pw_sha[@]}" | cut -c1-16)
pw_dir=$pw_cache/rs/$pw_hash pw_bin=$pw_cache/rs/$pw_hash/$pw_exe
# pw_lock ex|nb <锁文件> <命令…>：拿到锁才跑命令、跑完放锁；nb 拿不到 → exit 75。macOS 没有 flock(1)，用 perl；锁 fd 默认 close-on-exec，残留的子进程不会占着锁。
pw_lock() { perl -MFcntl=:flock -e 'my $m = shift; open(my $f, ">>", shift) or die "lock: $!\n"; flock($f, $m eq "nb" ? LOCK_EX | LOCK_NB : LOCK_EX) or exit 75; my $r = system(@ARGV); exit($r == -1 ? 127 : ($r & 127) ? 128 + ($r & 127) : $r >> 8)' "$@"; }
# 在用判定：有进程正从这个文件运行（Linux 看 /proc/*/exe；其他系统 lsof 看打开它的进程，exec 的映像算 txt）→ 0。判不了也算在用（宁可不删）。
pw_inuse() {
  local e l
  if [ -e /proc/self/exe ]; then
    for e in /proc/[0-9]*/exe; do l=$(readlink "$e" 2>/dev/null) || continue; [ "${l% (deleted)}" = "$1" ] && return 0; done
    return 1
  fi
  l=$(PATH=$PATH:/usr/sbin:/usr/bin command -v lsof) || return 0
  "$l" -w -t -- "$1" >/dev/null 2>&1
}
if [ ! -x "$pw_bin" ]; then
  mkdir -p "$pw_dir"; pw_log=$pw_dir/build.log pw_t0=$(date +%s)
  # 增量编译的 target 每个检出一个，三个 crate 共用；编译 + 拷出在 <target>.lock 上串行：并发编不同源码时，拷出的一定是本次 cargo 刚编出的那个。
  # AGENTRT_SRC_KEY=<哈希> 被几个 crate 的 option_env! 读：键变了 cargo 必重编，不依赖源文件 mtime（cp -p 出旧 mtime 的改动也不会拷出旧二进制）。
  pw_rust=$(cd "$pw_root/.." && pwd -P)
  pw_tr=${XDG_CACHE_HOME:-$HOME/.cache}/pi-harness/rust-target; mkdir -p "$pw_tr"
  pw_tgt=$pw_tr/$(printf '%s' "$pw_rust" | "${pw_sha[@]}" | cut -c1-16)
  pw_build='who=$1 root=$2 tgt=$3 out=$4 log=$5 name=$7; export AGENTRT_SRC_KEY=$6
mkdir -p "$tgt" && printf "%s\n" "${root%/*}" >"$tgt/src-root" && : >"$tgt/used" || exit 1
if ! cargo build --release --offline --quiet --manifest-path "$root/Cargo.toml" --target-dir "$tgt" >"$log" 2>&1; then
  echo "$who: cargo build --offline 失败，联网再试一次（依赖只有 libc；输出见 $log）" >&2
  cargo build --release --quiet --manifest-path "$root/Cargo.toml" --target-dir "$tgt" >>"$log" 2>&1 || exit 1
fi
cp "$tgt/release/$name" "$out"'
  if ! pw_lock ex "$pw_tgt.lock" bash -c "$pw_build" pw-build "$pw_exe" "$pw_rust/$pw_crate" "$pw_tgt" "$pw_bin.tmp.$$" "$pw_log" "$pw_hash" "$pw_exe"; then
    cat "$pw_log" >&2; rm -f "$pw_ptr_tmp" "$pw_bin.tmp.$$"; echo "$pw_exe: Rust 版编译失败（$pw_root）→ exit 2" >&2; exit 2
  fi
  mv -f "$pw_bin.tmp.$$" "$pw_bin"
  echo "$(( $(date +%s) - pw_t0 ))s" >"$pw_dir/build-seconds"; : >"$pw_dir/used"
  # 清缓存：只留最近使用的 3 个哈希目录；有进程正从它运行的（长跑的链 / 执行体还要调自己）、1 分钟内用过的（刚要 exec）、1 小时内建的编译中目录不删
  ( cd "$pw_cache/rs" && pw_rs=$(pwd -P) && for d in */; do d=${d%/}; u=$d/used; [ -e "$u" ] || u=$d; printf '%s\t%s\n' "$(perl -e 'print +(stat shift)[9]' "$u")" "$d"; done \
      | LC_ALL=C sort -rn | tail -n +4 | while IFS=$'\t' read -r _ d; do
          [ "$d" = "$pw_hash" ] && continue
          if [ -x "$d/$pw_exe" ]; then
            [ -z "$(find "$d/used" -mmin -1 2>/dev/null)" ] || continue
            pw_inuse "$pw_rs/$d/$pw_exe" && continue
            rm -rf "$d"
          elif [ -z "$(find "$d" -maxdepth 0 -mmin -60)" ]; then rm -rf "$d"; fi
        done ) 2>/dev/null || true
  # 清共享 target：源码目录已不在（测试副本）或 7 天没用过的，拿得到它的锁（没人在编）才删
  ( for t in "$pw_tr"/*/; do t=${t%/}; [ "$t" = "$pw_tgt" ] && continue
      r=; [ -f "$t/src-root" ] && IFS= read -r r <"$t/src-root"
      if { [ -n "$r" ] && [ ! -d "$r" ]; } || [ -z "$(find "$t/used" -mtime -7 2>/dev/null)" ]; then pw_lock nb "$t.lock" rm -rf "$t"; fi
    done ) >/dev/null 2>&1 || true
fi
# 指针：第 1 行键，第 2 行它对应的源码目录（未规范化）；顺手删掉源码目录已不在的指针（测试副本留下的）
for pw_f in "$pw_cache/fast/rs-"*; do
  case $pw_f in *.tmp.*) continue;; esac
  { IFS= read -r _ && IFS= read -r pw_r; } <"$pw_f" 2>/dev/null && [ -n "$pw_r" ] && ! [ -d "$pw_r" ] && rm -f "$pw_f"
done
printf '%s\n%s\n' "$pw_hash" "$pw_d/../rust/$pw_crate" >"$pw_ptr_tmp.k" && touch -r "$pw_ptr_tmp" "$pw_ptr_tmp.k" && mv -f "$pw_ptr_tmp.k" "$pw_ptr"; rm -f "$pw_ptr_tmp"
pw_run "$@"
