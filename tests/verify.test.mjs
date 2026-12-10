// @covers scripts/verify.mjs, bin/test-catalog.mjs, test-catalog.config.schema.json
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli as runBinCli } from "../bin/test-catalog.mjs";
import { runCli as runVerifyCli } from "../scripts/verify.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const binPath = path.join(repoRoot, "bin", "test-catalog.mjs");

function makeTmpDir(prefix = "tc-verify-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("verify 复合门禁串联选测执行、假绿静态审计与 --mutate 增量微变异，支持 --bail 与 --fail-on-empty", async () => {
  const tmp = makeTmpDir();
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "verify-demo", type: "module" }));
    fs.writeFileSync(
      path.join(tmp, "src", "calc.mjs"),
      [
        "export function fee(amount, vip) {",
        "  if (amount >= 100 && !vip) return 10;",
        "  return 0;",
        "}",
        ""
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "calc.test.mjs"),
      [
        "// @covers src/calc.mjs",
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { fee } from "../src/calc.mjs";',
        'test("fee boundary and vip flag", () => {',
        "  assert.equal(fee(100, false), 10);",
        "  assert.equal(fee(99, false), 0);",
        "  assert.equal(fee(100, true), 0);",
        "});"
      ].join("\n")
    );

    // 1. 全链通过（选测执行 + audit-tests + 自动推导 --cmd 跑微变异均 PASS）
    const okCli = spawnSync(
      process.execPath,
      [binPath, "verify", "--repo", tmp, "--target", "src/calc.mjs", "--strict", "--mutate", "--min-score", "90", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(okCli.status, 0, okCli.stdout + okCli.stderr);
    const okJson = JSON.parse(okCli.stdout);
    assert.equal(okJson.status, "PASS");
    assert.equal(okJson.select.testsExitCode, 0);
    assert.equal(okJson.auditTests.status, "PASS");
    assert.equal(okJson.mutation.enabled, true);
    assert.equal(okJson.mutation.skipped, false);
    assert.equal(okJson.mutation.results[0].status, "PASS");
    assert.equal(okJson.mutation.results[0].cmdAutoResolved, true);

    // 2. 无真断言的假绿测试：即使单测退出 0，auditTests --strict 仍检出 FG01 并阻断
    fs.writeFileSync(
      path.join(tmp, "tests", "calc.test.mjs"),
      [
        "// @covers src/calc.mjs",
        'import test from "node:test";',
        'import { fee } from "../src/calc.mjs";',
        'test("empty fake green", () => { void fee(100, false); });'
      ].join("\n")
    );
    const fgCli = spawnSync(
      process.execPath,
      [binPath, "verify", "--repo", tmp, "--target", "src/calc.mjs", "--strict", "--mutate", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(fgCli.status, 1);
    const fgJson = JSON.parse(fgCli.stdout);
    assert.equal(fgJson.status, "FAIL");
    assert.equal(fgJson.auditTests.status, "FAIL");
    assert.equal(fgJson.auditTests.findings.some((f) => f.rule === "FG01"), true);

    // 3. 基线测试失败时自动跳过微变异，透传非零测试退出码
    fs.writeFileSync(
      path.join(tmp, "tests", "calc.test.mjs"),
      [
        "// @covers src/calc.mjs",
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("broken baseline", () => { assert.equal(1, 2); });'
      ].join("\n")
    );
    const baseFailCli = spawnSync(
      process.execPath,
      [binPath, "verify", "--repo", tmp, "--target", "src/calc.mjs", "--strict", "--mutate", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(baseFailCli.status, 1);
    const baseFailJson = JSON.parse(baseFailCli.stdout);
    assert.equal(baseFailJson.mutation.skipped, true);
    assert.equal(baseFailJson.mutation.reason, "baseline_tests_failed");

    // 4. --fail-on-empty 在无命中关联测试与命令时返回退出码 3
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "docs", "readme.md"), "# empty\n");
    const emptyCode = await runVerifyCli([
      "--repo",
      tmp,
      "--target",
      "docs/readme.md",
      "--fail-on-empty",
      "--json"
    ]);
    assert.equal(emptyCode, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("bin/test-catalog.mjs 支持进程内 runCli 路由与 test-catalog.config.schema.json 完整性", async () => {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const codeVer = await runBinCli(["--version"]);
    assert.equal(codeVer, 0);
    const codeHelp = await runBinCli(["verify", "--help"]);
    assert.equal(codeHelp, 0);
    const codeBad = await runBinCli(["doctor", "--repo"]);
    assert.equal(codeBad, 1);
  } finally {
    console.log = origLog;
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(logs[0].trim(), pkg.version);
  assert.equal(logs[1].includes("verify.mjs"), true);

  const schema = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "test-catalog.config.schema.json"), "utf8")
  );
  for (const key of ["scoring", "adapters", "auditTests", "mutation", "ui"]) {
    assert.equal(Boolean(schema.properties?.[key]), true, `Schema 缺少顶级配置字段: ${key}`);
  }
});
