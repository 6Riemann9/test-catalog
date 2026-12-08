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

test("含 <script> 与 Promise<void> 的目录在 --strict 下正常通过，且检出根目录死链 (D-01, D-14)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-cat-"));
  try {
    fs.mkdirSync(path.join(tmp, "specs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "specs", "xss.spec.ts"), "// ok\n");
    fs.writeFileSync(path.join(tmp, "playwright.config.ts"), "export default {};\n");

    const catalogPath = path.join(tmp, "TEST-CATALOG.md");
    fs.writeFileSync(
      catalogPath,
      [
        "# Demo",
        "| Case ID | 子功能 | 场景与预期 | 风险 | 方式 | 层级 | 触发 | 脚本 | 夹具 | 缺陷 |",
        "|---|---|---|---|---|---|---|---|---|---|",
        "| `TC-01` | XSS转义 | 输入 `<script>alert(1)</script>` 校验 Promise<void> 且 `a || b` | `R0` | 自动 | `L3` | `T0` | `specs/xss.spec.ts` `playwright.config.ts` | — | — |",
        "| `MAN-01` | 手操 | 发版人工走查 | `R1` | 手操 | `L6` | `T3` | `MANUAL-QA-SIGNOFF.md` | — | — |"
      ].join("\n")
    );
    fs.writeFileSync(path.join(tmp, "MANUAL-QA-SIGNOFF.md"), "# signoff\n");

    const okRes = runValidate(["--repo", tmp, "--catalog", catalogPath, "--strict", "--json"]);
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.catalog.totalCases, 2);
    assert.equal(okJson.catalog.checkedPaths >= 2, true);

    // 删掉根目录配置后必须精准报死链
    fs.unlinkSync(path.join(tmp, "playwright.config.ts"));
    const deadLinkRes = runValidate(["--repo", tmp, "--catalog", catalogPath, "--strict", "--json"]);
    assert.equal(deadLinkRes.status, 1);
    const deadJson = JSON.parse(deadLinkRes.stdout);
    assert.equal(
      deadJson.errors.some((e) => e.includes("playwright.config.ts")),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("空签核单在 --release 下必阻断，完整签核通过才放行 (D-02)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-sign-"));
  try {
    const signoffPath = path.join(tmp, "MANUAL-QA-SIGNOFF.md");
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| `MAN-P0-01` | 启动正常 | `[ ] 通过  [ ] 失败` | |",
        "- **最终结论**：`[ ] 准予放行（Ship）` · `[ ] 打回阻塞（Block）`"
      ].join("\n")
    );

    const pendingBlock = runValidate([
      "--signoff",
      signoffPath,
      "--release",
      "--fail-on-block",
      "--json"
    ]);
    assert.equal(pendingBlock.status, 1);
    const pendingJson = JSON.parse(pendingBlock.stdout);
    assert.equal(pendingJson.blocked, true);
    assert.equal(pendingJson.signoff.releaseStatus, "PENDING");

    // 勾选完并放行后应 PASS
    fs.writeFileSync(
      signoffPath,
      [
        "# Signoff",
        "| `MAN-P0-01` | 启动正常 | `[x] 通过  [ ] 失败` | |",
        "- **最终结论**：`[x] 准予放行（Ship）` · `[ ] 打回阻塞（Block）`"
      ].join("\n")
    );
    const passRes = runValidate([
      "--signoff",
      signoffPath,
      "--release",
      "--fail-on-block",
      "--json"
    ]);
    assert.equal(passRes.status, 0, passRes.stdout);
    const passJson = JSON.parse(passRes.stdout);
    assert.equal(passJson.blocked, false);
    assert.equal(passJson.signoff.releaseStatus, "SHIP");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("空台账拒绝 100 分假绿，且自由描述含 closed 不误关闭，支持自定义权重 (D-03, D-05)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-val-led-"));
  try {
    const ledgerPath = path.join(tmp, "BUG-AUDIT-LEDGER.md");

    // 1. 纯占位空台账 -> 严格模式下必须 INCOMPLETE + exit 1
    fs.writeFileSync(
      ledgerPath,
      [
        "# 台账",
        "| 验证维度 | 运行载体 | 结果统计 | 产物 |",
        "|---|---|---|---|",
        "| `L0` | `npm run check` | `{{TODO:Pass / Fail}}` | |"
      ].join("\n")
    );
    const emptyRes = runValidate(["--ledger", ledgerPath, "--strict", "--fail-on-block", "--json"]);
    assert.equal(emptyRes.status, 1);
    const emptyJson = JSON.parse(emptyRes.stdout);
    assert.equal(emptyJson.ledger.gateDecision, "INCOMPLETE");
    assert.equal(emptyJson.blocked, true);

    // 2. 真实台账：描述含 "closed" 但状态列为 OPEN，不可误关闭；另一条状态为 FIXED 应关闭；BUG-01 显式级别为 P1
    fs.writeFileSync(
      ledgerPath,
      [
        "# 台账",
        "| 验证维度 | 运行载体 | 结果统计 | 产物 |",
        "|---|---|---|---|",
        "| `L1` | `npm test` | `12 passed / 1 failed` | logs/test.log |",
        "",
        "#### `[BUG-01]` 连接中断后重连失效 `[E2E实锤]`",
        "- **级别**：`P1`",
        "- **状态**：`OPEN`",
        "",
        "| ID | 级别 | 状态 | 模块 | 问题描述 | 证据标签 |",
        "|---|---|---|---|---|---|",
        "| `P2-01` | `P2` | `OPEN` | WS | Socket closed prematurely on reconnect | `[E2E实锤]` |",
        "| `P2-02` | `P2` | `FIXED` | UI | 历史已修复按钮错位 | `[目视实锤]` |"
      ].join("\n")
    );
    const realRes = runValidate(["--ledger", ledgerPath, "--strict", "--json"]);
    assert.equal(realRes.status, 0, realRes.stdout);
    const realJson = JSON.parse(realRes.stdout);
    assert.deepEqual(realJson.ledger.activeCounts, { P0: 0, P1: 1, P2: 1, P3: 0 });
    assert.equal(realJson.ledger.computedHealthScore, 91);
    assert.equal(realJson.ledger.gateDecision, "SHIP");

    // 3. 验证 test-catalog.config.json 自定义权重
    const cfgPath = path.join(tmp, "test-catalog.config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ passThreshold: 95, penalties: { P1: 10, P2: 5 } }));
    const customRes = runValidate([
      "--ledger",
      ledgerPath,
      "--config",
      cfgPath,
      "--strict",
      "--fail-on-block",
      "--json"
    ]);
    assert.equal(customRes.status, 1);
    const customJson = JSON.parse(customRes.stdout);
    assert.equal(customJson.ledger.computedHealthScore, 85);
    assert.equal(customJson.ledger.gateDecision, "BLOCK");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
