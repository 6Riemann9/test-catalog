import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyTestFiles,
  detectPackageManager,
  detectRepoAssets,
  enumerateRepoFiles,
  formatPkgScriptCmd
} from "../scripts/lib/repo-detect.mjs";

function makeTmpRepo(prefix = "tc-repo-detect-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("detectPackageManager 与 formatPkgScriptCmd 识别 pnpm / yarn / bun / npm (D-07)", () => {
  const tmp = makeTmpRepo();
  try {
    fs.writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    assert.equal(detectPackageManager(tmp, {}), "pnpm");
    assert.equal(formatPkgScriptCmd("pnpm", ".", "test"), "pnpm test");
    assert.equal(formatPkgScriptCmd("pnpm", "apps/web", "lint"), "pnpm --dir apps/web run lint");
    assert.equal(formatPkgScriptCmd("yarn", "apps/api", "test"), "yarn --cwd apps/api test");
    assert.equal(formatPkgScriptCmd("bun", "apps/cli", "check"), "bun --cwd apps/cli run check");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("classifyTestFiles 区分 Angular/NestJS *.spec.ts 单测与 Playwright E2E (D-07)", () => {
  const tmp = makeTmpRepo();
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "e2e"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "src", "auth.service.spec.ts"),
      'import { Test } from "@nestjs/testing";\ndescribe("AuthService", () => {});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "checkout.spec.ts"),
      'import { test, expect } from "@playwright/test";\ntest("checkout", async () => {});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "smoke.test.ts"),
      'console.log("e2e dir");\n'
    );

    const { e2eSpecs, unitTests } = classifyTestFiles(tmp, [
      "src/auth.service.spec.ts",
      "tests/checkout.spec.ts",
      "e2e/smoke.test.ts"
    ]);
    assert.deepEqual(unitTests, ["src/auth.service.spec.ts"]);
    assert.deepEqual(e2eSpecs, ["tests/checkout.spec.ts", "e2e/smoke.test.ts"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectRepoAssets 识别多语言栈与 git ls-files 全量枚举 (D-08)", () => {
  const tmp = makeTmpRepo();
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    fs.writeFileSync(path.join(tmp, ".gitignore"), "ignored_dir/\n");
    fs.mkdirSync(path.join(tmp, "ignored_dir"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "ignored_dir", "secret.test.py"), "def test_x(): pass\n");

    fs.writeFileSync(path.join(tmp, "requirements.txt"), "pytest==8.0.0\n");
    fs.writeFileSync(path.join(tmp, "go.mod"), "module example.com/app\n");
    fs.writeFileSync(path.join(tmp, "test_api.py"), "def test_ok(): assert True\n");
    fs.writeFileSync(path.join(tmp, "中文_handler_test.go"), "package main\n");

    const enumRes = enumerateRepoFiles(tmp);
    assert.equal(enumRes.mode, "git");
    assert.equal(enumRes.files.includes("ignored_dir/secret.test.py"), false);
    assert.equal(enumRes.files.includes("中文_handler_test.go"), true);

    const recon = detectRepoAssets(tmp, "multi-stack-demo");
    assert.equal(recon.projectName, "multi-stack-demo");
    assert.equal(recon.stacks.includes("Python"), true);
    assert.equal(recon.stacks.includes("Go"), true);
    assert.equal(recon.hasGuiStack, false);
    assert.equal(recon.assets.unitTests.includes("test_api.py"), true);
    assert.equal(recon.assets.unitTests.includes("中文_handler_test.go"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
