#!/usr/bin/env node
/**
 * 反假绿静态测试审计 CLI（audit-tests）。
 * 支持按仓库全量、按 --changed 变更、或按 --target 单功能点查找关联测试并审计 FG01–FG07。
 */

import path from "node:path";
import { CliUsageError, parseCliFlags } from "./lib/cli-args.mjs";
import { loadProjectConfig } from "./lib/config-loader.mjs";
import { detectRepoAssets, getCachedRepoFiles } from "./lib/repo-detect.mjs";
import { auditTestFiles, formatAuditReportAsSarif } from "./lib/test-auditor.mjs";
import { expandTargetPaths, selectTestsForRepo } from "./lib/test-selector.mjs";
import { isCliEntry } from "./lib/text-lines.mjs";

const AUDIT_USAGE =
  "Usage: node audit-tests.mjs --repo <dir> [--target <csvPaths>] [--changed <csvPaths>] [--base <gitRef>] [--config <json>] [--strict] [--tier2-strict] [--json] [--format <text|json|sarif>]";

function parseArgs(argv) {
  const { help, values } = parseCliFlags(argv, {
    usage: AUDIT_USAGE,
    flags: {
      repo: { type: "string", default: process.cwd() },
      target: { type: "string", default: null },
      changed: { type: "string", default: null },
      base: { type: "string", default: "HEAD" },
      config: { type: "string", default: null },
      strict: { type: "boolean", default: false },
      "tier2-strict": { key: "tier2Strict", type: "boolean", default: false },
      json: { type: "boolean", default: false },
      format: { type: "string", default: "text", transform: (v) => String(v).toLowerCase() }
    }
  });
  if (help) return { help: true };
  const format = values.json ? "json" : values.format;
  if (!["text", "json", "sarif"].includes(format)) {
    throw new CliUsageError(`Unsupported --format value: ${format} (expected text, json, or sarif)`);
  }
  return {
    help: false,
    ...values,
    format,
    repo: path.resolve(values.repo)
  };
}

export async function runCli(argv = []) {
  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      console.log(AUDIT_USAGE);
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

  return report.errors > 0 ? 1 : 0;
}

if (isCliEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (err) => {
      console.error(`[audit-tests] 错误: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
