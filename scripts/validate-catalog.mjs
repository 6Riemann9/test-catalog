#!/usr/bin/env node
/**
 * 测试目录、缺陷台账与人工签核单严格门禁校验 CLI。
 * 特性：
 * - 使用 {{TODO:...}} 专用占位符判定，彻底避免 <script> / Promise<void> 等误杀
 * - 状态机式表格切分，兼容转义 \| 与行内代码 `a || b`
 * - 显式状态列与字段解析，消除自由描述词含 "closed" 误关闭漏洞
 * - 统一健康分算法，支持 --config 自定义权重，且空台账在 --strict/--release 报 INCOMPLETE
 * - 支持 --release 发版强门禁：PENDING 或未勾完签核单必阻断
 */

import fs from "node:fs";
import path from "node:path";
import {
  extractPathTokens,
  hasPlaceholder,
  isSeparatorRow,
  splitTableRow,
  stripBackticks
} from "./lib/markdown-table.mjs";
import { computeHealthScore, EVIDENCE_TAGS, loadScoringConfig } from "./lib/scoring.mjs";

const CLOSED_STATUS_RE = /^(?:已修复|已关闭|已豁免|FIXED|CLOSED|RESOLVED|WAIVED)$/i;

/**
 * 解析 CLI 参数
 * @param {string[]} argv CLI 参数列表
 */
function parseArgs(argv) {
  const args = {
    catalog: null,
    ledger: null,
    signoff: null,
    repo: null,
    config: null,
    strict: false,
    release: false,
    failOnBlock: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--strict") args.strict = true;
    else if (token === "--release") args.release = true;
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
    else if (token === "--config" && argv[i + 1]) args.config = argv[++i];
    else if (token.startsWith("--config=")) args.config = token.slice("--config=".length);
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node validate-catalog.mjs [--catalog <path>] [--ledger <path>] [--signoff <path>] [--repo <dir>] [--config <json>] [--strict] [--release] [--fail-on-block] [--json]"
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
  if (args.config) args.config = path.resolve(args.config);
  return args;
}

/**
 * 校验主测试目录 TEST-CATALOG.md
 */
function validateCatalogFile(catalogPath, repoRoot, strict, release) {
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
      if (strict || release) {
        errors.push(`L${lineNo}: Case ID 为空或仍包含未填占位符 "${rawId}"`);
      }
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
    const refIsEmpty = !refClean || /^[-—]+$/.test(refClean) || hasPlaceholder(refClean);
    if ((risk === "R0" || ((strict || release) && risk === "R1")) && refIsEmpty) {
      errors.push(`L${lineNo} (${rawId}): ${risk} 高优用例必须填写自动化脚本路径或手操指引`);
    }

    if (hasPlaceholder(rawLine)) {
      const msg = `L${lineNo} (${rawId}): 行内存在未替换 {{TODO:...}} 占位符`;
      if (strict || release) errors.push(msg);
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
    const emptyMsg = "未解析到任何有效 Case ID 数据行（可能仍为未填充模板）。";
    if (strict || release) errors.push(emptyMsg);
    else warnings.push(emptyMsg);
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

/**
 * 校验缺陷审计台账 BUG-AUDIT-LEDGER.md，并基于共享模型计算健康分
 */
function validateLedgerFile(ledgerPath, scoringConfig, strict, release) {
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

  let inEvidenceTable = false;
  let evResultIdx = 2;
  let executedChecks = 0;

  let inSummaryTable = false;
  let sumColIdx = {};

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];

    // 1. 解析缺陷详情卡片：### `[P0-01]` 描述 `[证据标签]` 或 `[BUG-01]`
    const headingMatch = /^#{3,4}\s+`?\[(P[0-3]-\d+|BUG-\d+)\]`?\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      inEvidenceTable = false;
      inSummaryTable = false;

      const id = headingMatch[1];
      const titleAndTags = headingMatch[2];

      if (hasPlaceholder(titleAndTags)) {
        if (strict || release) {
          errors.push(`L${lineNo} (${id}): 缺陷卡片标题存在未填 {{TODO:...}} 占位符`);
        }
        continue;
      }

      if (seenDefectIds.has(id)) {
        errors.push(`L${lineNo}: 重复缺陷编号 ${id}（首次出现在 L${seenDefectIds.get(id)}）`);
      } else {
        seenDefectIds.set(id, lineNo);
      }

      // 向下收集到下一个标题或分隔线之前的正文，防止跨卡片借用标签
      const sliceLines = [titleAndTags];
      for (let j = i + 1; j < Math.min(lines.length, i + 25); j += 1) {
        if (/^\s*(?:#{2,4}\s+|---\s*$)/.test(lines[j])) break;
        sliceLines.push(lines[j]);
      }
      const bodySlice = sliceLines.join("\n");

      // 严重度优先从 ID 前缀获取；BUG-xx 需显式读取标题/正文级别，未注明则在严格模式报错
      let severity = /^P[0-3]/.exec(id)?.[0] || null;
      if (!severity) {
        const titleSev = /\[(P[0-3])\]/i.exec(titleAndTags)?.[1];
        const bodySev = /^\s*[-*]\s*\*\*(?:严重度|级别|Severity)\*\*[：:]\s*`?(P[0-3])`?/im.exec(
          bodySlice
        )?.[1];
        severity = (titleSev || bodySev || "").toUpperCase() || null;
        if (!severity) {
          if (strict || release) {
            errors.push(`L${lineNo} (${id}): BUG 卡片必须显式标注严重度 [P0..P3] 或 "- **级别**：P1"`);
          } else {
            warnings.push(`L${lineNo} (${id}): 未显式标注严重度，临时按 P2 计分`);
          }
          severity = "P2";
        }
      }

      const foundTags = EVIDENCE_TAGS.filter((tag) => bodySlice.includes(tag));
      if (foundTags.length === 0) {
        errors.push(`L${lineNo} (${id}): 缺少标准实证标签（需挂 ${EVIDENCE_TAGS.join(" / ")} 之一）`);
      }

      // 状态只认显式状态标签或 "- **状态**：..." 字段，防止正文自由描述触发误关闭
      const hasClosedTag = /\[(?:已修复|已关闭|已豁免|FIXED|CLOSED|RESOLVED|WAIVED)\]/i.test(
        titleAndTags
      );
      const statusFieldMatch = /^\s*[-*]\s*\*\*(?:状态|Status)\*\*[：:]\s*`?([^\r\n`]+)`?/im.exec(
        bodySlice
      );
      const hasClosedField = statusFieldMatch
        ? CLOSED_STATUS_RE.test(statusFieldMatch[1].trim())
        : false;
      const closed = hasClosedTag || hasClosedField;

      items.push({ id, severity, closed, evidence: foundTags, lineNo });
      continue;
    }

    // 2. 表格识别与解析（证据盘点表 & P2/P3 汇总表）
    const cells = splitTableRow(line);
    if (!cells) {
      inEvidenceTable = false;
      inSummaryTable = false;
      continue;
    }

    if (cells.some((c) => /验证维度|Verify\s*Dimension/i.test(c))) {
      inEvidenceTable = true;
      inSummaryTable = false;
      evResultIdx = cells.findIndex((c) => /结果|Result/i.test(c));
      if (evResultIdx < 0) evResultIdx = 2;
      continue;
    }

    if (
      cells.some((c) => /^ID$/i.test(c)) &&
      cells.some((c) => /级别|Severity/i.test(c))
    ) {
      inSummaryTable = true;
      inEvidenceTable = false;
      sumColIdx = {};
      cells.forEach((h, idx) => {
        const lower = h.toLowerCase();
        if (lower === "id") sumColIdx.id = idx;
        else if (lower.includes("级别") || lower.includes("severity")) sumColIdx.sev = idx;
        else if (lower.includes("状态") || lower.includes("status")) sumColIdx.status = idx;
        else if (lower.includes("证据") || lower.includes("evidence")) sumColIdx.evidence = idx;
      });
      continue;
    }

    if (isSeparatorRow(cells)) continue;

    if (inEvidenceTable) {
      const resultCell = stripBackticks(cells[evResultIdx] ?? "");
      if (resultCell && !/^[-—]+$/.test(resultCell) && !hasPlaceholder(resultCell)) {
        executedChecks += 1;
      }
      continue;
    }

    if (inSummaryTable) {
      const cellId = stripBackticks(cells[sumColIdx.id ?? 0]);
      if (!/^(P[0-3]-\d+|BUG-\d+)$/.test(cellId)) continue;

      if (hasPlaceholder(line)) {
        if (strict || release) {
          warnings.push(`L${lineNo} (${cellId}): 汇总表行包含 {{TODO:...}} 占位符，已跳过统计`);
        }
        continue;
      }

      if (seenDefectIds.has(cellId)) {
        errors.push(`L${lineNo}: 重复缺陷编号 ${cellId}（首次出现在 L${seenDefectIds.get(cellId)}）`);
      } else {
        seenDefectIds.set(cellId, lineNo);
      }

      const sevRaw = stripBackticks(cells[sumColIdx.sev ?? 1] || "");
      const sevMatch = /^(P[0-3])$/i.exec(sevRaw) || /^(P[0-3])/.exec(cellId);
      const severity = sevMatch ? sevMatch[1].toUpperCase() : "P2";

      const evidenceText =
        sumColIdx.evidence !== undefined ? cells[sumColIdx.evidence] || "" : cells.join(" | ");
      const foundTags = EVIDENCE_TAGS.filter((tag) => evidenceText.includes(tag));
      if (foundTags.length === 0) {
        errors.push(`L${lineNo} (${cellId}): 汇总表行缺少标准实证标签`);
      }

      let closed = false;
      if (sumColIdx.status !== undefined) {
        const statusCell = stripBackticks(cells[sumColIdx.status] || "");
        closed = CLOSED_STATUS_RE.test(statusCell);
      } else if (strict || release) {
        warnings.push(`L${lineNo} (${cellId}): 汇总表缺少独立"状态"列，默认按 OPEN 计入扣分`);
      }

      items.push({ id: cellId, severity, closed, evidence: foundTags, lineNo });
    }
  }

  const activeCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const item of items) {
    if (!item.closed) {
      activeCounts[item.severity] += 1;
    }
  }

  // 若既无执行盘点也无任何有效缺陷记录，判定证据链不完整，严禁假绿 100 分 SHIP
  const auditComplete = executedChecks > 0 || items.length > 0;
  const scoreRes = computeHealthScore(
    activeCounts,
    scoringConfig,
    auditComplete,
    strict || release
  );

  if (scoreRes.gateDecision === "INCOMPLETE") {
    errors.push(
      "台账未填写任何已执行的证据盘点（§1.1）或实证缺陷条目，严格/发版模式下拒绝以空账返回 100 分 SHIP。"
    );
  }

  return {
    errors,
    warnings,
    summary: {
      totalDefects: items.length,
      executedChecks,
      auditComplete,
      activeCounts,
      computedHealthScore: scoreRes.computedHealthScore,
      rawPenalty: scoreRes.rawPenalty,
      passThreshold: scoringConfig.passThreshold,
      gateDecision: scoreRes.gateDecision
    }
  };
}

/**
 * 校验人工手操验收签核单 MANUAL-QA-SIGNOFF.md
 */
function validateSignoffFile(signoffPath, release) {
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
  const lines = content.split(/\r?\n/);

  const passed = (content.match(/\[x\]\s*(?:通过|Pass|准予放行)/gi) || []).length;
  const failed = (content.match(/\[x\]\s*(?:失败|Fail|打回阻塞)/gi) || []).length;
  const naCount = (content.match(/\[x\]\s*N\/A/gi) || []).length;
  const uncheckedRows = lines.filter((l) => {
    const trimmed = l.trim();
    if (!trimmed.startsWith("|")) return false;
    return /\[\s\]\s*(?:通过|Pass)/i.test(trimmed) && !/\[x\]/i.test(trimmed);
  }).length;
  const todoCount = lines.filter((l) => hasPlaceholder(l)).length;

  let releaseStatus = "PENDING";
  if (/\[x\]\s*打回阻塞/i.test(content) || failed > 0) releaseStatus = "BLOCK";
  else if (/\[x\]\s*准予放行/i.test(content)) releaseStatus = "SHIP";
  else if (/\[x\]\s*带条件放行/i.test(content)) releaseStatus = "CONDITIONAL_SHIP";

  if (failed > 0) {
    warnings.push(`人工手操验收单存在 ${failed} 项失败记录`);
  }

  if (release) {
    if (releaseStatus === "PENDING") {
      errors.push("发版模式下（--release）人工签核单最终结论仍为 PENDING，禁止放行。");
    }
    if (uncheckedRows > 0) {
      errors.push(`发版模式下（--release）人工签核单仍有 ${uncheckedRows} 项未勾选检查行。`);
    }
    if (todoCount > 0) {
      errors.push(`发版模式下（--release）人工签核单仍有 ${todoCount} 处未替换 {{TODO:...}} 占位符。`);
    }
  }

  return {
    errors,
    warnings,
    summary: { passed, failed, naCount, uncheckedRows, todoCount, releaseStatus }
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const fallbackDir = args.repo || (args.ledger ? path.dirname(args.ledger) : null);
  let scoringConfig;
  try {
    scoringConfig = loadScoringConfig(args.config, fallbackDir);
  } catch (err) {
    console.error(`[validate-catalog] ${(err && err.message) || err}`);
    process.exit(1);
  }

  const result = { catalog: null, ledger: null, signoff: null, errors: [], warnings: [] };

  if (args.catalog) {
    const res = validateCatalogFile(args.catalog, args.repo, args.strict, args.release);
    result.catalog = res.stats;
    result.errors.push(...res.errors.map((e) => `[catalog] ${e}`));
    result.warnings.push(...res.warnings.map((w) => `[catalog] ${w}`));
  }

  if (args.ledger) {
    const res = validateLedgerFile(args.ledger, scoringConfig, args.strict, args.release);
    result.ledger = res.summary;
    result.errors.push(...res.errors.map((e) => `[ledger] ${e}`));
    result.warnings.push(...res.warnings.map((w) => `[ledger] ${w}`));
  }

  if (args.signoff) {
    const res = validateSignoffFile(args.signoff, args.release);
    result.signoff = res.summary;
    result.errors.push(...res.errors.map((e) => `[signoff] ${e}`));
    result.warnings.push(...res.warnings.map((w) => `[signoff] ${w}`));
  }

  const signoffBlocked =
    result.signoff?.releaseStatus === "BLOCK" ||
    (args.release &&
      Boolean(result.signoff) &&
      (result.signoff.releaseStatus === "PENDING" ||
        result.signoff.uncheckedRows > 0 ||
        result.signoff.todoCount > 0));

  const blocked =
    result.ledger?.gateDecision === "BLOCK" ||
    result.ledger?.gateDecision === "INCOMPLETE" ||
    signoffBlocked;
  result.blocked = Boolean(blocked);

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
      `[validate-catalog] errors=${result.errors.length}, warnings=${result.warnings.length}, blocked=${result.blocked}`
    );
  }

  if (result.errors.length > 0 || (args.failOnBlock && result.blocked)) {
    process.exit(1);
  }
}

main();
