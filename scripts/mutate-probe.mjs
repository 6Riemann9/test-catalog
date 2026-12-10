#!/usr/bin/env node
/**
 * 跨语言增量微变异探针 CLI（mutate-probe）。
 * 默认干跑仅展示变异点；传 --run 后原子改写 -> 执行验证命令 -> 字节级还原原文件。
 */

import path from "node:path";
import { readFlagValue, readInlineFlagValue } from "./lib/cli-args.mjs";
import { runMutationProbeAsync } from "./lib/mutation-engine.mjs";

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    target: null,
    cmd: null,
    lines: null,
    gitDiff: false,
    base: "HEAD",
    maxMutants: undefined,
    minScore: undefined,
    timeoutMs: undefined,
    config: null,
    run: false,
    bail: false,
    json: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--run") args.run = true;
    else if (token === "--bail") args.bail = true;
    else if (token === "--git-diff") args.gitDiff = true;
    else if (token === "--json") args.json = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = readInlineFlagValue(token, "--repo=");
    else if (token === "--target") {
      args.target = readFlagValue(argv, i, "--target");
      i += 1;
    } else if (token.startsWith("--target=")) args.target = readInlineFlagValue(token, "--target=");
    else if (token === "--cmd") {
      args.cmd = readFlagValue(argv, i, "--cmd");
      i += 1;
    } else if (token.startsWith("--cmd=")) args.cmd = readInlineFlagValue(token, "--cmd=");
    else if (token === "--lines") {
      args.lines = readFlagValue(argv, i, "--lines");
      i += 1;
    } else if (token.startsWith("--lines=")) args.lines = readInlineFlagValue(token, "--lines=");
    else if (token === "--base") {
      args.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) args.base = readInlineFlagValue(token, "--base=");
    else if (token === "--max-mutants") {
      args.maxMutants = Number(readFlagValue(argv, i, "--max-mutants"));
      i += 1;
    } else if (token.startsWith("--max-mutants=")) {
      args.maxMutants = Number(readInlineFlagValue(token, "--max-mutants="));
    } else if (token === "--min-score") {
      args.minScore = Number(readFlagValue(argv, i, "--min-score"));
      i += 1;
    } else if (token.startsWith("--min-score=")) {
      args.minScore = Number(readInlineFlagValue(token, "--min-score="));
    } else if (token === "--timeout-ms") {
      args.timeoutMs = Number(readFlagValue(argv, i, "--timeout-ms"));
      i += 1;
    } else if (token.startsWith("--timeout-ms=")) {
      args.timeoutMs = Number(readInlineFlagValue(token, "--timeout-ms="));
    } else if (token === "--config") {
      args.config = readFlagValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) args.config = readInlineFlagValue(token, "--config=");
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node mutate-probe.mjs --target <sourceFile> [--repo <dir>] [--cmd <testCmd> (auto-resolved if omitted)] [--lines 10-50] [--git-diff] [--max-mutants 15] [--min-score 60] [--timeout-ms <ms>] [--bail] [--config <json>] [--run] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }

  if (!args.target) {
    console.error("Missing required --target <sourceFile>.");
    process.exit(1);
  }
  if (args.maxMutants !== undefined && (!Number.isInteger(args.maxMutants) || args.maxMutants < 1)) {
    console.error(`Invalid --max-mutants "${args.maxMutants}".`);
    process.exit(1);
  }
  if (args.minScore !== undefined && (!Number.isFinite(args.minScore) || args.minScore < 0 || args.minScore > 100)) {
    console.error(`Invalid --min-score "${args.minScore}".`);
    process.exit(1);
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    console.error(`Invalid --timeout-ms "${args.timeoutMs}".`);
    process.exit(1);
  }

  args.repo = path.resolve(args.repo);
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runMutationProbeAsync({
    repoDir: args.repo,
    targetPath: args.target,
    cmd: args.cmd,
    lines: args.lines,
    gitDiff: args.gitDiff,
    base: args.base,
    maxMutants: args.maxMutants,
    minScore: args.minScore,
    timeoutMs: args.timeoutMs,
    configPath: args.config,
    bail: args.bail,
    run: args.run
  });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.mode === "dry-run") {
    console.log(`[mutate-probe] DRY-RUN target=${result.target}, discovered=${result.totalMutants}`);
    for (const m of result.mutants) {
      console.log(`  - ${m.id} L${m.line} [${m.operator}] ${m.original} -> ${m.mutated}`);
    }
    if (result.recommendedNativeTool?.command) {
      console.log(`  推荐全量变异工具: ${result.recommendedNativeTool.command}`);
    }
  } else {
    const scoreText = result.mutationScore === null ? "N/A" : `${result.mutationScore}%`;
    const flagsText = [
      result.cmdAutoResolved ? "autoCmd" : "",
      result.bailedEarly ? "bailedEarly" : "",
      result.allCompileError ? "allCompileError" : ""
    ]
      .filter(Boolean)
      .join(",");
    console.log(
      `[mutate-probe] status=${result.status}, target=${result.target}, score=${scoreText} (min=${result.minScore}%), killed=${result.killed}, timeout=${result.timeout}, survived=${result.survived}, compileErr=${result.compileErrors}, restored=${result.restoredVerified}${flagsText ? `, flags=${flagsText}` : ""}`
    );
    if (result.allCompileError) {
      console.warn("[mutate-probe] WARN: 全部变异体均触发 COMPILE_ERROR，无有效变异得分，强制判 FAIL。");
    }
    if (result.status === "BASELINE_FAILED" && result.baselineOutput) {
      console.log(`  [BASELINE_OUTPUT] ${result.baselineOutput.split(/\r?\n/).slice(0, 6).join(" | ")}`);
    }
    for (const r of result.results) {
      if (r.outcome === "SURVIVED") {
        console.log(`  [SURVIVED] ${r.id} L${r.line} ${r.original} -> ${r.mutated} (${r.durationMs}ms)`);
      }
    }
  }

  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
}

main().catch((err) => {
  console.error(`[mutate-probe] 错误: ${err?.message || err}`);
  process.exit(1);
});
