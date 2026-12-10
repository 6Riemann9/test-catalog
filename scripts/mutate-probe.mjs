#!/usr/bin/env node
/**
 * 跨语言增量微变异探针 CLI（mutate-probe）。
 * 默认干跑仅展示变异点；传 --run 后原子改写 -> 执行验证命令 -> 字节级还原原文件。
 */

import path from "node:path";
import { CliUsageError, parseCliFlags } from "./lib/cli-args.mjs";
import { runMutationProbeAsync } from "./lib/mutation-engine.mjs";
import { isCliEntry } from "./lib/text-lines.mjs";

const MUTATE_USAGE =
  "Usage: node mutate-probe.mjs --target <sourceFile> [--repo <dir>] [--cmd <testCmd> (auto-resolved if omitted)] [--lines 10-50] [--git-diff] [--max-mutants 15] [--min-score 60] [--timeout-ms <ms>] [--bail] [--config <json>] [--run] [--json]";

function parseArgs(argv) {
  const { help, values } = parseCliFlags(argv, {
    usage: MUTATE_USAGE,
    flags: {
      repo: { type: "string", default: process.cwd() },
      target: { type: "string", default: null },
      cmd: { type: "string", default: null },
      lines: { type: "string", default: null },
      "git-diff": { key: "gitDiff", type: "boolean", default: false },
      base: { type: "string", default: "HEAD" },
      "max-mutants": { key: "maxMutants", type: "number", default: undefined },
      "min-score": { key: "minScore", type: "number", default: undefined },
      "timeout-ms": { key: "timeoutMs", type: "number", default: undefined },
      config: { type: "string", default: null },
      run: { type: "boolean", default: false },
      bail: { type: "boolean", default: false },
      json: { type: "boolean", default: false }
    }
  });
  if (help) return { help: true };
  if (!values.target) {
    throw new CliUsageError("Missing required --target <sourceFile>.");
  }
  if (values.maxMutants !== undefined && (!Number.isInteger(values.maxMutants) || values.maxMutants < 1)) {
    throw new CliUsageError(`Invalid --max-mutants "${values.maxMutants}".`);
  }
  if (values.minScore !== undefined && (!Number.isFinite(values.minScore) || values.minScore < 0 || values.minScore > 100)) {
    throw new CliUsageError(`Invalid --min-score "${values.minScore}".`);
  }
  if (values.timeoutMs !== undefined && (!Number.isFinite(values.timeoutMs) || values.timeoutMs <= 0)) {
    throw new CliUsageError(`Invalid --timeout-ms "${values.timeoutMs}".`);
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
      console.log(MUTATE_USAGE);
      return 0;
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      console.error(err.message);
      return err.exitCode;
    }
    throw err;
  }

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

  return result.exitCode || 0;
}

if (isCliEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (err) => {
      console.error(`[mutate-probe] 错误: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
