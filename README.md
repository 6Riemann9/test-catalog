# test-catalog

面向工程与 AI Agent 项目的 **全量活测试目录与 QA 治理体系（Living Test Catalog）** Skill 套件。

解决两类常见研发痛点：
1. **避免验证范围失衡**：通过 **`T0–T3` 分级触发**，改一个局部点只跑 `T0` 定向测试，合并 PR 跑 `T1`，全量找 Bug 与发版前再跑 `T2/T3`。
2. **消除“断言通过但页面崩溃”的假绿**：通过 **`L0–L6` 分层金字塔 + Playwright UI 量化探针 + 目视审图 + 隔离极端夹具**，把自动化边界与人工手操边界划清，并用零依赖 CLI 脚本校验实证账本与放行红线。

---

## 核心能力

- **6 步测试工程流水线**：代码接缝侦察 → Google ACC × SFDIPOT 风险建模（`R0–R3`） → `L0–L5` 自动化与 `L6` 手操划界 → 宿主机零污染测试配套 → `T0–T3` 分级执行与反假绿 → 实证台账与 CI 健康分门禁。
- **零依赖 Node CLI 工具链**（`scripts/`）：
  - `scaffold-catalog.mjs`：自动识别技术栈（Node / TypeScript / Electron / Playwright / Cargo 等）、CI workflow 与存量测试资产，一键生成三件套骨架。
  - `validate-catalog.mjs`：静态解析 `TEST-CATALOG.md`、`BUG-AUDIT-LEDGER.md`、`MANUAL-QA-SIGNOFF.md`，校验 Case ID 唯一性、仓库路径真实存在性、缺陷实证标签与健康分门禁（默认 `P0 > 0` 或 `< 80` 分即触发 `BLOCK`）。
- **即插即用 TypeScript 探针与夹具**（`resources/`）：
  - `ui-invariants.ts`：控件重叠、视口越界、水平溢出、父容器裁切比例、WCAG AA 对比度、位置抖动、裸露 i18n Key、Console/PageError/HTTP 错误收集与审计截图落盘。
  - `worst-case-fixtures.ts`：极端字符串、Entity XSS / 路径穿越载荷、安全假凭据（防密钥扫描误报）、损坏 JSON/JSONL、万行中英混合性能数据集、隔离临时目录与 Windows 文件锁重试清理。

---

## 安装

### 方式一：使用 `skills` CLI（推荐）

```bash
npx skills add 6Riemann9/test-catalog
```

### 方式二：手动克隆到全局 Skills 目录

适用于 Antigravity / Codex 等遵循 `~/.agents/skills/` 约定的客户端：

```bash
git clone https://github.com/6Riemann9/test-catalog.git ~/.agents/skills/test-catalog
```

Claude Code 用户可克隆或软链到 `~/.claude/skills/test-catalog`。

---

## 目录结构

| 路径 | 职责说明 |
| :--- | :--- |
| [SKILL.md](./SKILL.md) | 主技能入口与 6 步端到端执行剧本 |
| [references/methodology-and-coverage-matrix.md](./references/methodology-and-coverage-matrix.md) | Google ACC × SFDIPOT 建模、M1–M9 正交视角与通用/AI 检查域 |
| [references/manual-and-exploratory-playbook.md](./references/manual-and-exploratory-playbook.md) | 自动化/手操划界决策表、十大必测手操、目视防假绿清单与 SBTM 漫游 |
| [references/harness-and-ui-invariants.md](./references/harness-and-ui-invariants.md) | 宿主机零污染隔离、双轨切换与 8 大 UI 量化不变量规范 |
| [references/bug-evidence-and-ci-governance.md](./references/bug-evidence-and-ci-governance.md) | 标准实证标签、P0–P3 标尺、健康度评分公式与 `T0–T3` 门禁 |
| [templates/master-test-catalog.template.md](./templates/master-test-catalog.template.md) | 项目主测试目录模板（含 `Case ID` 追踪表与能力域矩阵） |
| [templates/manual-qa-signoff.template.md](./templates/manual-qa-signoff.template.md) | 人工手操验收与发版签核模板 |
| [templates/bug-audit-ledger.template.md](./templates/bug-audit-ledger.template.md) | 实证缺陷台账与健康分门禁模板 |
| [scripts/scaffold-catalog.mjs](./scripts/scaffold-catalog.mjs) | 仓库盘点与三件套骨架生成 CLI |
| [scripts/validate-catalog.mjs](./scripts/validate-catalog.mjs) | 目录/台账/签核单严格门禁校验 CLI |
| [resources/ui-invariants.ts](./resources/ui-invariants.ts) | 通用 Playwright UI 量化不变量探针库 |
| [resources/worst-case-fixtures.ts](./resources/worst-case-fixtures.ts) | 极端脏数据、假密钥与隔离环境夹具工厂 |
| [LICENSE](./LICENSE) | MIT License |

---

## 快速上手

### 1. 在 AI 对话中直接触发

在任意代码仓库内向 Agent 提出例如：
- “按 `/test-catalog` 给当前项目搭全量测试目录，划清自动化与人工手操条目。”
- “参照 `/test-catalog` 做一次发版前全量找 Bug 审计并输出实证缺陷台账。”

### 2. 用 CLI 扫描仓库并生成三件套

```bash
# 仅输出仓库技术栈与存量测试资产 JSON（只读不写盘）
node ~/.agents/skills/test-catalog/scripts/scaffold-catalog.mjs --repo . --json

# 生成 TEST-CATALOG.md / MANUAL-QA-SIGNOFF.md / BUG-AUDIT-LEDGER.md
# 默认跳过已存在文件，如需覆盖请追加 --force
node ~/.agents/skills/test-catalog/scripts/scaffold-catalog.mjs --repo . --out docs/testing
```

### 3. 在提交 / CI 中运行门禁校验

```bash
# 严格校验 Case ID 唯一性、仓库脚本真实路径、缺陷实证标签与健康分放行红线
node ~/.agents/skills/test-catalog/scripts/validate-catalog.mjs \
  --repo . \
  --catalog docs/testing/TEST-CATALOG.md \
  --ledger docs/testing/BUG-AUDIT-LEDGER.md \
  --signoff docs/testing/MANUAL-QA-SIGNOFF.md \
  --strict --fail-on-block
```

校验逻辑遇到 `P0 > 0` 或计算健康分 `< 80` 时将输出 `gateDecision: "BLOCK"`，配合 `--fail-on-block` 以退出码 `1` 阻断流水线。

### 4. 在 Playwright E2E 中复用探针与夹具

可将 [`resources/ui-invariants.ts`](./resources/ui-invariants.ts) 与 [`resources/worst-case-fixtures.ts`](./resources/worst-case-fixtures.ts) 拷贝至项目的 E2E helper 目录直接引入：

```ts
import {
  assertNoHorizontalOverflow,
  assertNoHorizontalClipOrZeroWidth,
  assertElementContrastAA,
  attachErrorCollectors,
} from "./ui-invariants";
import {
  EXTREME_STRINGS,
  createIsolatedTempDir,
  cleanupTempDirWithRetry,
} from "./worst-case-fixtures";
```

---

## 工作流速览：`L0–L6` 与 `T0–T3`

| 触发级别 | 适用时机 | 执行范围 |
| :--- | :--- | :--- |
| **`T0`** | 单点开发 / 修 Bug | `L0` 静态检查 + 涉改模块 `L1/L2` + 定向 1–3 个 `L3` E2E |
| **`T1`** | 提交 / 合并 PR | 全量 `L0` + 全量 `L1/L2` + Smoke + 涉改域 `L3` E2E（涉及核心协议/安全附跑关键 `L4`） |
| **`T2`** | 阶段性全量找 Bug 审计 | 全套 `L3` + 多主题/视口矩阵 + `L4` Live 轨道 + `L5` 压测 + 白盒扫描 + 人工目视审图 |
| **`T3`** | 正式发版签核 | `T2` 全套 + 跨 OS 安装升级 Smoke + `L6` 人工手操验收单 + 探索性漫游（SBTM） |

---

## License

[MIT](./LICENSE)
