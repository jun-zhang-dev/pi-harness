# 六公理 + 跨语言降维

## 六公理

### 1. 类型系统是你的证明系统
让非法状态不可表示。把不变量编码进类型，而非靠运行时 if 检查。编译器是你跑过的最便宜的测试。

### 2. 解析，不验证（Parse, don't validate）
不可信输入在边界恰好被解析为类型化值一次。边界之内接收类型化值，永不重复验证同一个性质。
- **验证**：检查后仍是原类型（`str → str`，靠你记住它合法）。
- **解析**：检查后变成更窄的类型（`str → UserId`，类型系统替你记住）。

### 3. 一个名字就是一个概念
`UserId` 不是 `string`，`Seconds` 不是 `Milliseconds`。每个语义原语用 newtype 包装，不让原始类型裸奔，防止单位混淆和跨概念赋值。

### 4. 穷举变体匹配，始终
区分 tagged variant 用 `match`/`switch` + exhaustiveness check，不用 `if/elif/else`。新增变体时编译器逼你处理所有分支，消除"忘了处理新情况"的整类 bug。

### 5. 信任框架保证，只在边界验证
- 不对类型系统已证明的值做空检查（已 `unwrap` 的 Optional 还 `if x != null`）。
- 不对不会抛异常的代码做 `try/except`。
- 不对框架保证非空的返回做防御性判空。
防御性膨胀是 AI 生成代码的典型病，删。

### 6. 测试驱动，正确形状
Red → Green → Refactor。Given/When/Then 结构。测试锁**行为**不锁**实现**。

## 跨语言降维（同原则，不同实现）

### 默认不可变
| 语言 | 手段 |
|---|---|
| Python | `frozen=True, slots=True` 的 dataclass |
| Rust | 默认 `let`，需要改才 `let mut` |
| TypeScript | `readonly` / `Readonly<T>` |
| Go | 不导出字段 + 构造函数 |

### 尊重原语（newtype）
| 语言 | 手段 |
|---|---|
| Python | `NewType("UserId", int)` |
| Rust | `struct UserId(u64)` |
| TypeScript | branded type `type UserId = string & { __brand: 'UserId' }` |
| Go | `type UserID string` |

### 穷举匹配
| 语言 | 手段 |
|---|---|
| Python | `match` + `assert_never` |
| Rust | `match`（编译器强制穷举）|
| TypeScript | `switch` + `assertNever` |
| Go | sealed interface + exhaustive linter |

### 错误处理（无裸字符串错误）
| 语言 | 手段 |
|---|---|
| Python | 带类型的 `exception dataclass`，只捕获预期异常 |
| Rust | `thiserror` enum，`?` 传播声明过的错误 |
| TypeScript | `Error` 子类，`catch` 窄化再重抛 |
| Go | `errors.New` + 带类型 struct + `%w` 包装，每个 `(T, error)` 都检查 |

### 边界捕获
框架/外部输入在边界 `try/catch/parse` 一次，转成领域类型。内部代码信任类型，不再重复 try。catch 只捕获你**预期要处理**的，其余传播。

### 资源管理（RAII）
| 语言 | 手段 |
|---|---|
| Python | `with` / `async with` |
| Rust | `Drop` trait |
| TypeScript | `using` / `await using` |
| Go | `defer x.Close()` |

## 2026 技术栈（按语言）

| 语言 | 包管理 | 类型/Lint | 格式化 | 测试 | Web | DB | CLI | 日志 | LLM/Agent |
|---|---|---|---|---|---|---|---|---|---|
| Python | uv | basedpyright | ruff | pytest | FastAPI | SQLAlchemy 2.x async | typer+rich | structlog | pydantic-ai |
| Rust | cargo | rustc + clippy pedantic | rustfmt | cargo-nextest | axum | sqlx | clap | tracing | subprocess → Python |
| TypeScript | Bun | tsc `--noEmit` strict | Biome | bun test / vitest | Hono | Drizzle | @clack/prompts | pino | Vercel AI SDK |
| Go | go mod | golangci-lint v2 + nilaway | gofumpt | `go test -race -shuffle=on` | gin / chi | sqlc + pgx（非 GORM）| cobra | log/slog | net/http |

> Rust 的 LLM 调用通过 subprocess 桥接到 Python——承认 Rust 生态对 LLM/agent 不如 Python，务实选择，不强求纯 Rust。

## 适用边界（再强调）

| 场景 | 放松什么 | 保留什么 |
|---|---|---|
| 一次性脚本 / 原型 | newtype 可省 | 边界解析、错误处理、不裸字符串错误 |
| 热路径 | 评估 newtype 装箱成本 | 正确性不变量仍要，但可用更轻量编码 |
| EAV / 动态 schema | 强制穷举 match 会僵化 | 用 open enum + 显式 `default` 分支标记未知 |
| 遗留代码迁移期 | 不立刻 newtype | 新增代码遵守，旧代码渐进改造 |

**判断准绳**：规则在降低"非法状态概率"还是增加"无谓间接层"？前者留，后者放。
