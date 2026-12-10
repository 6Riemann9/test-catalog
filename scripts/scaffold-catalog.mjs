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
import { CliUsageError, parseCliFlags } from "./lib/cli-args.mjs";
import { loadProjectConfig } from "./lib/config-loader.mjs";
import { detectRepoAssets } from "./lib/repo-detect.mjs";
import { buildSuggestedCommands } from "./lib/test-selector.mjs";
import { isCliEntry } from "./lib/text-lines.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const templatesDir = path.join(skillRoot, "templates");
const SCAFFOLD_USAGE =
  "Usage: node scaffold-catalog.mjs --repo <repoDir> [--out <outDir>] [--name <projectName>] [--config <json>] [--mode minimal|full] [--force] [--json]";

function parseArgs(argv) {
  const { help, values } = parseCliFlags(argv, {
    usage: SCAFFOLD_USAGE,
    flags: {
      repo: { type: "string", default: process.cwd() },
      out: { type: "string", default: null },
      name: { type: "string", default: null },
      config: { type: "string", default: null },
      mode: { type: "string", default: "minimal" },
      force: { type: "boolean", default: false },
      json: { type: "boolean", default: false }
    }
  });
  if (help) return { help: true };
  if (!["minimal", "full"].includes(values.mode)) {
    throw new CliUsageError(`Invalid --mode "${values.mode}". Expected "minimal" or "full".`);
  }
  const repo = path.resolve(values.repo);
  return {
    help: false,
    repo,
    out: path.resolve(values.out || path.join(repo, "docs", "testing")),
    name: values.name,
    config: values.config,
    mode: values.mode,
    force: values.force,
    json: values.json
  };
}

function buildCommandSummaries(recon, adapters = []) {
  const { commands, packageManager, assets } = recon;
  const fallbackUnit = packageManager === "npm" ? "npm test" : `${packageManager} test`;

  // T0：复用选测引擎对首个单测文件生成跨语言原生定向命令（不再将 .go/.rs/.py 误拼到 vitest）
  let t0 = "";
  if (assets.unitTests.length > 0) {
    t0 = buildSuggestedCommands(
      recon,
      "T0",
      [{ file: assets.unitTests[0] }],
      [],
      adapters
    ).join(" && ");
  }
  if (!t0) {
    t0 = [commands.l0Static[0], commands.l1l2Unit[0] || fallbackUnit].filter(Boolean).join(" && ");
  }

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

function renderCatalog(template, recon, adapters = []) {
  const cmds = buildCommandSummaries(recon, adapters);
  const scopeText = recon.stacks.join(" + ") || "应用全栈";
  const rendered = template
    .replaceAll("{{TODO:项目名称}}", () => `\`${recon.projectName}\``)
    .replaceAll("{{TODO:基线版本}}", () => `\`${recon.version}\``)
    .replaceAll("{{TODO:日期}}", () => `\`${recon.date}\``)
    .replaceAll("{{TODO:覆盖范围}}", () => scopeText)
    .replaceAll("{{TODO:T0命令}}", () => `\`${cmds.t0}\``)
    .replaceAll("{{TODO:T1命令}}", () => `\`${cmds.t1}\``)
    .replaceAll("{{TODO:T2命令}}", () => `\`${cmds.t2}\``);
  return `${rendered.trimEnd()}\n${formatAssetInventorySection(recon)}`;
}

function renderSignoff(template, recon) {
  const versionLabel = recon.pkgVersion !== "unversioned" ? recon.pkgVersion : recon.version;
  const guiHint = recon.hasGuiStack
    ? "检测到前端/桌面 GUI 栈，请按实际平台逐项核查以下人工盲区。"
    : "当前仓库未检测到 GUI/桌面界面栈：非适用界面项（如微交互、IME、多屏 DPI、截图审图）请直接勾选 `[x] N/A` 并注明“非 GUI 项目”。";

  return template
    .replaceAll("{{TODO:项目名称}}", () => `\`${recon.projectName}\``)
    .replaceAll("{{TODO:版本号}}", () => `\`${versionLabel}\``)
    .replaceAll("{{TODO:日期}}", () => `\`${recon.date}\``)
    .replaceAll("{{TODO:Artifact或SHA}}", () => `\`${recon.version}\``)
    .replaceAll("{{TODO:适用性提示}}", () => guiHint);
}

function renderLedger(template, recon) {
  return template
    .replaceAll("{{TODO:项目名称}}", () => `\`${recon.projectName}\``)
    .replaceAll("{{TODO:分支或CommitSHA}}", () => `\`${recon.version}\``);
}

function writeWithGuard(targetPath, content, force) {
  if (fs.existsSync(targetPath) && !force) {
    return "skipped";
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");
  return "written";
}

export async function runCli(argv = []) {
  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      console.log(SCAFFOLD_USAGE);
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
  const recon = detectRepoAssets(args.repo, {
    customName: args.name,
    adapters: projectCfg.adapters
  });
  if (args.json) {
    console.log(JSON.stringify(recon, null, 2));
    return 0;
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
    ["TEST-CATALOG.md", renderCatalog(catalogTpl, recon, projectCfg.adapters)],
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
  return 0;
}

if (isCliEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (err) => {
      console.error(`[scaffold-catalog] 错误: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
