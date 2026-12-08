#!/usr/bin/env node
/**
 * 仓库与本地工具链诊断 CLI（doctor）。
 * 盘点目标仓库技术栈、测试资产、已装备的高阶质量工具（变异测试/性质测试/静态分析）
 * 及本机可用运行时，输出针对“单功能点验证”和“PR 门禁”的最短可执行命令。
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { readFlagValue, readInlineFlagValue } from "./lib/cli-args.mjs";
import { loadProjectConfig } from "./lib/config-loader.mjs";
import { detectRepoAssets, tryExecFile } from "./lib/repo-detect.mjs";
import { quoteShellArg } from "./lib/test-selector.mjs";

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    config: null,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") args.json = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = readInlineFlagValue(token, "--repo=");
    else if (token === "--config") {
      args.config = readFlagValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) args.config = readInlineFlagValue(token, "--config=");
    else if (token === "-h" || token === "--help") {
      console.log("Usage: node doctor.mjs --repo <dir> [--config <json>] [--json]");
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  args.repo = path.resolve(args.repo);
  return args;
}

function probeRuntimeAt(bin, probeArgs = ["--version"], cwd = process.cwd()) {
  let out = tryExecFile(bin, probeArgs, cwd);
  // Windows 下 mvn / gradle / flutter / bundle 等常以 .cmd / .bat 发布，需回退受限 shell 探测
  if (!out && process.platform === "win32" && /^[A-Za-z0-9._-]+$/.test(bin)) {
    const safeCmd = [bin, ...probeArgs].map((p) => (/^[A-Za-z0-9._-]+$/.test(p) ? p : quoteShellArg(p))).join(" ");
    const res = spawnSync(safeCmd, {
      cwd,
      encoding: "utf8",
      shell: true,
      timeout: 4000,
      windowsHide: true
    });
    if (res.status === 0) {
      out = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    }
  }
  if (!out) return { available: false, version: null };
  const firstLine = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return firstLine ? { available: true, version: firstLine } : { available: false, version: null };
}

const TIER1_STACKS = new Set([
  "Node.js",
  "TypeScript",
  "Frontend Web UI",
  "Desktop UI",
  "Playwright E2E",
  "Cypress E2E",
  "Vitest",
  "Jest",
  "Mocha",
  "AVA",
  "Bun Test",
  "Deno Test",
  "Python",
  "Go",
  "Rust (Cargo)"
]);

const INFRA_STACKS = new Set(["Docker"]);

const TIER2_NATIVE_HINTS = {
  "Java / Kotlin": "PITest (mvn pitest:mutationCoverage / ./gradlew pitest) + SpotBugs / ErrorProne",
  "C# / .NET": "Stryker.NET (dotnet stryker) + Roslyn Analyzers",
  PHP: "Infection (vendor/bin/infection) + PHPStan / Psalm",
  Ruby: "Mutant + RuboCop",
  Swift: "SwiftLint + swift test",
  Dart: "dart analyze",
  "Flutter / Dart": "flutter analyze",
  "C / C++": "clang-tidy + AddressSanitizer / UBSan"
};

function classifyStackTier(stack) {
  if (INFRA_STACKS.has(stack)) return "infra";
  return TIER1_STACKS.has(stack) ? "tier1" : "tier2";
}

function buildTierInfo(stacks, adapters = []) {
  const tier1 = [];
  const tier2 = [];
  const infra = [];
  const tier2NativeHints = [];
  for (const s of stacks) {
    const tier = classifyStackTier(s);
    if (tier === "tier1") {
      tier1.push(s);
    } else if (tier === "infra") {
      infra.push(s);
    } else {
      tier2.push(s);
      if (TIER2_NATIVE_HINTS[s]) {
        tier2NativeHints.push({ stack: s, tool: TIER2_NATIVE_HINTS[s] });
      }
    }
  }
  const adaptersWithoutTools = adapters.filter(
    (a) => a && a.name && !a.staticCommand && !a.mutationCommand && !TIER2_NATIVE_HINTS[a.name]
  );
  if (adaptersWithoutTools.length > 0) {
    tier2NativeHints.push({
      stack: adaptersWithoutTools.map((a) => a.name).join(", "),
      tool: "可在 test-catalog.config.json 配置 staticCommand / mutationCommand 接入项目原生工具"
    });
  }
  return {
    supportTiers: { tier1, tier2, infra },
    tier2NativeHints
  };
}

function buildSuggestions(recon, adapters = []) {
  const sampleTarget = recon.assets.unitTests[0] ? quoteShellArg(recon.assets.unitTests[0]) : "<targetFile>";
  const adapterMutations = adapters.map((a) => a.mutationCommand).filter(Boolean);
  const nativeUpgrades = [...new Set([...recon.qualityTools.mutationEngines.map((m) => m.command), ...adapterMutations])];
  return {
    singleFeatureLoop: [
      `test-catalog select --repo . --target ${sampleTarget} --run`,
      "test-catalog audit-tests --repo . --strict",
      "test-catalog mutate --target <sourceFile> --cmd \"<unitTestCmd>\" --git-diff --run"
    ],
    prGateLoop: [
      "test-catalog select --repo . --tier T1 --run",
      "test-catalog audit-tests --repo . --strict",
      "test-catalog blind-audit --repo . --out .tmp-blind-packet.md"
    ],
    nativeUpgrades
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const projectCfg = loadProjectConfig(args.config, args.repo);
  const recon = detectRepoAssets(args.repo, { adapters: projectCfg.adapters });
  const probeRuntime = (bin, probeArgs = ["--version"]) => probeRuntimeAt(bin, probeArgs, args.repo);

  const runtimes = {
    node: { available: true, version: process.version },
    git: probeRuntime("git", ["--version"])
  };

  if (recon.stacks.includes("Python")) {
    runtimes.python = probeRuntime("python", ["--version"]);
    if (!runtimes.python.available) runtimes.python = probeRuntime("python3", ["--version"]);
    runtimes.pytest = probeRuntime("pytest", ["--version"]);
    if (recon.pyPrefix.includes("uv")) runtimes.uv = probeRuntime("uv", ["--version"]);
    if (recon.pyPrefix.includes("poetry")) runtimes.poetry = probeRuntime("poetry", ["--version"]);
  }
  if (recon.stacks.includes("Go")) runtimes.go = probeRuntime("go", ["version"]);
  if (recon.stacks.includes("Rust (Cargo)")) runtimes.cargo = probeRuntime("cargo", ["--version"]);
  if (recon.stacks.includes("PHP")) runtimes.php = probeRuntime("php", ["-v"]);
  if (recon.stacks.includes("Ruby")) {
    runtimes.ruby = probeRuntime("ruby", ["-v"]);
    runtimes.bundle = probeRuntime("bundle", ["-v"]);
  }
  if (recon.stacks.includes("Java / Kotlin")) {
    runtimes.mvn = probeRuntime("mvn", ["-v"]);
    runtimes.gradle = probeRuntime("gradle", ["-v"]);
  }
  if (recon.stacks.includes("C# / .NET")) runtimes.dotnet = probeRuntime("dotnet", ["--version"]);
  if (recon.stacks.includes("Bun Test")) runtimes.bun = probeRuntime("bun", ["--version"]);
  if (recon.stacks.includes("Deno Test")) runtimes.deno = probeRuntime("deno", ["--version"]);
  if (recon.stacks.includes("Dart") || recon.stacks.includes("Flutter / Dart")) {
    runtimes.dart = probeRuntime("dart", ["--version"]);
    if (recon.stacks.includes("Flutter / Dart")) {
      runtimes.flutter = probeRuntime("flutter", ["--version"]);
    }
  }
  if (recon.stacks.includes("Swift")) runtimes.swift = probeRuntime("swift", ["--version"]);
  if (recon.stacks.includes("C / C++")) {
    runtimes.ctest = probeRuntime("ctest", ["--version"]);
    runtimes.cppCompiler = probeRuntime("g++", ["--version"]);
    if (!runtimes.cppCompiler.available) runtimes.cppCompiler = probeRuntime("clang++", ["--version"]);
  }

  const recommendations = buildSuggestions(recon, projectCfg.adapters);
  const { supportTiers, tier2NativeHints } = buildTierInfo(recon.stacks, projectCfg.adapters);

  const report = {
    repo: recon.repoDir,
    projectName: recon.projectName,
    configPath: projectCfg.configPath ? projectCfg.configPath.replace(/\\/g, "/") : null,
    stacks: recon.stacks,
    supportTiers,
    tier2NativeHints,
    packageManager: recon.packageManager,
    assetsSummary: {
      totalFiles: recon.assets.totalScannedFiles,
      unitTests: recon.assets.unitTests.length,
      e2eSpecs: recon.assets.e2eSpecs.length,
      workflows: recon.workflows.length
    },
    qualityTools: recon.qualityTools,
    runtimes,
    recommendations
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`[doctor] 项目: ${report.projectName} (${report.repo})`);
  console.log(`  技术栈: ${report.stacks.join(", ") || "通用/待识别"} | 包管理: ${report.packageManager}`);
  const infraText = supportTiers.infra.length > 0 ? ` | 基础设施=[${supportTiers.infra.join(", ")}]` : "";
  console.log(
    `  支持分级: Tier 1 (深度强门禁)=[${supportTiers.tier1.join(", ") || "无"}] | Tier 2 (轻量启发式)=[${supportTiers.tier2.join(", ") || "无"}]${infraText}`
  );
  if (tier2NativeHints.length > 0) {
    console.log("  Tier 2 原生工具链建议:");
    for (const h of tier2NativeHints) {
      console.log(`    - ${h.stack}: ${h.tool}`);
    }
  }
  console.log(
    `  资产计数: 单测=${report.assetsSummary.unitTests}, E2E=${report.assetsSummary.e2eSpecs}, CI=${report.assetsSummary.workflows}`
  );
  console.log(
    `  高阶工具: 变异=${recon.qualityTools.mutationEngines.map((x) => x.name).join(", ") || "未装配(可用内置 mutate)"}, 性质测试=${recon.qualityTools.propertyTesting.map((x) => x.name).join(", ") || "未装配"}, 静态分析=${recon.qualityTools.staticAnalyzers.map((x) => x.name).join(", ") || "未装配"}`
  );
  console.log("  推荐工作流（单功能点闭环）:");
  for (const cmd of recommendations.singleFeatureLoop) {
    console.log(`    $ ${cmd}`);
  }
  console.log("  推荐工作流（PR 与独立盲审）:");
  for (const cmd of recommendations.prGateLoop) {
    console.log(`    $ ${cmd}`);
  }
}

try {
  main();
} catch (err) {
  console.error(`[doctor] 错误: ${err?.message || err}`);
  process.exit(1);
}
