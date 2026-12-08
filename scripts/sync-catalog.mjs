#!/usr/bin/env node
/**
 * “代码即目录（Code-as-Catalog）”反向同步 CLI。
 * 特性：
 * - 仅提取真实注释行与测试声明中的注解（跳过测试字符串夹具）
 * - 支持多行 JSDoc 注释块与 Python / Go / Rust / Java / JS 多语言测试标题提取
 * - 自动兜底 ID 采用基于文件相对路径的稳定哈希（AUTO-UNIT-XXXXXX），消除增删文件雪崩
 * - 自动检测并避开手写区已有 Case ID
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRepoAssets } from "./lib/repo-detect.mjs";
import { splitTableRow, stripBackticks } from "./lib/markdown-table.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");

const START_MARKER = "<!-- AUTO-CATALOG:START -->";
const END_MARKER = "<!-- AUTO-CATALOG:END -->";

const COMMENT_LINE_RE = /^\s*(?:\/\/|#|\/\*|\*)/;
const TEST_DECL_RE =
  /^\s*(?:export\s+)?(?:async\s+)?(?:(?:test|it|describe)\s*(?:\.\w+)?\s*\(|def\s+(test_[A-Za-z0-9_]+)|func\s+(Test[A-Za-z0-9_]+)|fn\s+([A-Za-z0-9_]+)\s*\()/;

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
    catalog: null,
    dryRun: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") args.dryRun = true;
    else if (token === "--json") args.json = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "--catalog") {
      args.catalog = readFlagValue(argv, i, "--catalog");
      i += 1;
    } else if (token.startsWith("--catalog=")) args.catalog = token.slice("--catalog=".length);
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
 * 基于文件相对路径生成稳定 6 位短哈希 ID（避免顺序递增导致的增删雪崩）
 */
function stableAutoId(relFile, kind) {
  const prefix = kind === "e2e" ? "AUTO-E2E" : "AUTO-UNIT";
  const hash = crypto.createHash("sha1").update(relFile).digest("hex").slice(0, 6).toUpperCase();
  return `${prefix}-${hash}`;
}

/**
 * 从测试函数声明中提取可读标题（支持 JS/TS、Python、Go、Rust）
 */
function extractDeclTitle(line) {
  const jsTitle = /(?:test|it|describe)\s*(?:\.\w+)?\s*\(\s*["'`]([^"'`\r\n]+)["'`]/.exec(line);
  if (jsTitle) return jsTitle[1];
  const pyFn = /\bdef\s+(test_[A-Za-z0-9_]+)/.exec(line);
  if (pyFn) return pyFn[1];
  const goFn = /\bfunc\s+(Test[A-Za-z0-9_]+)/.exec(line);
  if (goFn) return goFn[1];
  const rsFn = /\bfn\s+([A-Za-z0-9_]+)\s*\(/.exec(line);
  if (rsFn) return rsFn[1];
  return "";
}

/**
 * 清理标签和注释包裹符号，提取纯可读描述
 */
function cleanDescription(raw) {
  return raw
    .replace(/^\s*(?:\/\*\*?|\/\/|#|\/\*|\*)/, "")
    .replace(/\*\/\s*$/, "")
    .replace(/@(?:TC|LIVE|MAN)-[A-Za-z0-9_-]+/g, "")
    .replace(/@(?:R[0-3]|L[0-6]|T[0-3])\b/g, "")
    .replace(/@covers\s+[^\r\n]*/g, "")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 从单份测试文件解析用例条目（跳过字符串夹具，支持多行 JSDoc 注释与多语言测试函数）
 */
function extractCasesFromTestFile(repoDir, relFile, kind) {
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

    const isComment = COMMENT_LINE_RE.test(rawLine);
    const isTestDecl = TEST_DECL_RE.test(rawLine);
    if (!isComment && !isTestDecl) continue;

    const idMatch = /@((?:TC|LIVE|MAN)-[A-Za-z0-9_-]+)/.exec(rawLine);
    if (!idMatch) continue;

    const id = idMatch[1];
    if (seenLocalIds.has(id)) continue;
    seenLocalIds.add(id);

    // 若为注释行，向下最多收集 5 行找配套标签或紧随的测试函数声明（遇到另一条新 Case ID 即止）
    const windowLines = [rawLine];
    let declTitle = isTestDecl ? extractDeclTitle(rawLine) : "";

    if (isComment) {
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j += 1) {
        const nextLine = lines[j];
        if (/@((?:TC|LIVE|MAN)-[A-Za-z0-9_-]+)/.test(nextLine)) break;
        windowLines.push(nextLine);
        if (!declTitle && TEST_DECL_RE.test(nextLine)) {
          declTitle = extractDeclTitle(nextLine);
          break;
        }
        if (/^\s*$/.test(nextLine)) break;
      }
    }

    const windowText = windowLines.join("\n");
    const risk = /@(R[0-3])\b/.exec(windowText)?.[1] || "R1";
    const layer = /@(L[0-6])\b/.exec(windowText)?.[1] || defaultLayer;
    const trigger = /@(T[0-3])\b/.exec(windowText)?.[1] || (kind === "e2e" ? "T1" : "T0");
    const mode = layer === "L4" ? "混合" : layer === "L6" ? "手操" : "自动";

    let desc = cleanDescription(declTitle);
    if (!desc) {
      desc = cleanDescription(rawLine);
    }
    if (!desc) {
      for (const wl of windowLines.slice(1)) {
        const candidate = cleanDescription(wl);
        if (candidate) {
          desc = candidate;
          break;
        }
      }
    }
    if (!desc) desc = path.posix.basename(relFile);

    const subFeature = path.posix
      .basename(relFile)
      .replace(/\.(?:test|spec|e2e|cy)\.[^.]+$/i, "")
      .replace(/\.[^.]+$/, "");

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

  if (entries.length === 0) {
    const id = stableAutoId(relFile, kind);
    const subFeature = path.posix
      .basename(relFile)
      .replace(/\.(?:test|spec|e2e|cy)\.[^.]+$/i, "")
      .replace(/\.[^.]+$/, "");
    entries.push({
      id,
      subFeature,
      desc: "自动发现测试文件（建议在源码注释添加 @TC-xxx / @T0 注解）",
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
 * 扫描目录中手写区域（AUTO-CATALOG 块之外）的 Case ID，避免自动同步冲突
 */
function collectManualIdsOutsideAutoBlock(catalogContent) {
  const startIdx = catalogContent.indexOf(START_MARKER);
  const endIdx = catalogContent.indexOf(END_MARKER);
  const outsideText =
    startIdx !== -1 && endIdx !== -1 && endIdx > startIdx
      ? catalogContent.slice(0, startIdx) + "\n" + catalogContent.slice(endIdx + END_MARKER.length)
      : catalogContent;

  const manualIds = new Set();
  for (const line of outsideText.split(/\r?\n/)) {
    const cells = splitTableRow(line);
    if (!cells || cells.length === 0) continue;
    const id = stripBackticks(cells[0]);
    if (id && /^[A-Za-z0-9_-]+$/.test(id) && !/^Case$/i.test(id)) {
      manualIds.add(id);
    }
  }
  return manualIds;
}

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

function loadOrCreateCatalogBase(catalogPath, recon) {
  if (fs.existsSync(catalogPath)) {
    return fs.readFileSync(catalogPath, "utf8");
  }
  const tplPath = path.join(skillRoot, "templates", "master-test-catalog.template.md");
  return fs
    .readFileSync(tplPath, "utf8")
    .replaceAll("{{TODO:项目名称}}", `\`${recon.projectName}\``)
    .replaceAll("{{TODO:基线版本}}", `\`${recon.version}\``)
    .replaceAll("{{TODO:日期}}", `\`${recon.date}\``)
    .replaceAll("{{TODO:覆盖范围}}", recon.stacks.join(" + ") || "应用全栈");
}

function writeUpdatedCatalog(catalogPath, content, autoBlock, dryRun) {
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  let updated;

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    updated = content.slice(0, startIdx) + autoBlock + content.slice(endIdx + END_MARKER.length);
  } else {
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
  const baseContent = loadOrCreateCatalogBase(args.catalog, recon);
  const manualIds = collectManualIdsOutsideAutoBlock(baseContent);

  const allEntries = [];
  for (const rel of recon.assets.unitTests) {
    allEntries.push(...extractCasesFromTestFile(args.repo, rel, "unit"));
  }
  for (const rel of recon.assets.e2eSpecs) {
    allEntries.push(...extractCasesFromTestFile(args.repo, rel, "e2e"));
  }

  const seenGlobal = new Set(manualIds);
  const duplicateWarnings = [];
  for (const entry of allEntries) {
    if (seenGlobal.has(entry.id)) {
      duplicateWarnings.push(`检测到与手写区或其它用例重复的 ID ${entry.id} (${entry.ref})`);
      let suffix = 1;
      while (seenGlobal.has(`${entry.id}-DUP-${suffix}`)) suffix += 1;
      entry.id = `${entry.id}-DUP-${suffix}`;
    }
    seenGlobal.add(entry.id);
  }

  const autoBlock = renderAutoBlock(allEntries);
  writeUpdatedCatalog(args.catalog, baseContent, autoBlock, args.dryRun);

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
