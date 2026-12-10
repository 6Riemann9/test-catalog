# Overlay · 反假绿测试审计、增量微变异与零记忆对抗盲审

本指南沉淀跨语言（JS/TS、Python、Go、Rust、Java/Kotlin、C#、PHP、Ruby）消除 AI Coding“同源闭环自洽幻觉（狐狸看鸡舍）”的三道防线。

---

## 一、反假绿静态审计规则（`audit-tests` · `FG01–FG07`）

在保留语法结构、剥离注释与字符串字面量后，对每份测试源码执行 7 项确定性审计：

| 规则编号 | 严重度 | 检出模式 | 为什么它是假绿 | 修复做法 |
|---|---|---|---|---|
| `FG01` | `error` | 空跑无断言测试 | 调用函数但不验证返回值、状态或异常 | 补充强断言或错误分支断言 |
| `FG02` | `error` | 永真/恒等自嗨断言 | `expect(true).toBe(true)` / `assert True` / `assert_eq!(x, x)` 永远过绿 | 改为比对真实业务计算结果与独立期望值 |
| `FG03` | `error` | 空 `catch {}` / `except: pass` | 把真实崩溃吞掉后继续跑完测试 | 显式校验预期异常类型与消息 |
| `FG04` | `warn`（`--strict` 升 `error`） | `.skip` / `.todo` / `#[ignore]` / `@Disabled` | 永久跳过掩盖失效回归 | 修复用例或删除僵尸用例并记录缺陷编号 |
| `FG05` | `warn` | Mock 密度过高 | Mock 数 `>= 4` 且超过断言数 1.5 倍，实质只测了 Mock 自己 | 改用内存真实现、临时隔离目录或真实沙箱 |
| `FG06` | `warn` | 仅有弱存在性断言 | 全块只用 `toBeDefined()` / `assert.ok(x)` / `is not None` | 补值相等、结构契约与边界断言 |
| `FG07` | `warn` | 硬等待 / 高重试遮羞布 | `sleep` / `setTimeout` / `retries >= 3` 掩盖并发竞态 | 改用状态轮询、Fake Timers 或并发栅栏 |

### Tier 1 / Tier 2 分级门禁策略
- **Tier 1 深度支持（JS / TS、Python、Go、Rust）**：严格按上表严重度执行，`FG01–FG03` 固定为 `error`（`--strict` 下 `FG04` 升为 `error`）直接阻断；
- **Tier 2 轻量启发式（Java / Kotlin、C# / .NET、PHP、Ruby、Swift、Dart、C / C++ 及自定义扩展）**：在保留完整结构审计与规则标记 `[tier2]` 的同时，默认模式（`auditTests.tier2Mode: "warn"`）将严重度收敛为非阻断 `warn`，并配合 `doctor` 引导使用各语言原生静态分析与变异工具链，避免对长尾冷门语法误杀 CI；如项目需要一视同仁阻断，可显式传入 `--tier2-strict` 或在 `test-catalog.config.json` 中设置 `auditTests.tier2Mode: "strict"`。

### 透明豁免语法
仅在确有工程必要时（例如测试异步并发栅栏必须依赖事件循环让步），允许显式豁免并由脚本统计透明计数 `ignoredCount`：
- 单测块豁免：`// test-catalog-ignore FG07`（或 `# test-catalog-ignore FG07`）置于用例前一行或行尾；
- 整文件豁免：`// test-catalog-ignore-file FG05`（限文件前 12 行）。
- **SARIF 2.1.0 输出**：传入 `--format sarif` 可生成合规 SARIF 日志直接接入 GitHub Code Scanning / IDE 诊断面板；一键门禁推荐直接调用 `test-catalog verify --strict [--mutate]`。

---

## 二、零依赖增量微变异探针（`mutate`）与全量变异工具升级

**判定原则**：如果你故意把核心逻辑改坏（例如 `===` 改 `!==`、`>=` 改 `>` / 紧贴 `i<n`、`&&` 改 `||`、`!flag` 改 `flag`、`+` 改 `-`、`true` 改 `false`），关联单测依然全部 PASS，则这组测试就是假绿。

1. **单功能点极速闭环（支持省略 `--cmd` 自动按 T0 推导与 `--bail` 早停）**：
   ```bash
   # 只对本次 git diff 改动行注入高信噪比变异，省略 --cmd 自动匹配关联测试，配合 --bail 不可达标时提前止损
   test-catalog mutate --target src/auth.ts --git-diff --min-score 80 --bail --run
   ```
2. **安全保障协议**：
   - 先运行基线测试：基线未过绝不写盘（返回退出码 `2`）；
   - 内存快照 + `os.tmpdir()` 应急备份 + `finally` 与 `SIGINT/SIGTERM` 字节级 `Buffer.compare` 还原校验 + 按 PID 校验释放互斥锁；
   - 自动识别 `SyntaxError`/`IndentationError`/`error TS` 等编译错误为 `COMPILE_ERROR` 并从有效分母剔除；若全员编译报错则强制判 `FAIL`（`allCompileError: true`，即使 `minScore=0` 也禁止假绿通过）。
3. **升级为项目原生全量变异引擎**（由 `test-catalog doctor` 自动探测）：
   - JS/TS：`npx stryker run`（StrykerJS）
   - Python：`mutmut run`（mutmut）
   - Rust：`cargo mutants`（cargo-mutants）
   - Java/JVM：`mvn pitest:mutationCoverage` / `./gradlew pitest`
   - Go：`gremlins unleash`

---

## 三、写审分离与零记忆独立盲审流程（`blind-audit`）

1. **铁律**：编写实现与单元测试的会话/模型，**绝不能**在同一上下文里给自己的代码拍胸脯打分（“谁写代码，谁不打分”）。
2. **标准二步操作**：
   ```bash
   # Step 1：导出不含 commit 叙事的带行号源码、关联测试与客观假绿红旗数据包（可用 --max-files 控快照体量，静态审计仍全量覆盖）
   test-catalog blind-audit --repo . --target src/pricing.py --max-files 12 --out .tmp-blind-packet.md

   # Step 2：新开零记忆会话 / 独立只读 Subagent / 异构模型，仅根据该数据包打出盲审报告后做实盘证据门禁
   test-catalog blind-audit --verify .tmp-blind-report.md --repo . --min-score 85 --fail-on-p0 --fail-on-p1
   ```
   > 传 `--repo` 后，`--verify` 会核验报告中开放缺陷的每条 `file:line` 真实存在且行号不越界（拦截 `hallucinated_evidence`），并检查 `APPROVE` 与开放 `P0`/低分的逻辑矛盾（拦截 `verdict_inconsistent`），同时严格禁止跨列表项/标题/表格借用行号。
3. **两段式止损与防死循环协议**：
   - **全仓盲审封顶 1 轮**：单次发布周期只跑 1 轮全仓冷启动盲审（仅在发生跨模块架构大改时允许再补 1 轮）；
   - **单点修复严禁重跑全仓**：当主评审总分达标且仅剩明确单点 P0/P1 时，完成精准修复、补充回归单测并通过本地自检后，仅针对本次改动文件做轻量定向复核（如 `blind-audit --target <改动文件>` 或 Diff 核验）即可放行，避免换新冷启动审稿人反复通读全仓陷入发散死循环。
