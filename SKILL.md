---
name: test-catalog
description: >-
  工程与 AI Agent 项目的代码即目录、4 模态测试治理、反假绿 UI 量化探针、变更半径定向选测与实证门禁套件。
  当需要为局部 PR 补定向测试、开展发版前深度找 Bug 审计、建设零污染测试基座或执行发版签核门禁时使用（test catalog / T0-T3 / E2E audit）。
---

# test-catalog（v2.1 · 代码即目录与零污染 QA 治理）

以**测试源码标签为单一真相源**，通过 4 模态路由精准匹配开发与发版诉求：补小改动不强制先写大文档，用 `T0–T3` 按改动半径精确跑测，用量化探针和实证台账彻底消除假绿。

---

## 第一步：识别意图并路由到对应轨道（禁止默认强跑全量文档）

| 用户诉求 | 选择轨道 | 最小必做闭环（直接开干） |
|---|---|---|
| **局部改动 / 修 Bug / PR 补测** | **Track A · 定向补测** | 1. 读涉改模块边界（Seam）<br>2. 在合适层级（`L1/L2` 优先，`L3` 兜底）直接落盘测试，并标注 `@TC-xxx @R0/R1 @T0 @covers ...`<br>3. 跑 `select-tests.mjs --tier T0 --run` 实际执行定向测试过绿；若有目录再跑 `sync-catalog.mjs` 自动同步 |
| **深度找 Bug / 版本体检审计** | **Track B · 实证审计** | 1. 跑 `L0–L3` + 白盒竞态/安全扫查（UI 项目挂 `ui-invariants.ts` `auditPageUI` 与 `requestfailed` 监听，并人眼审图）<br>2. 仅基于 7 类实证标签输出 `BUG-AUDIT-LEDGER.md`<br>3. 跑 `validate-catalog.mjs --ledger ... --strict --fail-on-block` |
| **首次建立测试体系与隔离基座** | **Track C · 体系建基** | 1. 跑 `scaffold-catalog.mjs --json` 盘点技术栈与存量资产<br>2. 落盘零污染测试环境、拷入 `worst-case-fixtures.ts` / `ui-invariants.ts`<br>3. 跑 `scaffold-catalog.mjs --mode minimal` + `sync-catalog.mjs` 从代码生成目录 |
| **发版前全套签核与门禁放行** | **Track D · 发版签核** | 1. 跑 `T2` 全套自动套件 + 填完 `BUG-AUDIT-LEDGER.md`（若尚无则 `scaffold --mode full` 补齐）与 `MANUAL-QA-SIGNOFF.md`<br>2. 跑 `validate-catalog.mjs --catalog ... --ledger ... --signoff ... --strict --release --fail-on-block` 验证零 `PENDING`、零未关闭 `P0` 且健康分 `>= 80` |

> **脚本路径约定**：以当前被加载 `SKILL.md` 的所在目录为 `<skill-dir>`，优先在已安装路径查找 `scripts/*.mjs`；禁止在目标业务仓目录下猜想调用技能脚本。

---

## 第二步：四大零依赖 CLI 速查（`scripts/`）

1. **仓库盘点与骨架初始化**：
   `node "<skill-dir>/scripts/scaffold-catalog.mjs" --repo "<目标仓>" [--mode minimal|full] [--out "<dir>"] [--json]`
2. **变更半径定向选测与执行（`T0 / T1 / T2`）**：
   `node "<skill-dir>/scripts/select-tests.mjs" --repo "<目标仓>" --tier T0 [--base HEAD] [--run]`
3. **代码即目录反向同步（只更新 `AUTO-CATALOG` 区块，不伤手写区）**：
   `node "<skill-dir>/scripts/sync-catalog.mjs" --repo "<目标仓>" --catalog "<dir>/TEST-CATALOG.md"`
4. **门禁校验与健康分裁决**：
   `node "<skill-dir>/scripts/validate-catalog.mjs" --repo "<目标仓>" --catalog "<dir>/TEST-CATALOG.md" [--ledger ...] [--signoff ...] --strict [--release] --fail-on-block`

---

## 第三步：按技术栈按需加载深入指南与资源（Progressive Disclosure）

仅当当前任务涉及对应领域时再读取对应文件，避免无效占用上下文：

| 领域 / 场景 | 按需加载组件 |
|---|---|
| 风险建模（ACC × SFDIPOT）与 `L0–L6` 分层分工 | [references/methodology-and-coverage-matrix.md](./references/methodology-and-coverage-matrix.md) |
| 宿主机零污染隔离与 UI 量化探针（`ui-invariants.ts`） | [references/harness-and-ui-invariants.md](./references/harness-and-ui-invariants.md) · [ui-invariants.ts](./resources/ui-invariants.ts) |
| 极端字符串、伪密钥、XSS、损坏 JSONL 与并发竞态夹具 | [worst-case-fixtures.ts](./resources/worst-case-fixtures.ts) |
| 人工手操盲区、目视审图防假绿与 SBTM 探索漫游 | [references/manual-and-exploratory-playbook.md](./references/manual-and-exploratory-playbook.md) |
| 7 类证据标签、统一健康分公式与棘轮治理 | [references/bug-evidence-and-ci-governance.md](./references/bug-evidence-and-ci-governance.md) |
| **Overlay · AI Agent / LLM 与桌面端专项**（流式/沙箱/DPI/Electron） | [references/overlays/ai-agent-desktop.md](./references/overlays/ai-agent-desktop.md) |
| **Overlay · 后端 API / 微服务 / CLI 专项**（幂等/并发/退出码/信号） | [references/overlays/backend-api-cli.md](./references/overlays/backend-api-cli.md) |

---

## 第四步：五条工程铁律

1. **宿主机零污染**：强制独立临时目录、`PORT=0`、禁用自动更新与全局杀进程（禁 `taskkill /IM` / `pkill -f`），重型 GUI E2E 串行执行（`workers: 1, retries: 0`）。
2. **反假绿防线**：UI 测试不仅查元素可见，还须校验裁切（`>= 95%`）、现代 CSS WCAG AA 对比度、`elementsFromPoint` 遮挡与 `requestfailed`，关键状态必须人工核对截图。
3. **零猜测立项**：所有审计缺陷必须附 `[E2E实锤]` / `[白盒实锤]` 等标准证据标签与源码行号，未复现疑点单列，禁止空台账混出 `100 分 SHIP`。
4. **改一点走 `T0`**：严禁在本地日常开发阶段无差别运行全量重型 E2E；使用 `select-tests.mjs` 基于变更半径精确执行。
5. **代码即目录**：测试注解（`@TC-xxx @R0 @T0 @covers path`）随测试代码一起提交，由 `sync-catalog.mjs` 自动更新索引，彻底消灭过时僵尸表格。
