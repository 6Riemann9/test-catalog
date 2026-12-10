// @covers scripts/validate-catalog.mjs, scripts/lib/scoring.mjs, scripts/lib/markdown-table.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateCatalogFile,
  validateLedgerFile,
  validateSignoffFile
} from "../scripts/validate-catalog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const validateBin = path.join(skillRoot, "scripts", "validate-catalog.mjs");

function runValidate(args) {
  return spawnSync("node", [validateBin, ...args], { encoding: "utf8" });
}

test("防参数误吞：--catalog --strict 必须立即报错退出而非把 --strict 当文件路径", () => {
  const res = runValidate(["--catalog", "--strict"]);
  assert.equal(res.status, 1);
  assert.equal((res.stderr || "").includes("Missing or invalid value for --catalog"), true);
});

test("含 <script> 与 Promise<void> 正常通过；非表格区 {{TODO}}、中文路径死链与签核单死链必报错", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-cat-"));
  try {
    fs.mkdirSync(path.join(tmp, "specs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "specs", "xss.spec.ts"), "// ok\n");
    fs.writeFileSync(path.join(tmp, "playwright.config.ts"), "export default {};\n");
    fs.writeFileSync(path.join(tmp, "MANUAL-QA-SIGNOFF.md"), "# signoff\n");

    const catalogPath = path.join(tmp, "TEST-CATALOG.md");
    fs.writeFileSync(
      catalogPath,
      [
        "# Demo",
        "```md",
        "{{TODO: 代码块中的示例占位不应误报}}",
        "```",
        "| Case ID | 子功能 | 场景与预期 | 风险 | 方式 | 层级 | 触发 | 脚本 | 夹具 | 缺陷 |",
        "|---|---|---|---|---|---|---|---|---|---|",
        "| `TC-01` | XSS转义 | 输入 `<script>alert(1)</script>` 校验 Promise<void> 且 `a || b` | `R0` | 自动 | `L3` | `T0` | `specs/xss.spec.ts` `playwright.config.ts` | — | — |",
        "| `MAN-01` | 手操 | 发版人工走查 | `R1` | 手操 | `L6` | `T3` | `MANUAL-QA-SIGNOFF.md` | — | — |"
      ].join("\n")
    );

    const okRes = runValidate(["--repo", tmp, "--catalog", catalogPath, "--strict", "--json"]);
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);

    // 1. 删除签核单后必须触发根目录死链拦截
    fs.unlinkSync(path.join(tmp, "MANUAL-QA-SIGNOFF.md"));
    const deadSignoff = runValidate(["--repo", tmp, "--catalog", catalogPath, "--strict", "--json"]);
    assert.equal(deadSignoff.status, 1);
    assert.equal(
      JSON.parse(deadSignoff.stdout).errors.some((e) => e.includes("MANUAL-QA-SIGNOFF.md")),
      true
    );

    // 2. 还原签核单，但在非表格正文留 {{TODO:...}}，--strict 必须报错！
    fs.writeFileSync(path.join(tmp, "MANUAL-QA-SIGNOFF.md"), "# signoff\n");
    fs.appendFileSync(catalogPath, "\n> 负责人：{{TODO:Owner}}\n");
    const nonTableTodo = runValidate(["--repo", tmp, "--catalog", catalogPath, "--strict", "--json"]);
    assert.equal(nonTableTodo.status, 1);
    assert.equal(
      JSON.parse(nonTableTodo.stdout).errors.some((e) => e.includes("非表格区存在未替换")),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("签核单防绕过：备注伪造 a[x] 无效、全 N/A 禁止放行、--release 下 BLOCK 无需 --fail-on-block 也阻断", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-sign-"));
  try {
    const signoffPath = path.join(tmp, "MANUAL-QA-SIGNOFF.md");

    // 1. 备注栏企图通过 "a[x]" 绕过未勾选状态
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-P0-01` | 启动正常 | `[ ] 通过  [ ] 失败` | a[x] 伪造标记 |",
        "- **最终结论**：`[x] 准予放行（Ship）` · `[ ] 打回阻塞（Block）`"
      ].join("\n")
    );
    const spoofRes = runValidate(["--signoff", signoffPath, "--release", "--json"]);
    assert.equal(spoofRes.status, 1);
    assert.equal(JSON.parse(spoofRes.stdout).signoff.uncheckedRows, 1);

    // 2. 全部勾 N/A（0 项真实通过）不得在 --release 下直接放行
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-P0-01` | 启动正常 | `[ ] Pass [ ] Fail [x] N/A` | 跳过 |",
        "- **最终结论**：`[x] 准予放行（Ship）` · `[ ] 打回阻塞（Block）`"
      ].join("\n")
    );
    const allNaRes = runValidate(["--signoff", signoffPath, "--release", "--json"]);
    assert.equal(allNaRes.status, 1);

    // 3. BLOCK 状态即使忘了传 --fail-on-block，在 --release 下也必阻断退出 1
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-P0-01` | 启动正常 | `[ ] Pass [x] Fail [ ] N/A` | 崩溃 |",
        "- **最终结论**：`[ ] 准予放行（Ship）` · `[x] 打回阻塞（Block）`"
      ].join("\n")
    );
    const blockNoFlag = runValidate(["--signoff", signoffPath, "--release", "--json"]);
    assert.equal(blockNoFlag.status, 1);
    assert.equal(JSON.parse(blockNoFlag.stdout).blocked, true);

    // 4. 真实勾选通过 + 准予放行，且结论行不会误计入 passed
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-P0-01` | 启动正常 | `[x] 通过  [ ] 失败  [ ] N/A` | ok |",
        "- **最终结论**：`[x] 准予放行（Ship）` · `[ ] 打回阻塞（Block）`"
      ].join("\n")
    );
    const passRes = runValidate(["--signoff", signoffPath, "--release", "--fail-on-block", "--json"]);
    assert.equal(passRes.status, 0, passRes.stdout);
    const passJson = JSON.parse(passRes.stdout);
    assert.equal(passJson.signoff.passed, 1);
    assert.equal(passJson.signoff.releaseStatus, "SHIP");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("台账门禁堵漏：N/A 与无缺陷 Fail 判 INCOMPLETE、次要列 TODO 不吞缺陷、长卡片跨代码块正确解析、拒收负权重", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-led-"));
  try {
    const ledgerPath = path.join(tmp, "BUG-AUDIT-LEDGER.md");

    // 1. §1.1 全写 N/A / Fail 且 0 缺陷，不得混拿 100 分 SHIP
    fs.writeFileSync(
      ledgerPath,
      [
        "# 台账",
        "| 验证维度 | 运行载体 | 结果统计 | 产物 |",
        "|---|---|---|---|",
        "| `L0` | `npm run check` | `N/A` | |",
        "| `L1` | `npm test` | `0 passed / 5 failed` | logs/err.log |"
      ].join("\n")
    );
    const naFailRes = runValidate(["--ledger", ledgerPath, "--strict", "--fail-on-block", "--json"]);
    assert.equal(naFailRes.status, 1);
    assert.equal(JSON.parse(naFailRes.stdout).ledger.gateDecision, "INCOMPLETE");

    // 2. 长卡片（含 30 行内联代码块中的 ---）+ 汇总表次要列含 {{TODO}}（不能被吞掉）
    const longLog = Array.from({ length: 30 }, (_, idx) => `log line ${idx}`).join("\n");
    fs.writeFileSync(
      ledgerPath,
      [
        "# 台账",
        "| 验证维度 | 运行载体 | 结果统计 | 产物 |",
        "|---|---|---|---|",
        "| `L1` | `npm test` | `12 passed / 1 failed` | logs/test.log |",
        "",
        "#### `[P1-01]` 长复现日志卡片 `[E2E实锤]`",
        "```yaml",
        "---",
        longLog,
        "---",
        "```",
        "- **状态**：`FIXED`",
        "",
        "| ID | 级别 | 状态 | 模块 | 问题描述 | 证据标签 | 回归 Case ID |",
        "|---|---|---|---|---|---|---|",
        "| `P1-02` | `P1` | `OPEN` | Auth | 令牌刷新竞态 failure | `[单测实锤]` | `{{TODO:TC-XX}}` |"
      ].join("\n")
    );
    const mixedRes = runValidate(["--ledger", ledgerPath, "--strict", "--json"]);
    assert.equal(mixedRes.status, 1);
    const mixedJson = JSON.parse(mixedRes.stdout);
    // P1-01 跨过 30+ 行与代码块 --- 被准确判定为已关闭（不计入活跃），P1-02 虽次要列含 TODO 仍被计入 activeCounts.P1=1
    assert.deepEqual(mixedJson.ledger.activeCounts, { P0: 0, P1: 1, P2: 0, P3: 0 });
    assert.equal(mixedJson.ledger.computedHealthScore, 93);
    assert.equal(
      mixedJson.errors.some((e) => e.includes("次要列存在未替换")),
      true
    );

    // 3. 负权重配置文件必须被直接报错拒绝
    const badCfg = path.join(tmp, "bad-config.json");
    fs.writeFileSync(badCfg, JSON.stringify({ penalties: { P0: -25 } }));
    const badCfgRes = runValidate(["--ledger", ledgerPath, "--config", badCfg]);
    assert.equal(badCfgRes.status, 1);
    assert.equal((badCfgRes.stderr || "").includes("must be >= 0"), true);

    // 4. 干净项目在 §1.1 写入 "27 passed / 0 failed" 且 0 缺陷时，必须判定为 100 分 SHIP（不得被 failed 字样误杀）
    fs.writeFileSync(
      ledgerPath,
      [
        "# 干净项目台账",
        "| 验证维度 | 运行载体 | 结果统计 | 产物 |",
        "|---|---|---|---|",
        "| `L1` | `npm test` | `27 passed / 0 failed` | logs/test.log |"
      ].join("\n")
    );
    const cleanZeroRes = runValidate([
      "--ledger",
      ledgerPath,
      "--strict",
      "--release",
      "--fail-on-block",
      "--json"
    ]);
    assert.equal(cleanZeroRes.status, 0, cleanZeroRes.stdout + cleanZeroRes.stderr);
    const cleanZeroJson = JSON.parse(cleanZeroRes.stdout);
    assert.equal(cleanZeroJson.ledger.computedHealthScore, 100);
    assert.equal(cleanZeroJson.ledger.gateDecision, "SHIP");

    // 5. 若在 §1.2 或卡片正文留 {{TODO:...}}，--strict 必须直接报错
    fs.appendFileSync(ledgerPath, "\n| **综合健康分** | **100** | `{{TODO:XX}}` | |\n");
    const todoInScoreRes = runValidate(["--ledger", ledgerPath, "--strict", "--json"]);
    assert.equal(todoInScoreRes.status, 1);
    assert.equal(
      JSON.parse(todoInScoreRes.stdout).errors.some((e) => e.includes("{{TODO:...}}")),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 三轮盲审回归：多行最终结论、UTF-8 BOM 与 C++/PHP/Zig 目录死链拦截", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-r3-"));
  try {
    const signoffPath = path.join(tmp, "SIGNOFF.md");
    fs.writeFileSync(
      signoffPath,
      [
        "\uFEFF# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-01` | 功能 | `[x] 通过 [ ] 失败 [ ] N/A` | ok |",
        "### 最终结论",
        "- `[x] 准予放行（Ship）`",
        "- `[ ] 打回阻塞（Block）`"
      ].join("\n"),
      "utf8"
    );
    const signoffRes = runValidate(["--signoff", signoffPath, "--release", "--fail-on-block", "--json"]);
    assert.equal(signoffRes.status, 0, signoffRes.stdout);
    assert.equal(JSON.parse(signoffRes.stdout).signoff.releaseStatus, "SHIP");

    const catalogPath = path.join(tmp, "CATALOG.md");
    fs.writeFileSync(
      catalogPath,
      [
        "\uFEFF# 测试目录",
        "| Case ID | 模块 | 测试摘要 | 风险等级 | 执行模式 | 分层 | 触发器 | 自动化映射 | 测试数据/Fixture | 历史 Bug/Anchor |",
        "|---|---|---|---|---|---|---|---|---|---|",
        "| `TC-CPP-01` | Core | 计算校验 | `R1` | `自动` | `L1` | `T0` | `tests/missing_calc_test.cpp` | `—` | `—` |",
        "| `TC-PHP-01` | Pay | 支付校验 | `R1` | `自动` | `L1` | `T0` | `OrderTest.php` | `—` | `—` |",
        "| `TC-ZIG-01` | Math | 加法校验 | `R1` | `自动` | `L1` | `T0` | `math_test.zig` | `—` | `—` |"
      ].join("\n"),
      "utf8"
    );
    const deadLinkRes = runValidate(["--repo", tmp, "--catalog", catalogPath, "--strict", "--json"]);
    assert.equal(deadLinkRes.status, 1);
    const errs = JSON.parse(deadLinkRes.stdout).errors.join("\n");
    assert.equal(errs.includes("tests/missing_calc_test.cpp"), true);
    assert.equal(errs.includes("OrderTest.php"), true);
    assert.equal(errs.includes("math_test.zig"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 四轮盲审回归：签核单表格/代码块含最终结论不抢先截断、4 列短汇总表不吞缺陷", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-r4-"));
  try {
    const signoffPath = path.join(tmp, "SIGNOFF-R4.md");
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-01` | 支付主链路 | `[x] 通过 [ ] 失败 [ ] N/A` | 待最终结论复核 |",
        "```markdown",
        "### 最终结论",
        "- `[x] 准予放行`",
        "```",
        "## 四、发版签核结论（最终结论）",
        "- `[ ] 准予放行（Ship）`",
        "- `[x] 打回阻塞（Block）`"
      ].join("\n"),
      "utf8"
    );
    const signoffRes = runValidate(["--signoff", signoffPath, "--release", "--fail-on-block", "--json"]);
    assert.equal(signoffRes.status, 1);
    assert.equal(JSON.parse(signoffRes.stdout).signoff.releaseStatus, "BLOCK");

    const shortLedgerPath = path.join(tmp, "LEDGER-R4.md");
    fs.writeFileSync(
      shortLedgerPath,
      [
        "# 缺陷台账",
        "| ID | 级别 | 摘要 | 状态 |",
        "|---|---|---|---|",
        "| P0-1 | P0 | 核心认证越权 [单测实锤] | 待修复 |"
      ].join("\n"),
      "utf8"
    );
    const shortRes = runValidate(["--ledger", shortLedgerPath, "--json"]);
    assert.equal(shortRes.status, 0, shortRes.stdout);
    const shortJson = JSON.parse(shortRes.stdout);
    assert.equal(shortJson.errors.length, 0);
    assert.equal(shortJson.ledger.activeCounts.P0, 1);
    assert.equal(shortJson.ledger.gateDecision, "BLOCK");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 五轮盲审回归：签核单末行附注含最终结论不退化 PENDING，行内自闭合反引号不吞阻塞结论与缺陷", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-r5-"));
  try {
    const signoffShipNote = path.join(tmp, "SIGNOFF-SHIP-NOTE.md");
    fs.writeFileSync(
      signoffShipNote,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-01` | 支付主链路 | `[x] 通过 [ ] 失败 [ ] N/A` | 验证正常 |",
        "## 四、发版签核结论",
        "- `[x] 准予放行（Ship）`",
        "- `[ ] 打回阻塞（Block）`",
        "备注：本次最终结论由 QA 负责人核对存档。"
      ].join("\n"),
      "utf8"
    );
    const shipNoteRes = runValidate(["--signoff", signoffShipNote, "--release", "--fail-on-block", "--json"]);
    assert.equal(shipNoteRes.status, 0, shipNoteRes.stdout + shipNoteRes.stderr);
    assert.equal(JSON.parse(shipNoteRes.stdout).signoff.releaseStatus, "SHIP");

    const inlineFenceSignoff = path.join(tmp, "SIGNOFF-INLINE-FENCE.md");
    fs.writeFileSync(
      inlineFenceSignoff,
      [
        "# Signoff",
        "| 编号 | 要点 | 结果 | 备注 |",
        "|---|---|---|---|",
        "| `MAN-01` | 功能 | `[x] 通过 [ ] 失败 [ ] N/A` | ok |",
        "```inline_fence``` 注意下文阻塞结论不应被围栏吞掉",
        "## 四、发版签核结论",
        "- `[ ] 准予放行（Ship）`",
        "- `[x] 打回阻塞（Block）`"
      ].join("\n"),
      "utf8"
    );
    const inlineFenceSignoffRes = runValidate(["--signoff", inlineFenceSignoff, "--release", "--fail-on-block", "--json"]);
    assert.equal(inlineFenceSignoffRes.status, 1);
    assert.equal(JSON.parse(inlineFenceSignoffRes.stdout).signoff.releaseStatus, "BLOCK");

    const inlineFenceLedger = path.join(tmp, "LEDGER-INLINE-FENCE.md");
    fs.writeFileSync(
      inlineFenceLedger,
      [
        "# 缺陷台账",
        "```inline_tag``` 摘要行内示例不应吞掉真实阻塞缺陷",
        "| ID | 级别 | 摘要 | 状态 |",
        "|---|---|---|---|",
        "| P0-1 | P0 | 核心越权未拦截 [单测实锤] | 待修复 |"
      ].join("\n"),
      "utf8"
    );
    const inlineFenceLedgerRes = runValidate(["--ledger", inlineFenceLedger, "--json"]);
    assert.equal(inlineFenceLedgerRes.status, 0, inlineFenceLedgerRes.stdout);
    const inlineFenceLedgerJson = JSON.parse(inlineFenceLedgerRes.stdout);
    assert.equal(inlineFenceLedgerJson.ledger.activeCounts.P0, 1);
    assert.equal(inlineFenceLedgerJson.ledger.gateDecision, "BLOCK");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 七轮盲审回归：测试目录引用 ../../outside.md 越出仓库根边界必须报错拦截", () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-outer-"));
  try {
    const subRepo = path.join(outer, "inner-repo");
    fs.mkdirSync(subRepo, { recursive: true });
    // 故意在仓外真实创建目标文件，确认哪怕物理存在也必须因越界被拦截
    fs.writeFileSync(path.join(outer, "outside.md"), "# secret\n", "utf8");
    const catPath = path.join(subRepo, "TEST-CATALOG.md");
    fs.writeFileSync(
      catPath,
      [
        "# 目录",
        "| Case ID | 模块 | 测试摘要 | 风险等级 | 执行模式 | 分层 | 触发器 | 自动化映射 | 测试数据/Fixture | 历史 Bug/Anchor |",
        "|---|---|---|---|---|---|---|---|---|---|",
        "| `TC-ESC-01` | Sec | 越界引用 | `R0` | `自动` | `L1` | `T0` | `../outside.md` | `—` | `—` |"
      ].join("\n"),
      "utf8"
    );
    const escRes = runValidate(["--repo", subRepo, "--catalog", catPath, "--strict", "--json"]);
    assert.equal(escRes.status, 1);
    const errText = JSON.parse(escRes.stdout).errors.join("\n");
    assert.equal(errText.includes("越出仓库根目录边界"), true);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test("v3.0 八轮盲审回归：仓库内指向仓外的符号/Junction 链接引用必须被 realpath 拦截", () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-sym-outer-"));
  try {
    const outsideDir = path.join(outer, "outside-secret");
    const subRepo = path.join(outer, "sym-repo");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(subRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "leak.mjs"), "export const secret = 42;\n", "utf8");

    const linkPath = path.join(subRepo, "tests", "ext-link");
    // Windows 下无需管理员权限即可使用 junction，POSIX 下使用标准目录符号链接
    fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

    const catPath = path.join(subRepo, "TEST-CATALOG.md");
    fs.writeFileSync(
      catPath,
      [
        "# 目录",
        "| Case ID | 模块 | 测试摘要 | 风险等级 | 执行模式 | 分层 | 触发器 | 自动化映射 | 测试数据/Fixture | 历史 Bug/Anchor |",
        "|---|---|---|---|---|---|---|---|---|---|",
        "| `TC-SYM-01` | Sec | 软链逃逸引用 | `R0` | `自动` | `L1` | `T0` | `tests/ext-link/leak.mjs` | `—` | `—` |"
      ].join("\n"),
      "utf8"
    );

    const symRes = runValidate(["--repo", subRepo, "--catalog", catPath, "--strict", "--json"]);
    assert.equal(symRes.status, 1);
    const symErrText = JSON.parse(symRes.stdout).errors.join("\n");
    assert.equal(symErrText.includes("越出仓库根目录边界"), true);

    // 子目录（docs/testing/TEST-CATALOG.md）引用仓库内指向仓外符号链接时，同样必须精确报“越出仓库根目录边界”而非“不存在”
    const nestedDir = path.join(subRepo, "docs", "testing");
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedCatPath = path.join(nestedDir, "TEST-CATALOG.md");
    fs.writeFileSync(
      nestedCatPath,
      [
        "# 子目录测试目录",
        "| Case ID | 模块 | 测试摘要 | 风险等级 | 执行模式 | 分层 | 触发器 | 自动化映射 | 测试数据/Fixture | 历史 Bug/Anchor |",
        "|---|---|---|---|---|---|---|---|---|---|",
        "| `TC-SYM-02` | Sec | 子目录软链逃逸 | `R0` | `自动` | `L1` | `T0` | `tests/ext-link/leak.mjs` | `—` | `—` |"
      ].join("\n"),
      "utf8"
    );
    const nestedSymRes = runValidate(["--repo", subRepo, "--catalog", nestedCatPath, "--strict", "--json"]);
    assert.equal(nestedSymRes.status, 1);
    const nestedErrText = JSON.parse(nestedSymRes.stdout).errors.join("\n");
    assert.equal(nestedErrText.includes("越出仓库根目录边界"), true);
    assert.equal(nestedErrText.includes("引用路径不存在"), false);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test("v3.1 台账校验加固：卡片内嵌表格不提前截断实证标签、BUG-xx 非法严重度报错且导出函数可编程调用", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-v31-"));
  try {
    const embeddedTableLedger = path.join(tmp, "LEDGER-EMBED.md");
    fs.writeFileSync(
      embeddedTableLedger,
      [
        "# 缺陷审计台账",
        "## §1.1 验证清单",
        "| 验证维度 | 范围 | 结果 |",
        "|---|---|---|",
        "| 核心回归 | auth | Fail (1) |",
        "",
        "### `[BUG-01]` 支付金额精度异常",
        "| 输入 | 期望 | 实际 |",
        "|---|---|---|",
        "| 0.1+0.2 | 0.30 | 0.30000000000000004 |",
        "",
        "- **级别**：P1",
        "- **[单测实锤]** 复现单测通过边界核验"
      ].join("\n"),
      "utf8"
    );
    const ledgerOk = validateLedgerFile(
      embeddedTableLedger,
      { baseScore: 100, passThreshold: 60, penalties: { P0: 30, P1: 15, P2: 5, P3: 1 } },
      true,
      false
    );
    assert.equal(ledgerOk.errors.length, 0, ledgerOk.errors.join("\n"));
    assert.equal(ledgerOk.summary.totalDefects, 1);

    const badSevLedger = path.join(tmp, "LEDGER-BADSEV.md");
    fs.writeFileSync(
      badSevLedger,
      [
        "# 缺陷审计台账",
        "## §1.1 验证清单",
        "| 验证维度 | 范围 | 结果 |",
        "|---|---|---|",
        "| 核心回归 | auth | Fail (1) |",
        "",
        "| ID | 级别 | 描述 | 实证 | 状态 |",
        "|---|---|---|---|---|",
        "| `BUG-99` | HIGH | 非标准严重度 | `[单测实锤]` | OPEN |"
      ].join("\n"),
      "utf8"
    );
    const cliBadSev = runValidate(["--ledger", badSevLedger, "--strict", "--json"]);
    assert.equal(cliBadSev.status, 1);
    const parsedBad = JSON.parse(cliBadSev.stdout);
    assert.equal(parsedBad.errors.some((e) => e.includes("非法")), true);

    assert.equal(typeof validateCatalogFile, "function");
    assert.equal(typeof validateSignoffFile, "function");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
