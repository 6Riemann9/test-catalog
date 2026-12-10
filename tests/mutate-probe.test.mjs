// @covers scripts/lib/mutation-engine.mjs scripts/mutate-probe.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverMutants, runMutationProbe, runMutationProbeAsync } from "../scripts/lib/mutation-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "tc-mutate-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("discoverMutants 跳过注释/字符串/import/类型行，并在超限时均匀抽样", () => {
  const src = [
    'import type { Foo } from "./types";',
    "const fake = 'a === b && c >= 10';",
    "// comment: x !== y",
    "export interface Rule { ok: boolean }",
    "export function f1(a, b) { return a === b; }",
    "export function f2(a, b) { return a >= b; }",
    "export function f3(a, b) { return a && b; }",
    "export function f4(a) { return a === 1; }",
    "export function f5(a) { return a === 2; }",
    "export function f6(a) { return a === 3; }"
  ].join("\n");

  const mutants = discoverMutants(src, "src/logic.ts", { maxMutants: 4 });
  assert.equal(mutants.length, 4);
  for (const m of mutants) {
    assert.equal(m.line >= 5, true);
  }
});

test("runMutationProbe 验证干跑、基线失败阻断、弱测试淘汰、强测试放行与字节还原", () => {
  const tmp = makeTmpDir();
  try {
    const srcPath = path.join(tmp, "discount.mjs");
    const weakTestPath = path.join(tmp, "weak.test.mjs");
    const strongTestPath = path.join(tmp, "strong.test.mjs");
    const brokenTestPath = path.join(tmp, "broken.test.mjs");

    const originalSrc = [
      "export function calcDiscount(amount, isVip) {",
      "  if (amount >= 100 && isVip === true) {",
      "    return 20;",
      "  }",
      "  return 0;",
      "}",
      ""
    ].join("\r\n");
    fs.writeFileSync(srcPath, originalSrc, "utf8");
    const originalBuf = fs.readFileSync(srcPath);

    fs.writeFileSync(
      weakTestPath,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { calcDiscount } from "./discount.mjs";',
        'test("weak check", () => {',
        "  assert.equal(calcDiscount(200, true), 20);",
        "});"
      ].join("\n")
    );

    fs.writeFileSync(
      strongTestPath,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { calcDiscount } from "./discount.mjs";',
        'test("strong boundary checks", () => {',
        "  assert.equal(calcDiscount(100, true), 20);",
        "  assert.equal(calcDiscount(99, true), 0);",
        "  assert.equal(calcDiscount(100, false), 0);",
        "});"
      ].join("\n")
    );

    fs.writeFileSync(
      brokenTestPath,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("broken baseline", () => { assert.equal(1, 2); });'
      ].join("\n")
    );

    // 1. 干跑模式不修改文件且退出 0
    const dry = runMutationProbe({
      repoDir: tmp,
      targetPath: "discount.mjs",
      run: false
    });
    assert.equal(dry.status, "DRY_RUN");
    assert.equal(dry.totalMutants >= 3, true);
    assert.equal(Buffer.compare(fs.readFileSync(srcPath), originalBuf), 0);

    // 2. 基线失败必须退出 2 且原文件未动
    const baseFail = runMutationProbe({
      repoDir: tmp,
      targetPath: "discount.mjs",
      cmd: `"${process.execPath}" --test "${brokenTestPath}"`,
      run: true
    });
    assert.equal(baseFail.status, "BASELINE_FAILED");
    assert.equal(baseFail.exitCode, 2);
    assert.equal(typeof baseFail.baselineOutput, "string");
    assert.equal(baseFail.baselineOutput.length > 0, true);
    assert.equal(Buffer.compare(fs.readFileSync(srcPath), originalBuf), 0);

    // 3. 弱单测漏放 >= -> > 与 && -> ||，低于 minScore=90 返回 FAIL
    const weakRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "discount.mjs",
      cmd: `"${process.execPath}" --test "${weakTestPath}"`,
      minScore: 90,
      run: true
    });
    assert.equal(weakRes.status, "FAIL");
    assert.equal(weakRes.exitCode, 1);
    assert.equal(weakRes.survived > 0, true);
    assert.equal(weakRes.restoredVerified, true);
    assert.equal(Buffer.compare(fs.readFileSync(srcPath), originalBuf), 0);

    // 4. 强单测全部击杀变异，严格保留 CRLF 原样
    const strongRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "discount.mjs",
      cmd: `"${process.execPath}" --test "${strongTestPath}"`,
      minScore: 100,
      run: true
    });
    assert.equal(strongRes.status, "PASS");
    assert.equal(strongRes.exitCode, 0);
    assert.equal(strongRes.mutationScore, 100);
    assert.equal(strongRes.restoredVerified, true);
    assert.equal(Buffer.compare(fs.readFileSync(srcPath), originalBuf), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("runMutationProbe 正确处理死循环超时 (TIMEOUT) 并过滤 COMPILE_ERROR，且支持 --git-diff", () => {
  const tmp = makeTmpDir();
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmp, stdio: "ignore" });

    const target = path.join(tmp, "loop.mjs");

    fs.writeFileSync(
      target,
      [
        "export function stableCheck(x) {",
        "  return x === 1;",
        "}",
        "export function runGuard() {",
        "  const halt = false;",
        "  while (halt) {",
        "    // infinite if mutated to true",
        "  }",
        "  return 42;",
        "}"
      ].join("\n")
    );
    execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });

    // 修改第 5 行（把 halt = false 原封保留但改第 5-6 行模拟仅改动 runGuard）
    const modifiedContent = [
      "export function stableCheck(x) {",
      "  return x === 1;",
      "}",
      "export function runGuard() {",
      "  const shouldSpin = false;",
      "  while (shouldSpin) {",
      "    // mutated true causes infinite loop",
      "  }",
      "  return 42;",
      "}"
    ].join("\n");
    fs.writeFileSync(target, modifiedContent);
    const modifiedBuf = fs.readFileSync(target);

    const runnerScript = path.join(tmp, "run-guard.mjs");
    fs.writeFileSync(
      runnerScript,
      [
        'import { runGuard } from "./loop.mjs";',
        "if (runGuard() !== 42) process.exit(1);"
      ].join("\n")
    );

    // 仅对 git-diff 变更行变异，触发 false -> true 死循环，被 timeoutMs 强杀记 TIMEOUT
    const res = runMutationProbe({
      repoDir: tmp,
      targetPath: "loop.mjs",
      cmd: `"${process.execPath}" "${runnerScript}"`,
      gitDiff: true,
      timeoutMs: 450,
      minScore: 100,
      run: true
    });

    assert.equal(res.status, "PASS");
    assert.equal(res.totalMutants, 1);
    assert.equal(res.timeout, 1);
    assert.equal(res.mutationScore, 100);
    assert.equal(res.restoredVerified, true);
    assert.equal(Buffer.compare(fs.readFileSync(target), modifiedBuf), 0);

    // 验证 COMPILE_ERROR 剔除出分母且不会虚增 KILLED 得分（使用真实语法级报错关键字）
    const compileCheckScript = path.join(tmp, "compile-check.mjs");
    fs.writeFileSync(
      compileCheckScript,
      [
        'import fs from "node:fs";',
        'const txt = fs.readFileSync("loop.mjs", "utf8");',
        "if (txt.includes('const shouldSpin = true')) {",
        '  console.error("SyntaxError: Unexpected token \'}\'");',
        "  process.exit(1);",
        "}"
      ].join("\n")
    );
    const compileRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "loop.mjs",
      cmd: `"${process.execPath}" "${compileCheckScript}"`,
      gitDiff: true,
      minScore: 10,
      run: true
    });
    assert.equal(compileRes.compileErrors, 1);
    assert.equal(compileRes.killed, 0);
    assert.equal(compileRes.mutationScore, 0);
    assert.equal(compileRes.status, "FAIL");
    assert.equal(Buffer.compare(fs.readFileSync(target), modifiedBuf), 0);

    // 验证 CLI exit code 在 minScore 未达时返回非零
    const badCli = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "mutate-probe.mjs"),
        "--repo",
        tmp,
        "--target",
        "loop.mjs",
        "--cmd",
        `"${process.execPath}" -e "process.exit(0)"`,
        "--min-score",
        "80",
        "--run"
      ],
      { encoding: "utf8" }
    );
    assert.equal(badCli.status, 1);
    assert.equal(Buffer.compare(fs.readFileSync(target), modifiedBuf), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("v3.0 盲审回归：0变异拒绝判100%、无HEAD暂存--git-diff、BOM保留、< MAX_LIMIT 边界及 Ruby/TS 算子护栏", () => {
  const tmp = makeTmpDir();
  try {
    // 1. 纯声明无变异点时返回 NO_MUTANTS（mutationScore=null），设 minScore>0 时返回 exit=1
    const noMutFile = path.join(tmp, "constants.mjs");
    fs.writeFileSync(noMutFile, 'export const TITLE = "hello";\n', "utf8");
    const noMutRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "constants.mjs",
      cmd: `"${process.execPath}" -e "process.exit(0)"`,
      minScore: 50,
      run: true
    });
    assert.equal(noMutRes.status, "NO_MUTANTS");
    assert.equal(noMutRes.mutationScore, null);
    assert.equal(noMutRes.exitCode, 1);

    // 2. 无 HEAD 的新 git init 仓暂存文件 --git-diff 仍应发现整文件变异点；同时验证 UTF-8 BOM + < MAX_LIMIT 边界
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    const bomPath = path.join(tmp, "limits.mjs");
    const bomContent = "\uFEFFexport const inRange = (n, MAX_LIMIT) => n < MAX_LIMIT && n > 0;\r\n";
    fs.writeFileSync(bomPath, bomContent, "utf8");
    const origBomBuf = fs.readFileSync(bomPath);
    execFileSync("git", ["add", "limits.mjs"], { cwd: tmp, stdio: "ignore" });

    const diffMut = runMutationProbe({
      repoDir: tmp,
      targetPath: "limits.mjs",
      gitDiff: true,
      run: false
    });
    assert.equal(diffMut.mutants.length >= 2, true);
    // 确认未因为 `< MAX_LIMIT` 误跳过后面的 `n > 0`
    assert.equal(diffMut.mutants.some((m) => m.operator === "STRICT_BOUNDARY" && m.original === ">"), true);
    assert.equal(Buffer.compare(fs.readFileSync(bomPath), origBomBuf), 0);

    // 3. Ruby 跳过 === 且不破坏 { or: true }
    const rbMut = discoverMutants("def ok(x); Integer === x and { or: true }.size == 1; end\n", "a.rb");
    assert.equal(rbMut.some((m) => m.original === "==="), false);
    assert.equal(rbMut.filter((m) => m.operator === "LOGICAL_FLIP").length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("v3.0 二轮盲审回归：excludePaths、仓外拦截、基线前互斥锁、多行 interface/Ruby 符号与 Go/PHP 语法错/$id 直调", async () => {
  const tmp = makeTmpDir();
  const outsideTmp = makeTmpDir("tc-outside-");
  try {
    // 1. mutation.excludePaths 生效且 adapter.mutationCommand 覆盖推荐工具
    fs.mkdirSync(path.join(tmp, "src", "gen"), { recursive: true });
    const pbFile = path.join(tmp, "src", "gen", "pb.ts");
    fs.writeFileSync(pbFile, "export const check = (a, b) => a === b;\n", "utf8");
    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      JSON.stringify({
        adapters: [
          {
            name: "CustomTS",
            extensions: [".ts"],
            unitCommand: "node --test {{files}}",
            mutationCommand: "custom-stryker run"
          }
        ],
        mutation: { excludePaths: ["**/gen/**"] }
      }),
      "utf8"
    );
    const exclRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "src/gen/pb.ts",
      run: true,
      cmd: `"${process.execPath}" -e "process.exit(0)"`
    });
    assert.equal(exclRes.status, "EXCLUDED");
    assert.equal(exclRes.mutationScore, null);
    assert.equal(exclRes.exitCode, 0);
    assert.equal(exclRes.recommendedNativeTool.command, "custom-stryker run");

    // 2. 仓外路径穿越必须抛异常阻断
    const outFile = path.join(outsideTmp, "secret.mjs");
    fs.writeFileSync(outFile, "export const ok = true;\n", "utf8");
    const relOutside = path.relative(tmp, outFile);
    assert.throws(
      () => runMutationProbe({ repoDir: tmp, targetPath: relOutside, run: false }),
      /must stay inside repository/
    );

    // 3. TS 多行 interface / type 块完全跳过，Ruby Symbol :true / :false / :or 不误改
    const tsTypeSrc = [
      "export interface DeepCfg {",
      "  strict: boolean;",
      "  flag?: true;",
      "}",
      "export type Alias = {",
      "  on: true;",
      "  off: false;",
      "};",
      "export function realFn(x: number) {",
      "  return x > 0;",
      "}"
    ].join("\n");
    const tsTypeMut = discoverMutants(tsTypeSrc, "src/cfg.ts");
    assert.equal(tsTypeMut.length, 1);
    assert.equal(tsTypeMut[0].line, 10);

    const rbSymMut = discoverMutants(
      "def chk(s); s == :true and s != :false and :or; end\n",
      "chk.rb"
    );
    assert.equal(rbSymMut.some((m) => m.operator === "BOOL_FLIP"), false);
    assert.equal(rbSymMut.filter((m) => m.operator === "LOGICAL_FLIP").length, 1);

    // 4. Go / PHP 语法错误识别为 COMPILE_ERROR，含 $id 参数命令在跨平台下正常击杀
    const calcDollar = path.join(tmp, "calc.mjs");
    fs.writeFileSync(calcDollar, "export const gt = (n) => n > 0;\n", "utf8");
    const origCalcBuf = fs.readFileSync(calcDollar);
    const goErrRunner = path.join(tmp, "go-err.mjs");
    fs.writeFileSync(
      goErrRunner,
      [
        'import fs from "node:fs";',
        'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) {',
        '  console.error("main.go:5:2: syntax error: unexpected newline");',
        "  process.exit(1);",
        "}"
      ].join("\n")
    );
    const goErrRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: `"${process.execPath}" "${goErrRunner}"`,
      minScore: 10,
      run: true
    });
    assert.equal(goErrRes.compileErrors, 1);
    assert.equal(goErrRes.status, "FAIL");
    assert.equal(Buffer.compare(fs.readFileSync(calcDollar), origCalcBuf), 0);

    const dollarTest = path.join(tmp, "$id.test.mjs");
    fs.writeFileSync(
      dollarTest,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { gt } from "./calc.mjs";',
        'test("gt boundary", () => { assert.equal(gt(0), false); assert.equal(gt(1), true); });'
      ].join("\n")
    );
    const dollarCmd =
      process.platform === "win32"
        ? `"${process.execPath}" --test "$id.test.mjs"`
        : `"${process.execPath}" --test "\\$id.test.mjs"`;
    const dollarRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: dollarCmd,
      minScore: 100,
      run: true
    });
    assert.equal(dollarRes.status, "PASS");
    assert.equal(dollarRes.mutationScore, 100);

    // 5. 互斥锁必须覆盖 baseline 阶段（子进程卡在 baseline 时并发探测立即报错）
    const startedFlag = path.join(tmp, "baseline.started");
    const releaseFlag = path.join(tmp, "baseline.release");
    const holdBaselineScript = path.join(tmp, "hold-baseline.mjs");
    fs.writeFileSync(
      holdBaselineScript,
      [
        'import fs from "node:fs";',
        'const buf = new Int32Array(new SharedArrayBuffer(4));',
        `fs.writeFileSync(${JSON.stringify(startedFlag)}, "1");`,
        `while (!fs.existsSync(${JSON.stringify(releaseFlag)})) { Atomics.wait(buf, 0, 0, 20); }`
      ].join("\n")
    );
    const child = spawn(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "mutate-probe.mjs"),
        "--repo",
        tmp,
        "--target",
        "calc.mjs",
        "--cmd",
        `"${process.execPath}" "${holdBaselineScript}"`,
        "--timeout-ms",
        "8000",
        "--run"
      ],
      { stdio: "ignore" }
    );
    try {
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 200 && !fs.existsSync(startedFlag); i += 1) {
        Atomics.wait(waitBuf, 0, 0, 25);
      }
      assert.equal(fs.existsSync(startedFlag), true);
      assert.throws(
        () =>
          runMutationProbe({
            repoDir: tmp,
            targetPath: "calc.mjs",
            cmd: `"${process.execPath}" --test "${dollarTest}"`,
            run: true
          }),
        /Concurrent mutation probe/
      );
    } finally {
      fs.writeFileSync(releaseFlag, "go");
      await new Promise((resolve) => child.once("close", resolve));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
    fs.rmSync(outsideTmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("v3.0 三轮盲审回归：默认 minScore=60 阻断、--lines CLI、TSX/Rust闭包/元组类型与跨平台 cmd 直调", () => {
  const tmp = makeTmpDir("tc-mut-r3-");
  try {
    // 1. 不传 --min-score 时默认 minScore=60：0 击杀与 0 变异均不得返回 exit=0
    const modPath = path.join(tmp, "logic.mjs");
    fs.writeFileSync(modPath, "export const isOk = (x) => x === 1;\n", "utf8");
    const defaultZeroKill = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "mutate-probe.mjs"),
        "--repo",
        tmp,
        "--target",
        "logic.mjs",
        "--cmd",
        `"${process.execPath}" -e "process.exit(0)"`,
        "--run",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(defaultZeroKill.status, 1);
    const parsedZeroKill = JSON.parse(defaultZeroKill.stdout);
    assert.equal(parsedZeroKill.minScore, 60);
    assert.equal(parsedZeroKill.status, "FAIL");

    const pureDecl = path.join(tmp, "pure.mjs");
    fs.writeFileSync(pureDecl, 'export const VER = "3.0";\n', "utf8");
    const defaultZeroMut = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "mutate-probe.mjs"),
        "--repo",
        tmp,
        "--target",
        "pure.mjs",
        "--cmd",
        `"${process.execPath}" -e "process.exit(0)"`,
        "--run",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(defaultZeroMut.status, 1);
    assert.equal(JSON.parse(defaultZeroMut.stdout).status, "NO_MUTANTS");

    // 2. --lines CLI 区间过滤与 TSX 闭合标签 + 多行元组 type Pair = [...] + check(a < MAX, b > 0)
    const tsxSrc = [
      "export type Pair = [",
      "  true,",
      "  false",
      "]",
      "export function Card(x: number) {",
      "  const ok = check(x < 10, x > 0);",
      "  return <div>Don't fail {ok ? 1 : 2}</div>;",
      "}",
      "export const extra = (n: number) => n === 5;"
    ].join("\n");
    const tsxPath = path.join(tmp, "card.tsx");
    fs.writeFileSync(tsxPath, tsxSrc, "utf8");
    const tsxMut = discoverMutants(tsxSrc, "card.tsx");
    // line 2-3 tuple 跳过，line 6 check(x < 10, x > 0) 的 < 与 > 不被泛型误杀，line 7 TSX 正常
    assert.equal(tsxMut.some((m) => m.line <= 4), false);
    assert.equal(tsxMut.some((m) => m.line === 6 && m.operator === "STRICT_BOUNDARY"), true);

    const linesCli = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "mutate-probe.mjs"),
        "--repo",
        tmp,
        "--target",
        "card.tsx",
        "--lines",
        "9-9",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(linesCli.status, 0);
    const linesJson = JSON.parse(linesCli.stdout);
    assert.equal(linesJson.mutants.length, 1);
    assert.equal(linesJson.mutants[0].line, 9);

    // 3. Rust 闭包 || { ... } 不误变异，正常 a || b 保留变异
    const rustSrc = "fn demo(a: bool, b: bool) -> bool {\n  let _cb = || { true };\n  a || b\n}\n";
    const rustMut = discoverMutants(rustSrc, "src/lib.rs");
    assert.equal(rustMut.some((m) => m.line === 2 && m.operator === "LOGICAL_FLIP"), false);
    assert.equal(rustMut.some((m) => m.line === 3 && m.operator === "LOGICAL_FLIP"), true);

    // 4. 带空参数 "" 与平台单引号参数调用不崩溃
    const argEcho = path.join(tmp, "echo-empty.mjs");
    fs.writeFileSync(
      argEcho,
      [
        'import fs from "node:fs";',
        'if (process.argv[2] !== "" || fs.readFileSync("logic.mjs", "utf8").includes("!==")) process.exit(1);'
      ].join("\n")
    );
    const emptyArgRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "logic.mjs",
      cmd: `"${process.execPath}" "${argEcho}" ""`,
      minScore: 100,
      run: true
    });
    assert.equal(emptyArgRes.status, "PASS");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("v3.0 四轮盲审回归：Vitest/Chai AssertionError 计为 KILLED、GCC 编译报错仍判 COMPILE_ERROR 与跨平台环境变量/子shell 回退", () => {
  const tmp = makeTmpDir("tc-mut-r4-");
  try {
    const modPath = path.join(tmp, "calc.mjs");
    fs.writeFileSync(modPath, "export const isReady = (n) => n > 0;\n", "utf8");

    // 1. Vitest / Chai 报错 AssertionError: expected false to be true 绝不得误判为 COMPILE_ERROR
    const vitestKillRunner = path.join(tmp, "vitest-kill.mjs");
    fs.writeFileSync(
      vitestKillRunner,
      [
        'import fs from "node:fs";',
        'const src = fs.readFileSync("calc.mjs", "utf8");',
        'if (src.includes(">=")) {',
        '  console.error("FAIL tests/calc.test.ts > isReady");',
        '  console.error("AssertionError: expected false to be true");',
        "  process.exit(1);",
        "}",
        'if (src.includes("0") === false) {',
        '  console.error("AssertionError: expected \'a\' to be \'b\'");',
        "  process.exit(1);",
        "}"
      ].join("\n"),
      "utf8"
    );
    const vitestRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: `"${process.execPath}" "${vitestKillRunner}"`,
      minScore: 100,
      run: true
    });
    assert.equal(vitestRes.status, "PASS");
    assert.equal(vitestRes.compileErrors, 0);
    assert.equal(vitestRes.mutationScore, 100);
    assert.equal(vitestRes.totalMutants >= 1, true);
    assert.equal(vitestRes.killed, vitestRes.totalMutants);

    // 2. 真实 GCC/Clang `error: expected ';'` 必须继续判为 COMPILE_ERROR
    const gccErrRunner = path.join(tmp, "gcc-err.mjs");
    fs.writeFileSync(
      gccErrRunner,
      [
        'import fs from "node:fs";',
        'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) {',
        "  console.error(\"main.c:4:12: error: expected ';' before return\");",
        "  process.exit(1);",
        "}"
      ].join("\n"),
      "utf8"
    );
    const gccRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: `"${process.execPath}" "${gccErrRunner}"`,
      minScore: 60,
      run: true
    });
    assert.equal(gccRes.compileErrors, 1);
    assert.equal(gccRes.status, "FAIL");

    // 3. 跨平台环境变量/子 shell 命令：Windows %VAR% 或 POSIX (subshell) 必须回退 shell 正确展开
    const prevEnv = process.env.TC_PROBE_EXPECT;
    process.env.TC_PROBE_EXPECT = "OK";
    try {
      const envRunner = path.join(tmp, "env-runner.mjs");
      fs.writeFileSync(
        envRunner,
        [
          'import fs from "node:fs";',
          'if (process.argv[2] !== "OK") process.exit(2);',
          'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) process.exit(1);'
        ].join("\n"),
        "utf8"
      );
      const shellCmd =
        process.platform === "win32"
          ? `"${process.execPath}" "${envRunner}" %TC_PROBE_EXPECT%`
          : `("${process.execPath}" "${envRunner}" "$TC_PROBE_EXPECT")`;
      const shellRes = runMutationProbe({
        repoDir: tmp,
        targetPath: "calc.mjs",
        cmd: shellCmd,
        minScore: 100,
        run: true
      });
      assert.equal(shellRes.status, "PASS");
      assert.equal(shellRes.mutationScore, 100);

      // 五轮回归：双引号内部 "%TC_PROBE_EXPECT%"（Windows）或 "$TC_PROBE_EXPECT"（POSIX）必须回退 shell 展开
      const quotedEnvCmd =
        process.platform === "win32"
          ? `"${process.execPath}" "${envRunner}" "%TC_PROBE_EXPECT%"`
          : `"${process.execPath}" "${envRunner}" "$TC_PROBE_EXPECT"`;
      const quotedShellRes = runMutationProbe({
        repoDir: tmp,
        targetPath: "calc.mjs",
        cmd: quotedEnvCmd,
        minScore: 100,
        run: true
      });
      assert.equal(quotedShellRes.status, "PASS");
      assert.equal(quotedShellRes.mutationScore, 100);

      // 七轮回归：Rust 无空格双引用 &&str 不产生无效 || 变异，且 shell: true 模式下死循环超时可迅速清理进程树并返回 TIMEOUT
      const rustRefMut = discoverMutants("fn chk(s: &&str, a: bool, b: bool) -> bool { a && b }\n", "src/lib.rs");
      assert.equal(rustRefMut.filter((m) => m.operator === "LOGICAL_FLIP").length, 1);

      const spinRunner = path.join(tmp, "spin-shell.mjs");
      fs.writeFileSync(
        spinRunner,
        [
          'import fs from "node:fs";',
          'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) {',
          "  for (;;) {}",
          "}"
        ].join("\n"),
        "utf8"
      );
      const shellTimeoutCmd =
        process.platform === "win32"
          ? `"${process.execPath}" "${spinRunner}" %TC_PROBE_EXPECT%`
          : `("${process.execPath}" "${spinRunner}" "$TC_PROBE_EXPECT")`;
      const shellTimeoutRes = runMutationProbe({
        repoDir: tmp,
        targetPath: "calc.mjs",
        cmd: shellTimeoutCmd,
        timeoutMs: 350,
        minScore: 60,
        run: true
      });
      assert.equal(shellTimeoutRes.timeout >= 1, true);
      assert.equal(shellTimeoutRes.restoredVerified, true);
    } finally {
      if (prevEnv === undefined) delete process.env.TC_PROBE_EXPECT;
      else process.env.TC_PROBE_EXPECT = prevEnv;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("v3.0 八轮盲审回归：Runtime Error: expected 判 KILLED、direct 路径超时杀孙子进程树与全栈原生变异推荐", () => {
  const tmp = makeTmpDir("tc-mut-r8-");
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitAtomics = new Int32Array(new SharedArrayBuffer(4));
  let recordedGrandPid = null;
  try {
    // 1. Runtime Error: expected 'admin' but got 'guest' 必须判定 KILLED（compileErrors=0）；小写 error: expected expression 判定 COMPILE_ERROR
    fs.writeFileSync(path.join(tmp, "calc.mjs"), "export const ok = (n) => n > 0;\n", "utf8");
    const runtimeErrRunner = path.join(tmp, "runtime-expected.mjs");
    fs.writeFileSync(
      runtimeErrRunner,
      [
        'import fs from "node:fs";',
        'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) {',
        '  console.error("Error: expected \'admin\' but got \'guest\'");',
        "  process.exit(1);",
        "}"
      ].join("\n")
    );
    const runtimeRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: `"${process.execPath}" "${runtimeErrRunner}"`,
      minScore: 100,
      run: true
    });
    assert.equal(runtimeRes.compileErrors, 0);
    assert.equal(runtimeRes.killed, 1);
    assert.equal(runtimeRes.status, "PASS");

    const cCompileRunner = path.join(tmp, "c-compile-expected.mjs");
    fs.writeFileSync(
      cCompileRunner,
      [
        'import fs from "node:fs";',
        'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) {',
        '  console.error("main.c:4:1: error: expected expression before \';\' token");',
        "  process.exit(1);",
        "}"
      ].join("\n")
    );
    const cCompileRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: `"${process.execPath}" "${cCompileRunner}"`,
      minScore: 10,
      run: true
    });
    assert.equal(cCompileRes.compileErrors, 1);
    assert.equal(cCompileRes.status, "FAIL");

    // 2. direct 快速路径（无 shell 元字符）超时时，必须清剿派生孙子进程树且迅速返回 TIMEOUT
    const grandPidFile = path.join(tmp, "grand.pid");
    const directTreeRunner = path.join(tmp, "direct-tree.mjs");
    fs.writeFileSync(
      directTreeRunner,
      [
        'import fs from "node:fs";',
        'import { spawn } from "node:child_process";',
        'if (fs.readFileSync("calc.mjs", "utf8").includes(">=")) {',
        `  const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `  fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid), "utf8");`,
        "  setInterval(() => {}, 1000);",
        "}"
      ].join("\n")
    );
    const directTimeoutRes = runMutationProbe({
      repoDir: tmp,
      targetPath: "calc.mjs",
      cmd: `"${process.execPath}" "${directTreeRunner}"`,
      timeoutMs: 450,
      minScore: 60,
      run: true
    });
    assert.equal(directTimeoutRes.timeout, 1);
    assert.equal(directTimeoutRes.restoredVerified, true);
    if (fs.existsSync(grandPidFile)) {
      recordedGrandPid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
      for (let retry = 0; retry < 10 && recordedGrandPid && isPidAlive(recordedGrandPid); retry += 1) {
        Atomics.wait(waitAtomics, 0, 0, 50);
      }
      assert.equal(isPidAlive(recordedGrandPid), false);
    }

    // 3. Go / Java (Gradle & Maven) / C# / PHP / Ruby 推荐对应原生变异引擎而非 npx stryker run
    const expectHint = (setupFn, expectedCmd) => {
      const sub = makeTmpDir("tc-hint-");
      try {
        fs.writeFileSync(path.join(sub, "mod.txt"), "export const a = 1 === 1;\n");
        setupFn(sub);
        const r = runMutationProbe({ repoDir: sub, targetPath: "mod.txt", run: false });
        assert.equal(r.recommendedNativeTool.command, expectedCmd);
      } finally {
        fs.rmSync(sub, { recursive: true, force: true });
      }
    };
    expectHint((d) => fs.writeFileSync(path.join(d, "go.mod"), "module example.com/app\n"), "gremlins unleash");
    expectHint((d) => fs.writeFileSync(path.join(d, "build.gradle.kts"), "plugins { java }\n"), "./gradlew pitest");
    expectHint((d) => fs.writeFileSync(path.join(d, "pom.xml"), "<project></project>\n"), "mvn pitest:mutationCoverage");
    expectHint((d) => fs.writeFileSync(path.join(d, "App.csproj"), "<Project></Project>\n"), "dotnet stryker");
    expectHint(
      (d) => fs.writeFileSync(path.join(d, "composer.json"), "{}"),
      process.platform === "win32" ? "vendor\\bin\\infection.bat" : "vendor/bin/infection"
    );
    expectHint((d) => fs.writeFileSync(path.join(d, "Gemfile"), "source 'https://rubygems.org'\n"), "bundle exec mutant");
  } finally {
    if (recordedGrandPid) {
      try {
        process.kill(recordedGrandPid, "SIGKILL");
      } catch (killErr) {
        if (killErr?.code !== "ESRCH") throw killErr;
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});

test("v3.1 变异探针回归：UNARY_NEGATE/ARITH_OP_FLIP/紧贴比较符、异步执行与进程树超时清理、自动推导 --cmd、--bail 早停与全编译报错拦截", async () => {
  const tmp = makeTmpDir("tc-mut-v31-");
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let recordedGrandPid = null;

  try {
    // 1. 新算子与误报隔离：UNARY_NEGATE、ARITH_OP_FLIP、紧贴 i<n/a>b，同时屏蔽 TSX <div>、泛型 Array<string>、TS non-null x! 与字符串 "a" + "b"
    const opSrc = [
      "export function demo(flag: boolean, x: number | null, items: Array<string>, n: number) {",
      "  const ok = !flag;",
      "  const raw = x! / 2;",
      "  const sum = raw + 10;",
      '  const msg = "hi " + "there";',
      "  const pair = useState<number>(0);",
      "  for (let i = 0; i<n; i++) { if (items.length>0) break; }",
      "  return <div>{ok ? sum : msg}</div>;",
      "}"
    ].join("\n");
    const opMutants = discoverMutants(opSrc, "demo.tsx", { maxMutants: 30 });
    assert.equal(opMutants.some((m) => m.operator === "UNARY_NEGATE" && m.original === "!flag"), true);
    assert.equal(opMutants.some((m) => m.operator === "UNARY_NEGATE" && m.line === 3), false);
    assert.equal(opMutants.some((m) => m.operator === "ARITH_OP_FLIP" && m.line === 4 && m.mutated === "-"), true);
    assert.equal(opMutants.some((m) => m.operator === "ARITH_OP_FLIP" && m.line === 5), false);
    assert.equal(opMutants.some((m) => m.operator === "STRICT_BOUNDARY" && m.line === 7 && m.original === "<"), true);
    assert.equal(opMutants.some((m) => m.operator === "STRICT_BOUNDARY" && m.line === 7 && m.original === ">"), true);
    assert.equal(opMutants.some((m) => m.operator === "STRICT_BOUNDARY" && (m.line === 1 || m.line === 6 || m.line === 8)), false);

    // 2. 构建轻量完整项目以验证：省略 --cmd 自动推导 + runMutationProbeAsync 正常击杀
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({
        name: "v31-mut",
        type: "module",
        scripts: { typecheck: `${JSON.stringify(process.execPath)} -e "process.exit(0)"` }
      })
    );
    fs.writeFileSync(path.join(tmp, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    const mathPath = path.join(tmp, "src", "math.mjs");
    fs.writeFileSync(
      mathPath,
      [
        "export function addIfValid(a, b, disabled) {",
        "  if (!disabled && a > 0) return a + b;",
        "  return 0;",
        "}",
        ""
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "tests", "math.test.mjs"),
      [
        "// @covers src/math.mjs",
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { addIfValid } from "../src/math.mjs";',
        'test("addIfValid", () => {',
        "  assert.equal(addIfValid(5, 3, false), 8);",
        "  assert.equal(addIfValid(5, 3, true), 0);",
        "  assert.equal(addIfValid(0, 3, false), 0);",
        "});"
      ].join("\n")
    );

    const autoRes = await runMutationProbeAsync({
      repoDir: tmp,
      targetPath: "src/math.mjs",
      minScore: 90,
      run: true
    });
    assert.equal(autoRes.cmdAutoResolved, true);
    assert.equal(autoRes.status, "PASS");
    assert.equal(autoRes.mutationScore, 100);
    assert.equal(autoRes.restoredVerified, true);

    // 3. runMutationProbeAsync 超时清理孙子进程树
    const timeoutTarget = path.join(tmp, "src", "spin.mjs");
    fs.writeFileSync(timeoutTarget, "export const check = (n) => n > 0;\n");
    const grandPidFile = path.join(tmp, "async-grand.pid");
    const asyncTimeoutRunner = path.join(tmp, "async-timeout-runner.mjs");
    fs.writeFileSync(
      asyncTimeoutRunner,
      [
        'import fs from "node:fs";',
        'import { spawn } from "node:child_process";',
        'if (fs.readFileSync("src/spin.mjs", "utf8").includes(">=")) {',
        `  const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `  fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid), "utf8");`,
        "  setInterval(() => {}, 1000);",
        "}"
      ].join("\n")
    );
    const asyncTimeoutRes = await runMutationProbeAsync({
      repoDir: tmp,
      targetPath: "src/spin.mjs",
      cmd: `"${process.execPath}" "${asyncTimeoutRunner}"`,
      timeoutMs: 450,
      minScore: 60,
      run: true
    });
    assert.equal(asyncTimeoutRes.timeout, 1);
    assert.equal(asyncTimeoutRes.restoredVerified, true);
    if (fs.existsSync(grandPidFile)) {
      const waitAtomics = new Int32Array(new SharedArrayBuffer(4));
      recordedGrandPid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
      for (let retry = 0; retry < 10 && recordedGrandPid && isPidAlive(recordedGrandPid); retry += 1) {
        Atomics.wait(waitAtomics, 0, 0, 50);
      }
      assert.equal(isPidAlive(recordedGrandPid), false);
    }

    // 4. --bail 早停：多个变异体均存活且再也不可能达到 minScore=90 时提前终止
    const bailTarget = path.join(tmp, "src", "multi.mjs");
    fs.writeFileSync(
      bailTarget,
      [
        "export const f1 = (x) => x > 1;",
        "export const f2 = (x) => x > 2;",
        "export const f3 = (x) => x > 3;",
        "export const f4 = (x) => x > 4;",
        "export const f5 = (x) => x > 5;"
      ].join("\n")
    );
    const noopRunner = path.join(tmp, "noop.mjs");
    fs.writeFileSync(noopRunner, "process.exit(0);\n");
    const bailRes = await runMutationProbeAsync({
      repoDir: tmp,
      targetPath: "src/multi.mjs",
      cmd: `"${process.execPath}" "${noopRunner}"`,
      minScore: 90,
      bail: true,
      run: true
    });
    assert.equal(bailRes.bailedEarly, true);
    assert.equal(bailRes.totalMutants < 5, true);
    assert.equal(bailRes.status, "FAIL");
    assert.equal(bailRes.failureReason, "BAILED_EARLY");

    // 5. 全员 COMPILE_ERROR 且 minScore=0：按选项 A 仍兼容 status="FAIL"/mutationScore=0/exitCode=1，并带 allCompileError=true 堵住假绿
    const compileOnlyRunner = path.join(tmp, "all-ce.mjs");
    fs.writeFileSync(
      compileOnlyRunner,
      [
        'import fs from "node:fs";',
        'if (fs.readFileSync("src/spin.mjs", "utf8").includes(">=")) {',
        '  console.error("SyntaxError: Unexpected token \'}\'");',
        "  process.exit(1);",
        "}"
      ].join("\n")
    );
    const ceRes = await runMutationProbeAsync({
      repoDir: tmp,
      targetPath: "src/spin.mjs",
      cmd: `"${process.execPath}" "${compileOnlyRunner}"`,
      minScore: 0,
      run: true
    });
    assert.equal(ceRes.status, "FAIL");
    assert.equal(ceRes.exitCode, 1);
    assert.equal(ceRes.mutationScore, 0);
    assert.equal(ceRes.allCompileError, true);
    assert.equal(ceRes.failureReason, "ALL_COMPILE_ERROR");
  } finally {
    if (recordedGrandPid) {
      try {
        process.kill(recordedGrandPid, "SIGKILL");
      } catch (killErr) {
        if (killErr?.code !== "ESRCH") throw killErr;
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});
