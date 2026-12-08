// @covers scripts/sync-catalog.mjs, scripts/lib/repo-detect.mjs, scripts/lib/markdown-table.mjs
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

test("sync-catalog.mjs 支持多行 JSDoc、Python、稳定哈希 ID，全清 TODO 后真正通过 --strict", () => {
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
        "/**",
        " * @TC-AUTH-01 @R0 @L1 @T0",
        " */",
        'test("多行 JSDoc 登录限流与防连击校验", () => {});',
        "// 测试字符串里的伪标签不应同步",
        'const fakeFixture = "// @TC-FAKE-999 字符串假用例";',
        'test("退出清理会话 @TC-AUTH-02 @R1 @T1", () => {});'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "test_py_api.py"),
      "# @TC-PY-01 @R1 @L1 @T0\ndef test_health_endpoint():\n    assert True\n"
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "checkout.spec.ts"),
      'import { test } from "@playwright/test";\ntest("结算流程防重叠 @TC-PAY-01 @R0 @T1", async () => {});\n'
    );
    fs.writeFileSync(path.join(tmp, "tests", "plain.test.mjs"), 'test("plain", () => {});\n');

    const outDir = path.join(tmp, "docs", "testing");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", outDir], { encoding: "utf8" });

    const catalogPath = path.join(outDir, "TEST-CATALOG.md");
    const syncJson = JSON.parse(
      execFileSync("node", [syncBin, "--repo", tmp, "--catalog", catalogPath, "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(syncJson.syncedCases, 5);

    let updatedMd = fs.readFileSync(catalogPath, "utf8");
    assert.equal(updatedMd.includes("`TC-AUTH-01`"), true);
    assert.equal(updatedMd.includes("`TC-PY-01`"), true);
    assert.equal(updatedMd.includes("`TC-PAY-01`"), true);
    assert.equal(updatedMd.includes("TC-FAKE-999"), false);
    assert.equal(/`AUTO-UNIT-[0-9A-F]{6}`/.test(updatedMd), true);
    assert.equal(updatedMd.includes("`MAN-01-01`"), true);

    // 把其余模板说明与配置表里的 {{TODO:...}} 全部替换为真实文字，确保真正零残余 TODO 通过 --strict
    updatedMd = updatedMd.replace(/\{\{TODO:[^}]+\}\}/g, "已配置");
    fs.writeFileSync(catalogPath, updatedMd, "utf8");

    const valRes = spawnSync(
      "node",
      [validateBin, "--repo", tmp, "--catalog", catalogPath, "--strict", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);
    assert.equal(JSON.parse(valRes.stdout).catalog.totalCases, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("对本仓库自身执行 sync-catalog --dry-run：不误抓单测夹具字符串中的 @TC-AUTH-01", () => {
  const res = JSON.parse(
    execFileSync("node", [syncBin, "--repo", skillRoot, "--dry-run", "--json"], {
      encoding: "utf8"
    })
  );
  // 本仓 8 个测试文件均为无外层显式注解的普通单测，应稳定为 8 条兜底 HASH ID，绝不混入字符串夹具
  assert.equal(res.syncedCases, 8);
});
