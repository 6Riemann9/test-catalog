#!/usr/bin/env node
/**
 * 跨 Node 版本测试运行器：
 * - 在 Node 20+ 上运行全部零依赖 CLI 与核心库测试（11 份套件）
 * - 在支持原生 TypeScript 擦除的运行时（Node >= 24）自动追加运行 TS 资源原文件自测（2 份套件）
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const scriptTests = [
  "tests/shared-lib.test.mjs",
  "tests/markdown-table.test.mjs",
  "tests/repo-detect.test.mjs",
  "tests/scaffold-catalog.test.mjs",
  "tests/validate-catalog.test.mjs",
  "tests/select-tests.test.mjs",
  "tests/sync-catalog.test.mjs",
  "tests/code-lexer.test.mjs",
  "tests/audit-tests.test.mjs",
  "tests/mutate-probe.test.mjs",
  "tests/blind-audit.test.mjs",
  "tests/cli-and-adapters.test.mjs",
  "tests/verify.test.mjs"
];

const resourceTests = [
  "tests/worst-case-fixtures.test.mjs",
  "tests/ui-invariants.test.mjs"
];

const major = Number(process.versions.node.split(".")[0] || 0);
const hasNativeTs = major >= 24 || Boolean(process.features?.typescript);
const cliTargets = process.argv.slice(2).filter((arg) => arg && !arg.startsWith("-"));

const targets = cliTargets.length > 0 ? cliTargets : hasNativeTs ? [...scriptTests, ...resourceTests] : scriptTests;

if (cliTargets.length === 0 && !hasNativeTs) {
  console.log(
    `[run-tests] Node ${process.version}: 正在运行全部 ${scriptTests.length} 份核心与 CLI 套件（TS 资源直测需 Node >= 24，已安全跳过）。`
  );
}

const res = spawnSync(process.execPath, ["--test", ...targets], {
  cwd: rootDir,
  stdio: "inherit"
});

process.exit(res.status ?? 1);
