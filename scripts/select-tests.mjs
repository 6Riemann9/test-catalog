#!/usr/bin/env node
/**
 * 基于 Git 变更半径、单功能点（--target）与源码标注（@T0/@T1/@R0/@covers/import）的定向选测与执行 CLI。
 */

import path from "node:path";
import { readFlagValue, readInlineFlagValue } from "./lib/cli-args.mjs";
import { runCommands, selectTestsForRepo } from "./lib/test-selector.mjs";

/**
 * 解析命令行参数
 */
function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    tier: "T0",
    base: "HEAD",
    changed: null,
    target: null,
    config: null,
    maxT0E2e: 3,
    run: false,
    failOnEmpty: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") args.json = true;
    else if (token === "--run") args.run = true;
    else if (token === "--fail-on-empty") args.failOnEmpty = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = readInlineFlagValue(token, "--repo=");
    else if (token === "--tier") {
      args.tier = readFlagValue(argv, i, "--tier").toUpperCase();
      i += 1;
    } else if (token.startsWith("--tier=")) args.tier = readInlineFlagValue(token, "--tier=").toUpperCase();
    else if (token === "--base") {
      args.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) args.base = readInlineFlagValue(token, "--base=");
    else if (token === "--changed") {
      args.changed = readFlagValue(argv, i, "--changed");
      i += 1;
    } else if (token.startsWith("--changed=")) args.changed = readInlineFlagValue(token, "--changed=");
    else if (token === "--target") {
      args.target = readFlagValue(argv, i, "--target");
      i += 1;
    } else if (token.startsWith("--target=")) args.target = readInlineFlagValue(token, "--target=");
    else if (token === "--config") {
      args.config = readFlagValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) args.config = readInlineFlagValue(token, "--config=");
    else if (token === "--max-t0-e2e") {
      args.maxT0E2e = Number(readFlagValue(argv, i, "--max-t0-e2e"));
      i += 1;
    } else if (token.startsWith("--max-t0-e2e=")) {
      args.maxT0E2e = Number(readInlineFlagValue(token, "--max-t0-e2e="));
    } else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node select-tests.mjs --repo <dir> [--tier T0|T1|T2] [--base <gitRef>] [--changed <csvPaths>] [--target <csvPaths>] [--config <json>] [--max-t0-e2e <n>] [--run] [--fail-on-empty] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  if (!["T0", "T1", "T2"].includes(args.tier)) {
    console.error(`Invalid --tier "${args.tier}". Expected T0, T1, or T2.`);
    process.exit(1);
  }
  if (!Number.isFinite(args.maxT0E2e) || args.maxT0E2e < 0) {
    console.error(`Invalid --max-t0-e2e "${args.maxT0E2e}".`);
    process.exit(1);
  }
  args.repo = path.resolve(args.repo);
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = selectTestsForRepo(args.repo, {
    tier: args.tier,
    base: args.base,
    changed: args.changed,
    target: args.target,
    directOnly: Boolean(args.target),
    maxT0E2e: args.maxT0E2e,
    configPath: args.config
  });

  const output = {
    repo: result.repo,
    tier: result.tier,
    packageManager: result.packageManager,
    changedFiles: result.changedFiles,
    selectedUnitTests: result.selectedUnitTests,
    selectedE2eSpecs: result.selectedE2eSpecs,
    suggestedCommands: result.suggestedCommands
  };

  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(
      `[select-tests] tier=${result.tier}, changed=${result.changedFiles.length}, unit=${result.selectedUnitTests.length}, e2e=${result.selectedE2eSpecs.length}`
    );
    if (result.changedFiles.length > 0) {
      console.log(
        `  目标/变更文件: ${result.changedFiles.slice(0, 10).join(", ")}${result.changedFiles.length > 10 ? " ..." : ""}`
      );
    }
    if (result.selectedUnitTests.length > 0) {
      console.log("  选中单测:");
      for (const u of result.selectedUnitTests) {
        console.log(`    - ${u.file} (${u.reasons.join(", ") || "tier-all"})`);
      }
    }
    if (result.selectedE2eSpecs.length > 0) {
      console.log("  选中 E2E:");
      for (const e of result.selectedE2eSpecs) {
        console.log(`    - ${e.file} (${e.reasons.join(", ") || "tier-all"})`);
      }
    }
    console.log("  建议执行命令:");
    if (result.suggestedCommands.length === 0) {
      console.log("    (未命中特定测试文件；若改动非测试相关文件请仅跑 L0 静态检查)");
    } else {
      for (const cmd of result.suggestedCommands) {
        console.log(`    $ ${cmd}`);
      }
    }
  }

  if (
    args.failOnEmpty &&
    result.selectedUnitTests.length === 0 &&
    result.selectedE2eSpecs.length === 0 &&
    result.suggestedCommands.length === 0
  ) {
    if (!args.json) {
      console.error("[select-tests] ERR: 未匹配到任何关联测试或执行命令 (--fail-on-empty 触发退出码 3)。");
    }
    process.exit(3);
  }

  if (args.run) {
    // 当 --run 与 --json 同传时，把子命令执行日志重定向到 stderr 保障 stdout 保持纯粹合法 JSON
    const code = runCommands(args.repo, result.suggestedCommands, { quietStdout: args.json });
    if (code !== 0) process.exit(code);
  }
}

try {
  main();
} catch (err) {
  console.error(`[select-tests] 错误: ${err?.message || err}`);
  process.exit(1);
}
