#!/usr/bin/env node
/**
 * 跨 Node 版本测试运行器：
 * - 在 Node 20+ 上运行全部零依赖 CLI 脚本测试
 * - 在支持原生 TypeScript 擦除的运行时（Node >= 24）自动追加运行 TS 资源原文件自测
 */

import { spawnSync } from "node:child_process";

const scriptTests = [
  "tests/markdown-table.test.mjs",
  "tests/repo-detect.test.mjs",
  "tests/scaffold-catalog.test.mjs",
  "tests/validate-catalog.test.mjs",
  "tests/select-tests.test.mjs",
  "tests/sync-catalog.test.mjs"
];

const resourceTests = [
  "tests/worst-case-fixtures.test.mjs",
  "tests/ui-invariants.test.mjs"
];

const major = Number(process.versions.node.split(".")[0] || 0);
const hasNativeTs = major >= 24 || Boolean(process.features?.typescript);

const targets = hasNativeTs ? [...scriptTests, ...resourceTests] : scriptTests;

if (!hasNativeTs) {
  console.log(
    `[run-tests] Node ${process.version}: 正在运行全部 ${scriptTests.length} 份 CLI 套件（TS 资源直测需 Node >= 24，已安全跳过）。`
  );
}

const res = spawnSync(process.execPath, ["--test", ...targets], {
  stdio: "inherit"
});

process.exit(res.status ?? 1);
