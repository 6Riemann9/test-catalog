// @covers scripts/lib/test-auditor.mjs scripts/audit-tests.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditTestFiles } from "../scripts/lib/test-auditor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "tc-audit-tests-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("auditTestFiles 精准检出 FG01–FG07 假绿模式且字符串夹具零误报", () => {
  const tmp = makeTmpDir();
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "tests", "bad.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("FG01_no_assert", () => {',
        "  const x = 1 + 1;",
        "  void x;",
        "});",
        'test("FG02_tautology", () => {',
        "  assert.strictEqual(42, 42);",
        "  expect(true).toBe(true);",
        "});",
        'test("FG03_empty_catch", () => {',
        "  try {",
        "    risky();",
        "  } catch (err) {}",
        "  assert.equal(1, 2 - 1);",
        "});",
        'test.skip("FG04_skipped", () => {',
        "  assert.equal(1, 1);",
        "});",
        'test("FG06_weak_only", () => {',
        "  assert.ok(result);",
        "});",
        'test("FG07_hard_wait", () => {',
        "  setTimeout(() => {}, 500);",
        "  assert.equal(res.code, 200);",
        "});"
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(tmp, "tests", "heavy_mock.test.ts"),
      [
        'test("FG05_over_mocked", () => {',
        "  vi.mock('./a');",
        "  vi.mock('./b');",
        "  vi.spyOn(svc, 'c');",
        "  vi.stub('d', vi.fn());",
        "  expect(svc.run()).toBe('ok');",
        "});"
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(tmp, "tests", "clean_fixture.test.ts"),
      [
        'test("clean_with_string_fixtures", () => {',
        "  const fixture = `expect(true).toBe(true) catch (e) {} setTimeout(() => {}, 99)`;",
        "  expect(parse(fixture)).toEqual({ valid: true });",
        "  assertCustomInvariant(fixture);",
        "});"
      ].join("\n")
    );

    const res = auditTestFiles(
      tmp,
      ["tests/bad.test.mjs", "tests/heavy_mock.test.ts", "tests/clean_fixture.test.ts"],
      { strict: true }
    );

    assert.equal(res.status, "FAIL");
    const byFile = (f) => res.findings.filter((x) => x.file === f).map((x) => x.rule);
    const byBlock = (f, name) =>
      res.findings.filter((x) => x.file === f && x.testName === name).map((x) => x.rule);
    assert.deepEqual(byBlock("tests/bad.test.mjs", "FG01_no_assert"), ["FG01"]);
    assert.deepEqual(byBlock("tests/bad.test.mjs", "FG02_tautology"), ["FG02"]);
    assert.deepEqual(byBlock("tests/bad.test.mjs", "FG03_empty_catch"), ["FG03"]);
    assert.deepEqual(byBlock("tests/bad.test.mjs", "FG04_skipped"), ["FG04"]);
    assert.deepEqual(byBlock("tests/bad.test.mjs", "FG06_weak_only"), ["FG06"]);
    assert.deepEqual(byBlock("tests/bad.test.mjs", "FG07_hard_wait"), ["FG07"]);
    assert.equal(byFile("tests/bad.test.mjs").length, 6);
    // 嵌套调用 expect(svc.run()).toBe('ok') 必须识别出真实断言，仅报 FG05 过度 mock，绝不误报 FG01
    assert.deepEqual(byFile("tests/heavy_mock.test.ts"), ["FG05"]);

    // 字符串夹具绝不误报，且自定义 assertCustomInvariant 被识别为有效断言
    const cleanFindings = res.findings.filter((f) => f.file === "tests/clean_fixture.test.ts");
    assert.deepEqual(cleanFindings, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditTestFiles 支持 Python/Go/Rust 并统计透明豁免计数", () => {
  const tmp = makeTmpDir();
  try {
    fs.mkdirSync(path.join(tmp, "py"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "py", "test_auth.py"),
      [
        "def test_tautology():",
        "    assert True",
        "",
        "def test_empty_except():",
        "    try:",
        "        fail()",
        "    except ValueError:",
        "        pass",
        "    assert compute(2) == 4",
        "",
        "# test-catalog-ignore FG07",
        "def test_ignored_sleep():",
        "    time.sleep(0.1)",
        "    assert compute(3) == 9"
      ].join("\n")
    );

    const res = auditTestFiles(tmp, ["py/test_auth.py"], { strict: true });
    assert.equal(res.scannedTests, 3);
    assert.equal(res.ignoredCount, 1);
    const rules = res.findings.map((f) => f.rule);
    assert.equal(rules.includes("FG02"), true);
    assert.equal(rules.includes("FG03"), true);
    assert.equal(rules.includes("FG07"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("audit-tests.mjs CLI 支持 --target 单点源码定位且在仓库自身 --strict 全过", () => {
  const tmp = makeTmpDir();
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "calc.mjs"), "export const add = (a, b) => a + b;\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "calc.test.mjs"),
      'import test from "node:test";\ntest("empty", () => { const r = 1; void r; });\n'
    );

    const cliFail = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "audit-tests.mjs"), "--repo", tmp, "--target", "src/calc.mjs", "--strict", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(cliFail.status, 1);
    const parsedFail = JSON.parse(cliFail.stdout);
    assert.equal(parsedFail.status, "FAIL");
    assert.equal(parsedFail.findings[0].rule, "FG01");

    const selfOut = execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "audit-tests.mjs"), "--repo", repoRoot, "--strict", "--json"],
      { encoding: "utf8" }
    );
    const selfParsed = JSON.parse(selfOut);
    assert.equal(selfParsed.status, "PASS");
    assert.equal(selfParsed.errors, 0);
    assert.equal(selfParsed.warnings, 0);
    assert.equal(selfParsed.ignoredCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 盲审回归：Go 空测试、孤立 expect、assertIsNotNone(FG06)、Ruby/C# 正常语法与顶层 fixtures 豁免", () => {
  const tmp = makeTmpDir();
  try {
    fs.mkdirSync(path.join(tmp, "fixtures"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "fixtures", "bad.test.ts"), 'test("ignored", () => {});\n');

    fs.writeFileSync(
      path.join(tmp, "empty_test.go"),
      "package demo\nfunc TestOnlySetup(t *testing.T) { t.Parallel(); _ = t.TempDir() }\n"
    );
    fs.writeFileSync(
      path.join(tmp, "weak_py_test.py"),
      "def test_weak_is_not_none():\n    u = get_user()\n    assert u is not None\n"
    );
    fs.writeFileSync(
      path.join(tmp, "isolated.test.js"),
      'test("no matcher & catch swallow", () => {\n  expect(compute());\n  checkUser(u);\n  fetchX().catch(() => {});\n});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "valid_spec.rb"),
      'it "checks minitest and rspec" do\n  assert_equal 4, 2 + 2\n  expect { boom }.to raise_error\nend\n'
    );
    fs.writeFileSync(
      path.join(tmp, "FluentTests.cs"),
      "[Fact]\npublic void Calc_ShouldPass() { res.Should().Be(42); }\n"
    );
    fs.writeFileSync(
      path.join(tmp, "both_fg07.test.ts"),
      'test("wait and retry", () => {\n  const retries = 4;\n  setTimeout(() => {}, 10);\n  expect(getVal()).toBe(retries);\n});\n'
    );

    const res = auditTestFiles(
      tmp,
      [
        "fixtures/bad.test.ts",
        "empty_test.go",
        "weak_py_test.py",
        "isolated.test.js",
        "valid_spec.rb",
        "FluentTests.cs",
        "both_fg07.test.ts"
      ],
      { strict: true, ignorePaths: ["**/fixtures/**"] }
    );

    // 顶层 fixtures/bad.test.ts 被 ignorePaths 精确排除
    assert.equal(res.scannedFiles, 6);

    const byFile = (f) => res.findings.filter((x) => x.file === f).map((x) => x.rule);
    assert.equal(byFile("empty_test.go").includes("FG01"), true);
    assert.equal(byFile("weak_py_test.py").includes("FG06"), true);
    assert.equal(byFile("isolated.test.js").includes("FG01"), true);
    assert.equal(byFile("isolated.test.js").includes("FG03"), true);
    assert.deepEqual(byFile("valid_spec.rb"), []);
    assert.deepEqual(byFile("FluentTests.cs"), []);
    // hard wait 触发 FG07 warn
    assert.equal(byFile("both_fg07.test.ts").includes("FG07"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 二轮盲审回归：嵌套 expect/多参弱断言/Dart 二元/PHP Pest/Go 与 Rust 包/FG07 收窄与防虚假 ignore", () => {
  const tmp = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(tmp, "nested_ok.test.ts"),
      'test("nested", () => { expect(svc.run({ a: [1, (2 + 3)] })).toBe("ok"); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "js_iso.test.mjs"),
      'import test from "node:test";\ntest("isolated", () => { expect(add(1, 2)); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "multi_weak.test.ts"),
      'test("multi arg weak", () => { expect(ok, "should be truthy").toBeTruthy(); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "math_test.dart"),
      'test("dart binary", () { expect(add(1, 2), equals(3)); expect(flag, true); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "OrderTest.php"),
      '<?php\ntest("pest chain", function () { expect($svc->run())->toBe(200); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "real_go_test.go"),
      [
        "package app",
        "func TestOk(t *testing.T) { assertEqual(t, 1, 2) }",
        "func TestEmpty(t *testing.T) { _ = 1 }"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "real_rs_test.rs"),
      [
        "#[test]",
        "fn check_sum() { assert_eq!(add(1, 2), 3); }",
        "#[test]",
        "fn empty_case() { let _ = 1; }"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "pw_wait.spec.ts"),
      'test("wait", async ({ page }) => { await page.waitForTimeout(300); expect(x).toBe(1); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "pw_cfg.spec.ts"),
      "test.describe.configure({ mode: 'parallel', retries: 3 });\ntest(\"ok\", () => { expect(1).toBe(2); });\n"
    );
    fs.writeFileSync(
      path.join(tmp, "scoped_timers.test.ts"),
      [
        'test("with fake", () => { vi.useFakeTimers(); setTimeout(() => {}, 10); expect(1).toBe(2); });',
        'test("without fake", () => { setTimeout(() => {}, 10); expect(1).toBe(2); });'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "fake_ignore.test.js"),
      [
        'const tip = "// test-catalog-ignore FG01";',
        'test("still fails", () => { const v = tip.length; void v; });'
      ].join("\n")
    );

    const files = [
      "nested_ok.test.ts",
      "js_iso.test.mjs",
      "multi_weak.test.ts",
      "math_test.dart",
      "OrderTest.php",
      "real_go_test.go",
      "real_rs_test.rs",
      "pw_wait.spec.ts",
      "pw_cfg.spec.ts",
      "scoped_timers.test.ts",
      "fake_ignore.test.js"
    ];
    const res = auditTestFiles(tmp, files, { strict: true });
    const byFile = (f) => res.findings.filter((x) => x.file === f).map((x) => x.rule);

    assert.deepEqual(byFile("nested_ok.test.ts"), []);
    assert.deepEqual(byFile("js_iso.test.mjs"), ["FG01"]);
    assert.deepEqual(byFile("multi_weak.test.ts"), ["FG06"]);
    assert.deepEqual(byFile("math_test.dart"), []);
    assert.deepEqual(byFile("OrderTest.php"), []);
    assert.deepEqual(byFile("real_go_test.go"), ["FG01"]);
    assert.deepEqual(byFile("real_rs_test.rs"), ["FG01"]);
    assert.equal(byFile("pw_wait.spec.ts").includes("FG07"), true);
    assert.equal(byFile("pw_cfg.spec.ts").includes("FG07"), true);
    // fakeTimers 作用域不得串台到第二个 test 块
    assert.deepEqual(byFile("scoped_timers.test.ts"), ["FG07"]);
    assert.equal(
      res.findings.some((x) => x.file === "scoped_timers.test.ts" && x.testName === "with fake"),
      false
    );
    // 字符串中的 ignore 注释不得生效，且真实空测试依然报 FG01
    assert.equal(res.ignoredCount, 0);
    assert.deepEqual(byFile("fake_ignore.test.js"), ["FG01"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 三轮盲审回归：裸 assert/should_panic/assertFailsWith/refute 放行，verifyPayment/RSpec/Dart 永真/Chai 弱断言/describe 隔离/装饰器上方 ignore", () => {
  const tmp = makeTmpDir("tc-aud-r3-");
  try {
    fs.writeFileSync(path.join(tmp, "bare_assert.test.js"), 'test("c/js assert", () => { assert(res > 0); });\n');
    fs.writeFileSync(
      path.join(tmp, "rust_panic_test.rs"),
      "#[test]\n#[should_panic]\nfn panics_on_zero() { div(1, 0); }\n"
    );
    fs.writeFileSync(
      path.join(tmp, "JavaExpectedTest.java"),
      "@Test(expected = IllegalArgumentException.class)\npublic void throwsErr() { parse(null); }\n"
    );
    fs.writeFileSync(
      path.join(tmp, "KotlinTests.kt"),
      "@Test\nfun failsCleanly() { assertFailsWith<IllegalStateException> { run() } }\n"
    );
    fs.writeFileSync(path.join(tmp, "mini_spec.rb"), "def test_refute\n  refute_nil user\nend\n");
    fs.writeFileSync(
      path.join(tmp, "biz_verify_leak.test.ts"),
      'test("no real assert", () => { verifyPayment(order); const x = cfg.shouldRetry; void x; });\n'
    );
    fs.writeFileSync(path.join(tmp, "rspec_taut_spec.rb"), 'it "taut" do\n  expect(1).to eq(1)\nend\n');
    fs.writeFileSync(path.join(tmp, "dart_taut_test.dart"), 'test("dart taut", () { expect(true, true); });\n');
    fs.writeFileSync(path.join(tmp, "chai_weak.test.js"), 'test("chai", () => { expect(user).to.exist; });\n');
    fs.writeFileSync(path.join(tmp, "CSharpSleepTests.cs"), "[Fact]\npublic void Slow() { Thread.Sleep(10); Assert.Equal(2, 1 + 1); }\n");
    fs.writeFileSync(
      path.join(tmp, "test_py_deco_ignore.py"),
      [
        "# test-catalog-ignore FG07",
        "@pytest.mark.parametrize(",
        '    "x",',
        "    [1, 2]",
        ")",
        "def test_slow_param(x):",
        "    time.sleep(0.1)",
        "    assert x > 0"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "inline_reason_ignore.test.js"),
      'test("wait", () => { setTimeout(() => {}, 10); // reason: test-catalog-ignore FG07\n  assert.equal(a, 1); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "sibling_describes.test.ts"),
      [
        'describe("fake", () => {',
        "  beforeEach(() => { vi.useFakeTimers(); });",
        '  it("a", () => { setTimeout(() => {}, 10); expect(x).toBe(1); });',
        "});",
        'describe("real", () => {',
        '  it("b", () => { setTimeout(() => {}, 10); expect(y).toBe(2); });',
        "});"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "biz_retries_data.test.ts"),
      'test("payload", () => { const cfg = { retries: 5 }; expect(cfg.retries).toBe(5); });\n'
    );

    const files = [
      "bare_assert.test.js",
      "rust_panic_test.rs",
      "JavaExpectedTest.java",
      "KotlinTests.kt",
      "mini_spec.rb",
      "biz_verify_leak.test.ts",
      "rspec_taut_spec.rb",
      "dart_taut_test.dart",
      "chai_weak.test.js",
      "CSharpSleepTests.cs",
      "test_py_deco_ignore.py",
      "inline_reason_ignore.test.js",
      "sibling_describes.test.ts",
      "biz_retries_data.test.ts"
    ];
    const res = auditTestFiles(tmp, files, { strict: true });
    const byFile = (f) => res.findings.filter((x) => x.file === f).map((x) => x.rule);

    assert.deepEqual(byFile("bare_assert.test.js"), []);
    assert.deepEqual(byFile("rust_panic_test.rs"), []);
    assert.deepEqual(byFile("JavaExpectedTest.java"), []);
    assert.deepEqual(byFile("KotlinTests.kt"), []);
    assert.deepEqual(byFile("mini_spec.rb"), []);
    assert.deepEqual(byFile("biz_verify_leak.test.ts"), ["FG01"]);
    assert.deepEqual(byFile("rspec_taut_spec.rb"), ["FG02"]);
    assert.deepEqual(byFile("dart_taut_test.dart"), ["FG02"]);
    assert.deepEqual(byFile("chai_weak.test.js"), ["FG06"]);
    assert.deepEqual(byFile("CSharpSleepTests.cs"), ["FG07"]);
    assert.deepEqual(byFile("test_py_deco_ignore.py"), []);
    assert.deepEqual(byFile("inline_reason_ignore.test.js"), []);
    assert.deepEqual(byFile("sibling_describes.test.ts"), ["FG07"]);
    assert.equal(
      res.findings.some((x) => x.file === "sibling_describes.test.ts" && x.testName === "a"),
      false
    );
    assert.deepEqual(byFile("biz_retries_data.test.ts"), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 四轮盲审回归：test.describe 隔离 FakeTimers、expect.poll/soft、三单引号免绕过与 --target 精确隔离", () => {
  const tmp = makeTmpDir("tc-audit-r4-");
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });

    // 1. test.describe / test.describe.parallel 内 test.beforeEach FakeTimers 不外溢兄弟与顶层 test
    fs.writeFileSync(
      path.join(tmp, "tests", "pw_describe.spec.ts"),
      [
        'import { test, expect } from "@playwright/test";',
        'test.describe.parallel("fake_group", () => {',
        "  test.beforeEach(() => { vi.useFakeTimers(); });",
        '  test("group_a_ok", async () => { setTimeout(() => {}, 10); await expect.poll(() => 1 + 1).toBe(2); });',
        "});",
        'test.describe("real_group", () => {',
        '  test("group_b_sleep", () => { setTimeout(() => {}, 10); expect.soft(statusCode).toBe(200); });',
        "});",
        'test("top_sleep", () => { setTimeout(() => {}, 10); expect.soft(true).toBe(true); });'
      ].join("\n")
    );

    // 2. expect.poll 与 expect.soft 强断言放行，expect.soft(true).toBe(true) 仍精准报 FG02
    fs.writeFileSync(
      path.join(tmp, "tests", "pw_poll_soft.spec.ts"),
      [
        'import { test, expect } from "@playwright/test";',
        'test("poll_and_soft_strong", async () => {',
        '  await expect.poll(() => state.ready).toBe("yes");',
        "  expect.soft(resp.ok).toBe(true);",
        "});"
      ].join("\n")
    );

    // 3. Python 三单引号内的 ''' # test-catalog-ignore FG01 ''' 不得豁免后续或自身 FG01
    fs.writeFileSync(
      path.join(tmp, "tests", "test_py_single_triple_bypass.py"),
      [
        "def test_fake_ignore_in_single_triple():",
        "    tpl = '''",
        "    # test-catalog-ignore FG01",
        "    '''",
        "    x = len(tpl)"
      ].join("\n")
    );

    const res = auditTestFiles(
      tmp,
      ["tests/pw_describe.spec.ts", "tests/pw_poll_soft.spec.ts", "tests/test_py_single_triple_bypass.py"],
      { strict: true }
    );
    const byBlock = (f, n) => res.findings.filter((x) => x.file === f && x.testName === n).map((x) => x.rule);
    assert.deepEqual(byBlock("tests/pw_describe.spec.ts", "group_a_ok"), []);
    assert.deepEqual(byBlock("tests/pw_describe.spec.ts", "group_b_sleep"), ["FG07"]);
    assert.deepEqual(byBlock("tests/pw_describe.spec.ts", "top_sleep").sort(), ["FG02", "FG07"]);
    assert.deepEqual(res.findings.filter((x) => x.file === "tests/pw_poll_soft.spec.ts"), []);
    assert.deepEqual(byBlock("tests/test_py_single_triple_bypass.py", "test_fake_ignore_in_single_triple"), ["FG01"]);
    assert.equal(res.ignoredCount, 0);

    // 4. audit-tests --target <单源码文件> 绝不拉入无关模块 T0 用例
    fs.writeFileSync(path.join(tmp, "src", "foo.mjs"), "export const foo = () => 1;\n");
    fs.writeFileSync(path.join(tmp, "src", "other.mjs"), "export const other = () => 2;\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "foo.test.mjs"),
      'import { foo } from "../src/foo.mjs";\ntest("foo works", () => { expect(foo()).toBe(1); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "other.test.mjs"),
      '// @T0\nimport { other } from "../src/other.mjs";\ntest("other empty", () => { other(); });\n'
    );
    const cliTargetAudit = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "audit-tests.mjs"), "--repo", tmp, "--target", "src/foo.mjs", "--strict", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(cliTargetAudit.status, 0, cliTargetAudit.stdout + cliTargetAudit.stderr);
    const parsedTargetAudit = JSON.parse(cliTargetAudit.stdout);
    assert.equal(parsedTargetAudit.scannedFiles, 1);
    assert.equal(parsedTargetAudit.findings.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 五轮盲审回归：Rust 跨块隔离/debug_assert_eq!、块级 retries/retry、Python 字典弱断言、箭头正则与 C++14 分隔符", () => {
  const tmp = makeTmpDir("tc-audit-r5-");
  try {
    fs.writeFileSync(
      path.join(tmp, "rust_short_blocks_test.rs"),
      [
        '#[test] #[should_panic] fn p1() { panic!("boom"); }',
        "#[test] fn p2_empty() { let _ = 1; }",
        "#[test] #[ignore] fn i1() { assert_eq!(1, 2); }",
        "#[test] fn active_debug() { debug_assert_eq!(1 + 1, 2); assert_matches!(res, Ok(_)); }"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "block_retry.test.ts"),
      [
        'test("flaky_pw", { retries: 4 }, () => { expect(x).toBe(1); });',
        'test("flaky_vi", { retry: 3 }, () => { expect(x).toBe(1); });',
        'test("ok_retry_2", { retries: 2 }, () => { const cfg = { retries: 5 }; expect(cfg.retries).toBe(5); });'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "test_py_dict_weak.py"),
      [
        "def test_dict_weak():",
        '    assert d["user"] is not None',
        "",
        "def test_call_weak():",
        '    assert get_user("id") is not None',
        "",
        "def test_compound_strong():",
        '    assert d["user"] is not None and d["user"] == "ok"'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "arrow_regex.test.ts"),
      'test("arrow", () => { const fn = (s: string) => /a"b/.test(s); expect(fn(\'a"b\')).toBe(true); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "cpp_sep_test.cpp"),
      "TEST(Math, Sep) { long x = 1'000; ASSERT_EQ(x, 1000); }\nTEST(Math, Multi) {\n  long x = 1'000'000;\n  ASSERT_EQ(x, 1000000);\n}\n"
    );

    const files = [
      "rust_short_blocks_test.rs",
      "block_retry.test.ts",
      "test_py_dict_weak.py",
      "arrow_regex.test.ts",
      "cpp_sep_test.cpp"
    ];
    const res = auditTestFiles(tmp, files, { strict: true });
    const byBlock = (f, n) => res.findings.filter((x) => x.file === f && x.testName === n).map((x) => x.rule);

    assert.deepEqual(byBlock("rust_short_blocks_test.rs", "p2_empty"), ["FG01"]);
    assert.deepEqual(byBlock("rust_short_blocks_test.rs", "active_debug"), []);
    assert.deepEqual(byBlock("block_retry.test.ts", "flaky_pw"), ["FG07"]);
    assert.deepEqual(byBlock("block_retry.test.ts", "flaky_vi"), ["FG07"]);
    assert.deepEqual(byBlock("block_retry.test.ts", "ok_retry_2"), []);
    assert.deepEqual(byBlock("test_py_dict_weak.py", "test_dict_weak"), ["FG06"]);
    assert.deepEqual(byBlock("test_py_dict_weak.py", "test_call_weak"), ["FG06"]);
    assert.deepEqual(byBlock("test_py_dict_weak.py", "test_compound_strong"), []);
    assert.deepEqual(res.findings.filter((x) => x.file === "arrow_regex.test.ts"), []);
    assert.deepEqual(res.findings.filter((x) => x.file === "cpp_sep_test.cpp"), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 六轮盲审回归：Swift #expect/#require、C# 泛型 Assert.Throws<T>、PHPUnit expectException 与 Kotlin 换行单表达式", () => {
  const tmp = makeTmpDir("tc-audit-r6-");
  try {
    fs.writeFileSync(
      path.join(tmp, "SwiftTestingTests.swift"),
      "@Test func calcWorks() throws {\n  #expect(1 + 1 == 2)\n  try #require(user.active)\n}\n"
    );
    fs.writeFileSync(
      path.join(tmp, "XunitGenericTests.cs"),
      [
        "[Fact] public void RejectsNull() { Assert.Throws<ArgumentNullException>(() => Parse(null)); }",
        "[Fact] public async Task RejectsAsync() { await Assert.ThrowsAsync<InvalidOperationException>(() => RunAsync()); }",
        "[Fact] public void ChecksType() { Assert.IsType<Order>(res); }"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "ExceptionTest.php"),
      "<?php\npublic function testBadInput() { $this->expectException(\\InvalidArgumentException::class); run(); }\n"
    );
    fs.writeFileSync(
      path.join(tmp, "KotlinWrapExprTests.kt"),
      "@Test\nfun multiLineExpr() =\n    assertEquals(4, 2 + 2)\n"
    );

    const files = [
      "SwiftTestingTests.swift",
      "XunitGenericTests.cs",
      "ExceptionTest.php",
      "KotlinWrapExprTests.kt"
    ];
    const res = auditTestFiles(tmp, files, { strict: true });
    assert.deepEqual(res.findings, []);
    assert.equal(res.errors, 0);
    assert.equal(res.scannedTests, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 七轮盲审回归：AVA t.*/truthy、Go TestMain、Prettier 跨行 expect、Pest 链式 skip/toBeTrue、PHPUnit 注解、TSX URL 与 CLI --changed", () => {
  const tmp = makeTmpDir("tc-audit-r7-");
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "tests", "ava_cases.test.mjs"),
      [
        'import test from "ava";',
        'test("ava_strong", (t) => { t.is(add(1, 2), 3); t.throws(() => parse(null)); });',
        'test("ava_weak", (t) => { t.truthy(user); });',
        'test("ava_taut", (t) => { t.is(1, 1); t.true(true); });'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "main_test.go"),
      [
        "package app",
        "func TestMain(m *testing.M) { os.Exit(m.Run()) }",
        "func TestEmptyBody(t *testing.T) { x := 1; _ = x }"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "prettier_chain.test.ts"),
      [
        'test("multiline_weak", () => {',
        "  expect(res)",
        "    .not",
        "    .toBeNull();",
        "});",
        'test("multiline_taut", () => {',
        "  expect(true)",
        "    .to",
        "    .equal(true);",
        "});"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "PestAndUnitTest.php"),
      [
        "<?php",
        "it('skips pest chain', fn () => expect(1)->toBe(1))->skip('wip');",
        "it('taut pest bool', fn () => expect(true)->toBeTrue());",
        "#[Test]",
        "public function checksAttrTotal() { $this->assertSame(2, 1 + 1); }",
        "/** @test */",
        "public function emptyDocTest() { $x = 1; }"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "tsx_url.test.tsx"),
      [
        'test("tsx_url_empty", () => { render(<span>See https://example.com</span>); });',
        'test("tsx_url_assert", () => { render(<span>See https://example.com</span>); expect(screen.getByText("See")).toBeVisible(); });'
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "SwiftSuiteTests.swift"),
      "@Suite(.disabled)\nstruct AuthTests {\n  @Test func login() { #expect(true) }\n}\n"
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "test_py_cls_skip.py"),
      "@pytest.mark.skip(reason='wip')\nclass TestSuite:\n    def test_inside_skipped_class(self):\n        assert 1 == 1\n"
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "deno_mocha.test.ts"),
      [
        'Deno.test("deno_ignored", { ignore: true }, () => { assertEquals(1, 1); });',
        'specify("mocha_empty", () => { const v = 1; void v; });'
      ].join("\n")
    );

    const files = [
      "tests/ava_cases.test.mjs",
      "tests/main_test.go",
      "tests/prettier_chain.test.ts",
      "tests/PestAndUnitTest.php",
      "tests/tsx_url.test.tsx",
      "tests/SwiftSuiteTests.swift",
      "tests/test_py_cls_skip.py",
      "tests/deno_mocha.test.ts"
    ];
    const res = auditTestFiles(tmp, files, { strict: true });
    const byBlock = (f, n) => res.findings.filter((x) => x.file === f && x.testName === n).map((x) => x.rule);

    assert.deepEqual(byBlock("tests/ava_cases.test.mjs", "ava_strong"), []);
    assert.deepEqual(byBlock("tests/ava_cases.test.mjs", "ava_weak"), ["FG06"]);
    assert.deepEqual(byBlock("tests/ava_cases.test.mjs", "ava_taut"), ["FG02"]);
    assert.deepEqual(byBlock("tests/main_test.go", "TestMain"), []);
    assert.deepEqual(byBlock("tests/main_test.go", "TestEmptyBody"), ["FG01"]);
    assert.deepEqual(byBlock("tests/prettier_chain.test.ts", "multiline_weak"), ["FG06"]);
    assert.deepEqual(byBlock("tests/prettier_chain.test.ts", "multiline_taut"), ["FG02"]);
    assert.deepEqual(byBlock("tests/PestAndUnitTest.php", "skips pest chain"), ["FG04"]);
    assert.deepEqual(byBlock("tests/PestAndUnitTest.php", "taut pest bool"), ["FG02"]);
    assert.deepEqual(byBlock("tests/PestAndUnitTest.php", "checksAttrTotal"), []);
    assert.deepEqual(byBlock("tests/PestAndUnitTest.php", "emptyDocTest"), ["FG01"]);
    assert.deepEqual(byBlock("tests/tsx_url.test.tsx", "tsx_url_empty"), ["FG01"]);
    assert.deepEqual(byBlock("tests/tsx_url.test.tsx", "tsx_url_assert"), []);
    assert.deepEqual(byBlock("tests/SwiftSuiteTests.swift", "login"), ["FG04"]);
    assert.deepEqual(byBlock("tests/test_py_cls_skip.py", "test_inside_skipped_class"), ["FG04"]);
    assert.deepEqual(byBlock("tests/deno_mocha.test.ts", "deno_ignored"), ["FG04"]);
    assert.deepEqual(byBlock("tests/deno_mocha.test.ts", "mocha_empty"), ["FG01"]);

    // 补充 audit-tests CLI --changed / --config / --base 直接端到端覆盖
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmp, stdio: "ignore" });
    fs.writeFileSync(path.join(tmp, "src", "clean.mjs"), "export const ok = () => 1;\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "clean_changed.test.mjs"),
      'import { ok } from "../src/clean.mjs";\ntest("ok", () => { assert.equal(ok(), 1); });\n'
    );
    const customCfg = path.join(tmp, "custom.cfg.json");
    fs.writeFileSync(customCfg, JSON.stringify({ auditTests: { minAssertsPerTest: 1 } }));
    const cliChanged = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "audit-tests.mjs"),
        "--repo",
        tmp,
        "--changed",
        "src/clean.mjs",
        "--base",
        "HEAD",
        "--config",
        customCfg,
        "--strict",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliChanged.status, 0, cliChanged.stdout + cliChanged.stderr);
    const cliChangedJson = JSON.parse(cliChanged.stdout);
    assert.equal(cliChangedJson.scannedFiles, 1);
    assert.equal(cliChangedJson.errors, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("方案 A 分层治理：Tier 1 默认 --strict 阻断 (error)，Tier 2 默认 --strict 非阻断 (warn) 且支持 --tier2-strict 升级阻断", () => {
  const tmp = makeTmpDir("tc-audit-tiers-");
  try {
    fs.writeFileSync(
      path.join(tmp, "tier1_js.test.mjs"),
      'import test from "node:test";\ntest("t1_empty", () => { const a = 1; void a; });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "Tier2JavaTest.java"),
      "import org.junit.jupiter.api.Test;\nclass Tier2JavaTest {\n  @Test void t2_empty() { int a = 1; }\n  @Disabled @Test void t2_skip() { assertEquals(1, 2); }\n}\n"
    );
    fs.writeFileSync(
      path.join(tmp, "tier2_ruby_spec.rb"),
      'it "t2_taut" do\n  expect(1).to eq(1)\nend\n'
    );

    // 1. 仅扫描 Tier 2（strict=true, 默认 tier2Mode=warn）：检出全部违规但全部收敛为 warn，errors=0，CLI 退出码 0
    const t2Warn = auditTestFiles(tmp, ["Tier2JavaTest.java", "tier2_ruby_spec.rb"], { strict: true });
    assert.equal(t2Warn.status, "PASS");
    assert.equal(t2Warn.errors, 0);
    assert.equal(t2Warn.warnings, 3);
    assert.equal(t2Warn.tier2Mode, "warn");
    assert.equal(t2Warn.findings.every((f) => f.severity === "warn" && f.supportTier === "tier2"), true);
    assert.deepEqual(t2Warn.tierSummary, { tier1Files: 0, tier2Files: 2, tier1Errors: 0, tier2Warnings: 3 });

    const cliT2Warn = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "audit-tests.mjs"), "--repo", tmp, "--target", "Tier2JavaTest.java", "--strict"],
      { encoding: "utf8" }
    );
    assert.equal(cliT2Warn.status, 0, cliT2Warn.stdout + cliT2Warn.stderr);
    assert.equal(cliT2Warn.stdout.includes("[WARN][tier2]"), true);
    assert.equal(cliT2Warn.stdout.includes("Tier 2"), true);

    // 2. 开启 --tier2-strict / tier2Mode="strict" 后，Tier 2 规则精准升级为 error 并以退出码 1 阻断
    const t2Strict = auditTestFiles(tmp, ["Tier2JavaTest.java", "tier2_ruby_spec.rb"], {
      strict: true,
      tier2Mode: "strict"
    });
    assert.equal(t2Strict.status, "FAIL");
    assert.equal(t2Strict.errors, 3);
    assert.equal(t2Strict.findings.every((f) => f.severity === "error" && f.supportTier === "tier2"), true);

    const cliT2Strict = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "audit-tests.mjs"),
        "--repo",
        tmp,
        "--target",
        "Tier2JavaTest.java",
        "--strict",
        "--tier2-strict",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliT2Strict.status, 1);
    assert.equal(JSON.parse(cliT2Strict.stdout).tier2Mode, "strict");
    assert.equal(JSON.parse(cliT2Strict.stdout).errors, 2);

    // 3. 混合扫描 Tier 1 + Tier 2：Tier 1 独立触发 error 并精确核算 tierSummary
    const mixed = auditTestFiles(tmp, ["tier1_js.test.mjs", "Tier2JavaTest.java"], { strict: true });
    assert.equal(mixed.status, "FAIL");
    assert.equal(mixed.errors, 1);
    assert.equal(mixed.warnings, 2);
    assert.deepEqual(mixed.tierSummary, { tier1Files: 1, tier2Files: 1, tier1Errors: 1, tier2Warnings: 2 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 八轮盲审回归：Python assert 消息字符串与右值掩码碰撞不误报 FG02", () => {
  const tmp = makeTmpDir("tc-aud-r8-");
  try {
    fs.writeFileSync(
      path.join(tmp, "test_py_msg_collision.py"),
      [
        "def test_diff_values_with_colliding_msg():",
        '    assert "x" == "y", "x"',
        "",
        "def test_true_tautology_with_msg():",
        '    assert "x" == "x", "same literal"'
      ].join("\n")
    );
    const res = auditTestFiles(tmp, ["test_py_msg_collision.py"], { strict: true });
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].rule, "FG02");
    assert.equal(res.findings[0].testName, "test_true_tautology_with_msg");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 九轮盲审回归：Python 行尾注释/分号/括号永真断言必报 FG02 且 JS 行内注释同源保护", () => {
  const tmp = makeTmpDir("tc-aud-r9-");
  try {
    fs.writeFileSync(
      path.join(tmp, "test_py_trailing_comments.py"),
      [
        "def test_num_comment():",
        "    assert 1 == 1  # trailing comment",
        "",
        "def test_var_comment():",
        "    x = compute()",
        "    assert x == x  # comment",
        "",
        "def test_str_comment():",
        '    assert "a" == "a"  # comment',
        "",
        "def test_parens_comment():",
        "    assert (1 == 1)  # parens",
        "",
        "def test_semicolon_eq():",
        "    assert 1 == 1; do_work()",
        "",
        "def test_semicolon_true():",
        "    assert True; x = 1",
        "",
        "def test_diff_with_comment():",
        '    assert "x" == "y"  # x',
        "",
        "def test_fn_calls_comment():",
        "    assert (f(1) == g(1))  # ok"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "inline_comment_taut.test.mjs"),
      [
        'test("inline comment taut", () => {',
        "  expect(1 /* note */).toBe(1 /* note */);",
        "  assert.equal(1 /* c */, 1);",
        "});"
      ].join("\n")
    );

    const res = auditTestFiles(tmp, ["test_py_trailing_comments.py", "inline_comment_taut.test.mjs"], {
      strict: true
    });
    const pyFindings = res.findings.filter((f) => f.file === "test_py_trailing_comments.py");
    const hitNames = pyFindings.map((f) => f.testName);
    for (const expectedBad of [
      "test_num_comment",
      "test_var_comment",
      "test_str_comment",
      "test_parens_comment",
      "test_semicolon_eq",
      "test_semicolon_true"
    ]) {
      assert.equal(hitNames.includes(expectedBad), true, `漏报 Python FG02: ${expectedBad}`);
    }
    assert.equal(pyFindings.every((f) => f.rule === "FG02" && f.severity === "error"), true);
    assert.equal(hitNames.includes("test_diff_with_comment"), false);
    assert.equal(hitNames.includes("test_fn_calls_comment"), false);

    const jsFindings = res.findings.filter((f) => f.file === "inline_comment_taut.test.mjs");
    assert.equal(jsFindings.length, 1);
    assert.equal(jsFindings[0].rule, "FG02");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.1 审计回归：条件 skip 仍审主体、嵌套测试断言隔离、Mock 链式去重与 HTTP .patch 不误计、SARIF 输出", () => {
  const tmp = makeTmpDir("tc-audit-v31-");
  try {
    fs.writeFileSync(
      path.join(tmp, "cond_and_mock.test.mjs"),
      [
        'import { test } from "node:test";',
        'test("cond skip hides fg02", (t) => {',
        '  if (!process.env.GPU) t.skip("no gpu");',
        "  expect(1 === 1).toBe(true);",
        "});",
        'test("nested outer without direct assert", async (t) => {',
        '  await t.test("inner ok", () => { expect(2).toBe(2); });',
        "});",
        'test("swallow variations", async () => {',
        "  try { work(); } catch (e) { ; }",
        "  await fetchUser().catch(function () {});",
        "  expect(1).toBe(1);",
        "});",
        'test("chain mock and http patch", async () => {',
        "  vi.spyOn(svc, 'get')",
        "    .mockReturnValue(vi.fn());",
        "  await client.patch('/users/1', { a: 1 });",
        "  await client.patch('/users/2', { b: 2 });",
        "  await client.patch('/users/3', { c: 3 });",
        "  expect(svc.get()).toBeDefined();",
        "});"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "test_py_ellipsis.py"),
      [
        "def test_py_ellipsis_catch():",
        "    try:",
        "        risky()",
        "    except Exception:",
        "        ...",
        "    assert 1 == 1"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "nested_retry.spec.ts"),
      [
        'test.describe("outer", () => {',
        "  test.describe.configure({ retries: 4 });",
        '  test.describe("inner", () => {',
        '    test("ok", async () => { const res = compute(); expect(res).toBe(42); });',
        "  });",
        "});"
      ].join("\n")
    );

    const res = auditTestFiles(tmp, ["cond_and_mock.test.mjs", "test_py_ellipsis.py", "nested_retry.spec.ts"], {
      strict: true,
      maxMockToAssertRatio: 1
    });

    const jsFindings = res.findings.filter((f) => f.file === "cond_and_mock.test.mjs");
    assert.equal(
      jsFindings.some((f) => f.testName === "cond skip hides fg02" && f.rule === "FG02"),
      true,
      "条件跳过不应屏蔽同测内的 FG02 恒真断言"
    );
    assert.equal(
      jsFindings.some((f) => f.testName === "nested outer without direct assert" && f.rule === "FG01"),
      true,
      "外层测试不得借用子 t.test 的断言逃避 FG01"
    );
    assert.equal(
      jsFindings.filter((f) => f.testName === "swallow variations" && f.rule === "FG03").length >= 1,
      true,
      "应检出分号空 catch 与匿名 function .catch"
    );
    assert.equal(
      jsFindings.some((f) => f.rule === "FG05"),
      false,
      "跨行链式 vi.spyOn(...).mockReturnValue(vi.fn()) 仅计 1 次，且 JS client.patch() 不应计为 mock"
    );

    const pyFindings = res.findings.filter((f) => f.file === "test_py_ellipsis.py");
    assert.equal(pyFindings.some((f) => f.rule === "FG03"), true, "应检出 Python except: ... 空吞异常");
    assert.equal(pyFindings.some((f) => f.rule === "FG02"), true, "应检出 assert 1 == 1");

    const fg07Findings = res.findings.filter((f) => f.file === "nested_retry.spec.ts" && f.rule === "FG07");
    assert.equal(fg07Findings.length, 1, "嵌套 describe 内的 configure 不应重复上报 FG07");

    // 验证 CLI --format sarif 输出符合 SARIF 2.1.0 结构
    const cli = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "audit-tests.mjs"),
        "--repo",
        tmp,
        "--target",
        "nested_retry.spec.ts",
        "--format",
        "sarif"
      ],
      { encoding: "utf8" }
    );
    assert.equal(cli.status, 0, cli.stderr);
    const sarif = JSON.parse(cli.stdout);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(Array.isArray(sarif.runs), true);
    assert.equal(sarif.runs[0].results.some((r) => r.ruleId === "FG07"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
