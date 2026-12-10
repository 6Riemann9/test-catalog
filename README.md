# test-catalog (v3.1)

跨语言、多粒度（单功能点、PR 增量、专项逻辑、整仓发版）的 **零依赖抗假绿测试验证与零记忆独立盲审生态工具**。

针对 AI Coding 最常见的四大病灶设计：
1. **“狐狸看鸡舍”（同源闭环幻觉）**：提供 `blind-audit` 隔离盲审包（剥离作者叙事与 commit message）+ `--verify --repo` 实盘文件/行号存在性及裁决矛盾核验，彻底物理隔离“写代码”与“审计打分”。
2. **假绿测试与过拟合 Mock**：提供跨语言词法剖析 + `audit-tests`（`FG01–FG07`：空断言、永真自嗨、空 `catch`、跳过测试、过度 Mock、纯弱断言、硬等待，支持 **SARIF 2.1.0** 输出）+ **零依赖原生异步微变异探针 `mutate`**（支持省略 `--cmd` 自动推导测试命令、`--bail` 早停与 7 类算子）。
3. **分级生态支持（Tier 1 深度强门禁 / Tier 2 轻量启发式）**：支持 `verify` 一键复合门禁、单功能点 `--target` 非 Git 选测（含 `tsconfig.json` `paths`、Python/Rust/Go 跨语言包/模块导入解析与 `--fail-on-empty`）、`doctor` 生态诊断与 [JSON Schema](./test-catalog.config.schema.json) 配置扩展；**Tier 1（JS/TS、Python、Go、Rust）** 享全量强门禁阻断，**Tier 2（Java/Kotlin、C#、PHP、Ruby、Swift、Dart、C/C++ 与自定义适配器）** 默认以非阻断 `warn` 提供轻量启发式审计与原生工具引导。
4. **全生命周期治理闭环**：完整向下兼容 v2.1 的 Code-as-Catalog（`sync`）、`T0–T3` 选测（`select`）、发版四道门禁（`validate`）与 Playwright 反假绿 UI 探针库（`ui-invariants.ts`，支持 Shadow DOM 宿主页穿透遮挡检测、可见属性 i18n 扫描与渐变背景提示）。

---

## 生态支持分级（Tier 1 深度支持 vs Tier 2 轻量启发式）

| 分级 | 覆盖语言与框架 | 选测 / 同步 / 盲审 | 反假绿审计 (`audit-tests`) | 增量微变异 (`mutate`) 与原生工具协同 |
|---|---|---|---|---|
| **Tier 1（深度支持）** | **JS / TS**（Vitest / Jest / Bun / Deno / Mocha / AVA / Node / Playwright / Cypress）<br>**Python**（pytest / unittest / uv / poetry）<br>**Go**（`go test`）<br>**Rust**（`cargo test`） | 全量资产发现、词法级多语言声明解析与精准增量/单点选测 | **全量强门禁阻断**：`FG01–FG03` 固定 `error`、`--strict` 下 `FG04` 升 `error`（硬阻断 CI） | 内置 `mutate` 默认 `minScore=60` 门禁；`doctor` 同时探测 `stryker` / `mutmut` / `cargo mutants` / `gremlins` |
| **Tier 2（轻量启发式）** | **Java / Kotlin**、**C# / .NET**、**PHP**（PHPUnit / Pest）、**Ruby**（RSpec / Minitest）、**Swift**、**Dart / Flutter**、**C / C++**，以及 `test-catalog.config.json` 自定义适配器 | 精确文件名/模式选测、`AUTO-CATALOG` 同步与零记忆盲审打包 | **默认非阻断告警（`tier2Mode: "warn"`）**：识别常见单测结构并输出 `[tier2]` 建议告警，避免复杂语法边角误杀；可传 `--tier2-strict` 升强阻断 | 提供基础增量变异与 `doctor` 原生工具指引（PITest / Stryker.NET / Infection / RuboCop / `dart analyze` / `clang-tidy`） |

---

## 目录结构

| 路径 | 职责说明 |
|---|---|
| [SKILL.md](./SKILL.md) | 4 粒度 × 跨语言总路由与工程铁律（Agent 入口） |
| [bin/test-catalog.mjs](./bin/test-catalog.mjs) | 统一生态 CLI 入口（进程内 `runCli` 零派生路由，支持 `npx` / `npm link`） |
| [scripts/verify.mjs](./scripts/verify.mjs) | 一键复合门禁 CLI（单次侦察串联 `select --run` + `audit-tests` + 可选 `--mutate`） |
| [scripts/doctor.mjs](./scripts/doctor.mjs) | 仓库栈诊断、高质量工具探测（Stryker/mutmut/fast-check/Hypothesis 等）与命令推荐 |
| [scripts/audit-tests.mjs](./scripts/audit-tests.mjs) | 跨语言反假绿静态审计 CLI（`FG01–FG07`、支持 `--format sarif` 集成 Code Scanning） |
| [scripts/mutate-probe.mjs](./scripts/mutate-probe.mjs) | 原生异步微变异探针（支持自动推导 `--cmd`、`--git-diff`/`--lines`、`--bail` 早停与字节级还原） |
| [scripts/blind-audit.mjs](./scripts/blind-audit.mjs) | 零记忆盲审数据包生成（`--max-files`）与 `--verify --repo` 实盘证据核验 |
| [scripts/select-tests.mjs](./scripts/select-tests.mjs) | 基于 Git diff / `--target` / `tsconfig` 别名与跨语言包导入的定向选测（支持 `--fail-on-empty`） |
| [scripts/scaffold-catalog.mjs](./scripts/scaffold-catalog.mjs) | 多栈仓库盘点与测试三件套初始化 |
| [scripts/sync-catalog.mjs](./scripts/sync-catalog.mjs) | 从源码注解反向同步 `AUTO-CATALOG` 索引 |
| [scripts/validate-catalog.mjs](./scripts/validate-catalog.mjs) | 严格文档、缺陷台账与签核单放行门禁 |
| [scripts/lib/](./scripts/lib/) | `cli-args`、`config-loader`、`language-registry`、`text-lines`、`code-lexer`、`test-block-extractor`、`repo-detect`、`test-selector`、`test-auditor`、`mutation-engine`、`markdown-table`、`scoring` |
| [test-catalog.config.schema.json](./test-catalog.config.schema.json) | `test-catalog.config.json` 官方 JSON Schema (Draft 2020-12) |
| [resources/](./resources/) | `worst-case-payloads.json`（安全占位与极端载荷）、`ui-invariants.ts`、`worst-case-fixtures.ts` |
| [references/](./references/) | 核心方法论、防假绿/微变异/盲审指南、算法与状态机测试清单与专项 `overlays/` |
| [tests/](./tests/) | 仓库自身的零依赖 `node:test` 全量回归测试套件（15 份测试文件） |

---

## 快速上手（任意粒度 / 任意语言）

### 1. 安装 Skill / CLI

```bash
# 作为 Skill 安装到全局目录
npx skills add 6Riemann9/test-catalog

# 或本地克隆并注册全局 test-catalog 命令
git clone https://github.com/6Riemann9/test-catalog.git
cd test-catalog && npm link
```

### 2. 场景化高频工作流

```bash
# ① 一键复合门禁（单次侦察串联定向运行测试 + 假绿严格审计 + 自动推导 --cmd 微变异 + --bail 早停）
node bin/test-catalog.mjs verify --repo <目标仓> --target src/pricing.py --strict --mutate --git-diff --bail

# ② 诊断项目技术栈、高阶测试工具与推荐命令
node bin/test-catalog.mjs doctor --repo <目标仓>

# ③ 分步执行与 SARIF 2.1.0 输出（--fail-on-empty 空命中返回退出码 3；mutate 省略 --cmd 自动推导）
node bin/test-catalog.mjs select --repo <目标仓> --target src/pricing.py --run --fail-on-empty
node bin/test-catalog.mjs audit-tests --repo <目标仓> --target src/pricing.py --strict --format sarif
node bin/test-catalog.mjs mutate --repo <目标仓> --target src/pricing.py --git-diff --min-score 60 --bail --run

# ④ 写完代码物理隔离导出零记忆盲审包 → 交给新会话/异构模型出报告 → --repo 实盘核验行号与裁决一致性
node bin/test-catalog.mjs blind-audit --repo <目标仓> --target src/pricing.py --max-files 12 --out .tmp-blind-packet.md
node bin/test-catalog.mjs blind-audit --verify .tmp-blind-report.md --repo <目标仓> --min-score 85 --fail-on-p0 --fail-on-p1

# ④ PR 增量与发版治理（兼容 v2.1 全部指令）
node bin/test-catalog.mjs select --repo <目标仓> --tier T1 --run
node bin/test-catalog.mjs sync --repo <目标仓> --catalog docs/testing/TEST-CATALOG.md
node bin/test-catalog.mjs validate --repo <目标仓> --catalog docs/testing/TEST-CATALOG.md --ledger docs/testing/BUG-AUDIT-LEDGER.md --signoff docs/testing/MANUAL-QA-SIGNOFF.md --strict --release --fail-on-block
```

### 3. 通过 `test-catalog.config.json` 接入任意自定义语言/框架

在目标仓库根目录放置 `test-catalog.config.json`（可绑定 [test-catalog.config.schema.json](./test-catalog.config.schema.json) 获取编辑器校验与自动补全）：

```json
{
  "$schema": "./test-catalog.config.schema.json",
  "scoring": {
    "baseScore": 100,
    "passThreshold": 80,
    "blockOnP0": true,
    "penalties": { "P0": 25, "P1": 7, "P2": 2, "P3": 0.5 }
  },
  "adapters": [
    {
      "name": "Zig",
      "extensions": [".zig"],
      "testPattern": "(?:^|/)tests?/.+\\.zig$|_test\\.zig$",
      "unitCommand": "zig test {{files}}"
    }
  ],
  "auditTests": {
    "ignoreRules": [],
    "ignorePaths": ["tests/fixtures/**"],
    "maxMockToAssertRatio": 1.5,
    "minAssertsPerTest": 1,
    "tier2Mode": "warn"
  },
  "mutation": {
    "maxMutants": 15,
    "minScore": 75
  }
}
```

---

## 本仓库自身全链路自测（Node >= 20 / 24 + 真实 Playwright 严格类型检查）

```bash
npm run check
npm run audit:self
npm run mutate:self
node bin/test-catalog.mjs verify --repo . --target scripts/lib/scoring.mjs --strict --mutate
```

---

## License

[MIT](./LICENSE)
