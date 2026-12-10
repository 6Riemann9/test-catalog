#!/usr/bin/env node
/**
 * 复合质量门禁一键执行 CLI（verify）。
 * 单次侦察与配置加载串联：
 *   1. 定向/分层选测并执行（select + --run）
 *   2. 跨语言反假绿静态审计（audit-tests）
 *   3. 可选增量微变异探针（--mutate，自动推导 --cmd 并支持 --git-diff / --bail）
 */

import path from "node:path";
import { CliUsageError, parseCliFlags } from "./lib/cli-args.mjs";
import { loadProjectConfig } from "./lib/config-loader.mjs";
import { CODE_FILE_EXT_RE } from "./lib/language-registry.mjs";
import { runMutationProbeAsync } from "./lib/mutation-engine.mjs";
import { detectRepoAssets, getCachedRepoFiles } from "./lib/repo-detect.mjs";
import { auditTestFiles } from "./lib/test-auditor.mjs";
import { expandTargetPaths, runCommands, selectTestsForRepo } from "./lib/test-selector.mjs";
import { isCliEntry } from "./lib/text-lines.mjs";

const VERIFY_USAGE =
  "Usage: node verify.mjs --repo <dir> [--target <csvPaths>] [--changed <csvPaths>] [--tier T0|T1|T2] [--base <gitRef>] [--strict] [--tier2-strict] [--fail-on-empty] [--mutate] [--git-diff] [--bail] [--max-mutants <n>] [--min-score <n>] [--timeout-ms <ms>] [--max-t0-e2e <n>] [--config <json>] [--json]";

function parseArgs(argv) {
  const { help, values } = parseCliFlags(argv, {
    usage: VERIFY_USAGE,
    flags: {
      repo: { type: "string", default: process.cwd() },
      config: { type: "string", default: null },
      target: { type: "string", default: null },
      changed: { type: "string", default: null },
      tier: { type: "string", default: "T0", transform: (v) => String(v).toUpperCase() },
      base: { type: "string", default: "HEAD" },
      "max-t0-e2e": { key: "maxT0E2e", type: "number", default: 3 },
      strict: { type: "boolean", default: false },
      "tier2-strict": { key: "tier2Strict", type: "boolean", default: false },
      "fail-on-empty": { key: "failOnEmpty", type: "boolean", default: false },
      mutate: { type: "boolean", default: false },
      "git-diff": { key: "gitDiff", type: "boolean", default: false },
      bail: { type: "boolean", default: false },
      "max-mutants": { key: "maxMutants", type: "number", default: undefined },
      "min-score": { key: "minScore", type: "number", default: undefined },
      "timeout-ms": { key: "timeoutMs", type: "number", default: undefined },
      json: { type: "boolean", default: false }
    }
  });
  if (help) return { help: true };
  if (!["T0", "T1", "T2"].includes(values.tier)) {
    throw new CliUsageError(`Invalid --tier "${values.tier}". Expected T0, T1, or T2.`);
  }
  if (!Number.isInteger(values.maxT0E2e) || values.maxT0E2e < 0) {
    throw new CliUsageError(`Invalid --max-t0-e2e "${values.maxT0E2e}".`);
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

function resolveAuditTargetFiles(args, recon, projectCfg, precomputedFiles, selected) {
  const allRepoTests = [...recon.assets.unitTests, ...recon.assets.e2eSpecs];
  if (!args.target && !args.changed) {
    return allRepoTests;
  }
  const allRepoTestSet = new Set(allRepoTests);
  const lowerSet =
    process.platform === "win32" ? new Set(allRepoTests.map((t) => t.toLowerCase())) : null;
  const isKnownTest = (f) => (lowerSet ? lowerSet.has(f.toLowerCase()) : allRepoTestSet.has(f));

  const matched = new Set([
    ...selected.selectedUnitTests.map((x) => x.file),
    ...selected.selectedE2eSpecs.map((x) => x.file)
  ]);

  for (const csv of [args.target, args.changed]) {
    if (!csv) continue;
    const explicit = expandTargetPaths(args.repo, csv, precomputedFiles);
    for (const f of explicit) {
      if (isKnownTest(f)) matched.add(f);
    }
  }
  return [...matched];
}

function resolveMutationSourceTargets(selected, recon, projectCfg) {
  const allRepoTests = [...recon.assets.unitTests, ...recon.assets.e2eSpecs];
  const testSet = new Set(allRepoTests);
  const customExts = new Set(
    (projectCfg.adapters || []).flatMap((a) => (Array.isArray(a.extensions) ? a.extensions : []))
  );
  const isRustInlineTestSource = (f) =>
    /\.rs$/i.test(f) && !/(?:^|\/)tests\//i.test(f) && !/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.rs$/i.test(f);

  return selected.changedFiles.filter((f) => {
    const extLower = path.posix.extname(f).toLowerCase();
    if (!CODE_FILE_EXT_RE.test(f) && !customExts.has(extLower)) return false;
    return !testSet.has(f) || isRustInlineTestSource(f);
  });
}

export async function runCli(argv = []) {
  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      console.log(VERIFY_USAGE);
      return 0;
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      console.error(err.message);
      return err.exitCode;
    }
    throw err;
  }

  const projectCfg = loadProjectConfig(args.config, args.repo);
  const recon = detectRepoAssets(args.repo, { adapters: projectCfg.adapters });
  const precomputedFiles = getCachedRepoFiles(recon);

  // 1. 选测并执行
  const selected = selectTestsForRepo(args.repo, {
    tier: args.tier,
    base: args.base,
    changed: args.changed,
    target: args.target,
    directOnly: Boolean(args.target),
    maxT0E2e: args.maxT0E2e,
    configPath: args.config,
    projectConfig: projectCfg,
    recon,
    precomputedFiles
  });

  const emptySelection =
    selected.selectedUnitTests.length === 0 &&
    selected.selectedE2eSpecs.length === 0 &&
    selected.suggestedCommands.length === 0;

  let testsExitCode = 0;
  if (args.failOnEmpty && emptySelection) {
    testsExitCode = 3;
  } else {
    testsExitCode = runCommands(args.repo, selected.suggestedCommands, { quietStdout: args.json });
  }

  // 2. 反假绿静态审计
  const auditTargets = resolveAuditTargetFiles(args, recon, projectCfg, precomputedFiles, selected);
  const effectiveTier2Mode = args.tier2Strict ? "strict" : projectCfg.auditTests.tier2Mode || "warn";
  const auditReport = auditTestFiles(args.repo, auditTargets, {
    strict: args.strict,
    tier2Mode: effectiveTier2Mode,
    ignoreRules: projectCfg.auditTests.ignoreRules,
    ignorePaths: projectCfg.auditTests.ignorePaths,
    maxMockToAssertRatio: projectCfg.auditTests.maxMockToAssertRatio,
    minAssertsPerTest: projectCfg.auditTests.minAssertsPerTest
  });

  // 3. 可选增量微变异探针（仅当基线测试全部通过且开启 --mutate 时执行）
  let mutationSummary = {
    enabled: Boolean(args.mutate),
    skipped: false,
    reason: null,
    targets: [],
    results: []
  };

  if (args.mutate) {
    if (testsExitCode !== 0) {
      mutationSummary.skipped = true;
      mutationSummary.reason = testsExitCode === 3 ? "empty_selection" : "baseline_tests_failed";
    } else {
      const sourceTargets = resolveMutationSourceTargets(selected, recon, projectCfg);
      mutationSummary.targets = sourceTargets;
      if (sourceTargets.length === 0) {
        mutationSummary.skipped = true;
        mutationSummary.reason = "no_source_targets";
      } else {
        for (const sf of sourceTargets) {
          const mutRes = await runMutationProbeAsync({
            repoDir: args.repo,
            targetPath: sf,
            lines: null,
            gitDiff: args.gitDiff,
            base: args.base,
            maxMutants: args.maxMutants,
            minScore: args.minScore,
            timeoutMs: args.timeoutMs,
            configPath: args.config,
            bail: args.bail,
            run: true
          });
          mutationSummary.results.push(mutRes);
        }
      }
    }
  }

  const testsPassed = testsExitCode === 0;
  const auditPassed = auditReport.errors === 0;
  const mutationPassed =
    !args.mutate ||
    (testsPassed && mutationSummary.results.every((r) => r.exitCode === 0 || r.status === "EXCLUDED"));

  let exitCode = 0;
  if (testsExitCode === 3 && auditPassed) {
    exitCode = 3;
  } else if (testsExitCode !== 0 && testsExitCode !== 3) {
    exitCode = testsExitCode;
  } else if (!testsPassed || !auditPassed || !mutationPassed) {
    exitCode = 1;
  }

  const summary = {
    repo: recon.repoDir,
    tier: selected.tier,
    status: exitCode === 0 ? "PASS" : "FAIL",
    exitCode,
    select: {
      changedFiles: selected.changedFiles,
      selectedUnitTests: selected.selectedUnitTests,
      selectedE2eSpecs: selected.selectedE2eSpecs,
      suggestedCommands: selected.suggestedCommands,
      emptySelection,
      testsExitCode
    },
    auditTests: auditReport,
    mutation: mutationSummary
  };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `[verify] status=${summary.status}, tier=${summary.tier}, testsExit=${testsExitCode}, audit=${auditReport.status} (errors=${auditReport.errors}, warnings=${auditReport.warnings}), mutate=${args.mutate ? (mutationSummary.skipped ? `SKIP(${mutationSummary.reason})` : `${mutationSummary.results.filter((r) => r.exitCode === 0).length}/${mutationSummary.results.length} PASS`) : "OFF"}`
    );
    if (testsExitCode === 3) {
      console.error("[verify] ERR: 未匹配到任何关联测试或执行命令 (--fail-on-empty 触发退出码 3)。");
    }
    for (const f of auditReport.findings) {
      console.log(
        `  [${f.severity.toUpperCase()}][${f.supportTier}] ${f.rule} ${f.file}:${f.line} (${f.testName}) - ${f.message}`
      );
    }
    for (const mr of mutationSummary.results) {
      const scoreText = mr.mutationScore === null ? "N/A" : `${mr.mutationScore}%`;
      console.log(
        `  [MUTATE] ${mr.target}: status=${mr.status}, score=${scoreText}, killed=${mr.killed}, timeout=${mr.timeout}, survived=${mr.survived}, compileErr=${mr.compileErrors}`
      );
    }
  }

  return exitCode;
}

if (isCliEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (err) => {
      console.error(`[verify] 错误: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
