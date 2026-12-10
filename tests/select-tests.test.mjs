// @covers scripts/select-tests.mjs, scripts/lib/repo-detect.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const selectBin = path.join(skillRoot, "scripts", "select-tests.mjs");

function setupMultiStackGitRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-select-"));
  execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmp, stdio: "ignore" });

  fs.mkdirSync(path.join(tmp, "src", "api"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "src", "api-v2"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "tests", "app (auth)"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "pkg", "pay"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "e2e"), { recursive: true });

  fs.writeFileSync(
    path.join(tmp, "package.json"),
    JSON.stringify({
      name: "select-demo",
      scripts: { lint: "eslint .", test: "vitest run" },
      devDependencies: { vitest: "^3.0.0", "@playwright/test": "^1.50.0" }
    })
  );
  fs.writeFileSync(path.join(tmp, "go.mod"), "module example.com/demo\n");
  fs.writeFileSync(path.join(tmp, "src", "auth.ts"), "export const login = () => true;\n");
  fs.writeFileSync(path.join(tmp, "src", "api", "index.ts"), "export const v1 = 1;\n");
  fs.writeFileSync(path.join(tmp, "src", "api-v2", "users.ts"), "export const v2 = 2;\n");

  fs.writeFileSync(
    path.join(tmp, "tests", "app (auth)", "login page.test.ts"),
    'import { login } from "../../src/auth";\n// @TC-AUTH-01\ntest("login", () => {});\n'
  );
  fs.writeFileSync(
    path.join(tmp, "tests", "api-cover.test.ts"),
    '// @covers src/api\ntest("api", () => {});\n'
  );
  fs.writeFileSync(
    path.join(tmp, "tests", "index.test.ts"),
    'test("generic index stem", () => {});\n'
  );
  fs.writeFileSync(path.join(tmp, "pkg", "pay", "pay_test.go"), "package pay\n");

  // 制造 3 个快速 E2E 以真正触发 --max-t0-e2e 1 截断验证
  for (const idx of [1, 2, 3]) {
    fs.writeFileSync(
      path.join(tmp, "e2e", `t0_${idx}.spec.ts`),
      `// @T0 @R0\nimport { test } from "@playwright/test";\n`
    );
  }

  execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });
  return tmp;
}

test("select-tests.mjs 修复重命名截断、@covers 边界、泛化 stem、多语言混跑、括号引号与 max-t0-e2e 真截断", () => {
  const tmp = setupMultiStackGitRepo();
  try {
    // 1. 测试 git mv 重命名（未提交状态 R）+ 改动 src/api-v2/users.ts + pkg/pay/pay_test.go
    execFileSync("git", ["mv", "src/auth.ts", "src/session.ts"], { cwd: tmp, stdio: "ignore" });
    fs.writeFileSync(path.join(tmp, "src", "api-v2", "users.ts"), "export const v2 = 3;\n");
    fs.writeFileSync(path.join(tmp, "pkg", "pay", "pay_test.go"), "package pay // edited\n");
    fs.writeFileSync(
      path.join(tmp, "src", "api", "index.ts"),
      "export const v1 = 2;\n"
    );

    const out = execFileSync(
      "node",
      [selectBin, "--repo", tmp, "--tier", "T0", "--max-t0-e2e", "1", "--json"],
      { encoding: "utf8" }
    );
    const data = JSON.parse(out);

    // 验证重命名两条路径完整无截断
    assert.equal(data.changedFiles.includes("src/session.ts"), true);
    assert.equal(data.changedFiles.includes("src/auth.ts"), true);

    // 验证 --max-t0-e2e 1 真截断
    assert.equal(data.selectedE2eSpecs.length, 1);

    // 验证含括号/空格路径被加双引号，且 Go 测试不被 JS 测试吞没
    const cmdsJoined = data.suggestedCommands.join("\n");
    assert.equal(cmdsJoined.includes('"tests/app (auth)/login page.test.ts"'), true);
    assert.equal(cmdsJoined.includes("go test ./pkg/pay"), true);

    // 验证泛化 index stem 不误命中 tests/index.test.ts
    assert.equal(
      data.selectedUnitTests.some((u) => u.file === "tests/index.test.ts"),
      false
    );

    // 2. 验证 @covers src/api 边界：改 src/api-v2/users.ts 绝不可误命中 @covers src/api
    const covCheck = JSON.parse(
      execFileSync(
        "node",
        [selectBin, "--repo", tmp, "--tier", "T0", "--changed", "src/api-v2/users.ts", "--json"],
        { encoding: "utf8" }
      )
    );
    assert.equal(
      covCheck.selectedUnitTests.some((u) => u.file === "tests/api-cover.test.ts"),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("select-tests.mjs 正确优先调度 Cypress 命令并支持 --run 真执行透传退出码", () => {
  const cyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-cy-"));
  const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-run-"));
  try {
    // 1. 纯 Cypress 仓库
    fs.mkdirSync(path.join(cyTmp, "cypress", "e2e"), { recursive: true });
    fs.writeFileSync(
      path.join(cyTmp, "package.json"),
      JSON.stringify({
        name: "cy-demo",
        devDependencies: { cypress: "^13.0.0" }
      })
    );
    fs.writeFileSync(
      path.join(cyTmp, "cypress", "e2e", "login.cy.ts"),
      '// @T0\ndescribe("cy", () => {});\n'
    );

    const jsonOut = JSON.parse(
      execFileSync(
        "node",
        [selectBin, "--repo", cyTmp, "--tier", "T0", "--changed", "cypress/e2e/login.cy.ts", "--json"],
        { encoding: "utf8" }
      )
    );
    assert.equal(
      jsonOut.suggestedCommands.some((c) => c.includes("cypress run --spec cypress/e2e/login.cy.ts")),
      true
    );
    assert.equal(
      jsonOut.suggestedCommands.some((c) => c.includes("playwright")),
      false
    );

    // 2. 独立 Node Test 仓验证 --run 真执行并透传失败与成功退出码（不触发未装 Cypress 的 npx 下载）
    fs.mkdirSync(path.join(runTmp, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(runTmp, "package.json"),
      JSON.stringify({ name: "run-demo", scripts: { test: "node --test" } })
    );
    fs.writeFileSync(
      path.join(runTmp, "tests", "fail.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("boom", () => { assert.fail("boom"); });\n'
    );
    fs.writeFileSync(
      path.join(runTmp, "tests", "ok.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.ok(true); });\n'
    );

    const failRes = spawnSync(
      "node",
      [selectBin, "--repo", runTmp, "--tier", "T0", "--changed", "tests/fail.test.mjs", "--run"],
      { encoding: "utf8" }
    );
    assert.notEqual(failRes.status, 0);

    const passRes = spawnSync(
      "node",
      [selectBin, "--repo", runTmp, "--tier", "T0", "--changed", "tests/ok.test.mjs", "--run"],
      { encoding: "utf8" }
    );
    assert.equal(passRes.status, 0);
  } finally {
    fs.rmSync(cyTmp, { recursive: true, force: true });
    fs.rmSync(runTmp, { recursive: true, force: true });
  }
});

test("select-tests.mjs 正确生成 Python E2E (pytest) 与子目录 Go (go -C) T0 命令", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-py-go-"));
  try {
    fs.mkdirSync(path.join(tmp, "e2e"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "services", "billing", "calc"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "e2e", "test_checkout.py"), "def test_e2e(): assert True\n");
    fs.writeFileSync(
      path.join(tmp, "services", "billing", "go.mod"),
      "module example.com/billing\n"
    );
    fs.writeFileSync(
      path.join(tmp, "services", "billing", "calc", "tax.go"),
      "package calc\n"
    );
    fs.writeFileSync(
      path.join(tmp, "services", "billing", "calc", "tax_test.go"),
      "package calc\n"
    );

    const out = JSON.parse(
      execFileSync(
        "node",
        [
          selectBin,
          "--repo",
          tmp,
          "--tier",
          "T0",
          "--changed",
          "e2e/test_checkout.py,services/billing/calc/tax.go",
          "--json"
        ],
        { encoding: "utf8" }
      )
    );
    assert.equal(out.suggestedCommands.includes("pytest e2e/test_checkout.py"), true);
    assert.equal(
      out.suggestedCommands.some((c) => c.includes("playwright")),
      false
    );
    assert.equal(
      out.suggestedCommands.includes("go -C services/billing test ./calc"),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("对本仓库自身狗食校验：不再误把字符串夹具中的注解拉进定向测试", () => {
  const res = JSON.parse(
    execFileSync(
      "node",
      [selectBin, "--repo", skillRoot, "--tier", "T0", "--changed", "scripts/lib/scoring.mjs", "--json"],
      { encoding: "utf8" }
    )
  );
  assert.equal(
    res.selectedUnitTests.some((u) => u.file === "tests/select-tests.test.mjs"),
    false
  );
  assert.equal(
    res.selectedUnitTests.some((u) => u.file === "tests/sync-catalog.test.mjs"),
    false
  );

  // 五轮回归：select CLI --target <单源码> 必须仅命中直接关联测试，绝不拉入无关 T0 测试
  const targetRes = JSON.parse(
    execFileSync(
      "node",
      [selectBin, "--repo", skillRoot, "--tier", "T0", "--target", "scripts/lib/scoring.mjs", "--json"],
      { encoding: "utf8" }
    )
  );
  assert.deepEqual(
    targetRes.selectedUnitTests.map((u) => u.file),
    ["tests/validate-catalog.test.mjs"]
  );
});

test("v3.1 选测解析加固：tsconfig paths 含 /* 不误清注释、副作用/re-export、Python 单段、Rust crate/mod、Go go.mod 与 --fail-on-empty", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sel-v31-"));
  try {
    // 1. JS/TS + JSONC tsconfig paths（含 `"@/*"` 内 `/*` 字符）+ 副作用导入 + re-export
    const tsRepo = path.join(tmp, "ts-app");
    fs.mkdirSync(path.join(tsRepo, "src", "auth"), { recursive: true });
    fs.mkdirSync(path.join(tsRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tsRepo, "package.json"), JSON.stringify({ name: "ts-alias", devDependencies: { vitest: "^3.0.0" } }));
    fs.writeFileSync(
      path.join(tsRepo, "tsconfig.json"),
      [
        "{",
        "  // line comment",
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "paths": {',
        '      "@/*": ["./src/*"],',
        "    },",
        "  },",
        "}"
      ].join("\n")
    );
    fs.writeFileSync(path.join(tsRepo, "src", "auth", "token.ts"), "export const issue = () => 1;\n");
    fs.writeFileSync(path.join(tsRepo, "tests", "setup.ts"), "export const ready = true;\n");
    fs.writeFileSync(path.join(tsRepo, "src", "bar.ts"), "export const bar = 2;\n");
    fs.writeFileSync(path.join(tsRepo, "src", "orphan.ts"), "export const orphan = 3;\n");
    fs.writeFileSync(
      path.join(tsRepo, "tests", "suite.test.ts"),
      [
        'import "./setup";',
        'import { issue } from "@/auth/token";',
        'export { bar } from "../src/bar";',
        'test("alias", () => { expect(issue() + bar).toBe(3); });'
      ].join("\n")
    );
    const tsHit1 = JSON.parse(
      execFileSync("node", [selectBin, "--repo", tsRepo, "--tier", "T0", "--target", "src/auth/token.ts", "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(tsHit1.selectedUnitTests.some((u) => u.file === "tests/suite.test.ts"), true);
    const tsHit2 = JSON.parse(
      execFileSync("node", [selectBin, "--repo", tsRepo, "--tier", "T0", "--target", "src/bar.ts", "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(tsHit2.selectedUnitTests.some((u) => u.file === "tests/suite.test.ts"), true);

    // 2. --fail-on-empty 仅当选测与命令均为空时退出码 3
    const emptyRepo = path.join(tmp, "empty-app");
    fs.mkdirSync(path.join(emptyRepo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(emptyRepo, "docs", "note.md"), "# note\n");
    const emptyCli = spawnSync(
      "node",
      [selectBin, "--repo", emptyRepo, "--tier", "T0", "--target", "docs/note.md", "--fail-on-empty"],
      { encoding: "utf8" }
    );
    assert.equal(emptyCli.status, 3);

    // 3. Python 单段导入
    const pyRepo = path.join(tmp, "py-app");
    fs.mkdirSync(path.join(pyRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(pyRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(pyRepo, "pyproject.toml"), "[project]\nname = 'py-app'\n");
    fs.writeFileSync(path.join(pyRepo, "src", "helper.py"), "def fn(): return 1\n");
    fs.writeFileSync(path.join(pyRepo, "tests", "test_entry.py"), "from helper import fn\ndef test_a(): assert fn() == 1\n");
    const pyHit = JSON.parse(
      execFileSync("node", [selectBin, "--repo", pyRepo, "--tier", "T0", "--target", "src/helper.py", "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(pyHit.selectedUnitTests.some((u) => u.file === "tests/test_entry.py"), true);

    // 4. Rust use crate::... 与 mod ...;
    const rsRepo = path.join(tmp, "rs-app");
    fs.mkdirSync(path.join(rsRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(rsRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(rsRepo, "Cargo.toml"), '[package]\nname = "rs_app"\nversion = "0.1.0"\n');
    fs.writeFileSync(path.join(rsRepo, "src", "pricing.rs"), "pub fn p() -> i32 { 1 }\n");
    fs.writeFileSync(path.join(rsRepo, "tests", "integration_test.rs"), "use crate::pricing::p;\n#[test]\nfn it() { assert_eq!(p(), 1); }\n");
    const rsHit = JSON.parse(
      execFileSync("node", [selectBin, "--repo", rsRepo, "--tier", "T0", "--target", "src/pricing.rs", "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(rsHit.selectedUnitTests.some((u) => u.file === "tests/integration_test.rs"), true);

    // 5. Go go.mod 模块路径包匹配
    const goRepo = path.join(tmp, "go-app");
    fs.mkdirSync(path.join(goRepo, "internal", "pay"), { recursive: true });
    fs.mkdirSync(path.join(goRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(goRepo, "go.mod"), "module example.com/shop\n\ngo 1.22\n");
    fs.writeFileSync(path.join(goRepo, "internal", "pay", "charge.go"), "package pay\nfunc Charge() int { return 1 }\n");
    fs.writeFileSync(
      path.join(goRepo, "tests", "checkout_test.go"),
      'package tests\nimport (\n  "example.com/shop/internal/pay"\n)\nfunc TestPay() { _ = pay.Charge() }\n'
    );
    const goHit = JSON.parse(
      execFileSync("node", [selectBin, "--repo", goRepo, "--tier", "T0", "--target", "internal/pay/charge.go", "--json"], {
        encoding: "utf8"
      })
    );
    assert.equal(goHit.selectedUnitTests.some((u) => u.file === "tests/checkout_test.go"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
