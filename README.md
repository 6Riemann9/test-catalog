# test-catalog (v2.1)

面向工程与 AI Agent 项目的 **代码即目录（Code-as-Catalog）、4 模态测试路由与反假绿 QA 治理体系** Skill 套件。

核心设计原则：
1. **不搞先填大表再写测试的文档官僚主义**：按意图分四条轨道直奔主题，默认由测试源码中的 `@TC-xxx / @T0 / @R0 / @covers` 注解自动派生测试目录。
2. **真正落地的 `T0–T3` 变更选测**：通过零依赖 `select-tests.mjs` 解析 `git diff` 与源码依赖，改局部点只跑对应单测与定向 E2E，不再把全量 E2E 塞进 `T0`。
3. **现代化反假绿探针与多栈去耦**：内置零强依赖 TS 探针库（支持 `oklch`/`color-mix` Canvas 解码、`position: absolute` 包含块、`elementsFromPoint` 遮挡、`requestfailed` 与软收集模式），并将 AI/桌面端与后端/CLI 规范拆分为按需 Overlay。
4. **严格自测闭环**：全套 CLI 脚本与 TypeScript 资源库自身具备零依赖 Node Test 自测套件与 CI 工作流。

---

## 目录结构

| 路径 | 职责说明 |
| :--- | :--- |
| [SKILL.md](./SKILL.md) | 4 模态路由主入口（`< 90` 行精炼核心剧本） |
| [scripts/scaffold-catalog.mjs](./scripts/scaffold-catalog.mjs) | 多栈无截断仓库盘点（`git ls-files` + `pnpm/yarn/bun/npm` + 精准区分 `*.spec.ts`） |
| [scripts/select-tests.mjs](./scripts/select-tests.mjs) | 基于 Git diff 与源码标注的 `T0/T1/T2` 定向选测与命令生成器 |
| [scripts/sync-catalog.mjs](./scripts/sync-catalog.mjs) | Code-as-Catalog 反向同步器（只更新 `AUTO-CATALOG` 区块，保留手写区） |
| [scripts/validate-catalog.mjs](./scripts/validate-catalog.mjs) | 严格门禁校验器（`{{TODO:...}}` 占位符、`--release` 阻断 `PENDING`、共享健康分公式） |
| [scripts/lib/](./scripts/lib/) | 共享核心库：`markdown-table.mjs`、`scoring.mjs`、`repo-detect.mjs` |
| [resources/ui-invariants.ts](./resources/ui-invariants.ts) | 零外部包强耦合 UI 不变量探针与 `auditPageUI` 软审计引擎 |
| [resources/worst-case-fixtures.ts](./resources/worst-case-fixtures.ts) | 极端字符串、UTF-8 精确字节生成、安全载荷、并发竞态栅栏与安全联接点清理 |
| [references/](./references/) | 核心方法论、隔离规范、手操指南、统一评分门禁与按需 `overlays/` |
| [templates/](./templates/) | 使用无歧义 `{{TODO:...}}` 占位符的项目测试文档模板 |
| [tests/](./tests/) | 仓库自身的零依赖 `node:test` 全量回归测试套件 |

---

## 快速使用

### 1. 安装 Skill

```bash
# 方式一：使用 skills CLI
npx skills add 6Riemann9/test-catalog

# 方式二：克隆到全局 Skills 目录
git clone https://github.com/6Riemann9/test-catalog.git ~/.agents/skills/test-catalog
```

### 2. CLI 工具链常用指令

```bash
# 只读侦察仓库技术栈与测试资产
node ~/.agents/skills/test-catalog/scripts/scaffold-catalog.mjs --repo . --json

# 轻量初始化（默认 minimal 仅建目录与签核单，full 模式附带缺陷台账模板）
node ~/.agents/skills/test-catalog/scripts/scaffold-catalog.mjs --repo . --out docs/testing --mode minimal

# 按当前 Git 变更精确挑选 T0 验证命令（追加 --run 可直接顺序执行并透传退出码）
node ~/.agents/skills/test-catalog/scripts/select-tests.mjs --repo . --tier T0 --run

# 从测试代码注解同步自动化目录
node ~/.agents/skills/test-catalog/scripts/sync-catalog.mjs --repo . --catalog docs/testing/TEST-CATALOG.md

# 提交 / 发版门禁校验（发版时追加 --release 严禁 PENDING 签核单与空台账放行）
node ~/.agents/skills/test-catalog/scripts/validate-catalog.mjs \
  --repo . \
  --catalog docs/testing/TEST-CATALOG.md \
  --ledger docs/testing/BUG-AUDIT-LEDGER.md \
  --signoff docs/testing/MANUAL-QA-SIGNOFF.md \
  --strict --release --fail-on-block
```

### 3. 在目标项目 E2E 中直接复用 TS 探针与夹具

将 [`resources/ui-invariants.ts`](./resources/ui-invariants.ts) 与 [`resources/worst-case-fixtures.ts`](./resources/worst-case-fixtures.ts) 拷入项目测试辅助目录：

```ts
import {
  attachErrorCollectors,
  auditPageUI,
  assertNotObscured,
} from "./ui-invariants";
import {
  EXTREME_STRINGS,
  createRaceBarrier,
  createIsolatedTempDir,
  cleanupTempDirWithRetry,
} from "./worst-case-fixtures";
```

---

## 运行 Skill 自身校验

本仓库自身遵循零污染与全自测铁律（Node.js `>= 20` 运行全套 CLI 脚本测试，Node.js `>= 24` 额外自动执行 TS 资源原文件自测）：

```bash
npm run typecheck
npm test
```

---

## License

[MIT](./LICENSE)
