#!/usr/bin/env node
/**
 * 仓库资产侦察与测试目录三件套初始化 CLI。
 * 特性：
 * - --json 只读侦察；默认 --mode minimal 仅生目录与签核单，--mode full 附带缺陷台账
 * - 写入目标仓 TEST-CATALOG.md §1.4 的 T0/T1 命令均为可直接独立执行的原生命令，不留字面量 <skill-dir> 假命令
 * - CLI 参数防紧邻选项误吞
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRepoAssets } from "./lib/repo-detect.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const templatesDir = path.join(skillRoot, "templates");

function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (!next || next.startsWith("-")) {
    console.error(`Missing or invalid value for ${flagName} (got "${next || ""}")`);
    process.exit(1);
  }
  return next;
}

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    out: null,
    name: null,
    mode: "minimal",
    force: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--force") args.force = true;
    else if (token === "--json") args.json = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "--out") {
      args.out = readFlagValue(argv, i, "--out");
      i += 1;
    } else if (token.startsWith("--out=")) args.out = token.slice("--out=".length);
    else if (token === "--name") {
      args.name = readFlagValue(argv, i, "--name");
      i += 1;
    } else if (token.startsWith("--name=")) args.name = token.slice("--name=".length);
    else if (token === "--mode") {
      args.mode = readFlagValue(argv, i, "--mode");
      i += 1;
    } else if (token.startsWith("--mode=")) args.mode = token.slice("--mode=".length);
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node scaffold-catalog.mjs --repo <repoDir> [--out <outDir>] [--name <projectName>] [--mode minimal|full] [--force] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  if (!["minimal", "full"].includes(args.mode)) {
    console.error(`Invalid --mode "${args.mode}". Expected "minimal" or "full".`);
    process.exit(1);
  }
  args.repo = path.resolve(args.repo);
  args.out = path.resolve(args.out || path.join(args.repo, "docs", "testing"));
  return args;
}

function quoteShellArg(arg) {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * 基于真实栈构建目标仓可直接执行的 T0/T1/T2 门禁命令（绝不写入不可执行的字面量占位或全量 E2E）
 */
function buildCommandSummaries(recon) {
  const { commands, packageManager, assets, jsRunners } = recon;
  const fallbackUnit = packageManager === "npm" ? "npm test" : `${packageManager} test`;
  const pmExec =
    packageManager === "pnpm" ? "pnpm exec" : packageManager === "bun" ? "bunx" : "npx";

  // T0：仅跑首条轻量静态检查 + 首个定向单测（安全加引号，兼容 .mts/.cts）
  let singleUnitCmd = commands.l1l2Unit[0] || fallbackUnit;
  if (assets.unitTests.length > 0) {
    const first = assets.unitTests[0];
    const qFirst = quoteShellArg(first);
    if (first.endsWith(".py")) singleUnitCmd = `pytest ${qFirst}`;
    else if (jsRunners.includes("vitest")) singleUnitCmd = `${pmExec} vitest run ${qFirst}`;
    else if (jsRunners.includes("jest")) singleUnitCmd = `${pmExec} jest ${qFirst}`;
    else if (/\.(?:mjs|cjs|mts|cts|js|ts)$/.test(first) && jsRunners.includes("node-test")) {
      singleUnitCmd = `node --test ${qFirst}`;
    }
  }

  const t0 = [commands.l0Static[0], singleUnitCmd].filter(Boolean).join(" && ");

  // T1：全量 L0 + 全量 L1/L2 + Smoke 构建
  const t1Parts = [
    ...commands.l0Static.slice(0, 2),
    ...(commands.l1l2Unit.length > 0 ? commands.l1l2Unit.slice(0, 2) : [fallbackUnit]),
    ...commands.smokeBuild.slice(0, 2)
  ].filter(Boolean);
  const t1 = t1Parts.join(" && ");

  // T2：全套 E2E + 全量单元 + 人工审图
  const t2 =
    [...commands.l3E2e, ...commands.l1l2Unit].filter(Boolean).join(" && ") ||
    "运行全量 E2E、Live 轨道、性能基准与人工目视审图";

  return { t0, t1, t2 };
}

function formatAssetInventorySection(recon) {
  const capList = (items, limit = 40) => {
    if (items.length === 0) return "_未检测到现有文件（待按目录补齐）_";
    const head = items.slice(0, limit).map((f) => `- \`${f}\``);
    if (items.length > limit) {
      head.push(`- _其余 ${items.length - limit} 个文件已省略（共 ${items.length} 个）_`);
    }
    return head.join("\n");
  };

  return [
    "",
    "---",
    "",
    "## 6. 存量测试资产自动盘点（由 scaffold-catalog 自动扫描）",
    "",
    `- **扫描方式**：\`${recon.fileEnumerationMode}\`（共扫描 ${recon.assets.totalScannedFiles} 个有效文件）`,
    `- **包管理器**：\`${recon.packageManager}\` · **扫描技术栈**：${recon.stacks.join(" · ") || "通用工程"}`,
    `- **CI 工作流**：${recon.workflows.map((w) => `\`${w}\``).join("、") || "无"}`,
    `- **静态检查脚本（${recon.assets.staticScripts.length} 个）**：`,
    capList(recon.assets.staticScripts, 20),
    `- **单元与集成测试文件（${recon.assets.unitTests.length} 个）**：`,
    capList(recon.assets.unitTests, 40),
    `- **E2E Spec 文件（${recon.assets.e2eSpecs.length} 个）**：`,
    capList(recon.assets.e2eSpecs, 40),
    ""
  ].join("\n");
}

function renderCatalog(template, recon) {
  const cmds = buildCommandSummaries(recon);
  const scopeText = recon.stacks.join(" + ") || "应用全栈";
  const rendered = template
    .replaceAll("{{TODO:项目名称}}", `\`${recon.projectName}\``)
    .replaceAll("{{TODO:基线版本}}", `\`${recon.version}\``)
    .replaceAll("{{TODO:日期}}", `\`${recon.date}\``)
    .replaceAll("{{TODO:覆盖范围}}", scopeText)
    .replaceAll("{{TODO:T0命令}}", `\`${cmds.t0}\``)
    .replaceAll("{{TODO:T1命令}}", `\`${cmds.t1}\``)
    .replaceAll("{{TODO:T2命令}}", `\`${cmds.t2}\``);
  return `${rendered.trimEnd()}\n${formatAssetInventorySection(recon)}`;
}

function renderSignoff(template, recon) {
  const versionLabel = recon.pkgVersion !== "unversioned" ? recon.pkgVersion : recon.version;
  const guiHint = recon.hasGuiStack
    ? "检测到前端/桌面 GUI 栈，请按实际平台逐项核查以下人工盲区。"
    : "当前仓库未检测到 GUI/桌面界面栈：非适用界面项（如微交互、IME、多屏 DPI、截图审图）请直接勾选 `[x] N/A` 并注明“非 GUI 项目”。";

  return template
    .replaceAll("{{TODO:项目名称}}", `\`${recon.projectName}\``)
    .replaceAll("{{TODO:版本号}}", `\`${versionLabel}\``)
    .replaceAll("{{TODO:日期}}", `\`${recon.date}\``)
    .replaceAll("{{TODO:Artifact或SHA}}", `\`${recon.version}\``)
    .replaceAll("{{TODO:适用性提示}}", guiHint);
}

function renderLedger(template, recon) {
  return template
    .replaceAll("{{TODO:项目名称}}", `\`${recon.projectName}\``)
    .replaceAll("{{TODO:分支或CommitSHA}}", `\`${recon.version}\``);
}

function writeWithGuard(targetPath, content, force) {
  if (fs.existsSync(targetPath) && !force) {
    return "skipped";
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");
  return "written";
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const recon = detectRepoAssets(args.repo, args.name);
  if (args.json) {
    console.log(JSON.stringify(recon, null, 2));
    return;
  }

  const catalogTpl = fs.readFileSync(
    path.join(templatesDir, "master-test-catalog.template.md"),
    "utf8"
  );
  const signoffTpl = fs.readFileSync(
    path.join(templatesDir, "manual-qa-signoff.template.md"),
    "utf8"
  );

  const targets = [
    ["TEST-CATALOG.md", renderCatalog(catalogTpl, recon)],
    ["MANUAL-QA-SIGNOFF.md", renderSignoff(signoffTpl, recon)]
  ];

  if (args.mode === "full") {
    const ledgerTpl = fs.readFileSync(
      path.join(templatesDir, "bug-audit-ledger.template.md"),
      "utf8"
    );
    targets.push(["BUG-AUDIT-LEDGER.md", renderLedger(ledgerTpl, recon)]);
  }

  const report = { outDir: args.out.replace(/\\/g, "/"), mode: args.mode, files: {} };
  for (const [fileName, content] of targets) {
    report.files[fileName] = writeWithGuard(path.join(args.out, fileName), content, args.force);
  }

  console.log(
    `[scaffold-catalog] project=${recon.projectName} (${recon.version}), pm=${recon.packageManager}, mode=${args.mode}, stacks=[${recon.stacks.join(", ")}]`
  );
  console.log(
    `[scaffold-catalog] discovered (${recon.fileEnumerationMode}) static=${recon.assets.staticScripts.length}, unit=${recon.assets.unitTests.length}, e2e=${recon.assets.e2eSpecs.length}`
  );
  for (const [name, st] of Object.entries(report.files)) {
    console.log(`  - ${path.join(args.out, name)} -> ${st.toUpperCase()}`);
  }
}

main();
