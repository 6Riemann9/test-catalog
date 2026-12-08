import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const selectBin = path.join(skillRoot, "scripts", "select-tests.mjs");

function setupGitDemoRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-select-"));
  execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmp, stdio: "ignore" });

  fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "e2e"), { recursive: true });

  fs.writeFileSync(
    path.join(tmp, "package.json"),
    JSON.stringify({
      name: "select-demo",
      scripts: { lint: "eslint .", test: "vitest run", "test:e2e": "playwright test" },
      devDependencies: { vitest: "^3.0.0", "@playwright/test": "^1.50.0" }
    })
  );
  fs.writeFileSync(path.join(tmp, "src", "auth.ts"), "export const login = () => true;\n");
  fs.writeFileSync(path.join(tmp, "src", "billing.ts"), "export const pay = () => 1;\n");
  fs.writeFileSync(
    path.join(tmp, "tests", "auth.test.ts"),
    'import { login } from "../src/auth";\ntest("login", () => {});\n'
  );
  fs.writeFileSync(
    path.join(tmp, "tests", "billing.test.ts"),
    'import { pay } from "../src/billing";\ntest("pay", () => {});\n'
  );
  fs.writeFileSync(
    path.join(tmp, "e2e", "smoke.spec.ts"),
    '// @T0 @R0\nimport { test } from "@playwright/test";\n'
  );
  fs.writeFileSync(
    path.join(tmp, "e2e", "checkout.spec.ts"),
    '// @covers src/billing\nimport { test } from "@playwright/test";\n'
  );
  fs.writeFileSync(
    path.join(tmp, "e2e", "admin.spec.ts"),
    '// @T2 @R2\nimport { test } from "@playwright/test";\n'
  );

  execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });
  return tmp;
}

test("select-tests.mjs T0 精准命中变更单测与定向 E2E，并遵守 max-t0-e2e 上限", () => {
  const tmp = setupGitDemoRepo();
  try {
    // 改动 src/auth.ts（工作区未提交改动）
    fs.writeFileSync(path.join(tmp, "src", "auth.ts"), "export const login = () => false;\n");

    const out = execFileSync(
      "node",
      [selectBin, "--repo", tmp, "--tier", "T0", "--max-t0-e2e", "2", "--json"],
      { encoding: "utf8" }
    );
    const data = JSON.parse(out);

    assert.equal(data.changedFiles.includes("src/auth.ts"), true);
    assert.deepEqual(
      data.selectedUnitTests.map((x) => x.file),
      ["tests/auth.test.ts"]
    );
    assert.deepEqual(
      data.selectedE2eSpecs.map((x) => x.file),
      ["e2e/smoke.spec.ts"]
    );
    assert.equal(
      data.suggestedCommands.some((c) => c.includes("vitest run tests/auth.test.ts")),
      true
    );
    assert.equal(
      data.suggestedCommands.some((c) => c.includes("playwright test e2e/smoke.spec.ts")),
      true
    );
    assert.equal(
      data.suggestedCommands.some((c) => c.includes("e2e/admin.spec.ts")),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("select-tests.mjs --changed 与 T1 模式覆盖 @covers 映射并排除低优 @T2 E2E", () => {
  const tmp = setupGitDemoRepo();
  try {
    const out = execFileSync(
      "node",
      [selectBin, "--repo", tmp, "--tier", "T1", "--changed", "src/billing.ts", "--json"],
      { encoding: "utf8" }
    );
    const data = JSON.parse(out);

    const e2eNames = data.selectedE2eSpecs.map((x) => x.file);
    assert.equal(e2eNames.includes("e2e/checkout.spec.ts"), true);
    assert.equal(e2eNames.includes("e2e/smoke.spec.ts"), true);
    assert.equal(e2eNames.includes("e2e/admin.spec.ts"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
