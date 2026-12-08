// @covers scripts/scaffold-catalog.mjs, scripts/lib/repo-detect.mjs, templates
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const scaffoldBin = path.join(skillRoot, "scripts", "scaffold-catalog.mjs");

test("scaffold-catalog.mjs 支持 --json、minimal/full 模式，生成业务仓可独立运行的 T0 且版本号无双空格", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-scaffold-"));
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "tests", "app.test.ts"), "test('a', () => {});\n");
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({
        name: "demo-web-app",
        version: "1.2.3",
        scripts: {
          lint: "eslint .",
          test: "vitest run",
          "test:e2e": "playwright test"
        },
        devDependencies: {
          "@playwright/test": "^1.50.0",
          vitest: "^3.0.0"
        }
      })
    );
    fs.writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    // 1. --json 只读不写盘
    const jsonOut = execFileSync("node", [scaffoldBin, "--repo", tmp, "--json"], {
      encoding: "utf8"
    });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.packageManager, "pnpm");
    assert.equal(parsed.pkgVersion, "v1.2.3");
    assert.equal(fs.existsSync(path.join(tmp, "docs")), false);

    // 2. minimal 模式：生成可执行原生命令，不把不可执行的 <skill-dir> 字面量或全量 E2E 写进 T0
    const minOutDir = path.join(tmp, "docs", "testing");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", minOutDir], { encoding: "utf8" });
    assert.equal(fs.existsSync(path.join(minOutDir, "TEST-CATALOG.md")), true);
    assert.equal(fs.existsSync(path.join(minOutDir, "MANUAL-QA-SIGNOFF.md")), true);
    assert.equal(fs.existsSync(path.join(minOutDir, "BUG-AUDIT-LEDGER.md")), false);

    const catalogMd = fs.readFileSync(path.join(minOutDir, "TEST-CATALOG.md"), "utf8");
    const t0Line = catalogMd.split(/\r?\n/).find((l) => l.includes("**`T0`")) || "";
    assert.equal(t0Line.includes("pnpm exec vitest run tests/app.test.ts"), true);
    assert.equal(t0Line.includes("<skill-dir>"), false);
    assert.equal(t0Line.includes("test:e2e"), false);

    const signoffMd = fs.readFileSync(path.join(minOutDir, "MANUAL-QA-SIGNOFF.md"), "utf8");
    const heading = signoffMd.split(/\r?\n/)[0];
    assert.equal(heading.includes("`v1.2.3`"), true);
    assert.equal(/\s{2,}/.test(heading), false);
    assert.equal(signoffMd.includes("references/manual-and-exploratory-playbook.md"), false);

    // 3. 覆盖保护与 full 模式
    fs.writeFileSync(path.join(minOutDir, "TEST-CATALOG.md"), "# KEEP_ME\n");
    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", minOutDir, "--mode", "full"], {
      encoding: "utf8"
    });
    assert.equal(fs.readFileSync(path.join(minOutDir, "TEST-CATALOG.md"), "utf8"), "# KEEP_ME\n");
    assert.equal(fs.existsSync(path.join(minOutDir, "BUG-AUDIT-LEDGER.md")), true);

    execFileSync("node", [scaffoldBin, "--repo", tmp, "--out", minOutDir, "--force"], {
      encoding: "utf8"
    });
    assert.notEqual(fs.readFileSync(path.join(minOutDir, "TEST-CATALOG.md"), "utf8"), "# KEEP_ME\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 六轮盲审回归：--name 含 $& / $$ 特殊替换序列时按字面量原样写入模板", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-scaf-r6-"));
  try {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "tests", "app.test.mjs"), 'test("a", () => {});\n');
    const outDir = path.join(tmp, "docs", "testing");
    const specialName = "app-$&-$$-demo";
    execFileSync(
      "node",
      [scaffoldBin, "--repo", tmp, "--out", outDir, "--mode", "full", "--name", specialName],
      { encoding: "utf8" }
    );
    const catalogMd = fs.readFileSync(path.join(outDir, "TEST-CATALOG.md"), "utf8");
    const signoffMd = fs.readFileSync(path.join(outDir, "MANUAL-QA-SIGNOFF.md"), "utf8");
    const ledgerMd = fs.readFileSync(path.join(outDir, "BUG-AUDIT-LEDGER.md"), "utf8");
    assert.equal(catalogMd.includes(`\`${specialName}\``), true);
    assert.equal(signoffMd.includes(`\`${specialName}\``), true);
    assert.equal(ledgerMd.includes(`\`${specialName}\``), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
