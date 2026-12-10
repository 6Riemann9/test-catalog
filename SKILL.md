---
name: test-catalog
description: >-
  跨语言、多粒度（单功能点、PR 增量、专项逻辑、整仓发版）抗假绿测试验证与零记忆独立盲审生态套件。
  提供定向选测、假绿静态审计（FG01-FG07）、增量微变异探针、盲审数据包/门禁与 4 模态发版签核（test catalog / T0-T3 / mutation / blind audit）。
---

# test-catalog（v3.1 · 跨语言多粒度测试治理与反假绿生态工具）

一套**零第三方运行依赖**的跨语言测试质量基础设施：既能 1 分钟打穿**单一功能点/纯函数/Bug 修复**的验证闭环，也能撑起**PR 门禁、SARIF 安全报告、UI 反假绿、零记忆独立盲审与发版签核**。采用 **Tier 1 深度支持（JS/TS、Python、Go、Rust 强门禁阻断）+ Tier 2 轻量启发式（Java/Kotlin、C#、PHP、Ruby、Swift、Dart、C++ 与 `test-catalog.config.json` 自定义适配器，默认提示级告警 + 原生工具引导）** 分层策略。

---

## 第一步：按“粒度与意图”选择轨道（拒绝一刀切强跑全仓文档）

| 任务粒度 / 诉求 | 推荐轨道 | 最短执行闭环 | 完成判定标准（全部满足方可声明完成） |
|---|---|---|---|
| **单功能点 / 纯算法 / 新模块闭环** | **Track 0 · 单点打穿** | 1. 按需读领域 Overlay 与 `worst-case-payloads.json` 补边界与性质断言<br>2. 一键跑 `verify --target <file> --strict --mutate --bail`（或分步 `select` + `audit-tests --strict` + `mutate --run`） | `verify` 返回退出码 `0`（关联单测 PASS、`audit-tests` errors=0、微变异 `mutationScore >= minScore` 且源码字节还原 Verified=true） |
| **局部 PR / 修 Bug 定向补测** | **Track A · 增量定向** | 1. 读涉改模块边界并在 `L1/L2`（或 `L3`）补回归（标注 `@TC-xxx @R0 @T0 @covers <path>`）<br>2. 跑 `verify --tier T0 --strict --mutate --git-diff --bail`<br>3. 如涉及多文件重构，跑 `blind-audit --out .tmp-packet.md` 交零记忆子代理独立审校 | `verify` 返回退出码 `0`；如触发独立盲审，须满足 `blind-audit --verify <report.md> --repo .` 返回 `PASS` |
| **深度找 Bug / 版本体检与盲审** | **Track B · 实证盲审** | 1. 跑 `L0–L3` + 白盒竞态/安全扫查（UI 挂 `ui-invariants.ts` `auditPageUI` 并人眼审图）<br>2. 零记忆盲审后跑 `blind-audit --verify <report.md> --repo . --min-score 80 --fail-on-p0`<br>3. 基于 7 类实证输出 `BUG-AUDIT-LEDGER.md`，跑 `validate --ledger ... --strict --fail-on-block` | 盲审实盘核验与 `auditPageUI` 均 PASS，且 `validate --ledger ... --strict --fail-on-block` 退出码 `0` |
| **首次建基 / 发版全套签核** | **Track C/D · 体系与发版** | 1. 跑 `doctor` 诊断生态工具并 `scaffold --mode minimal|full` + `sync`<br>2. 发版跑 `select --tier T1/T2`、`audit-tests --strict`、填完台账与 `MANUAL-QA-SIGNOFF.md`<br>3. 跑 `validate --catalog ... --ledger ... --signoff ... --strict --release --fail-on-block` | 目录、台账与签核单全部通过 `validate --strict --release --fail-on-block`（退出码 `0` 且 `blocked=false`） |

> **CLI 入口约定**：以当前加载的 `SKILL.md` 所在目录为 `<skill-dir>`，优先执行 `node "<skill-dir>/bin/test-catalog.mjs" <子命令>`（进程内直调 `runCli`，若已全局 `npm link` 可直接运行 `test-catalog <子命令>`）。

---

## 第二步：统一生态 CLI 速查（`bin/test-catalog.mjs`）

0. **一键复合门禁（单次侦察串联 `select --run` + `audit-tests` + 可选 `--mutate`）**：
   `node "<skill-dir>/bin/test-catalog.mjs" verify --repo "<目标仓>" [--target <csv> | --tier T0|T1|T2] [--strict] [--tier2-strict] [--fail-on-empty] [--mutate --git-diff --bail] [--json]`
1. **环境诊断与工具探测**（探测 Stryker/mutmut/fast-check/Hypothesis/Ruff/本地运行时）：
   `node "<skill-dir>/bin/test-catalog.mjs" doctor --repo "<目标仓>" [--json]`
2. **多语言变更半径与单点选测（`--target` 无需 Git 历史，支持 `--fail-on-empty` 退出码 3）**：
   `node "<skill-dir>/bin/test-catalog.mjs" select --repo "<目标仓>" [--target <csv> | --tier T0|T1|T2] [--run] [--fail-on-empty] [--json]`
3. **跨语言反假绿静态审计（`FG01–FG07`，支持 SARIF 2.1.0 与 `--tier2-strict`）**：
   `node "<skill-dir>/bin/test-catalog.mjs" audit-tests --repo "<目标仓>" [--target <csv>] [--strict] [--tier2-strict] [--format text|json|sarif]`
4. **跨语言零依赖增量微变异探针（省略 `--cmd` 自动推导测试命令，支持 `--bail` 早停与字节还原校验）**：
   `node "<skill-dir>/bin/test-catalog.mjs" mutate --target "<源码文件>" [--cmd "<单测命令>"] [--git-diff | --lines 10-50] [--min-score 60] [--bail] [--run]`
5. **零记忆独立盲审（`--max-files` 控快照数、`--verify --repo` 校验幻觉行号与裁决矛盾）**：
   `node "<skill-dir>/bin/test-catalog.mjs" blind-audit --repo "<目标仓>" [--target <csv>] [--max-files 12] [--out .tmp-blind-packet.md]`
   `node "<skill-dir>/bin/test-catalog.mjs" blind-audit --verify "<report.md>" [--repo "<目标仓>"] --min-score 80 --fail-on-p0 [--fail-on-p1]`
6. **目录初始化 / 反向同步 / 发版门禁**（兼容 v2.1 全命令 + [JSON Schema](./test-catalog.config.schema.json)）：
   `scaffold [--mode minimal|full]` · `sync --catalog <path>` · `validate --catalog ... --strict [--release] --fail-on-block` · `recon`

---

## 第三步：按需加载专项指引与跨语言夹具（Progressive Disclosure）

| 领域 / 场景 | 按需加载文件 |
|---|---|
| 跨语言极端边界、XSS/SQLi/Unicode/损坏 JSONL 载荷（JSON 直读） | [resources/worst-case-payloads.json](./resources/worst-case-payloads.json) · [worst-case-fixtures.ts](./resources/worst-case-fixtures.ts) |
| 反假绿 `FG01–FG07`、微变异/Stryker 升级、PBT 与零记忆盲审 | [references/overlays/anti-false-green-and-blind-audit.md](./references/overlays/anti-false-green-and-blind-audit.md) |
| 纯算法、词法/正则解析器、状态机与数据持久化对抗清单 | [references/overlays/data-parser-and-state.md](./references/overlays/data-parser-and-state.md) |
| 风险建模（ACC × SFDIPOT）与 `L0–L6` 测试金字塔分工 | [references/methodology-and-coverage-matrix.md](./references/methodology-and-coverage-matrix.md) |
| 宿主机零污染隔离与 UI 量化探针（Playwright `ui-invariants.ts`） | [references/harness-and-ui-invariants.md](./references/harness-and-ui-invariants.md) · [ui-invariants.ts](./resources/ui-invariants.ts) |
| 人工手操盲区、目视审图防假绿与 SBTM 漫游剧本 | [references/manual-and-exploratory-playbook.md](./references/manual-and-exploratory-playbook.md) |
| 7 类实证标签、统一健康分公式与棘轮治理 | [references/bug-evidence-and-ci-governance.md](./references/bug-evidence-and-ci-governance.md) |
| **Overlay · AI Agent / LLM 与桌面端** / **后端 API / CLI** | [ai-agent-desktop.md](./references/overlays/ai-agent-desktop.md) · [backend-api-cli.md](./references/overlays/backend-api-cli.md) |

---

## 第四步：六条工程铁律

1. **宿主机零污染**：强制独立临时目录、`PORT=0`、禁用自动更新与全局杀进程；微变异强依赖基线校验、内存快照与字节级还原确认。
2. **反假绿双保险**：静态禁绝空测试/永真断言/空 `catch`（`audit-tests --strict`），动态用微变异或真集成探针证明“改坏代码测试必挂”。
3. **写审物理隔离与防死循环止损**：实现者或同上下文会话**绝不能**给自己的代码签字过关；重要功能与重构须导出 `blind-audit` 包由**零记忆独立审计者**按行号证据裁决。**严禁为单点 Bug 修复反复重跑全仓盲审**：单次发布周期全仓冷启动盲审封顶 **1 轮**（重大架构改动后最多补 1 轮）；主评审达标且仅剩明确单点 P0/P1 时，完成“精准修复 + 自动化回归单测 + 仅针对本次修复 Diff 的定向复核”即直接放行。
4. **UI 全要素量化审图**：UI 测试不仅查可见性，还须核查 `>=95%` 裁切、真 CSS WCAG AA 对比度、`elementsFromPoint` 遮挡、`requestfailed` 与人眼审图。
5. **零猜测立项**：台账与盲审报告中的每个开放缺陷均须附客观实证与精确 `文件:行号`，严禁空台账或 `PENDING` 签核单混出 `100 分 SHIP`。
6. **多粒度精准执行**：单功能走 `--target` 与 `--git-diff`（秒级反馈），PR 走 `T1`，全量审计与发版走 `T2/T3`；`test-catalog.config.json` 支持按项目挂载任意语言/框架自定义适配器。
