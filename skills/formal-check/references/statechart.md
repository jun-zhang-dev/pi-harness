# pstack /statechart 用法

上游：`https://github.com/cursor/plugins/tree/main/pstack/skills/statechart`（MIT，Lauren Tan）。写 view、命名、读报告的规则以上游
SKILL.md 为准，这里只记用的时候踩过的坑。

## 跑起来

```sh
git clone -q --depth 1 --filter=blob:none --sparse https://github.com/cursor/plugins.git && \
  (cd plugins && git sparse-checkout set pstack/skills/statechart)
# 没装 mise 时，statechart 仍需 tla2tools.jar + Java（tlc.sh 默认走 everystate，不再自动下载 jar）
# 如尚未缓存 jar，先跑一次 `TLC_ENGINE=java skills/formal-check/scripts/tlc.sh SPEC.tla CFG` 触发下载，或手动下载并核对 sha256：
#   mkdir -p ~/.cache/tla2tools/1.7.4
#   curl -fsSL -o ~/.cache/tla2tools/1.7.4/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
#   shasum -a 256 ~/.cache/tla2tools/1.7.4/tla2tools.jar  # 936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
TLA2TOOLS=~/.cache/tla2tools/1.7.4/tla2tools.jar JAVA=/opt/homebrew/bin/java \
  plugins/pstack/skills/statechart/scripts/statechart SPEC.tla --config CFG --view view.mjs --out OUT
```

入口脚本按 node ≥22.18 / bun ≥1.1.5 / deno 选运行时。有规则被破时退出码 1，产物照常写出
（`chart.mmd`、`report.md`、`tlc.out`）。先跑上游 `scripts/test/corpus/MediaPlayer` 对照 `report.md` 可确认工具链。

## 坑

- **中文全角标点**（，：（））在 Mermaid 里被转义成 `#65292;`，标题里会乱码。状态和箭头标签只用半角标点。
- **规则名**只能是 ASCII（TLA+ 标识符），图例里显示英文；交付时给一张"规则名 → 读者的话"对照表。
- **并行区域图**（`state()` 返回对象）要求各区域箭头组合出来的转移与模型真实转移完全一致，否则自动退化成父状态嵌套图
  （报告里写 "draws parent states in place of regions"）。退化原因几乎都是**隐藏变量**：决定转移的值没出现在任何标签里。
  实测三例：主会话"被谁叫醒"、等待脚本"是否已空转"、上下文刻度两档共用一个标签。办法是把它变成可见状态。
- 区域图的跨区域条件 `[when … is … and …]` 由工具生成、英文、view 改不了，区域多时很挤（7 区 → 35 箭头）。
  要么拆图，要么只把修复版给人看、现状版只用来出 bug 路径。
- 区域间强耦合、总是同时变的东西（如 git 分支随"worker 提交/合并"变）不要单独成区，合进相关区域或省略并在交付时说明。

## 渲染

上游要求 Pele（`pele@1.9.0`，选项 `{ limit: 1_000_000, outputLimit: 8_000_000, maxEdges: 10_000 }`），配色 CSS 在上游
`references/render.md`，加一行 `--pele-font: "Hiragino Sans GB", "PingFang SC", sans-serif;` 显示中文。

- SVG 用 CSS 变量着色：浏览器里正常，**resvg 不认 CSS 变量**（边与标签成黑块）。PNG 改用无头浏览器截 `svg` 元素。
- playwright-cli 禁止 `file://`：先 `python3 -m http.server <port> --bind 127.0.0.1` 再 `goto http://127.0.0.1:<port>/…`，
  截图 `run-code "async page => { await page.locator('svg').first().screenshot({path:'…/chart.png', scale:'device'}) }"`。
