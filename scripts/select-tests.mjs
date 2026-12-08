#!/usr/bin/env node
/**
 * 基于 Git 变更半径与源码标注（@T0/@T1/@R0/@covers/import）的定向选测 CLI。
 * 真正解决“改一行局部代码误跑全量 E2E”的问题。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { detectRepoAssets, tryExecFile } from "./lib/repo-detect.mjs";

/**
 * 解析 CLI 参数
 */
function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    tier: "T0",
    base: "HEAD",
    changed: null,
    maxT0E2e: 3,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") args.json = true;
    else if (token === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "--tier" && argv[i + 1]) args.tier = argv[++i].toUpperCase();
    else if (token.startsWith("--tier=")) args.tier = token.slice("--tier=".length).toUpperCase();
    else if (token === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (token.startsWith("--base=")) args.base = token.slice("--base=".length);
    else if (token === "--changed" && argv[i + 1]) args.changed = argv[++i];
    else if (token.startsWith("--changed=")) args.changed = token.slice("--changed=".length);
    else if (token === "--max-t0-e2e" && argv[i + 1]) args.maxT0E2e = Number(argv[++i]);
    else if (token.startsWith("--max-t0-e2e=")) {
      args.maxT0E2e = Number(token.slice("--max-t0-e2e=".length));
    } else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node select-tests.mjs --repo <dir> [--tier T0|T1|T2] [--base <gitRef>] [--changed <csvPaths>] [--max-t0-e2e <n>] [--json]"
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

/**
 * 归一化路径并提取核心文件主干名（移除 .test/.spec/test_/_test 及扩展名）
 * @param {string} relPath 仓库相对路径
 * @returns {string} 去装饰后的文件主干名（小写）
 */
function normalizeStem(relPath) {
  let base = path.posix.basename(relPath).toLowerCase();
  base = base.replace(/\.(?:test|spec|e2e)\.[^.]+$/, "");
  base = base.replace(/^test_/, "").replace(/_(?:test|e2e)\.[^.]+$/, "");
  base = base.replace(/\.[^.]+$/, "");
  return base;
}

/**
 * 收集当前仓库变更文件（支持 --changed 手动覆盖或 git diff + git status）
 * @param {string} repoDir 仓库根目录
 * @param {string} baseRef Git 基准引用
 * @param {string | null} changedCsv 逗号分隔变更路径
 * @returns {string[]} 规范化后的变更文件路径集合
 */
function collectChangedFiles(repoDir, baseRef, changedCsv) {
  if (changedCsv) {
    return [
      ...new Set(
        changedCsv
          .split(",")
          .map((s) => s.trim().replace(/\\/g, "/"))
          .filter(Boolean)
      )
    ].sort();
  }

  const changed = new Set();
  const inside = tryExecFile("git", ["rev-parse", "--is-inside-work-tree"], repoDir);
  if (inside !== "true") {
    return [];
  }

  // 1. 若存在有效基准引用则提取 diff
  const hasBase = tryExecFile("git", ["rev-parse", "--verify", baseRef], repoDir);
  if (hasBase) {
    const diffOut = tryExecFile(
      "git",
      ["-c", "core.quotepath=false", "diff", "--name-only", baseRef],
      repoDir
    );
    for (const line of diffOut.split(/\r?\n/)) {
      if (line.trim()) changed.add(line.trim().replace(/\\/g, "/"));
    }
  }

  // 2. 合并工作区与暂存区状态（兼容未提交新文件及初始仓无 HEAD 的情况）
  try {
    const rawStatus = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all", "-z"],
      {
        cwd: repoDir,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"]
      }
    ).toString("utf8");
    for (const entry of rawStatus.split("\0")) {
      if (!entry || entry.length < 4) continue;
      // porcelain v1 -z 格式："XY path" 或重命名后两条记录
      const candidate = entry.slice(3).trim();
      if (candidate) changed.add(candidate.replace(/\\/g, "/"));
    }
  } catch {
    // 忽略状态读取异常
  }

  return [...changed].sort();
}

/**
 * 解析测试文件中的元数据标签与相对 import 引用的目标路径
 * @param {string} repoDir 仓库根目录
 * @param {string} relFile 测试文件相对路径
 */
function inspectTestFile(repoDir, relFile) {
  let content = "";
  try {
    content = fs.readFileSync(path.join(repoDir, relFile), "utf8").slice(0, 65536);
  } catch {
    return { tags: new Set(), covers: [], imports: [], caseIds: [] };
  }

  const tags = new Set();
  for (const m of content.matchAll(/@(?:T[0-3]|R[0-3])\b/g)) {
    tags.add(m[0].slice(1));
  }

  const caseIds = [];
  for (const m of content.matchAll(/@((?:TC|LIVE|MAN)-[A-Za-z0-9_-]+)/g)) {
    caseIds.push(m[1]);
  }

  const covers = [];
  for (const m of content.matchAll(/@covers\s+([^\s*]+)/g)) {
    covers.push(m[1].replace(/\\/g, "/"));
  }

  const imports = [];
  const fileDir = path.posix.dirname(relFile);
  for (const m of content.matchAll(/(?:from|require\s*\()\s*["'](\.[^"']+)["']/g)) {
    const resolved = path.posix.normalize(path.posix.join(fileDir, m[1]));
    imports.push(resolved.replace(/\.[^.]+$/, ""));
  }

  return { tags, covers, imports, caseIds: [...new Set(caseIds)] };
}

/**
 * 计算单份测试文件对当前变更集合的命中原因
 */
function scoreTestMatch(repoDir, relFile, isE2e, changedFiles, changedStems, changedNoExt) {
  const meta = inspectTestFile(repoDir, relFile);
  const reasons = [];

  if (changedFiles.includes(relFile)) {
    reasons.push("changed-test-file");
  }

  const stem = normalizeStem(relFile);
  if (stem && changedStems.has(stem)) {
    reasons.push(`stem-match:${stem}`);
  }

  for (const imp of meta.imports) {
    if (changedNoExt.has(imp) || changedNoExt.has(`${imp}/index`)) {
      reasons.push(`import-match:${imp}`);
      break;
    }
  }

  for (const cov of meta.covers) {
    if (
      changedFiles.some(
        (cf) => cf === cov || cf.startsWith(cov.replace(/\/+$/, "") + "/") || cf.includes(cov)
      )
    ) {
      reasons.push(`covers:${cov}`);
      break;
    }
  }

  for (const tag of meta.tags) {
    if (tag === "T0" || tag === "R0" || tag === "T1") {
      reasons.push(`tag:@${tag}`);
    }
  }

  return {
    file: relFile,
    kind: isE2e ? "e2e" : "unit",
    tags: [...meta.tags],
    caseIds: meta.caseIds,
    reasons
  };
}

/**
 * 依项目真实栈生成可直接执行的定向/分级命令列表
 */
function buildSuggestedCommands(recon, tier, selectedUnit, selectedE2e) {
  const cmds = [];
  const pmExec = recon.packageManager === "npm" ? "npx" : `${recon.packageManager} exec`;
  const unitFiles = selectedUnit.map((x) => x.file);
  const e2eFiles = selectedE2e.map((x) => x.file);

  // 1. L0 静态检查
  if (recon.commands.l0Static.length > 0) {
    if (tier === "T0") {
      cmds.push(recon.commands.l0Static[0]);
    } else {
      cmds.push(...recon.commands.l0Static);
    }
  }

  // 2. 单元与集成测试命令
  if (tier === "T0") {
    if (unitFiles.length > 0) {
      const jsUnitFiles = unitFiles.filter((f) => /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f));
      const pyUnitFiles = unitFiles.filter((f) => f.endsWith(".py"));
      if (jsUnitFiles.length > 0) {
        if (recon.jsRunners.includes("vitest")) {
          cmds.push(`${pmExec} vitest run ${jsUnitFiles.join(" ")}`);
        } else if (recon.jsRunners.includes("jest")) {
          cmds.push(`${pmExec} jest ${jsUnitFiles.join(" ")}`);
        } else {
          cmds.push(`node --test ${jsUnitFiles.join(" ")}`);
        }
      }
      if (pyUnitFiles.length > 0) {
        cmds.push(`pytest ${pyUnitFiles.join(" ")}`);
      }
      if (jsUnitFiles.length === 0 && pyUnitFiles.length === 0 && recon.commands.l1l2Unit[0]) {
        cmds.push(recon.commands.l1l2Unit[0]);
      }
    }
  } else {
    cmds.push(...recon.commands.l1l2Unit);
  }

  // 3. E2E 定向/分级命令
  if (e2eFiles.length > 0) {
    if (tier === "T2" && recon.commands.l3E2e.length > 0) {
      cmds.push(...recon.commands.l3E2e);
    } else if (recon.jsRunners.includes("playwright") || e2eFiles.some((f) => f.endsWith(".ts") || f.endsWith(".js"))) {
      cmds.push(`${pmExec} playwright test ${e2eFiles.join(" ")}`);
    } else if (recon.jsRunners.includes("cypress")) {
      cmds.push(`${pmExec} cypress run --spec ${e2eFiles.join(",")}`);
    } else if (recon.commands.l3E2e[0]) {
      cmds.push(recon.commands.l3E2e[0]);
    }
  }

  if (tier === "T1" && recon.commands.smokeBuild.length > 0) {
    cmds.push(recon.commands.smokeBuild[0]);
  }

  return [...new Set(cmds)];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const recon = detectRepoAssets(args.repo);
  const changedFiles = collectChangedFiles(args.repo, args.base, args.changed);
  const changedStems = new Set(changedFiles.map(normalizeStem).filter(Boolean));
  const changedNoExt = new Set(changedFiles.map((f) => f.replace(/\.[^.]+$/, "")));

  const unitScored = recon.assets.unitTests.map((f) =>
    scoreTestMatch(args.repo, f, false, changedFiles, changedStems, changedNoExt)
  );
  const e2eScored = recon.assets.e2eSpecs.map((f) =>
    scoreTestMatch(args.repo, f, true, changedFiles, changedStems, changedNoExt)
  );

  let selectedUnit = [];
  let selectedE2e = [];

  if (args.tier === "T0") {
    const directHits = (r) =>
      r.reasons.some(
        (msg) =>
          msg === "changed-test-file" ||
          msg.startsWith("stem-match:") ||
          msg.startsWith("import-match:") ||
          msg.startsWith("covers:")
      );

    selectedUnit = unitScored.filter((r) => directHits(r) || r.reasons.includes("tag:@T0"));

    // 针对 E2E：优先取命中变更的文件，不足时仅保留显式 @T0 标签，严格受 maxT0E2e 上限控制
    const e2eDirect = e2eScored.filter((r) => directHits(r));
    const e2eTaggedT0 = e2eScored.filter((r) => !directHits(r) && r.reasons.includes("tag:@T0"));
    selectedE2e = [...e2eDirect, ...e2eTaggedT0].slice(0, args.maxT0E2e);
  } else if (args.tier === "T1") {
    selectedUnit = unitScored;
    selectedE2e = e2eScored.filter(
      (r) =>
        r.reasons.some(
          (msg) =>
            msg === "changed-test-file" ||
            msg.startsWith("stem-match:") ||
            msg.startsWith("import-match:") ||
            msg.startsWith("covers:") ||
            msg === "tag:@T0" ||
            msg === "tag:@T1" ||
            msg === "tag:@R0"
        )
    );
  } else {
    selectedUnit = unitScored;
    selectedE2e = e2eScored;
  }

  const suggestedCommands = buildSuggestedCommands(recon, args.tier, selectedUnit, selectedE2e);

  const output = {
    repo: recon.repoDir,
    tier: args.tier,
    packageManager: recon.packageManager,
    changedFiles,
    selectedUnitTests: selectedUnit,
    selectedE2eSpecs: selectedE2e,
    suggestedCommands
  };

  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  console.log(`[select-tests] tier=${args.tier}, changed=${changedFiles.length}, unit=${selectedUnit.length}, e2e=${selectedE2e.length}`);
  if (changedFiles.length > 0) {
    console.log(`  变更文件: ${changedFiles.slice(0, 10).join(", ")}${changedFiles.length > 10 ? " ..." : ""}`);
  }
  if (selectedUnit.length > 0) {
    console.log("  选中单测:");
    for (const u of selectedUnit) {
      console.log(`    - ${u.file} (${u.reasons.join(", ") || "tier-all"})`);
    }
  }
  if (selectedE2e.length > 0) {
    console.log("  选中 E2E:");
    for (const e of selectedE2e) {
      console.log(`    - ${e.file} (${e.reasons.join(", ") || "tier-all"})`);
    }
  }
  console.log("  建议执行命令:");
  if (suggestedCommands.length === 0) {
    console.log("    (未命中特定测试文件；若改动非测试相关文件请仅跑 L0 静态检查)");
  } else {
    for (const cmd of suggestedCommands) {
      console.log(`    $ ${cmd}`);
    }
  }
}

main();
