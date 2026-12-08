#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const EVIDENCE_TAGS = [
  "[E2E实锤]",
  "[Live实锤]",
  "[目视实锤]",
  "[手操实锤]",
  "[白盒实锤]",
  "[单测实锤]",
  "[静态检查]"
];

const PLACEHOLDER_RE = /<[^>\r\n]{2,40}>/;
const PATH_TOKEN_RE =
  /(?:^|[\s`(\[])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|mjs|cjs|js|jsx|py|rs|go|sh|ps1|md|yml|yaml|json))(?:#[^\s`\])\]]*)?/g;

function parseArgs(argv) {
  const args = {
    catalog: null,
    ledger: null,
    signoff: null,
    repo: null,
    strict: false,
    failOnBlock: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--strict") args.strict = true;
    else if (token === "--fail-on-block") args.failOnBlock = true;
    else if (token === "--json") args.json = true;
    else if (token === "--catalog" && argv[i + 1]) args.catalog = argv[++i];
    else if (token.startsWith("--catalog=")) args.catalog = token.slice("--catalog=".length);
    else if (token === "--ledger" && argv[i + 1]) args.ledger = argv[++i];
    else if (token.startsWith("--ledger=")) args.ledger = token.slice("--ledger=".length);
    else if (token === "--signoff" && argv[i + 1]) args.signoff = argv[++i];
    else if (token.startsWith("--signoff=")) args.signoff = token.slice("--signoff=".length);
    else if (token === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node validate-catalog.mjs [--catalog <path>] [--ledger <path>] [--signoff <path>] [--repo <dir>] [--strict] [--fail-on-block] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  if (!args.catalog && !args.ledger && !args.signoff) {
    console.error("At least one of --catalog, --ledger, or --signoff is required.");
    process.exit(1);
  }
  if (args.catalog) args.catalog = path.resolve(args.catalog);
  if (args.ledger) args.ledger = path.resolve(args.ledger);
  if (args.signoff) args.signoff = path.resolve(args.signoff);
  if (args.repo) args.repo = path.resolve(args.repo);
  return args;
}

function splitTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((c) => c.trim());
}

function isSeparatorRow(cells) {
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function stripBackticks(s) {
  return (s || "").replace(/^`+|`+$/g, "").trim();
}

function hasPlaceholder(s) {
  return PLACEHOLDER_RE.test(s || "");
}

function extractPathTokens(text) {
  const cleaned = (text || "").replace(/\\/g, "/");
  const out = [];
  let match;
  PATH_TOKEN_RE.lastIndex = 0;
  while ((match = PATH_TOKEN_RE.exec(cleaned)) !== null) {
    if (!hasPlaceholder(match[1])) {
      out.push(match[1]);
    }
  }
  return [...new Set(out)];
}

function validateCatalogFile(catalogPath, repoRoot, strict) {
  const errors = [];
  const warnings = [];
  if (!fs.existsSync(catalogPath)) {
    return {
      errors: [`Catalog file not found: ${catalogPath}`],
      warnings,
      stats: null
    };
  }

  const lines = fs.readFileSync(catalogPath, "utf8").split(/\r?\n/);
  const seenIds = new Map();
  const stats = {
    totalCases: 0,
    byRisk: { R0: 0, R1: 0, R2: 0, R3: 0 },
    byMode: { 自动: 0, 手操: 0, 混合: 0 },
    byLayer: { L0: 0, L1: 0, L2: 0, L3: 0, L4: 0, L5: 0, L6: 0 },
    byTrigger: { T0: 0, T1: 0, T2: 0, T3: 0 },
    checkedPaths: 0
  };

  let inCaseTable = false;
  let colIdx = {};

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const cells = splitTableRow(rawLine);

    if (!cells) {
      inCaseTable = false;
      continue;
    }

    if (cells.some((c) => /^Case\s*ID$/i.test(c))) {
      inCaseTable = true;
      colIdx = {};
      cells.forEach((header, idx) => {
        const h = header.toLowerCase();
        if (h.includes("case id")) colIdx.id = idx;
        else if (h.includes("风险")) colIdx.risk = idx;
        else if (h.includes("方式")) colIdx.mode = idx;
        else if (h.includes("层级")) colIdx.layer = idx;
        else if (h.includes("触发")) colIdx.trigger = idx;
        else if (h.includes("脚本") || h.includes("指引")) colIdx.ref = idx;
      });
      continue;
    }

    if (!inCaseTable || isSeparatorRow(cells)) {
      continue;
    }

    const rawId = stripBackticks(cells[colIdx.id ?? 0]);
    if (!rawId || hasPlaceholder(rawId)) {
      if (strict) errors.push(`L${lineNo}: Case ID 为空或仍包含未填占位符 "${rawId}"`);
      continue;
    }

    if (!/^[A-Za-z0-9_-]+$/.test(rawId)) {
      errors.push(`L${lineNo}: 非法 Case ID 格式 "${rawId}"`);
    } else if (seenIds.has(rawId)) {
      errors.push(`L${lineNo}: 重复 Case ID "${rawId}"（首次出现在 L${seenIds.get(rawId)}）`);
    } else {
      seenIds.set(rawId, lineNo);
    }

    stats.totalCases += 1;

    const risk = stripBackticks(cells[colIdx.risk ?? 3]);
    if (!/^R[0-3]$/.test(risk)) {
      errors.push(`L${lineNo} (${rawId}): 风险级别必须为 R0–R3，当前为 "${risk}"`);
    } else {
      stats.byRisk[risk] += 1;
    }

    const modeRaw = stripBackticks(cells[colIdx.mode ?? 4]);
    const modePrefix = /^(自动|手操|混合)/.exec(modeRaw)?.[1];
    if (!modePrefix) {
      errors.push(`L${lineNo} (${rawId}): 执行方式必须以 自动 / 手操 / 混合 开头，当前为 "${modeRaw}"`);
    } else {
      stats.byMode[modePrefix] += 1;
    }

    const layerRaw = stripBackticks(cells[colIdx.layer ?? 5]);
    const layers = layerRaw.match(/\bL[0-6]\b/g) || [];
    if (layers.length === 0) {
      errors.push(`L${lineNo} (${rawId}): 所属层级未匹配到有效 L0–L6 标签，当前为 "${layerRaw}"`);
    } else {
      for (const l of new Set(layers)) stats.byLayer[l] += 1;
    }

    const triggerRaw = stripBackticks(cells[colIdx.trigger ?? 6]);
    const triggers = triggerRaw.match(/\bT[0-3]\b/g) || [];
    if (triggers.length === 0) {
      errors.push(`L${lineNo} (${rawId}): 触发级别未匹配到有效 T0–T3 标签，当前为 "${triggerRaw}"`);
    } else {
      for (const t of new Set(triggers)) stats.byTrigger[t] += 1;
    }

    const refRaw = cells[colIdx.ref ?? 7] || "";
    const refClean = stripBackticks(refRaw);
    const refIsEmpty = !refClean || /^[-—]+$/.test(refClean);
    if ((risk === "R0" || (strict && risk === "R1")) && refIsEmpty) {
      errors.push(`L${lineNo} (${rawId}): ${risk} 高优用例必须填写自动化脚本路径或手操指引`);
    }

    if (hasPlaceholder(rawLine)) {
      const msg = `L${lineNo} (${rawId}): 行内存在未替换模板占位符`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }

    if (repoRoot && !hasPlaceholder(refRaw)) {
      for (const relPath of extractPathTokens(refRaw)) {
        stats.checkedPaths += 1;
        const fromRepo = path.resolve(repoRoot, relPath);
        const fromCatalogDir = path.resolve(path.dirname(catalogPath), relPath);
        if (!fs.existsSync(fromRepo) && !fs.existsSync(fromCatalogDir)) {
          errors.push(`L${lineNo} (${rawId}): 引用路径不存在 -> "${relPath}"`);
        }
      }
    }
  }

  if (stats.totalCases === 0) {
    warnings.push("未解析到任何有效 Case ID 数据行（可能仍为未填充模板）。");
  } else {
    if (stats.byLayer.L6 === 0 && stats.byMode.手操 === 0) {
      warnings.push("目录缺少 L6 / 手操条目，请确认自动化盲区是否已覆盖。");
    }
    if (stats.byTrigger.T0 === 0) {
      warnings.push("目录未标出任何 T0 快速回归条目，建议指定最小高频单点用例。");
    }
  }

  return { errors, warnings, stats };
}

function validateLedgerFile(ledgerPath, strict) {
  const errors = [];
  const warnings = [];
  if (!fs.existsSync(ledgerPath)) {
    return {
      errors: [`Ledger file not found: ${ledgerPath}`],
      warnings,
      summary: null
    };
  }

  const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/);
  const items = [];
  const seenDefectIds = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];

    const headingMatch = /^#{3,4}\s+`?\[(P[0-3]-\d+|BUG-\d+)\]`?\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const id = headingMatch[1];
      const titleAndTags = headingMatch[2];
      const sevMatch = /^(P[0-3])/.exec(id);
      const severity = sevMatch ? sevMatch[1] : "P2";

      if (hasPlaceholder(titleAndTags)) {
        if (strict) errors.push(`L${lineNo} (${id}): 缺陷卡片标题存在未填占位符`);
        continue;
      }

      if (seenDefectIds.has(id)) {
        errors.push(`L${lineNo}: 重复缺陷编号 ${id}（首次出现在 L${seenDefectIds.get(id)}）`);
      } else {
        seenDefectIds.set(id, lineNo);
      }

      // 向下收集到下一个标题或分隔线之前的正文，防止跨卡片误借证据标签
      const sliceLines = [titleAndTags];
      for (let j = i + 1; j < Math.min(lines.length, i + 20); j += 1) {
        if (/^\s*(?:#{2,4}\s+|---\s*$)/.test(lines[j])) break;
        sliceLines.push(lines[j]);
      }
      const bodySlice = sliceLines.join("\n");
      const foundTags = EVIDENCE_TAGS.filter((tag) => titleAndTags.includes(tag) || bodySlice.includes(tag));
      if (foundTags.length === 0) {
        errors.push(`L${lineNo} (${id}): 缺少标准实证标签（需挂 ${EVIDENCE_TAGS.join(" / ")} 之一）`);
      }

      const closed = /\[(?:已修复|已关闭|FIXED|CLOSED|RESOLVED)\]/i.test(titleAndTags);
      items.push({ id, severity, closed, evidence: foundTags, lineNo });
      continue;
    }

    const cells = splitTableRow(line);
    if (cells && !isSeparatorRow(cells)) {
      const cellId = stripBackticks(cells[0]);
      if (/^(P[0-3]-\d+)$/.test(cellId)) {
        if (hasPlaceholder(line)) {
          if (strict) warnings.push(`L${lineNo} (${cellId}): 汇总表行包含占位符`);
          continue;
        }
        if (seenDefectIds.has(cellId)) {
          errors.push(`L${lineNo}: 重复缺陷编号 ${cellId}（首次出现在 L${seenDefectIds.get(cellId)}）`);
        } else {
          seenDefectIds.set(cellId, lineNo);
        }
        const severity = cellId.slice(0, 2);
        const rowText = cells.join(" | ");
        const foundTags = EVIDENCE_TAGS.filter((tag) => rowText.includes(tag));
        if (foundTags.length === 0) {
          errors.push(`L${lineNo} (${cellId}): 汇总表行缺少标准实证标签`);
        }
        const closed = /已修复|已关闭|FIXED|CLOSED|RESOLVED/i.test(rowText);
        items.push({ id: cellId, severity, closed, evidence: foundTags, lineNo });
      }
    }
  }

  const activeCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const item of items) {
    if (!item.closed) {
      activeCounts[item.severity] += 1;
    }
  }

  const rawPenalty =
    activeCounts.P0 * 25 + activeCounts.P1 * 7 + activeCounts.P2 * 2 + activeCounts.P3 * 0.5;
  const computedHealthScore = Math.max(0, Number((100 - rawPenalty).toFixed(1)));
  const gateDecision = activeCounts.P0 > 0 || computedHealthScore < 80 ? "BLOCK" : "SHIP";

  return {
    errors,
    warnings,
    summary: {
      totalDefects: items.length,
      activeCounts,
      computedHealthScore,
      gateDecision
    }
  };
}

function validateSignoffFile(signoffPath) {
  const errors = [];
  const warnings = [];
  if (!fs.existsSync(signoffPath)) {
    return {
      errors: [`Signoff file not found: ${signoffPath}`],
      warnings,
      summary: null
    };
  }
  const content = fs.readFileSync(signoffPath, "utf8");
  const passed = (content.match(/\[x\]\s*(?:通过|Pass|准予放行)/gi) || []).length;
  const failed = (content.match(/\[x\]\s*(?:失败|Fail|打回阻塞)/gi) || []).length;
  const naCount = (content.match(/\[x\]\s*N\/A/gi) || []).length;
  const uncheckedRows = (content.match(/\|\s*`?\[\s\]\s*(?:通过|Pass)/gi) || []).length;

  let releaseStatus = "PENDING";
  if (/\[x\]\s*打回阻塞/i.test(content) || failed > 0) releaseStatus = "BLOCK";
  else if (/\[x\]\s*准予放行/i.test(content)) releaseStatus = "SHIP";
  else if (/\[x\]\s*带条件放行/i.test(content)) releaseStatus = "CONDITIONAL_SHIP";

  if (failed > 0) {
    warnings.push(`人工手操验收单存在 ${failed} 项失败记录`);
  }

  return {
    errors,
    warnings,
    summary: { passed, failed, naCount, uncheckedRows, releaseStatus }
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = { catalog: null, ledger: null, signoff: null, errors: [], warnings: [] };

  if (args.catalog) {
    const res = validateCatalogFile(args.catalog, args.repo, args.strict);
    result.catalog = res.stats;
    result.errors.push(...res.errors.map((e) => `[catalog] ${e}`));
    result.warnings.push(...res.warnings.map((w) => `[catalog] ${w}`));
  }

  if (args.ledger) {
    const res = validateLedgerFile(args.ledger, args.strict);
    result.ledger = res.summary;
    result.errors.push(...res.errors.map((e) => `[ledger] ${e}`));
    result.warnings.push(...res.warnings.map((w) => `[ledger] ${w}`));
  }

  if (args.signoff) {
    const res = validateSignoffFile(args.signoff);
    result.signoff = res.summary;
    result.errors.push(...res.errors.map((e) => `[signoff] ${e}`));
    result.warnings.push(...res.warnings.map((w) => `[signoff] ${w}`));
  }

  const blocked =
    result.ledger?.gateDecision === "BLOCK" || result.signoff?.releaseStatus === "BLOCK";
  result.blocked = blocked;

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.catalog) {
      console.log("[validate-catalog] 测试目录统计:", JSON.stringify(result.catalog));
    }
    if (result.ledger) {
      console.log("[validate-catalog] 缺陷台账与健康度:", JSON.stringify(result.ledger));
    }
    if (result.signoff) {
      console.log("[validate-catalog] 手操签核状态:", JSON.stringify(result.signoff));
    }
    for (const w of result.warnings) console.warn(`WARN: ${w}`);
    for (const e of result.errors) console.error(`ERR:  ${e}`);
    console.log(
      `[validate-catalog] errors=${result.errors.length}, warnings=${result.warnings.length}, blocked=${blocked}`
    );
  }

  if (result.errors.length > 0 || (args.failOnBlock && blocked)) {
    process.exit(1);
  }
}

main();
