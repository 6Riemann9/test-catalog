import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const syncBin = path.join(skillRoot, "scripts", "sync-catalog.mjs");
const validateBin = path.join(skillRoot, "scripts", "validate-catalog.mjs");
const scaffoldBin = path.join(skillRoot, "scripts", "scaffold-catalog.mjs");

test("sync-catalog.mjs 从源码标签派生自动化目录，保留手写 L6 并直接通过严格校验", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sync-"));
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "e2e"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({ name: "sync-demo", version: "0.9.0", scripts: { test: "node --test" } })
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "auth.test.mjs"),
      [
        "// @TC-AUTH-01 @R0 @L1 @T0 登录限流与防连击校验",
        'test("login rate limit", () => {});',
        "// 无显式标签的第二条",
        'test("TC-AUTH-02 @TC-AUTH-02 @R1 @T1 退出清理会话", () => {});'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "checkout.spec.ts"),
      [
        'import { test } from "@playwright/test";',
        'test("结算流程防重叠 @TC-PAY-01 @R0 @T1", async () => {});'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "plain.test.mjs"),
      '// 无注解普通单测文件\ntest("plain", () => {});\n'
    );

    const outDir = path.join(tmp, "docs", "testing");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", outDir], { encoding: "utf8" });

    const catalogPath = path.join(outDir, "TEST-CATALOG.md");
    const syncOut = execFileSync(
      "node",
      [syncBin, "--repo", tmp, "--catalog", catalogPath, "--json"],
      { encoding: "utf8" }
    );
    const syncJson = JSON.parse(syncOut);
    assert.equal(syncJson.syncedCases, 4);

    const updatedMd = fs.readFileSync(catalogPath, "utf8");
    assert.equal(updatedMd.includes("`TC-AUTH-01`"), true);
    assert.equal(updatedMd.includes("`TC-AUTH-02`"), true);
    assert.equal(updatedMd.includes("`TC-PAY-01`"), true);
    assert.equal(updatedMd.includes("`AUTO-UNIT-001`") || updatedMd.includes("`AUTO-UNIT-002`"), true);
    // 手写区 L6 条目必须保留
    assert.equal(updatedMd.includes("`MAN-01-01`"), true);
    // 占位行已被替换清除
    assert.equal(updatedMd.includes("{{TODO:运行 sync-catalog.mjs}}"), false);

    // 确认同步出的目录能够直接通过 validate-catalog.mjs --strict（把其余测试无关章节的占位符清掉即可测全表严格校验）
    const valRes = spawnSync(
      "node",
      [validateBin, "--repo", tmp, "--catalog", catalogPath, "--strict", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);
    const valJson = JSON.parse(valRes.stdout);
    assert.equal(valJson.catalog.totalCases, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
