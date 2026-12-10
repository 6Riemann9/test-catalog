#!/usr/bin/env node
/**
 * 反假绿静态测试审计 CLI（audit-tests）。
 * 支持按仓库全量、按 --changed 变更、或按 --target 单功能点查找关联测试并审计 FG01–FG07。
 */

import path from "node:path";
import { readFlagValue, readInlineFlagValue } from "./lib/cli-args.mjs";
import { loadProjectConfig } from "./lib/config-loader.mjs";
import { detectRepoAssets, getCachedRepoFiles } from "./lib/repo-detect.mjs";
import { auditTestFiles, formatAuditReportAsSarif } from "./lib/test-auditor.mjs";
import { expandTargetPaths, selectTestsForRepo } from "./lib/test-selector.mjs";

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    target: null,
    changed: null,
    base: "HEAD",
    config: null,
    strict: false,
    tier2Strict: false,
    json: false,
    format: "text"
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--strict") args.strict = true;
    else if (token === "--tier2-strict") args.tier2Strict = true;
    else if (token === "--json") {
      args.json = true;
      args.format = "json";
    } else if (token === "--format") {
      args.format = readFlagValue(argv, i, "--format").toLowerCase();
      i += 1;
    } else if (token.startsWith("--format=")) {
      args.format = readInlineFlagValue(token, "--format=").toLowerCase();
    } else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = readInlineFlagValue(token, "--repo=");
    else if (token === "--target") {
      args.target = readFlagValue(argv, i, "--target");
      i += 1;
    } else if (token.startsWith("--target=")) args.target = readInlineFlagValue(token, "--target=");
    else if (token === "--changed") {
      args.changed = readFlagValue(argv, i, "--changed");
      i += 1;
    } else if (token.startsWith("--changed=")) args.changed = readInlineFlagValue(token, "--changed=");
    else if (token === "--base") {
      args.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) args.base = readInlineFlagValue(token, "--base=");
    else if (token === "--config") {
      args.config = readFlagValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) args.config = readInlineFlagValue(token, "--config=");
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node audit-tests.mjs --repo <dir> [--target <csvPaths>] [--changed <csvPaths>] [--base <gitRef>] [--config <json>] [--strict] [--tier2-strict] [--json] [--format <text|json|sarif>]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  if (!["text", "json", "sarif"].includes(args.format)) {
    console.error(`Unsupported --format value: ${args.format} (expected text, json, or sarif)`);
    process.exit(1);
  }
  args.repo = path.resolve(args.repo);
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const projectCfg = loadProjectConfig(args.config, args.repo);
  const recon = detectRepoAssets(args.repo, { adapters: projectCfg.adapters });
  const allRepoTests = [...recon.assets.unitTests, ...recon.assets.e2eSpecs];
  const allRepoTestSet = new Set(allRepoTests);

  let targetTestFiles = allRepoTests;
  const precomputedFiles = getCachedRepoFiles(recon);
  if (args.target) {
    const explicit = expandTargetPaths(args.repo, args.target, precomputedFiles);
    const lowerSet =
      process.platform === "win32" ? new Set(allRepoTests.map((t) => t.toLowerCase())) : null;
    const isKnownTest = (f) =>
      lowerSet ? lowerSet.has(f.toLowerCase()) : allRepoTestSet.has(f);

    const directTests = explicit.filter(isKnownTest);
    const nonTests = explicit.filter((f) => !isKnownTest(f));
    const matched = new Set(directTests);
    if (nonTests.length > 0) {
      const selectedT0 = selectTestsForRepo(args.repo, {
        tier: "T0",
        changed: nonTests.join(","),
        configPath: args.config,
        projectConfig: projectCfg,
        recon,
        precomputedFiles,
        directOnly: true
      });
      for (const item of [...selectedT0.selectedUnitTests, ...selectedT0.selectedE2eSpecs]) {
        matched.add(item.file);
      }
    }
    targetTestFiles = [...matched].sort();
  } else if (args.changed) {
    const selected = selectTestsForRepo(args.repo, {
      tier: "T0",
      base: args.base,
      changed: args.changed,
      configPath: args.config,
      projectConfig: projectCfg,
      recon,
      precomputedFiles
    });
    targetTestFiles = [...selected.selectedUnitTests, ...selected.selectedE2eSpecs].map((x) => x.file);
  }

  const effectiveTier2Mode = args.tier2Strict ? "strict" : projectCfg.auditTests.tier2Mode || "warn";
  const report = auditTestFiles(args.repo, targetTestFiles, {
    strict: args.strict,
    tier2Mode: effectiveTier2Mode,
    ignoreRules: projectCfg.auditTests.ignoreRules,
    ignorePaths: projectCfg.auditTests.ignorePaths,
    maxMockToAssertRatio: projectCfg.auditTests.maxMockToAssertRatio,
    minAssertsPerTest: projectCfg.auditTests.minAssertsPerTest
  });

  if ((args.target || args.changed) && report.scannedFiles === 0) {
    report.warning = "未匹配到与目标关联的测试文件，请核查是否缺少测试覆盖。";
  }

  if (args.format === "sarif") {
    console.log(JSON.stringify(formatAuditReportAsSarif(report), null, 2));
  } else if (args.format === "json" || args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[audit-tests] status=${report.status}, files=${report.scannedFiles}, tests=${report.scannedTests}, errors=${report.errors}, warnings=${report.warnings}, ignored=${report.ignoredCount}`
    );
    if (report.tierSummary?.tier2Files > 0 && effectiveTier2Mode !== "strict") {
      console.log(
        `[audit-tests] 提示: 含 ${report.tierSummary.tier2Files} 份 Tier 2 启发式栈文件（默认 warn 非阻断；如需强阻断可传 --tier2-strict 或配置 auditTests.tier2Mode="strict"）。`
      );
    }
    if (report.warning) {
      console.warn(`[audit-tests] WARN: ${report.warning}`);
    }
    for (const f of report.findings) {
      console.log(
        `  [${f.severity.toUpperCase()}][${f.supportTier}] ${f.rule} ${f.file}:${f.line} (${f.testName}) - ${f.message}`
      );
    }
  }

  if (report.errors > 0) {
    process.exit(1);
  }
}

try {
  main();
} catch (err) {
  console.error(`[audit-tests] 错误: ${err?.message || err}`);
  process.exit(1);
}
