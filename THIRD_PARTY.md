# 第三方软件与许可证

本仓库的代码和文档按 [MIT](LICENSE) 发布。**没有把第三方的源代码复制进来**；下面这些是用到、但各自独立安装或下载的东西，许可证以它们自己的仓库为准。

## 编译时会下载、并编进程序里的

| 名字 | 版本 | 许可证 | 用在哪 |
|---|---|---|---|
| [libc](https://github.com/rust-lang/libc)（Rust 库） | 0.2.x，准确版本见 `rust/*/Cargo.lock` | MIT 或 Apache-2.0 | `bgjob`、`pi-worker` 调用操作系统接口 |

没有 npm 依赖：脚本只用 Bun 和 Node 自带的功能。

## 要你自己装的

| 名字 | 许可证 | 用在哪 |
|---|---|---|
| [Pi](https://github.com/earendil-works/pi)（`@earendil-works/pi-coding-agent`） | MIT | 本项目是给它加的扩展；扩展引用它带的 `typebox`（MIT） |
| [Bun](https://bun.sh) | MIT（内含的部件见它的许可证文件） | 运行脚本和测试 |
| [lark-cli](https://www.npmjs.com/package/@larksuite/cli)（`@larksuite/cli`，可选） | MIT | 接飞书 |

## 用到某个功能时才会下载的

| 名字 | 许可证 | 什么时候 |
|---|---|---|
| [pi-vcc](https://www.npmjs.com/package/@sting8k/pi-vcc)（`@sting8k/pi-vcc`） | MIT | 你运行 `/memo --vcc` 或 `/handoff --vcc`，或者在某个目录开了自动整理（它缺省带 `--vcc`） |
| [everystate](https://www.npmjs.com/package/everystate) | MIT | 用 formal-check 技能检查 TLA+ 模型 |
| [TLA+ tools](https://github.com/tlaplus/tlaplus) | MIT | 同上，并且设了 `TLC_ENGINE=java` |

## 参考过写法的

- `skills/formal-check/references/statechart.md` 讲怎么使用 [cursor/plugins 里的 statechart](https://github.com/cursor/plugins/tree/main/pstack/skills/statechart)（MIT）。这里只有使用笔记，没有带上它的代码。
