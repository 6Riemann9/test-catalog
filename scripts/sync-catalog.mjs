#!/usr/bin/env node
/**
 * “代码即目录（Code-as-Catalog）”反向同步 CLI。
 * 从测试源码中的注释标签或测试函数标题提取 Case ID / 风险 / 层级 / 触发级别，
 * 仅更新 TEST-CATALOG.md 中 <!-- AUTO-CATALOG:START --> ... <!-- AUTO-CATALOG:END --> 区块，
 * 完全保留手写用例与 L6 人工手操条目。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRepoAssets } from "./lib/repo-detect.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");

const START_MARKER = "<!-- AUTO-CATALOG:START -->";
const END_MARKER = "<!-- AUTO-CATALOG:END -->";

/**
 * 解析命令行参数
 */
function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    catalog: null,
    dryRun: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") args.dryRun = true;
    else if (token === "--json") args.json = true;
    else if (token === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "--catalog" && argv[i + 1]) args.catalog = argv[++i];
    else if (token.startsWith("--catalog=")) args.catalog = token.slice("--catalog=".length);
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node sync-catalog.mjs --repo <dir> [--catalog <path>] [--dry-run] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  args.repo = path.resolve(args.repo);
  args.catalog = path.resolve(
    args.catalog || path.join(args.repo, "docs", "testing", "TEST-CATALOG.md")
  );
  return args;
}

/**
 * 从单份测试文件解析用例条目（优先提取显式 @TC-/@LIVE-/@MAN- 标注；无标注文件回退文件级自动条目）
 * @param {string} repoDir 仓库根目录
 * @param {string} relFile 相对路径
 * @param {"unit" | "e2e"} kind 测试类型
 * @param {number} fileIndex 文件序号（用于生成回退 Case ID）
 */
function extractCasesFromTestFile(repoDir, relFile, kind, fileIndex) {
  const absPath = path.join(repoDir, relFile);
  let lines;
  try {
    lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }

  const defaultLayer = kind === "e2e" ? "L3" : "L1";
  const entries = [];
  const seenLocalIds = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];

    // 匹配注释或测试声明中的 Case ID（如 @TC-AUTH-01 或 @LIVE-01-01）
    const idMatch = /@((?:TC|LIVE|MAN)-[A-Za-z0-9_-]+)/.exec(rawLine);
    if (!idMatch) continue;

    const id = idMatch[1];
    if (seenLocalIds.has(id)) continue;
    seenLocalIds.add(id);

    // 将当前行与紧随的下一行（针对先写注解行再写 test(...) 行的风格）合并解析标签与描述
    const windowText = `${rawLine}\n${lines[i + 1] || ""}`;
    const risk = /@(R[0-3])\b/.exec(windowText)?.[1] || "R1";
    const layer = /@(L[0-6])\b/.exec(windowText)?.[1] || defaultLayer;
    const trigger = /@(T[0-3])\b/.exec(windowText)?.[1] || (kind === "e2e" ? "T1" : "T0");
    const mode = layer === "L4" ? "混合" : layer === "L6" ? "手操" : "自动";

    // 提取干净的可读场景描述
    let desc = "";
    const quotedTitle = /(?:test|it|describe)\s*(?:\.\w+)?\s*\(\s*["'`]([^"'`\r\n]+)["'`]/.exec(
      windowText
    );
    if (quotedTitle) {
      desc = quotedTitle[1];
    } else {
      desc = rawLine.replace(/^\s*(?:\/\/|#|\/\*|\*)\s*/, "");
    }
    desc = desc
      .replace(/@(?:TC|LIVE|MAN)-[A-Za-z0-9_-]+/g, "")
      .replace(/@(?:R[0-3]|L[0-6]|T[0-3])\b/g, "")
      .replace(/@covers\s+[^\s*]+/g, "")
      .replace(/\|/g, "\\|")
      .replace(/\s+/g, " ")
      .trim();

    if (!desc) desc = path.posix.basename(relFile);

    const subFeature = path.posix.basename(relFile).replace(/\.(?:test|spec|e2e)\.[^.]+$/, "");
    entries.push({
      id,
      subFeature,
      desc,
      risk,
      mode,
      layer,
      trigger,
      ref: `${relFile}#L${lineNo}`,
      fixture: "—",
      bugRef: "—"
    });
  }

  // 若整个文件尚无任何显式标注，生成一条文件级可追踪兜底条目，防止产生未登记孤儿测试
  if (entries.length === 0) {
    const prefix = kind === "e2e" ? "AUTO-E2E" : "AUTO-UNIT";
    const id = `${prefix}-${String(fileIndex).padStart(3, "0")}`;
    const subFeature = path.posix.basename(relFile).replace(/\.(?:test|spec|e2e)\.[^.]+$/, "");
    entries.push({
      id,
      subFeature,
      desc: `自动发现测试文件（建议在源码补充 @TC-xxx / @T0 注解）`,
      risk: kind === "e2e" ? "R1" : "R2",
      mode: "自动",
      layer: defaultLayer,
      trigger: kind === "e2e" ? "T1" : "T0",
      ref: relFile,
      fixture: "—",
      bugRef: "—"
    });
  }

  return entries;
}

/**
 * 渲染自动同步区块 Markdown 表格
 */
function renderAutoBlock(entries) {
  const header = [
    START_MARKER,
    `<!-- 由 sync-catalog.mjs 自动从测试源码派生（共 ${entries.length} 条）；请勿在此区块内手动改行 -->`,
    "",
    "| Case ID | 子功能 | 场景、输入与预期验收断言 | 风险 | 方式 | 层级 | 触发 | 自动化脚本 / 手操指引 | 前置夹具 | 关联历史缺陷 |",
    "|---|---|---|---|---|---|---|---|---|---|"
  ];

  const rows = entries.map(
    (e) =>
      `| \`${e.id}\` | ${e.subFeature} | ${e.desc} | \`${e.risk}\` | ${e.mode} | \`${e.layer}\` | \`${e.trigger}\` | \`${e.ref}\` | ${e.fixture} | ${e.bugRef} |`
  );

  if (rows.length === 0) {
    rows.push(
      "| `AUTO-EMPTY-001` | 目录待补齐 | 当前仓库暂未扫描到自动化测试文件 | `R2` | 自动 | `L1` | `T1` | `tests/` | — | — |"
    );
  }

  return [...header, ...rows, END_MARKER].join("\n");
}

/**
 * 将自动区块安全写入目标目录文件（保留手写内容与 L6 人工区域）
 */
function applyAutoBlockToCatalog(catalogPath, autoBlock, projectName, dryRun) {
  let content;
  if (fs.existsSync(catalogPath)) {
    content = fs.readFileSync(catalogPath, "utf8");
  } else {
    const tplPath = path.join(skillRoot, "templates", "master-test-catalog.template.md");
    content = fs
      .readFileSync(tplPath, "utf8")
      .replaceAll("{{TODO:项目名称}}", `\`${projectName}\``)
      .replaceAll("{{TODO:日期}}", `\`${new Date().toISOString().slice(0, 10)}\``);
  }

  let updated;
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    updated =
      content.slice(0, startIdx) + autoBlock + content.slice(endIdx + END_MARKER.length);
  } else {
    // 若旧文档没有标记块，插入到 "## 4." 之前或末尾
    const sec4Idx = content.indexOf("\n## 4.");
    const insertSection = `\n### 自动派生测试索引（Code-as-Catalog）\n\n${autoBlock}\n`;
    if (sec4Idx !== -1) {
      updated = content.slice(0, sec4Idx) + insertSection + content.slice(sec4Idx);
    } else {
      updated = `${content.trimEnd()}\n${insertSection}`;
    }
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
    fs.writeFileSync(catalogPath, updated, "utf8");
  }

  return updated;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const recon = detectRepoAssets(args.repo);

  const allEntries = [];
  let unitIdx = 1;
  for (const rel of recon.assets.unitTests) {
    allEntries.push(...extractCasesFromTestFile(args.repo, rel, "unit", unitIdx++));
  }
  let e2eIdx = 1;
  for (const rel of recon.assets.e2eSpecs) {
    allEntries.push(...extractCasesFromTestFile(args.repo, rel, "e2e", e2eIdx++));
  }

  // 全局去重防冲突：若不同文件使用了重复 Case ID，附加行号消歧并记录警告
  const seenGlobal = new Set();
  const duplicateWarnings = [];
  for (const entry of allEntries) {
    if (seenGlobal.has(entry.id)) {
      duplicateWarnings.push(`检测到重复注解 ${entry.id} (${entry.ref})`);
      entry.id = `${entry.id}-DUP-${seenGlobal.size}`;
    }
    seenGlobal.add(entry.id);
  }

  const autoBlock = renderAutoBlock(allEntries);
  applyAutoBlockToCatalog(args.catalog, autoBlock, recon.projectName, args.dryRun);

  const summary = {
    repo: recon.repoDir,
    catalog: args.catalog.replace(/\\/g, "/"),
    dryRun: args.dryRun,
    syncedCases: allEntries.length,
    duplicateWarnings
  };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(
    `[sync-catalog] catalog=${summary.catalog}, syncedCases=${summary.syncedCases}, dryRun=${summary.dryRun}`
  );
  for (const w of duplicateWarnings) {
    console.warn(`WARN: ${w}`);
  }
}

main();
