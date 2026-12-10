// @covers scripts/lib/repo-detect.mjs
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

test("detectPackageManager 与 formatPkgScriptCmd 识别 pnpm / yarn / bun / npm", () => {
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

test("classifyTestFiles 踢出 e2e 辅助文件，支持自定义 fixture 与 *.cy.ts 并区分单测 *.spec.ts", () => {
  const tmp = makeTmpRepo();
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "e2e", "page-objects"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "playwright.config.ts"),
      'export default { testDir: "./e2e" };\n'
    );
    fs.writeFileSync(
      path.join(tmp, "src", "auth.service.spec.ts"),
      'import { Test } from "@nestjs/testing";\ndescribe("AuthService", () => {});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "fixtures.ts"),
      'import { test as base } from "@playwright/test"; export const test = base;\n'
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "helpers.ts"),
      "export const waitIdle = () => {};\n"
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "page-objects", "login.ts"),
      "export class LoginPage {}\n"
    );
    fs.writeFileSync(
      path.join(tmp, "e2e", "login.spec.ts"),
      'import { test } from "./fixtures";\ntest("login", async () => {});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "cart.cy.ts"),
      'describe("cart", () => { it("adds", () => {}); });\n'
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "utils.test.ts"),
      'test("utils", () => {});\n'
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "helpers.spec.ts"),
      'describe("helpers", () => {});\n'
    );

    const { e2eSpecs, unitTests } = classifyTestFiles(tmp, [
      "playwright.config.ts",
      "src/auth.service.spec.ts",
      "e2e/fixtures.ts",
      "e2e/helpers.ts",
      "e2e/page-objects/login.ts",
      "e2e/login.spec.ts",
      "tests/cart.cy.ts",
      "tests/utils.test.ts",
      "tests/helpers.spec.ts"
    ]);

    assert.deepEqual(unitTests, [
      "src/auth.service.spec.ts",
      "tests/utils.test.ts",
      "tests/helpers.spec.ts"
    ]);
    assert.deepEqual(e2eSpecs, ["e2e/login.spec.ts", "tests/cart.cy.ts"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectRepoAssets 排除阻塞/改码脚本，识别 tsconfig/Svelte/子目录 Go 与 git ls-files", () => {
  const tmp = makeTmpRepo();
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    fs.writeFileSync(path.join(tmp, ".gitignore"), "ignored_dir/\n");
    fs.mkdirSync(path.join(tmp, "ignored_dir"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "ignored_dir", "secret.test.py"), "def test_x(): pass\n");

    fs.mkdirSync(path.join(tmp, "services", "billing"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "tsconfig.json"), "{}\n");
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({
        name: "multi-stack-demo",
        scripts: {
          lint: "eslint .",
          format: "prettier --write .",
          "format:check": "prettier --check .",
          "test:watch": "vitest --watch",
          "test:e2e:ui": "playwright test --ui",
          "revalidate-cache": "node scripts/reval.js",
          test: "vitest run"
        },
        devDependencies: {
          svelte: "^5.0.0",
          vitest: "^3.0.0"
        }
      })
    );
    fs.writeFileSync(path.join(tmp, "services", "billing", "go.mod"), "module example.com/billing\n");
    fs.writeFileSync(path.join(tmp, "services", "billing", "pay_test.go"), "package billing\n");
    fs.writeFileSync(path.join(tmp, "中文_handler_test.py"), "def test_ok(): assert True\n");

    const enumRes = enumerateRepoFiles(tmp);
    assert.equal(enumRes.mode, "git");
    assert.equal(enumRes.files.includes("ignored_dir/secret.test.py"), false);

    const recon = detectRepoAssets(tmp);
    assert.equal(recon.stacks.includes("TypeScript"), true);
    assert.equal(recon.stacks.includes("Frontend Web UI"), true);
    assert.equal(recon.stacks.includes("Go"), true);
    assert.equal(recon.hasGuiStack, true);

    assert.equal(recon.commands.l0Static.includes("npm run format"), false);
    assert.equal(recon.commands.l0Static.includes("npm run format:check"), true);
    assert.equal(recon.commands.l0Static.includes("go -C services/billing vet ./..."), true);
    assert.equal(recon.commands.l1l2Unit.includes("go -C services/billing test ./..."), true);
    assert.equal(recon.commands.l1l2Unit.includes("npm run test:watch"), false);
    assert.equal(recon.commands.l1l2Unit.includes("npm run revalidate-cache"), false);
    assert.equal(recon.commands.l3E2e.includes("npm run test:e2e:ui"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("enumerateRepoFiles 精确排除已删除未暂存的 Git tracked 文件，且大 Rust 文件尾部 #[cfg(test)] 不漏检", () => {
  const tmp = makeTmpRepo("tc-repo-del-");
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmp, stdio: "ignore" });

    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "keep.ts"), "export const ok = 1;\n");
    fs.writeFileSync(path.join(tmp, "src", "deleted.test.ts"), 'test("gone", () => {});\n');
    const filler = "// filler line for rust file size > 256kb\n".repeat(7500);
    fs.writeFileSync(
      path.join(tmp, "src", "big_mod.rs"),
      `${filler}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn tail_works() { assert_eq!(1, 1); }\n}\n`
    );

    execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });

    // 仅从工作区删除，不执行 git rm
    fs.rmSync(path.join(tmp, "src", "deleted.test.ts"));

    const res = enumerateRepoFiles(tmp);
    assert.equal(res.mode, "git");
    assert.equal(res.files.includes("src/keep.ts"), true);
    assert.equal(res.files.includes("src/deleted.test.ts"), false);

    const recon = detectRepoAssets(tmp);
    assert.equal(recon.assets.unitTests.includes("src/deleted.test.ts"), false);
    assert.equal(recon.assets.unitTests.includes("src/big_mod.rs"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
