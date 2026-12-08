#!/usr/bin/env node
/**
 * 基于 Git 变更半径与源码标注（@T0/@T1/@R0/@covers/import）的定向选测与执行 CLI。
 * 特性：
 * - 修复 git status --porcelain -z 重命名双路径切片截断 Bug
 * - 仅解析真实注释与测试声明中的标签，绝不误抓测试夹具字符串
 * - 正确调度 Cypress / Playwright / 多语言混合测试与带空格/括号的安全 Shell 引号路径
 * - 支持 --run 直接顺序执行选中命令并透传真实退出码
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { detectRepoAssets, enumerateRepoFiles, tryExecFile } from "./lib/repo-detect.mjs";

const GENERIC_STEMS = new Set([
  "index",
  "main",
  "app",
  "page",
  "route",
  "layout",
  "utils",
  "helpers",
  "types",
  "config",
  "mod",
  "lib"
]);

const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|swift|dart)$/i;

/**
 * 安全读取命令行选项值
 */
function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (!next || next.startsWith("-")) {
    console.error(`Missing or invalid value for ${flagName} (got "${next || ""}")`);
    process.exit(1);
  }
  return next;
}

/**
 * 解析命令行参数
 */
function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    tier: "T0",
    base: "HEAD",
    changed: null,
    maxT0E2e: 3,
    run: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") args.json = true;
    else if (token === "--run") args.run = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "--tier") {
      args.tier = readFlagValue(argv, i, "--tier").toUpperCase();
      i += 1;
    } else if (token.startsWith("--tier=")) args.tier = token.slice("--tier=".length).toUpperCase();
    else if (token === "--base") {
      args.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) args.base = token.slice("--base=".length);
    else if (token === "--changed") {
      args.changed = readFlagValue(argv, i, "--changed");
      i += 1;
    } else if (token.startsWith("--changed=")) args.changed = token.slice("--changed=".length);
    else if (token === "--max-t0-e2e") {
      args.maxT0E2e = Number(readFlagValue(argv, i, "--max-t0-e2e"));
      i += 1;
    } else if (token.startsWith("--max-t0-e2e=")) {
      args.maxT0E2e = Number(token.slice("--max-t0-e2e=".length));
    } else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node select-tests.mjs --repo <dir> [--tier T0|T1|T2] [--base <gitRef>] [--changed <csvPaths>] [--max-t0-e2e <n>] [--run] [--json]"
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
 * 对路径按安全 Shell 参数规则加引号（保护空格、括号及中文字符）
 */
function quoteShellArg(arg) {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * 归一化路径并提取核心文件主干名（移除 .test/.spec/Tests/Spec 及扩展名）
 */
function normalizeStem(relPath) {
  let base = path.posix.basename(relPath);
  base = base.replace(/\.(?:test|spec|e2e|cy)\.[^.]+$/i, "");
  base = base.replace(/(?:Tests?|Spec)\.(?:java|kt|cs|swift)$/i, "");
  base = base.replace(/^test_/i, "").replace(/_(?:test|e2e)\.[^.]+$/i, "");
  base = base.replace(/\.[^.]+$/, "");
  return base.toLowerCase();
}

/**
 * 仅剥除真正的源码扩展名，保留 .service / .controller 等语义后缀
 */
function stripCodeExtension(relPath) {
  return relPath.replace(CODE_EXT_RE, "");
}

/**
 * 收集当前仓库变更文件，正确处理 git status --porcelain -z 下重命名/复制的连续双路径记录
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

    const tokens = rawStatus.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const primaryPath = entry.slice(3).trim();
      if (primaryPath) changed.add(primaryPath.replace(/\\/g, "/"));

      // 在 -z 模式下，R（重命名）与 C（复制）紧随的第二条记录直接是源路径，不带 3 字符状态前缀
      if (xy.includes("R") || xy.includes("C")) {
        const secondaryPath = tokens[i + 1];
        if (secondaryPath && secondaryPath.trim()) {
          changed.add(secondaryPath.trim().replace(/\\/g, "/"));
        }
        i += 1;
      }
    }
  } catch {
    // 忽略状态读取异常
  }

  return [...changed].sort();
}

/**
 * 解析测试文件中的元数据标签与相对 import 引用的目标路径（跳过字符串夹具，仅扫注释与测试声明行）
 */
function inspectTestFile(repoDir, relFile) {
  let content = "";
  try {
    content = fs.readFileSync(path.join(repoDir, relFile), "utf8").slice(0, 65536);
  } catch {
    return { tags: new Set(), covers: [], imports: [], caseIds: [] };
  }

  const tags = new Set();
  const caseIds = [];
  const covers = [];

  for (const line of content.split(/\r?\n/)) {
    // 仅从测试声明行或以 @ 开头的注释注解行抽取标签，防止普通说明性注释里的 "@T0" 误触发
    const isTagComment = /^\s*(?:\/\/|#|\/\*+|\*)\s*@[A-Za-z0-9_-]+/.test(line);
    const isTestDecl = /^\s*(?:export\s+)?(?:async\s+)?(?:(?:test|it|describe)\b|def\s+test_|func\s+Test|#\[test\])/.test(
      line
    );
    if (!isTagComment && !isTestDecl) continue;

    for (const m of line.matchAll(/@(?:T[0-3]|R[0-3])\b/g)) {
      tags.add(m[0].slice(1));
    }
    for (const m of line.matchAll(/@((?:TC|LIVE|MAN)-[A-Za-z0-9_-]+)/g)) {
      caseIds.push(m[1]);
    }
    const covMatch = /@covers\s+([^\r\n]+)/.exec(line);
    if (covMatch) {
      const tail = covMatch[1]
        .replace(/\*\/.*$/, "")
        .replace(/["'`]/g, "")
        .split(/[\s,，]+/);
      for (const item of tail) {
        if (!item) continue;
        if (item.startsWith("@")) break;
        if (/[./\\]/.test(item)) {
          covers.push(item.replace(/\\/g, "/").replace(/\/+$/, ""));
        }
      }
    }
  }

  const imports = [];
  const fileDir = path.posix.dirname(relFile);
  for (const m of content.matchAll(/(?:from|require\s*\(|import\s*\()\s*["'](\.[^"']+)["']/g)) {
    const resolved = path.posix.normalize(path.posix.join(fileDir, m[1]));
    imports.push(stripCodeExtension(resolved));
  }

  return { tags, covers: [...new Set(covers)], imports, caseIds: [...new Set(caseIds)] };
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
  if (stem && !GENERIC_STEMS.has(stem) && changedStems.has(stem)) {
    reasons.push(`stem-match:${stem}`);
  }

  for (const imp of meta.imports) {
    if (changedNoExt.has(imp) || changedNoExt.has(`${imp}/index`)) {
      reasons.push(`import-match:${imp}`);
      break;
    }
  }

  for (const cov of meta.covers) {
    const covNoExt = stripCodeExtension(cov);
    if (
      changedFiles.some(
        (cf) =>
          cf === cov ||
          cf.startsWith(`${cov}/`) ||
          stripCodeExtension(cf) === covNoExt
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
 * 解析包管理器对应的二进制前缀（兼容 npm / pnpm / yarn v1 / bun）
 */
function resolveRunnerPrefix(pm) {
  if (pm === "pnpm") return "pnpm exec";
  if (pm === "bun") return "bunx";
  return "npx";
}

/**
 * 依项目真实栈生成可直接执行的定向/分级命令列表（混合语言仓互不吞没，安全加引号）
 */
function buildSuggestedCommands(recon, tier, selectedUnit, selectedE2e) {
  const cmds = [];
  const pmExec = resolveRunnerPrefix(recon.packageManager);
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

  // 2. 单元与集成测试命令（按语言独立生成，防止混合仓互相遮蔽）
  if (tier === "T0") {
    if (unitFiles.length > 0) {
      const jsUnitFiles = unitFiles.filter((f) => /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f));
      const pyUnitFiles = unitFiles.filter((f) => f.endsWith(".py"));
      const goUnitFiles = unitFiles.filter((f) => f.endsWith("_test.go"));
      const rsUnitFiles = unitFiles.filter((f) => f.endsWith(".rs"));

      if (jsUnitFiles.length > 0) {
        const quoted = jsUnitFiles.map(quoteShellArg).join(" ");
        if (recon.jsRunners.includes("vitest")) {
          cmds.push(`${pmExec} vitest run ${quoted}`);
        } else if (recon.jsRunners.includes("jest")) {
          cmds.push(`${pmExec} jest ${quoted}`);
        } else {
          cmds.push(`node --test ${quoted}`);
        }
      }

      if (pyUnitFiles.length > 0) {
        cmds.push(`pytest ${pyUnitFiles.map(quoteShellArg).join(" ")}`);
      }

      if (goUnitFiles.length > 0) {
        const allFiles = enumerateRepoFiles(recon.repoDir).files;
        const goModDirs = allFiles
          .filter((f) => path.posix.basename(f) === "go.mod")
          .map((f) => path.posix.dirname(f))
          .sort((a, b) => b.length - a.length);

        const byMod = new Map();
        for (const gf of goUnitFiles) {
          const gfDir = path.posix.dirname(gf);
          const ownerMod =
            goModDirs.find((md) => md === "." || gfDir === md || gfDir.startsWith(`${md}/`)) || ".";
          if (!byMod.has(ownerMod)) byMod.set(ownerMod, new Set());
          const relPkg = ownerMod === "." ? gfDir : path.posix.relative(ownerMod, gfDir) || ".";
          byMod.get(ownerMod).add(relPkg === "." ? "." : `./${relPkg}`);
        }
        for (const [modDir, pkgs] of byMod.entries()) {
          const pkgArgs = [...pkgs].map(quoteShellArg).join(" ");
          if (modDir === ".") {
            cmds.push(`go test ${pkgArgs}`);
          } else {
            cmds.push(`go -C ${quoteShellArg(modDir)} test ${pkgArgs}`);
          }
        }
      }

      if (rsUnitFiles.length > 0) {
        for (const rf of rsUnitFiles) {
          const stem = path.posix.basename(rf, ".rs");
          cmds.push(`cargo test --test ${quoteShellArg(stem)}`);
        }
      }

      if (
        jsUnitFiles.length === 0 &&
        pyUnitFiles.length === 0 &&
        goUnitFiles.length === 0 &&
        rsUnitFiles.length === 0 &&
        recon.commands.l1l2Unit[0]
      ) {
        cmds.push(recon.commands.l1l2Unit[0]);
      }
    }
  } else {
    cmds.push(...recon.commands.l1l2Unit);
  }

  // 3. E2E 定向/分级命令（Python E2E 与 Cypress 优先精准分流，绝不把 .py 喂给 Playwright）
  if (e2eFiles.length > 0) {
    if (tier === "T2" && recon.commands.l3E2e.length > 0) {
      cmds.push(...recon.commands.l3E2e);
    } else {
      const pyE2eFiles = e2eFiles.filter((f) => f.endsWith(".py"));
      const nonPyE2e = e2eFiles.filter((f) => !f.endsWith(".py"));
      const cyFiles = nonPyE2e.filter(
        (f) => /\.cy\./i.test(f) || (recon.jsRunners.includes("cypress") && !recon.jsRunners.includes("playwright"))
      );
      const pwFiles = nonPyE2e.filter((f) => !cyFiles.includes(f));

      if (pyE2eFiles.length > 0) {
        cmds.push(`pytest ${pyE2eFiles.map(quoteShellArg).join(" ")}`);
      }
      if (cyFiles.length > 0) {
        cmds.push(`${pmExec} cypress run --spec ${cyFiles.map(quoteShellArg).join(",")}`);
      }
      if (pwFiles.length > 0) {
        if (recon.jsRunners.includes("playwright") || pwFiles.some((f) => /\.(?:ts|tsx|js|jsx|mjs)$/i.test(f))) {
          cmds.push(`${pmExec} playwright test ${pwFiles.map(quoteShellArg).join(" ")}`);
        } else if (recon.commands.l3E2e[0]) {
          cmds.push(recon.commands.l3E2e[0]);
        }
      }
    }
  }

  if (tier === "T1" && recon.commands.smokeBuild.length > 0) {
    cmds.push(recon.commands.smokeBuild[0]);
  }

  return [...new Set(cmds)];
}

/**
 * 顺序执行选测生成的命令，任意命令非零退出时透传退出码
 */
function runCommands(repoDir, commands) {
  if (commands.length === 0) {
    console.log("[select-tests] --run: 当前无关联测试命令需执行。");
    return 0;
  }
  const cleanEnv = { ...process.env };
  // 移除 NODE_TEST_CONTEXT，防止从 node --test 内部调用子 node --test 时被跳过并误报退出码 0
  delete cleanEnv.NODE_TEST_CONTEXT;

  for (const cmd of commands) {
    console.log(`[select-tests] EXEC: ${cmd}`);
    const res = spawnSync(cmd, {
      cwd: repoDir,
      shell: true,
      env: cleanEnv,
      stdio: "inherit"
    });
    if (res.status !== 0) {
      return res.status ?? 1;
    }
  }
  return 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const recon = detectRepoAssets(args.repo);
  const changedFiles = collectChangedFiles(args.repo, args.base, args.changed);
  const changedStems = new Set(
    changedFiles.map(normalizeStem).filter((s) => Boolean(s) && !GENERIC_STEMS.has(s))
  );
  const changedNoExt = new Set(changedFiles.map(stripCodeExtension));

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
    const e2eDirect = e2eScored.filter((r) => directHits(r));
    const e2eTaggedT0 = e2eScored.filter((r) => !directHits(r) && r.reasons.includes("tag:@T0"));
    selectedE2e = [...e2eDirect, ...e2eTaggedT0].slice(0, args.maxT0E2e);
  } else if (args.tier === "T1") {
    selectedUnit = unitScored;
    selectedE2e = e2eScored.filter((r) =>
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
  } else {
    console.log(
      `[select-tests] tier=${args.tier}, changed=${changedFiles.length}, unit=${selectedUnit.length}, e2e=${selectedE2e.length}`
    );
    if (changedFiles.length > 0) {
      console.log(
        `  变更文件: ${changedFiles.slice(0, 10).join(", ")}${changedFiles.length > 10 ? " ..." : ""}`
      );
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

  if (args.run) {
    const code = runCommands(args.repo, suggestedCommands);
    if (code !== 0) process.exit(code);
  }
}

main();
