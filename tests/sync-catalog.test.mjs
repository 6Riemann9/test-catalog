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
  // 本仓全部测试文件均带 @covers 注解且不含直接 @TC 声明，应动态对齐 tests/*.test.mjs 总数并稳定为 HASH ID
  const expectedFiles = fs
    .readdirSync(path.join(skillRoot, "tests"))
    .filter((f) => f.endsWith(".test.mjs")).length;
  assert.equal(res.syncedCases, expectedFiles);
  assert.deepEqual(res.duplicateWarnings, []);
});

test("v3.0 三轮盲审回归：多行模板/Python三引号伪标签防注入，Java/PHP/Zig 跨语言声明抽题", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sync-r3-"));
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      JSON.stringify({
        adapters: [{ name: "Zig", extensions: [".zig"], testPattern: "_test\\.zig$", unitCommand: "zig test {{files}}" }]
      })
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "injection.test.mjs"),
      [
        "const tpl = `",
        "// @TC-FAKE-MULTI-1 这在多行模板内不应入库",
        "`;",
        "/** @TC-JS-REAL @R0 @T0 */",
        'test("真实模板测试", () => {});'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "test_py_tri.py"),
      [
        'doc = """',
        "# @TC-FAKE-PY-TRIPLE 假标签",
        '"""',
        "single_doc = '''",
        "# @TC-FAKE-SINGLE 单引号假标签",
        "'''",
        "# @TC-PY-REAL @R1 @T0",
        "def test_py_real():",
        "    assert 1 == 1"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "decl_title.test.mjs"),
      'test("退出清理会话 @TC-DECL-TITLE @R1 @T1", () => {});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "OrderTests.java"),
      "@TC-JAVA-01 @R0 @T0\n// @TC-JAVA-REAL @R0 @T0\n@Test\npublic void calcOrderTest() {}\n"
    );
    // 清理多余非注释行避免歧义
    fs.writeFileSync(
      path.join(tmp, "tests", "OrderTests.java"),
      "// @TC-JAVA-REAL @R0 @T0\n@Test\npublic void calcOrderTest() {}\n"
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "PayTest.php"),
      "<?php\n// @TC-PHP-REAL @R1 @T0\npublic function testPayment() {}\n"
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "math_test.zig"),
      '// @TC-ZIG-REAL @R1 @T0\ntest "add numbers" {}\n'
    );

    const outDir = path.join(tmp, "docs", "testing");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", outDir], { encoding: "utf8" });
    const catalogPath = path.join(outDir, "TEST-CATALOG.md");
    const syncJson = JSON.parse(
      execFileSync("node", [syncBin, "--repo", tmp, "--catalog", catalogPath, "--json"], { encoding: "utf8" })
    );
    const md = fs.readFileSync(catalogPath, "utf8");
    assert.equal(syncJson.syncedCases, 6);
    assert.equal(md.includes("TC-FAKE-MULTI-1"), false);
    assert.equal(md.includes("TC-FAKE-PY-TRIPLE"), false);
    assert.equal(md.includes("TC-FAKE-SINGLE"), false);
    assert.equal(md.includes("TC-DECL-TITLE"), true);
    assert.equal(md.includes("TC-JS-REAL"), true);
    assert.equal(md.includes("TC-PY-REAL"), true);
    assert.equal(md.includes("calcOrderTest"), true);
    assert.equal(md.includes("testPayment"), true);
    assert.equal(md.includes("add numbers"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 六轮盲审回归：支持 Ruby RSpec 无括号 it \"...\" do 注解及标题反向同步", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sync-r6-"));
  try {
    fs.mkdirSync(path.join(tmp, "spec"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "spec", "order_spec.rb"),
      [
        'it "计算订单税费 @TC-RB-01 @R1 @T0" do',
        "  expect(calc(10)).to eq(12)",
        "end",
        "",
        "# @TC-RB-02 @R1 @T0",
        'it "退款幂等校验" do',
        "  expect(refund(1)).to eq(true)",
        "end"
      ].join("\n"),
      "utf8"
    );

    const outDir = path.join(tmp, "docs", "testing");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", outDir], { encoding: "utf8" });
    const catalogPath = path.join(outDir, "TEST-CATALOG.md");
    const syncJson = JSON.parse(
      execFileSync("node", [syncBin, "--repo", tmp, "--catalog", catalogPath, "--json"], { encoding: "utf8" })
    );
    const md = fs.readFileSync(catalogPath, "utf8");
    assert.equal(syncJson.syncedCases, 2);
    assert.equal(md.includes("TC-RB-01"), true);
    assert.equal(md.includes("计算订单税费"), true);
    assert.equal(md.includes("TC-RB-02"), true);
    assert.equal(md.includes("退款幂等校验"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 七轮盲审回归：支持 Python async def test_ 与 Kotlin suspend fun 反引号标题同步", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sync-r7-"));
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "tests", "test_async_py.py"),
      "# @TC-PY-ASYNC @R1 @T0\nasync def test_async_flow():\n    assert True\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "OrderFlowTests.kt"),
      "// @TC-KT-SUSP @R1 @T0\n@Test suspend fun `sync order`() { assertEquals(1, 1) }\n",
      "utf8"
    );

    const outDir = path.join(tmp, "docs", "testing");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", outDir], { encoding: "utf8" });
    const catalogPath = path.join(outDir, "TEST-CATALOG.md");
    const syncJson = JSON.parse(
      execFileSync("node", [syncBin, "--repo", tmp, "--catalog", catalogPath, "--json"], { encoding: "utf8" })
    );
    const md = fs.readFileSync(catalogPath, "utf8");
    assert.equal(syncJson.syncedCases, 2);
    assert.equal(md.includes("TC-PY-ASYNC"), true);
    assert.equal(md.includes("test_async_flow"), true);
    assert.equal(md.includes("TC-KT-SUSP"), true);
    assert.equal(md.includes("sync order"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
