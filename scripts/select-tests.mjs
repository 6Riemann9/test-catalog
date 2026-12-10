#!/usr/bin/env node
/**
 * 基于 Git 变更半径、单功能点（--target）与源码标注（@T0/@T1/@R0/@covers/import）的定向选测与执行 CLI。
 */

import path from "node:path";
import { CliUsageError, parseCliFlags } from "./lib/cli-args.mjs";
import { runCommands, selectTestsForRepo } from "./lib/test-selector.mjs";
import { isCliEntry } from "./lib/text-lines.mjs";

const SELECT_USAGE =
  "Usage: node select-tests.mjs --repo <dir> [--tier T0|T1|T2] [--base <gitRef>] [--changed <csvPaths>] [--target <csvPaths>] [--config <json>] [--max-t0-e2e <n>] [--run] [--fail-on-empty] [--json]";

/**
 * 解析命令行参数
 */
function parseArgs(argv) {
  const { help, values } = parseCliFlags(argv, {
    usage: SELECT_USAGE,
    flags: {
      repo: { type: "string", default: process.cwd() },
      tier: { type: "string", default: "T0", transform: (v) => String(v).toUpperCase() },
      base: { type: "string", default: "HEAD" },
      changed: { type: "string", default: null },
      target: { type: "string", default: null },
      config: { type: "string", default: null },
      "max-t0-e2e": { key: "maxT0E2e", type: "number", default: 3 },
      run: { type: "boolean", default: false },
      "fail-on-empty": { key: "failOnEmpty", type: "boolean", default: false },
      json: { type: "boolean", default: false }
    }
  });
  if (help) return { help: true };
  if (!["T0", "T1", "T2"].includes(values.tier)) {
    throw new CliUsageError(`Invalid --tier "${values.tier}". Expected T0, T1, or T2.`);
  }
  if (!Number.isFinite(values.maxT0E2e) || values.maxT0E2e < 0) {
    throw new CliUsageError(`Invalid --max-t0-e2e "${values.maxT0E2e}".`);
  }
  return {
    help: false,
    ...values,
    repo: path.resolve(values.repo)
  };
}

export async function runCli(argv = []) {
  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      console.log(SELECT_USAGE);
      return 0;
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      console.error(err.message);
      return err.exitCode;
    }
    throw err;
  }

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
    return 3;
  }

  if (args.run) {
    // 当 --run 与 --json 同传时，把子命令执行日志重定向到 stderr 保障 stdout 保持纯粹合法 JSON
    const code = runCommands(args.repo, result.suggestedCommands, { quietStdout: args.json });
    if (code !== 0) return code;
  }
  return 0;
}

if (isCliEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (err) => {
      console.error(`[select-tests] 错误: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
