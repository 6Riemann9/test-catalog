---
name: test-catalog
description: >-
  搭建并执行项目的全量活测试目录（L0–L5 自动化 + L6 人工手操探索、隔离测试环境与极端夹具、UI 量化探针、T0–T3 门禁与实证缺陷台账）。
  当需要为项目设计全功能与 UI 测试目录、划分自动化与手操边界、补齐零污染 E2E/Live 测试配套、开展发版前全量找 Bug 审计或固化回归棘轮时使用（test catalog / master test plan / E2E audit）。
---

# 全量测试目录与质量工程体系（Living Test Catalog）

本技能把零散脚本升级为项目的**单一真相源活测试目录（Living Test Catalog）**：用可追溯的 `Case ID` 统筹 `L0–L5` 全层自动化与 `L6` 手操探索，用量化探针和**目视审图**消灭“断言过但页面崩”的假绿，并用 **`T0–T3` 分级触发**阻止改一行跑全量 E2E 的工程浪费。

**严格按以下 6 步流水线推进；每步必须满足其完成标准后才进入下一步。**

---

## Step 1 · 侦察代码接缝（Seam）与资产盘点

先运行零依赖侦察脚本一键扫描仓库结构、技术栈、可用门禁命令及存量测试基线（加 `--json` 只读取不写盘）：
`node "<skill-dir>/scripts/scaffold-catalog.mjs" --repo "<目标仓>" --json`

随后人工核实核心源码与 CI 配置（`package.json`、`Cargo.toml`、CI workflow、`tests/`、`*.spec.*`），禁止凭想象编造模块名。

1. **识别产品形态与真实交互界面**：Web / Electron Desktop / CLI / API Server / Native Engine / AI Agent 网关。
2. **定位所有 Seam（公共边界）与外部不可控依赖**：前后端 IPC/RPC 契约、磁盘持久化文件（SQLite/JSONL/配置文件）、沙箱进程边界、真实上游模型/支付网关。
3. **盘点现有 L0–L3 基线**：先确认已有 lint、typecheck、架构脚本、单测与 E2E 命令能否在干净环境跑通，标出既有的红灯或缺失。

> **完成标准**：完成脚本侦察并输出清晰的模块 Seam 清单、已有门禁实测状态、不可 Mock 外部依赖清单，且每条路径均已在本会话实际查证。

---

## Step 2 · ACC × SFDIPOT 风险建模与全覆盖展开

使用风险驱动模型替代“拍脑袋写清单”，确保覆盖正常路径之外的边界、并发、平台差异与状态恢复：

1. **构建 Google ACC 矩阵（Attributes × Components → Capabilities）**：逐个组件交叉质量属性（安全、持久、稳定、快、一致、可恢复、无障碍）列出能力点，按 `业务影响(1–3) × 故障概率(1–3)` 划定 **`R0–R3`** 风险等级。
2. **用 SFDIPOT 七维扫盲**：按 Structure / Function / Data / Interfaces / Platform / Operations / Time 七问排查漏测能力，重点补齐空态、万级规模、并发竞态、失焦中断与切上下文残留。
3. **跨层设计用例视角**：对重点功能使用九大正交测试法（`M1–M9`）覆盖正例、负例/边界、状态迁移、UI 几何、多主题组合、混沌故障、磁盘审计与白盒源码互证。

- 需要完整方法论表、ACC/SFDIPOT 规则与通用/AI 专项功能检查域时，读取 [methodology-and-coverage-matrix.md](./references/methodology-and-coverage-matrix.md)。

> **完成标准**：每个功能域均覆盖“正例、负例边界、并发/状态恢复、异常降级”四类能力，全部 `R0/R1` 能力点显式标出风险等级与目标测试层级。

---

## Step 3 · 精准划分自动化（L0–L5）与人工手操（L6）边界

让每一层只测它最便宜且抓得住的缺陷：

- **落 `L0–L2`（静态 / 单测 / 集成契约）**：类型/i18n/a11y/空 `catch`/文件体积棘轮、规则校验、权限策略、Reducer 状态机、Schema 与慢查询基准，**不要**把算法边界穷举塞进 E2E。
- **落 `L3`（确定性隔离 E2E）**：端到端主链路、跨组件同步、键盘焦点陷阱、`overflow-hidden` 裁切、WCAG 对比度、模拟网络故障/僵尸事件流。
- **落 `L4`（Live 真实联调轨道）**：连接真实模型网关、真实容器/OS 沙箱验证协议握手、报错透传与端到端行为，与 `L3` 分轨隔离执行。
- **落 `L6`（人工手操与探索）**：真实物理外设权限、IME 输入法选词按键、原生右键与剪贴板图片、多屏 DPI 拖拽、真机安装升级卸载、动效卡顿与**关键截图目视审图**。
- **多方按目录模板落盘**：一键生成预填好项目栈与存量资产的三件套到 `<目标仓>/docs/testing`：
  `node "<skill-dir>/scripts/scaffold-catalog.mjs" --repo "<目标仓>" --out "<目标仓>/docs/testing"`
  或直接参照模板：[master-test-catalog.template.md](./templates/master-test-catalog.template.md)、[manual-qa-signoff.template.md](./templates/manual-qa-signoff.template.md)。
- 需要完整的自动化/手操划界决策表、十大必测手操条目、目视防假绿清单及 SBTM 探索漫游指南时，读取 [manual-and-exploratory-playbook.md](./references/manual-and-exploratory-playbook.md)。

> **完成标准**：目录中每一条测试均有唯一 `Case ID`、`R0–R3` 风险级、执行方式（`自动`/`手操`/`混合`）、所属层级（`L0–L6`）、触发级别（`T0–T3`）与对应脚本路径或手操签核栏；零遗漏手操专属条目。

---

## Step 4 · 落盘全部测试配套设施（Test Readiness Package）

开测之前先确保环境与夹具完备且绝对安全，禁止直接对着用户生产环境/宿主机日常目录跑测试：

1. **宿主机隔离与零破坏红线**：测试实例强制注入独立随机临时 `HOME`/`CWD`/数据库与 `PORT=0`；禁用系统托盘/自动更新；严禁 `taskkill /IM` 或同类全局杀进程命令，仅清理自有子进程 PID 树；本地重型 GUI E2E 单并发串行（`workers: 1, retries: 0`）。
2. **集中构建极端测试夹具（Worst-Case Fixtures）**：按实际业务准备好空态、超长命令行/URL、重复短文本、畸形 JSON/损坏记录、工作区内外符号链接、Entity XSS、假密钥凭据（验导出脱敏）与万行性能夹具——可直接复用零依赖夹具工厂 [worst-case-fixtures.ts](./resources/worst-case-fixtures.ts)。
3. **植入 8 大 UI 几何与视觉量化探针**：直接使用去耦的通用探针库 [ui-invariants.ts](./resources/ui-invariants.ts)，在 E2E Helper 中启用裁切面积（`>=95%`）、WCAG AA 对比度（正文 `>=4.5:1` / 大字控件 `>=3.0:1`）、控件重叠（`<=1px`）、视口边界、水平溢出（`<=2px`）、位置抖动（`<=2px`）、零裸 i18n Key 及错误收集器。
4. **双轨夹具开关与失败四件套落盘**：确定性轨道与 Live 轨道分项目配置；失败必自动保存全窗截图、DOM 快照、Trace 与磁盘真源对比结果。

- 具体隔离方案、夹具清单、探针阈值和防 Flaky 规范详见 [harness-and-ui-invariants.md](./references/harness-and-ui-invariants.md)。

> **完成标准**：任何协作者或 Agent 依据目录即可在干净隔离环境独立一键启动 `L0–L5` 测试，不读写宿主机用户配置、不伤宿主机进程，且极端夹具与量化探针全部就绪。

---

## Step 5 · 按 T0–T3 分级执行与实证取证（Anti-False-Green）

按本次改动半径严格选择触发级别，**改一个局部点只跑 `T0`，合并 PR 跑 `T1`，深度审计或发版前再跑 `T2` / `T3`**：

1. **`T0` 单点开发验证（`<2m`）**：跑 `L0` 静态检查 + 变更模块 `L1/L2` + 目录中映射到该功能的 1–3 个定向 E2E spec。
2. **`T1` PR 合并门禁（`<8m`）**：跑全量 `L0` + 全量 `L1/L2` + Smoke + 涉改域 E2E（动核心模型/安全层时附跑关键 `L4`）。
3. **`T2` 全量找 Bug 审计**：跑全套 `L3` + 多主题/视口正交矩阵 + `L4` Live 轨道 + `L5` 压测 + 白盒差异扫描 + **逐张打开关键截图执行人工目视审图**。
4. **`T3` 发版签核**：完成跨 OS 打包与安装升级测试，并逐项走完《人工手操验收签核单》与 1–2 个 30 分钟探索性漫游会话（SBTM）。
5. **实证落账与自动门禁校验**：基于 [bug-audit-ledger.template.md](./templates/bug-audit-ledger.template.md) 汇总发现，确保每条缺陷带标准证据标签与源码行号/截图；随后运行自动校验脚本检查引用死链、证据完整性与健康分放行红线（`P0 > 0` 或 `< 80` 分阻断）：
   `node "<skill-dir>/scripts/validate-catalog.mjs" --catalog "<dir>/TEST-CATALOG.md" --ledger "<dir>/BUG-AUDIT-LEDGER.md" --signoff "<dir>/MANUAL-QA-SIGNOFF.md" --repo "<目标仓>" --strict --fail-on-block`

- 证据标准、严重度标尺、健康度评分与 T0–T3 详表详见 [bug-evidence-and-ci-governance.md](./references/bug-evidence-and-ci-governance.md)。

> **完成标准**：执行完对应触发级别要求的所有层级；输出完整实证台账或签核结果，未混淆“疑似点”与“实锤缺陷”，且无未审视截图放行“假绿”。

---

## Step 6 · 缺陷闭环、棘轮固化与目录保鲜

1. **一缺陷一回归**：每个 `P0`/`P1` 缺陷修复时，同步在其最合适的层级（`L1`/`L2`/`L3`）补入永久回归用例，把新 `Case ID` 回写至目录追溯列。
2. **固化静态棘轮**：把反复踩坑的规范（如空 `catch` 原因豁免、文件体积基线、i18n 对齐、icon `aria-label`、性能 `p95` 红线）升级为 `L0` 自动拦截，基线只允许收紧不允许退步。
3. **同步修剪目录**：产品重构增删功能或修改 UI 选择器契约时，同步更新目录条目与手操清单，清理临时隔离产物与过期工作树。

> **完成标准**：所有已修缺陷均有回归用例 ID 与测试通过实证；目录版本、仓库代码、CI 门禁三者保持一致。

---

## 附件速查索引

| 目录组件 | 什么时候读 / 执行 / 复用 |
|---|---|
| [scaffold-catalog.mjs](./scripts/scaffold-catalog.mjs) | Step 1 / Step 3：自动扫描项目技术栈、存量测试与命令并初始化三份测试文档 |
| [validate-catalog.mjs](./scripts/validate-catalog.mjs) | Step 5 / Step 6：校验 Case ID/脚本死链/证据标签，并自动计算健康度评分与放行红线 |
| [ui-invariants.ts](./resources/ui-invariants.ts) | Step 4：直接拷入 Web/Electron Playwright 测试使用的 8 大 UI 几何与 WCAG 探针模块 |
| [worst-case-fixtures.ts](./resources/worst-case-fixtures.ts) | Step 4：直接复用的极端字符串、XSS、路径穿越、损坏数据、假密钥与万行规模夹具库 |
| [methodology-and-coverage-matrix.md](./references/methodology-and-coverage-matrix.md) | 搭建目录第 2 步：查 ACC/SFDIPOT、9 种设计法、L0–L6 划分或 AI/通用覆盖域 |
| [manual-and-exploratory-playbook.md](./references/manual-and-exploratory-playbook.md) | 划分第 3 步与执行 `T2/T3`：自动化 vs 手操判定、十大盲区、审图防假绿、探索漫游 |
| [harness-and-ui-invariants.md](./references/harness-and-ui-invariants.md) | 搭建第 4 步测试基础设施：隔离规则、极端夹具、Mock/Live 双轨、8 大 UI 量化探针 |
| [bug-evidence-and-ci-governance.md](./references/bug-evidence-and-ci-governance.md) | 第 5–6 步审计与治理：7 类证据标签、健康度评分卡、T0–T3 触发矩阵、棘轮维护 |
| [master-test-catalog.template.md](./templates/master-test-catalog.template.md) | 目标项目落盘《全量测试目录》主文档模板 |
| [manual-qa-signoff.template.md](./templates/manual-qa-signoff.template.md) | 发版前填写《人工手操与探索性验收签核单》模板 |
| [bug-audit-ledger.template.md](./templates/bug-audit-ledger.template.md) | 全量找 Bug 或迭代审计填写《缺陷审计与取证台账》模板 |
