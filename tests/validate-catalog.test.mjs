// @covers scripts/validate-catalog.mjs, scripts/lib/scoring.mjs, scripts/lib/markdown-table.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
