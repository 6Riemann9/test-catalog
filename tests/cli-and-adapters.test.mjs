// @covers bin/test-catalog.mjs scripts/doctor.mjs scripts/lib/config-loader.mjs scripts/lib/test-selector.mjs scripts/lib/repo-detect.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateAndNormalizeConfig } from "../scripts/lib/config-loader.mjs";
import { detectRepoAssets } from "../scripts/lib/repo-detect.mjs";
import { selectTestsForRepo } from "../scripts/lib/test-selector.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const binPath = path.join(repoRoot, "bin", "test-catalog.mjs");

function makeTmpDir(prefix = "tc-cli-adapters-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("config-loader 向下兼容 v2.1 扁平评分并严格校验自定义 adapters / auditTests / mutation", () => {
  const flatLegacy = validateAndNormalizeConfig({
    baseScore: 100,
    passThreshold: 85,
    penalties: { P0: 30 }
  });
  assert.equal(flatLegacy.scoring.passThreshold, 85);
  assert.equal(flatLegacy.scoring.penalties.P0, 30);

  const v3Cfg = validateAndNormalizeConfig({
    scoring: { baseScore: 100, passThreshold: 80 },
    adapters: [
      {
        name: "Zig",
        extensions: ["zig"],
        testPattern: "_test\\.zig$",
        unitCommand: "zig test {{files}}"
      }
    ],
    auditTests: { ignoreRules: ["fg07"], maxMockToAssertRatio: 2 },
    mutation: { maxMutants: 10, minScore: 70 }
  });
  assert.equal(v3Cfg.adapters[0].extensions[0], ".zig");
  assert.deepEqual(v3Cfg.auditTests.ignoreRules, ["FG07"]);
  assert.equal(v3Cfg.mutation.maxMutants, 10);

  assert.throws(() =>
    validateAndNormalizeConfig({
      adapters: [{ name: "Bad", extensions: [".x"], testPattern: "[invalid(" }]
    })
  );
  assert.throws(() =>
    validateAndNormalizeConfig({
      auditTests: { ignoreRules: ["UNKNOWN_RULE"] }
    })
  );
  // 拒绝 null / false / "" 被静默强转为 0
  assert.throws(() => validateAndNormalizeConfig({ scoring: { passThreshold: null } }));
  assert.throws(() => validateAndNormalizeConfig({ auditTests: { minAssertsPerTest: false } }));
  assert.throws(() => validateAndNormalizeConfig({ auditTests: { maxMockToAssertRatio: "" } }));

  // Tier 2 模式校验与默认回退
  assert.equal(v3Cfg.auditTests.tier2Mode, "warn");
  const strictT2Cfg = validateAndNormalizeConfig({ auditTests: { tier2Mode: "strict" } });
  assert.equal(strictT2Cfg.auditTests.tier2Mode, "strict");
  assert.throws(() => validateAndNormalizeConfig({ auditTests: { tier2Mode: "off" } }));
  assert.throws(() => validateAndNormalizeConfig({ auditTests: { tier2Mode: 123 } }));
});

test("repo-detect 与 select-tests 支持 PHP/Ruby/Bun/Java/C#/uv 与非 Git --target 单点选测及自定义适配器", () => {
  const tmp = makeTmpDir();
  try {
    // 故意不执行 git init，验证纯目录 --target 单功能点模式也能正常选测与执行
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "uv.lock"), "version = 1\n");
    fs.writeFileSync(path.join(tmp, "composer.json"), JSON.stringify({ require: { "pestphp/pest": "^3.0" } }));
    fs.writeFileSync(path.join(tmp, "Gemfile"), "source 'https://rubygems.org'\n");
    fs.writeFileSync(path.join(tmp, "pyproject.toml"), "[tool.ruff]\n[tool.hypothesis]\n");
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({
        name: "polyglot-demo",
        devDependencies: { "@stryker-mutator/core": "^8.0.0", "fast-check": "^3.0.0" }
      })
    );

    fs.writeFileSync(path.join(tmp, "src", "auth.py"), "def ok(): return True\n");
    fs.writeFileSync(path.join(tmp, "tests", "test_auth.py"), "def test_ok(): assert True\n");
    fs.writeFileSync(path.join(tmp, "tests", "OrderTest.php"), "<?php function testOrder() {}\n");
    fs.writeFileSync(path.join(tmp, "tests", "cart_spec.rb"), "it 'works' do end\n");
    fs.writeFileSync(path.join(tmp, "tests", "math_test.zig"), 'test "add" {}\n');

    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      JSON.stringify({
        adapters: [
          {
            name: "Zig",
            extensions: [".zig"],
            testPattern: "_test\\.zig$",
            unitCommand: "zig test {{files}}"
          }
        ]
      })
    );

    const recon = detectRepoAssets(tmp, {
      adapters: [
        { name: "Zig", extensions: [".zig"], testPattern: "_test\\.zig$", unitCommand: "zig test {{files}}" }
      ]
    });
    assert.equal(recon.stacks.includes("Python"), true);
    assert.equal(recon.stacks.includes("PHP"), true);
    assert.equal(recon.stacks.includes("Ruby"), true);
    assert.equal(recon.stacks.includes("Zig"), true);
    assert.equal(recon.qualityTools.mutationEngines.some((m) => m.id === "stryker"), true);
    assert.equal(recon.qualityTools.propertyTesting.some((p) => p.id === "fast-check"), true);
    assert.equal(recon.qualityTools.propertyTesting.some((p) => p.id === "hypothesis"), true);
    assert.equal(recon.qualityTools.staticAnalyzers.some((s) => s.id === "ruff"), true);

    const pySel = selectTestsForRepo(tmp, { tier: "T0", target: "src/auth.py" });
    assert.equal(pySel.suggestedCommands.includes("uv run pytest tests/test_auth.py"), true);

    const zigSel = selectTestsForRepo(tmp, { tier: "T0", target: "tests/math_test.zig" });
    assert.equal(zigSel.suggestedCommands.includes("zig test tests/math_test.zig"), true);

    const phpSel = selectTestsForRepo(tmp, { tier: "T0", target: "tests/OrderTest.php" });
    const expectedPhpCmd =
      process.platform === "win32"
        ? '"vendor\\bin\\pest.bat" tests/OrderTest.php'
        : "./vendor/bin/pest tests/OrderTest.php";
    assert.equal(phpSel.suggestedCommands.includes(expectedPhpCmd), true);
    assert.equal(phpSel.suggestedCommands.some((c) => /\bphp\s+vendor\/bin\//.test(c)), false);

    const rbSel = selectTestsForRepo(tmp, { tier: "T0", target: "tests/cart_spec.rb" });
    assert.equal(rbSel.suggestedCommands.includes("bundle exec rspec tests/cart_spec.rb"), true);

    // 验证 --target 防路径穿越及缺失文件报错
    assert.throws(() => selectTestsForRepo(tmp, { target: "../outside.txt" }), /escapes/);
    assert.throws(() => selectTestsForRepo(tmp, { target: "tests/not-exist.ts" }), /does not exist/);

    // 验证 scaffold --json 与 sync --dry-run 读取自定义 Zig adapters
    const scfOut = JSON.parse(
      execFileSync(process.execPath, [path.join(repoRoot, "scripts", "scaffold-catalog.mjs"), "--repo", tmp, "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(scfOut.stacks.includes("Zig"), true);
    assert.equal(scfOut.assets.unitTests.includes("tests/math_test.zig"), true);

    // 验证 doctor --json 输出 supportTiers.tier1 / tier2 分级列表与 tier2NativeHints 原生工具建议
    const docOut = JSON.parse(
      execFileSync(process.execPath, [binPath, "doctor", "--repo", tmp, "--json"], { encoding: "utf8" })
    );
    assert.equal(Array.isArray(docOut.supportTiers?.tier1), true);
    assert.equal(Array.isArray(docOut.supportTiers?.tier2), true);
    assert.equal(docOut.supportTiers.tier1.includes("Python"), true);
    assert.equal(docOut.supportTiers.tier2.includes("PHP"), true);
    assert.equal(docOut.supportTiers.tier2.includes("Ruby"), true);
    assert.equal(docOut.supportTiers.tier2.includes("Zig"), true);
    assert.equal(docOut.tier2NativeHints.some((h) => h.stack === "PHP" && h.tool.includes("Infection")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 盲审回归：Monorepo 子包/Gradle/纯 Dart/BOM 配置与 POSIX $id 防展开引号", () => {
  const tmp = makeTmpDir();
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmp, stdio: "ignore" });

    // 1. Monorepo 子目录 packages/web + 子目录 Gradle + 纯 Dart（无 flutter）
    fs.mkdirSync(path.join(tmp, "packages", "web", "tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "services", "auth", "src", "test", "java", "com", "acme"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "dartpkg", "test"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "packages", "web", "package.json"),
      JSON.stringify({ name: "web", devDependencies: { vitest: "^3.0.0" } })
    );
    fs.writeFileSync(
      path.join(tmp, "packages", "web", "tests", "$id.test.ts"),
      'test("route", () => { expect(1).toBe(1); });\n'
    );
    fs.writeFileSync(path.join(tmp, "services", "auth", "build.gradle"), "plugins { id 'java' }\n");
    fs.writeFileSync(
      path.join(tmp, "services", "auth", "src", "test", "java", "com", "acme", "AuthTest.java"),
      "package com.acme;\nclass AuthTest {}\n"
    );
    fs.writeFileSync(path.join(tmp, "dartpkg", "pubspec.yaml"), "name: pure_dart\ndependencies:\n  test: ^1.25.0\n");
    fs.writeFileSync(path.join(tmp, "dartpkg", "test", "core_test.dart"), "void main() {}\n");

    // 带 UTF-8 BOM 的配置文件必须正确读取
    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      '\uFEFF{"scoring":{"baseScore":100,"passThreshold":85}}',
      "utf8"
    );

    execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });

    // 修改子目录文件后在子目录作为 --repo 执行，Git diff 路径不得与子目录前缀错位，且断言建议命令精准落在 vitest
    fs.writeFileSync(
      path.join(tmp, "packages", "web", "tests", "$id.test.ts"),
      'test("route changed", () => { expect(2).toBe(2); });\n'
    );
    const subSel = selectTestsForRepo(path.join(tmp, "packages", "web"), { tier: "T0" });
    assert.equal(subSel.changedFiles.includes("tests/$id.test.ts"), true);
    assert.equal(subSel.selectedUnitTests.some((u) => u.file === "tests/$id.test.ts"), true);
    assert.equal(subSel.suggestedCommands.some((c) => c.includes("vitest run")), true);

    // 根目录检查 Gradle 全限定名、纯 dart test 与 BOM 配置生效
    const rootSel = selectTestsForRepo(tmp, {
      tier: "T0",
      target: "services/auth/src/test/java/com/acme/AuthTest.java,dartpkg/test/core_test.dart"
    });
    assert.equal(rootSel.projectConfig.scoring.passThreshold, 85);
    assert.equal(
      rootSel.suggestedCommands.some((c) => c.includes("-p services/auth test --tests com.acme.AuthTest")),
      true
    );
    assert.equal(
      rootSel.suggestedCommands.some((c) => c.includes("dart test dartpkg/test/core_test.dart")),
      true
    );

    // 验证 --target 指向含 $id 路径的真实 node:test 用 --run 实际运行通过（POSIX/Windows 全跨平台防展开）
    const routeDir = path.join(tmp, "nodepkg", "tests");
    fs.mkdirSync(routeDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "nodepkg", "package.json"),
      JSON.stringify({ name: "nodepkg", type: "module", scripts: { test: "node --test" } })
    );
    fs.writeFileSync(
      path.join(routeDir, "$id.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("dollar route", () => { assert.equal(1 + 1, 2); });\n'
    );
    const runReal = spawnSync(
      process.execPath,
      [binPath, "select", "--repo", path.join(tmp, "nodepkg"), "--target", "tests/$id.test.mjs", "--run"],
      { encoding: "utf8" }
    );
    assert.equal(runReal.status, 0, runReal.stdout + runReal.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bin/test-catalog.mjs 统一路由 doctor / recon / select / audit-tests 与 --version", () => {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
  const ver = execFileSync(process.execPath, [binPath, "--version"], { encoding: "utf8" }).trim();
  assert.equal(ver, pkgVersion);

  const docOut = execFileSync(process.execPath, [binPath, "doctor", "--repo", repoRoot, "--json"], {
    encoding: "utf8"
  });
  const docJson = JSON.parse(docOut);
  assert.equal(docJson.assetsSummary.unitTests >= 8, true);
  assert.equal(Boolean(docJson.runtimes.node?.available), true);

  const reconOut = execFileSync(process.execPath, [binPath, "recon", "--repo", repoRoot], {
    encoding: "utf8"
  });
  const reconJson = JSON.parse(reconOut);
  assert.equal(reconJson.stacks.includes("Node.js"), true);

  const badCmd = spawnSync(process.execPath, [binPath, "nonexistent-subcmd"], { encoding: "utf8" });
  assert.equal(badCmd.status, 1);
});

test("v3.0 二轮盲审回归：Monorepo 根 jest + 子 vitest、Swift 混栈不吞、BOM package.json、src 内联 Rust 与 --run --json 纯 stdout", () => {
  const tmp = makeTmpDir();
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "packages", "ui"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "ios", "Tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });

    // BOM package.json：根 jest + 子包 vitest
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      `\uFEFF${JSON.stringify({ name: "mono-root", devDependencies: { jest: "^29.0.0" } })}`,
      "utf8"
    );
    fs.writeFileSync(path.join(tmp, "tests", "root.test.js"), 'test("root", () => { expect(1).toBe(1); });\n');
    fs.writeFileSync(
      path.join(tmp, "packages", "ui", "package.json"),
      `\uFEFF${JSON.stringify({ name: "ui-pkg", devDependencies: { vitest: "^3.0.0" } })}`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "packages", "ui", "btn.test.ts"),
      'test("btn", () => { expect(2).toBe(2); });\n'
    );

    // Swift 混栈测试
    fs.writeFileSync(path.join(tmp, "ios", "Package.swift"), "// swift-tools-version: 5.9\n");
    fs.writeFileSync(path.join(tmp, "ios", "Tests", "AuthTests.swift"), "@Test func login() {}\n");

    // Rust 内联 src/lib.rs #[cfg(test)] 与 tests/integration.rs
    fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
    fs.writeFileSync(
      path.join(tmp, "src", "lib.rs"),
      "pub fn add(a: i32, b: i32) -> i32 { a + b }\n#[cfg(test)]\nmod tests { #[test] fn ok() { assert_eq!(1, 1); } }\n"
    );
    fs.writeFileSync(path.join(tmp, "tests", "integration.rs"), "#[test]\nfn it_works() {}\n");

    const recon = detectRepoAssets(tmp);
    assert.equal(recon.stacks.includes("Jest"), true);
    assert.equal(recon.stacks.includes("Vitest"), true);
    assert.equal(recon.stacks.includes("Swift"), true);
    assert.equal(recon.assets.unitTests.includes("src/lib.rs"), true);
    assert.equal(recon.assets.unitTests.includes("tests/integration.rs"), true);

    const sel = selectTestsForRepo(tmp, {
      tier: "T0",
      target: "tests/root.test.js,packages/ui/btn.test.ts,ios/Tests/AuthTests.swift,src/lib.rs,tests/integration.rs"
    });
    assert.equal(sel.suggestedCommands.includes("npx jest tests/root.test.js"), true);
    assert.equal(
      sel.suggestedCommands.includes("npm --prefix packages/ui exec -- vitest run btn.test.ts"),
      true
    );
    assert.equal(
      sel.suggestedCommands.some((c) => c.includes("swift test") && c.includes("--filter AuthTests")),
      true
    );
    assert.equal(sel.suggestedCommands.includes("cargo test --lib"), true);
    assert.equal(sel.suggestedCommands.includes("cargo test --test integration"), true);

    // 独立验证 --run --json 时主 stdout 保持纯净 JSON，测试日志进入 stderr
    const jsonTmp = makeTmpDir("tc-run-json-");
    try {
      fs.mkdirSync(path.join(jsonTmp, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(jsonTmp, "package.json"),
        JSON.stringify({ name: "json-run", type: "module", scripts: { test: "node --test" } })
      );
      fs.writeFileSync(
        path.join(jsonTmp, "tests", "noisy.test.mjs"),
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("loud", () => { console.log("NOISE_ON_STDOUT"); assert.equal(2, 1 + 1); });\n'
      );
      const runJson = spawnSync(
        process.execPath,
        [binPath, "select", "--repo", jsonTmp, "--target", "tests/noisy.test.mjs", "--run", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(runJson.status, 0, runJson.stderr);
      const parsed = JSON.parse(runJson.stdout);
      assert.equal(parsed.suggestedCommands.includes("node --test tests/noisy.test.mjs"), true);
      assert.equal(runJson.stderr.includes("NOISE_ON_STDOUT"), true);
    } finally {
      fs.rmSync(jsonTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 三轮盲审回归：{{files}} 适配器 T1/T2 生效、AND 匹配、--target .、Python 绝对导入、E2E 分包与混栈 scaffold", () => {
  const tmp = makeTmpDir("tc-cli-r3-");
  try {
    fs.mkdirSync(path.join(tmp, "src", "billing"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "apps", "web", "e2e"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({ name: "mixed-root", devDependencies: { vitest: "^3.0.0" } })
    );
    fs.writeFileSync(
      path.join(tmp, "apps", "web", "package.json"),
      JSON.stringify({ name: "web-e2e", devDependencies: { "@playwright/test": "^1.48.0" } })
    );
    fs.writeFileSync(
      path.join(tmp, "apps", "web", "e2e", "flow.spec.ts"),
      'import { test } from "@playwright/test";\ntest("flow", async () => {});\n'
    );
    fs.writeFileSync(path.join(tmp, "go.mod"), "module demo\ngo 1.22\n");
    // 注意文件名为 a_pay_test.go（排序靠前于 tests/b.test.ts），验证 scaffold 不会将其错拼到 npx vitest run
    fs.writeFileSync(path.join(tmp, "a_pay_test.go"), "package demo\nfunc TestPay(t *testing.T) {}\n");
    fs.writeFileSync(path.join(tmp, "tests", "b.test.ts"), 'test("ts ok", () => { expect(1).toBe(1); });\n');
    fs.writeFileSync(path.join(tmp, "src", "billing", "tax.py"), "def calc(): return 1\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "test_tax_abs.py"),
      "from billing.tax import calc\ndef test_calc(): assert calc() == 1\n"
    );
    fs.writeFileSync(path.join(tmp, "tests", "math_test.zig"), 'test "add" {}\n');
    fs.writeFileSync(path.join(tmp, "tests", "custom_ts.spec.ts"), 'test("custom", () => { expect(1).toBe(1); });\n');

    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      JSON.stringify({
        adapters: [
          {
            name: "Zig",
            extensions: [".zig"],
            unitCommand: "zig test {{files}}"
          },
          {
            name: "CustomTs",
            extensions: [".ts"],
            testPattern: "custom_ts\\.spec\\.ts$",
            unitCommand: "custom-ts {{files}}"
          }
        ]
      })
    );

    // 1. {{files}} Zig 适配器进入 T1 命令 & CustomTs 采用 AND 匹配不吞 tests/b.test.ts
    const recon = detectRepoAssets(tmp, {
      adapters: [
        { name: "Zig", extensions: [".zig"], unitCommand: "zig test {{files}}" },
        { name: "CustomTs", extensions: [".ts"], testPattern: "custom_ts\\.spec\\.ts$", unitCommand: "custom-ts {{files}}" }
      ]
    });
    assert.equal(recon.assets.unitTests.includes("tests/math_test.zig"), true);
    assert.equal(recon.commands.l1l2Unit.includes("zig test tests/math_test.zig"), true);

    const t1Sel = selectTestsForRepo(tmp, { tier: "T1", target: "tests/b.test.ts" });
    assert.equal(t1Sel.suggestedCommands.includes("zig test tests/math_test.zig"), true);

    const tsOnly = selectTestsForRepo(tmp, { tier: "T0", target: "tests/b.test.ts" });
    assert.equal(tsOnly.suggestedCommands.some((c) => c.includes("custom-ts")), false);

    // 2. Python 绝对导入 from billing.tax import 命中 src/billing/tax.py
    const pyAbs = selectTestsForRepo(tmp, { tier: "T0", target: "src/billing/tax.py" });
    assert.equal(pyAbs.selectedUnitTests.some((u) => u.file === "tests/test_tax_abs.py"), true);

    // 3. Monorepo E2E Playwright 按子包 apps/web 分包执行
    const e2eSel = selectTestsForRepo(tmp, { tier: "T0", target: "apps/web/e2e/flow.spec.ts" });
    assert.equal(
      e2eSel.suggestedCommands.includes("npm --prefix apps/web exec -- playwright test e2e/flow.spec.ts"),
      true
    );

    // 4. --target . 展开全仓库有效文件
    const dotSel = selectTestsForRepo(tmp, { tier: "T0", target: "." });
    assert.equal(dotSel.changedFiles.length >= 5, true);

    // 5. scaffold 混栈生成的 TEST-CATALOG.md T0 命令不把 a_pay_test.go 拼给 vitest
    const docsOut = path.join(tmp, "docs");
    execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "scaffold-catalog.mjs"), "--repo", tmp, "--out", docsOut],
      { encoding: "utf8" }
    );
    const scaffoldMd = fs.readFileSync(path.join(docsOut, "TEST-CATALOG.md"), "utf8");
    assert.equal(scaffoldMd.includes("vitest run a_pay_test.go"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 四轮盲审回归：src/main.rs 用 --bins、三引号/模板伪 covers 与 T0 免疫且声明标题 T0 正常提取", () => {
  const tmp = makeTmpDir("tc-cli-r4-");
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });

    fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
    fs.writeFileSync(path.join(tmp, "src", "main.rs"), "fn main() {}\n#[cfg(test)]\nmod tests { #[test] fn ok() {} }\n");
    fs.writeFileSync(path.join(tmp, "src", "target_only.py"), "def fn(): return 1\n");
    fs.writeFileSync(path.join(tmp, "src", "fake_target.py"), "def fake(): return 2\n");
    fs.writeFileSync(path.join(tmp, "tests", "test_real.py"), "def test_nothing(): assert True\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "test_fake_tags.py"),
      [
        "def test_helper():",
        "    tpl = '''",
        "    # @covers src/target_only.py",
        "    # @T0",
        "    '''",
        "    assert len(tpl) > 0"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "decl_tag.test.mjs"),
      [
        "const tpl = `",
        "// @covers src/target_only.py",
        "// @T0",
        "`;",
        'test("核心登录 @T0 @TC-LOGIN-1", () => {});'
      ].join("\n")
    );

    const rustBinSel = selectTestsForRepo(tmp, { tier: "T0", target: "src/main.rs" });
    assert.equal(rustBinSel.suggestedCommands.includes("cargo test --bins"), true);

    // 1. target 模式下默认开启 directOnly：绝不拉入无关模块的 T0 标记测试
    const pyDirectSel = selectTestsForRepo(tmp, { tier: "T0", target: "src/target_only.py" });
    assert.equal(pyDirectSel.selectedUnitTests.some((u) => u.file === "tests/test_fake_tags.py"), false);
    assert.equal(pyDirectSel.selectedUnitTests.some((u) => u.file === "tests/decl_tag.test.mjs"), false);

    // 2. changed 增量模式下可捕获声明标题中的真实 T0 标签，但三引号/多行模板中伪 covers 仍免疫
    const pyFakeSel = selectTestsForRepo(tmp, { tier: "T0", changed: "src/target_only.py" });
    assert.equal(pyFakeSel.selectedUnitTests.some((u) => u.file === "tests/test_fake_tags.py"), false);
    assert.equal(
      pyFakeSel.selectedUnitTests.some(
        (u) => u.file === "tests/decl_tag.test.mjs" && u.reasons.some((r) => r.includes("@T0"))
      ),
      true
    );
    assert.equal(
      pyFakeSel.selectedUnitTests.some(
        (u) => u.file === "tests/decl_tag.test.mjs" && u.reasons.some((r) => r.includes("@covers"))
      ),
      false
    );

    // 3. 字符串夹具内伪 import 不误触发选测；无前导 * 的多行块注释 @covers 与 sync-catalog 同源生效
    fs.writeFileSync(path.join(tmp, "src", "secret.mjs"), "export const s = 1;\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "fake_import.test.mjs"),
      [
        'test("string import", () => {',
        "  const sample = 'import { s } from \"../src/secret.mjs\"';",
        "  expect(sample.length).toBeGreaterThan(0);",
        "});"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "plain_block_comment.test.mjs"),
      [
        "/*",
        "  @covers src/secret.mjs",
        "*/",
        'test("covers secret", () => { expect(1).toBe(1); });'
      ].join("\n")
    );
    const secSel = selectTestsForRepo(tmp, { tier: "T0", target: "src/secret.mjs" });
    assert.equal(secSel.selectedUnitTests.some((u) => u.file === "tests/fake_import.test.mjs"), false);
    assert.equal(
      secSel.selectedUnitTests.some(
        (u) => u.file === "tests/plain_block_comment.test.mjs" && u.reasons.some((r) => r.includes("covers:"))
      ),
      true
    );

    // 4. 非 JS/Python 自定义 E2E 适配器（.robot）必须进入 e2eSpecs 与 l3E2e 并生成 E2E 命令，且 CLI 无参/--help 正常退出
    fs.mkdirSync(path.join(tmp, "e2e"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "e2e", "login.robot"), "*** Test Cases ***\nLogin Works\n");
    const robotCfg = {
      adapters: [{ name: "RobotE2E", extensions: [".robot"], testPattern: "(?:^|/)e2e/.+\\.robot$", e2eCommand: "robot {{files}}" }]
    };
    const robotRecon = detectRepoAssets(tmp, robotCfg);
    assert.equal(robotRecon.assets.e2eSpecs.includes("e2e/login.robot"), true);
    assert.equal(robotRecon.commands.l3E2e.includes("robot e2e/login.robot"), true);
    fs.writeFileSync(path.join(tmp, "test-catalog.config.json"), JSON.stringify(robotCfg));
    const robotSel = selectTestsForRepo(tmp, { tier: "T0", target: "e2e/login.robot" });
    assert.equal(robotSel.suggestedCommands.includes("robot e2e/login.robot"), true);

    const noArgHelp = spawnSync(process.execPath, [binPath], { encoding: "utf8" });
    assert.equal(noArgHelp.status, 0);
    assert.equal(noArgHelp.stdout.includes("Usage: test-catalog <command>"), true);
    const helpFlag = spawnSync(process.execPath, [binPath, "--help"], { encoding: "utf8" });
    assert.equal(helpFlag.status, 0);
    assert.equal(helpFlag.stdout.includes("Commands:"), true);
    const unknownSub = spawnSync(process.execPath, [binPath, "no-such-cmd"], { encoding: "utf8" });
    assert.equal(unknownSub.status, 1);

    const robotDoc = JSON.parse(
      execFileSync(process.execPath, [binPath, "doctor", "--repo", tmp, "--json"], { encoding: "utf8" })
    );
    assert.equal(robotDoc.supportTiers.tier2.includes("RobotE2E"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 八轮盲审回归：纯 JS/Vitest/Jest/Mocha/AVA 归入 Tier 1、Docker 归入 infra 且仓外路径调用 run-tests 正常执行", () => {
  const tmp = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({
        name: "pure-js-tier1",
        devDependencies: {
          vitest: "^3.0.0",
          jest: "^29.0.0",
          mocha: "^10.0.0",
          ava: "^6.0.0"
        }
      })
    );
    fs.writeFileSync(path.join(tmp, "Dockerfile"), "FROM node:22-alpine\n");
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "tests", "unit.test.js"), 'test("ok", () => { expect(1).toBe(1); });\n');

    const jsDoc = JSON.parse(
      execFileSync(process.execPath, [binPath, "doctor", "--repo", tmp, "--json"], { encoding: "utf8" })
    );
    for (const expectedStack of ["Node.js", "Vitest", "Jest", "Mocha", "AVA"]) {
      assert.equal(jsDoc.supportTiers.tier1.includes(expectedStack), true, `tier1 缺少 ${expectedStack}`);
    }
    assert.deepEqual(jsDoc.supportTiers.tier2, []);
    assert.deepEqual(jsDoc.supportTiers.infra, ["Docker"]);

    // 对本仓库执行 doctor 同样应把 Node.js 与 TypeScript 全部划入 Tier 1，且 tier2 为空
    const selfDoc = JSON.parse(
      execFileSync(process.execPath, [binPath, "doctor", "--repo", repoRoot, "--json"], { encoding: "utf8" })
    );
    assert.equal(selfDoc.supportTiers.tier1.includes("Node.js"), true);
    assert.equal(selfDoc.supportTiers.tier1.includes("TypeScript"), true);
    assert.deepEqual(selfDoc.supportTiers.tier2, []);

    // 从仓库外目录直接通过绝对路径调用 scripts/run-tests.mjs（传轻量单测套件参数防递归）
    const extRun = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "run-tests.mjs"), "tests/markdown-table.test.mjs"],
      { cwd: os.tmpdir(), encoding: "utf8" }
    );
    assert.equal(extRun.status, 0, extRun.stdout + extRun.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 九轮盲审回归：根目录 Yarn runner、Rust mod.rs/common 模块及混栈自定义适配器 doctor 提示", () => {
  const tmp = makeTmpDir("tc-cli-r9-");
  try {
    // 1. 根目录 yarn.lock + Vitest 生成 yarn vitest run；Rust src/billing/mod.rs 生成 cargo test billing 且排除 tests/common/mod.rs
    fs.writeFileSync(path.join(tmp, "yarn.lock"), "# yarn lockfile v1\n");
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({ name: "yarn-root-app", devDependencies: { vitest: "^3.0.0" } })
    );
    fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[package]\nname = "shop"\nversion = "0.1.0"\n');
    fs.writeFileSync(path.join(tmp, "composer.json"), JSON.stringify({ require: { "phpunit/phpunit": "^11.0" } }));
    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      JSON.stringify({
        adapters: [{ name: "Zig", extensions: [".zig"], testPattern: "_test\\.zig$", unitCommand: "zig test {{files}}" }]
      })
    );

    fs.mkdirSync(path.join(tmp, "tests", "common"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src", "billing"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "tests", "sum.test.ts"), 'test("sum", () => { expect(1).toBe(1); });\n');
    fs.writeFileSync(path.join(tmp, "tests", "common", "mod.rs"), "pub fn setup() {}\n");
    fs.writeFileSync(
      path.join(tmp, "src", "billing", "mod.rs"),
      "pub fn calc() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(calc(), 1); } }\n"
    );
    fs.writeFileSync(path.join(tmp, "tests", "OrderTest.php"), "<?php class OrderTest { public function testOk() {} }\n");
    fs.writeFileSync(path.join(tmp, "tests", "math_test.zig"), 'test "ok" {}\n');

    const yarnSel = selectTestsForRepo(tmp, { tier: "T0", target: "tests/sum.test.ts" });
    assert.equal(yarnSel.suggestedCommands.some((c) => c.startsWith("yarn vitest run")), true);
    assert.equal(yarnSel.suggestedCommands.some((c) => c.startsWith("npx vitest")), false);

    const recon = detectRepoAssets(tmp);
    assert.equal(recon.assets.unitTests.includes("src/billing/mod.rs"), true);
    assert.equal(recon.assets.unitTests.includes("tests/common/mod.rs"), false);

    const modSel = selectTestsForRepo(tmp, { tier: "T0", target: "src/billing/mod.rs" });
    assert.equal(modSel.suggestedCommands.some((c) => /\bcargo test billing\b/.test(c)), true);
    assert.equal(modSel.suggestedCommands.some((c) => /\bcargo test mod\b/.test(c)), false);

    // 2. PHP 与无工具配置自定义适配器 Zig 同时存在时，tier2NativeHints 均应包含各自引导
    const docOut = JSON.parse(
      execFileSync(process.execPath, [binPath, "doctor", "--repo", tmp, "--json"], { encoding: "utf8" })
    );
    assert.equal(docOut.tier2NativeHints.some((h) => h.stack === "PHP" && h.tool.includes("Infection")), true);
    assert.equal(docOut.tier2NativeHints.some((h) => h.stack.includes("Zig") && h.tool.includes("staticCommand")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
