#!/usr/bin/env node
/**
 * 测试目录、缺陷台账与人工签核单严格门禁校验 CLI。
 * 特性：
 * - 值参数缺失或误传紧邻选项（如 --catalog --strict）直接报错拦截
 * - --strict / --release 扫描全文非代码块 {{TODO:...}} 占位符，绝不放过非表格区域
 * - 围栏代码块状态机 + 取消 25 行硬截断 + §1.1 过滤 N/A/Fail 假盘点
 * - 汇总表带有效 ID 但其他列未填时既报错又照常计入活跃扣分，绝不吞缺陷
 * - --release 下 PENDING / BLOCK / INCOMPLETE / 全 N/A 签核单一律返回非零退出码
 */

import fs from "node:fs";
import path from "node:path";
import { readFlagValue, readInlineFlagValue } from "./lib/cli-args.mjs";
import {
  extractPathTokens,
  hasPlaceholder,
  isSeparatorRow,
  splitTableRow,
  stripBackticks
} from "./lib/markdown-table.mjs";
import { computeHealthScore, EVIDENCE_TAGS, loadScoringConfig } from "./lib/scoring.mjs";

const CLOSED_STATUS_RE = /^(?:已修复|已关闭|已豁免|FIXED|CLOSED|RESOLVED|WAIVED)$/i;
const NOT_EXECUTED_RESULT_RE = /^(?:N\/A|TBD|SKIPPED|PENDING|未执行|未跑|跳过|待定|[-—]+)$/i;

/**
 * 准确判定 §1.1 证据链盘点结果是否为真正失败（绝不误杀 "27 passed / 0 failed" 或 "0 errors"）
 */
function isFailedEvidenceResult(text) {
  if (!text) return false;
  if (/[1-9]\d*\s*(?:failed|failures?|errors?)\b/i.test(text)) return true;
  if (/[1-9]\d*\s*个?(?:失败|错误|不通过)/.test(text)) return true;
  const withoutZeroCounters = text
    .replace(/\b0\s*(?:failed|failures?|errors?)\b/gi, " ")
    .replace(/\b0\s*个?(?:失败|错误|不通过)/g, " ");
  return /(?:^|\b)(?:fail|failed|error)(?:\b|$)|失败|不通过/i.test(withoutZeroCounters);
}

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
    else if (token === "--catalog") {
      args.catalog = readFlagValue(argv, i, "--catalog");
      i += 1;
    } else if (token.startsWith("--catalog=")) {
      args.catalog = readInlineFlagValue(token, "--catalog=");
    } else if (token === "--ledger") {
      args.ledger = readFlagValue(argv, i, "--ledger");
      i += 1;
    } else if (token.startsWith("--ledger=")) {
      args.ledger = readInlineFlagValue(token, "--ledger=");
    } else if (token === "--signoff") {
      args.signoff = readFlagValue(argv, i, "--signoff");
      i += 1;
    } else if (token.startsWith("--signoff=")) {
      args.signoff = readInlineFlagValue(token, "--signoff=");
    } else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      i += 1;
    } else if (token.startsWith("--repo=")) {
      args.repo = readInlineFlagValue(token, "--repo=");
    } else if (token === "--config") {
      args.config = readFlagValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) {
      args.config = readInlineFlagValue(token, "--config=");
    } else if (token === "-h" || token === "--help") {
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
 * 追踪 Markdown 围栏代码块状态（``` 或 ~~~）
 * @param {string} line 当前行
 * @param {{ char: string, len: number } | null} fenceState 当前围栏状态
 */
function updateFenceState(line, fenceState) {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return { insideFence: Boolean(fenceState), nextState: fenceState, isFenceLine: false };
  const marker = m[1];
  const ch = marker[0];
  const len = marker.length;
  const tail = m[2] || "";
  if (!fenceState) {
    if ((ch === "`" && tail.includes("`")) || (ch === "~" && tail.includes("~".repeat(len)))) {
      return { insideFence: false, nextState: null, isFenceLine: false };
    }
    return { insideFence: true, nextState: { char: ch, len }, isFenceLine: true };
  }
  if (fenceState.char === ch && len >= fenceState.len && /^\s*$/.test(tail)) {
    return { insideFence: true, nextState: null, isFenceLine: true };
  }
  return { insideFence: true, nextState: fenceState, isFenceLine: false };
}

function isPathWithin(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isInsideRepo(absRoot, candidate) {
  if (!isPathWithin(absRoot, candidate)) return false;
  if (fs.existsSync(candidate)) {
    try {
      const realRoot = fs.existsSync(absRoot) ? fs.realpathSync.native(absRoot) : absRoot;
      const realCandidate = fs.realpathSync.native(candidate);
      return isPathWithin(realRoot, realCandidate);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 校验主测试目录 TEST-CATALOG.md
 */
function validateCatalogFile(catalogPath, repoRoot, strict, release) {
  const errors = [];
  const warnings = [];
  const absRepoRoot = repoRoot ? path.resolve(repoRoot) : null;
  if (!fs.existsSync(catalogPath)) {
    return {
      errors: [`Catalog file not found: ${catalogPath}`],
      warnings,
      stats: null
    };
  }

  const lines = fs.readFileSync(catalogPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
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
  let fenceState = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];

    const fence = updateFenceState(rawLine, fenceState);
    fenceState = fence.nextState;
    if (fence.insideFence || fence.isFenceLine) {
      continue;
    }

    const cells = splitTableRow(rawLine);

    if (!cells) {
      inCaseTable = false;
      if (hasPlaceholder(rawLine)) {
        const msg = `L${lineNo}: 目录非表格区存在未替换 {{TODO:...}} 占位符`;
        if (strict || release) errors.push(msg);
        else warnings.push(msg);
      }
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

    if (isSeparatorRow(cells)) {
      continue;
    }

    if (!inCaseTable) {
      // 其他配置表格行（如 §1.1 运行环境、§2 ACC 矩阵、§4 专项矩阵）在严格/发版下同样不得留 {{TODO:...}}
      if (hasPlaceholder(rawLine)) {
        const msg = `L${lineNo}: 目录配置表行存在未替换 {{TODO:...}} 占位符`;
        if (strict || release) errors.push(msg);
        else warnings.push(msg);
      }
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

    if (absRepoRoot && !hasPlaceholder(refRaw)) {
      const catalogDir = path.dirname(catalogPath);
      for (const relPath of extractPathTokens(refRaw)) {
        stats.checkedPaths += 1;
        const fromRepo = path.resolve(absRepoRoot, relPath);
        const fromCatalogDir = path.resolve(catalogDir, relPath);
        const repoExists = fs.existsSync(fromRepo);
        const catExists = fs.existsSync(fromCatalogDir);
        const insideRepo = isInsideRepo(absRepoRoot, fromRepo);
        const insideCat = isInsideRepo(absRepoRoot, fromCatalogDir);
        if ((!insideRepo && !insideCat) || (repoExists && !insideRepo) || (catExists && !insideCat)) {
          errors.push(`L${lineNo} (${rawId}): 引用路径越出仓库根目录边界 -> "${relPath}"`);
          continue;
        }
        const validRepoHit = insideRepo && repoExists;
        const validCatHit = insideCat && catExists;
        if (!validRepoHit && !validCatHit) {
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

  const lines = fs.readFileSync(ledgerPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  const items = [];
  const seenDefectIds = new Map();

  let inEvidenceTable = false;
  let evResultIdx = 2;
  let executedChecks = 0;
  let hasFailedEvidence = false;

  let inSummaryTable = false;
  let sumColIdx = {};
  let fenceState = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];

    const fence = updateFenceState(line, fenceState);
    fenceState = fence.nextState;
    if (fence.insideFence || fence.isFenceLine) {
      continue;
    }

    // 1. 解析缺陷详情卡片（不设 25 行截断，代码块状态机精准隔绝代码块内 --- / ###）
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

      const sliceLines = [titleAndTags];
      let innerFence = null;
      let cardEndIdx = i;
      for (let j = i + 1; j < lines.length; j += 1) {
        const subLine = lines[j];
        const subFence = updateFenceState(subLine, innerFence);
        innerFence = subFence.nextState;
        if (!subFence.insideFence && !subFence.isFenceLine) {
          if (/^\s*(?:#{1,4}\s+|---\s*$|\|)/.test(subLine)) break;
          if (hasPlaceholder(subLine)) {
            if (strict || release) {
              errors.push(`L${j + 1} (${id}): 缺陷卡片正文存在未替换 {{TODO:...}} 占位符`);
            } else {
              warnings.push(`L${j + 1} (${id}): 缺陷卡片正文存在未替换 {{TODO:...}} 占位符`);
            }
          }
        }
        sliceLines.push(subLine);
        cardEndIdx = j;
      }
      const bodySlice = sliceLines.join("\n");
      // 跳过已扫描过的卡片正文行，避免重复扫描
      i = cardEndIdx;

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
      if (hasPlaceholder(line)) {
        const msg = `L${lineNo}: 台账正文存在未替换 {{TODO:...}} 占位符`;
        if (strict || release) errors.push(msg);
        else warnings.push(msg);
      }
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
        else if (
          lower.includes("描述") ||
          lower.includes("问题") ||
          lower.includes("description") ||
          lower.includes("summary")
        ) {
          sumColIdx.desc = idx;
        }
      });
      continue;
    }

    if (isSeparatorRow(cells)) continue;

    if (inEvidenceTable) {
      const resultCell = stripBackticks(cells[evResultIdx] ?? "");
      if (resultCell && !hasPlaceholder(resultCell) && !NOT_EXECUTED_RESULT_RE.test(resultCell)) {
        executedChecks += 1;
        if (isFailedEvidenceResult(resultCell)) {
          hasFailedEvidence = true;
        }
      } else if (hasPlaceholder(line)) {
        const msg = `L${lineNo}: 台账证据盘点表存在未替换 {{TODO:...}} 占位符`;
        if (strict || release) errors.push(msg);
        else warnings.push(msg);
      }
      continue;
    }

    if (!inSummaryTable && !isSeparatorRow(cells) && hasPlaceholder(line)) {
      const msg = `L${lineNo}: 台账表格行（如健康分/疑点区）存在未替换 {{TODO:...}} 占位符`;
      if (strict || release) errors.push(msg);
      else warnings.push(msg);
      continue;
    }

    if (inSummaryTable) {
      const cellId = stripBackticks(cells[sumColIdx.id ?? 0]);
      if (!/^(P[0-3]-\d+|BUG-\d+)$/.test(cellId)) continue;

      const rawDescIdx = sumColIdx.desc ?? (cells.length > 4 ? 4 : cells.length - 1);
      const descCell = stripBackticks(cells[rawDescIdx] || "");
      const hasRowPlaceholder = hasPlaceholder(line);
      const nonIdBlank = cells.slice(1).every((c) => !stripBackticks(c) || hasPlaceholder(c));
      const isTemplatePlaceholderRow = hasPlaceholder(cellId) || hasPlaceholder(descCell) || nonIdBlank;

      if (isTemplatePlaceholderRow) {
        if (strict || release) {
          errors.push(`L${lineNo} (${cellId}): 汇总表行包含未替换 {{TODO:...}} 占位符`);
        }
        continue;
      }

      // 关键防吞缺陷逻辑：ID 与描述已是真实缺陷，哪怕回归用例等次要列带 {{TODO}}，照常登记计分，严格模式下同时报错
      if (hasRowPlaceholder) {
        if (strict || release) {
          errors.push(`L${lineNo} (${cellId}): 汇总表行次要列存在未替换 {{TODO:...}} 占位符（已计入缺陷统计）`);
        } else {
          warnings.push(`L${lineNo} (${cellId}): 汇总表行存在 {{TODO:...}} 占位符`);
        }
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

  const missingDefectsOnFailure = hasFailedEvidence && items.length === 0;
  const auditComplete = (executedChecks > 0 || items.length > 0) && !missingDefectsOnFailure;
  const scoreRes = computeHealthScore(
    activeCounts,
    scoringConfig,
    auditComplete,
    strict || release
  );

  if (missingDefectsOnFailure && (strict || release)) {
    errors.push("§1.1 证据链盘点存在明确 Fail 记录，但缺陷台账未登记任何对应缺陷条目，判定为不完整审计。");
  } else if (scoreRes.gateDecision === "INCOMPLETE") {
    errors.push(
      "台账未填写任何有效的已执行证据盘点（§1.1，排除 N/A）或实证缺陷条目，严格/发版模式下拒绝以空账返回 SHIP。"
    );
  }

  if (release && scoreRes.gateDecision === "BLOCK") {
    errors.push(
      `发版模式下（--release）缺陷台账触发阻断（healthScore=${scoreRes.computedHealthScore}, P0=${activeCounts.P0}）。`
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
 * 严格限定在表格结果/状态单元格内解析勾选状态，防止备注栏伪造与结论行混入计数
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

  const content = fs.readFileSync(signoffPath, "utf8").replace(/^\uFEFF/, "");
  const lines = content.split(/\r?\n/);

  let passed = 0;
  let failed = 0;
  let naCount = 0;
  let uncheckedRows = 0;
  let todoCount = 0;
  let statusColIdx = -1;
  let fenceState = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];

    const fence = updateFenceState(rawLine, fenceState);
    fenceState = fence.nextState;
    if (fence.insideFence || fence.isFenceLine) continue;

    if (hasPlaceholder(rawLine)) {
      todoCount += 1;
    }

    const cells = splitTableRow(rawLine);
    if (!cells) {
      statusColIdx = -1;
      continue;
    }

    if (cells.some((c) => /^(?:结果|状态|Status|Result)$/i.test(c))) {
      statusColIdx = cells.findIndex((c) => /^(?:结果|状态|Status|Result)$/i.test(c));
      continue;
    }
    if (isSeparatorRow(cells)) continue;

    const targetCell =
      statusColIdx >= 0 && cells[statusColIdx] !== undefined
        ? stripBackticks(cells[statusColIdx])
        : stripBackticks(
            cells.find((c) => /\[[ xX]\]\s*(?:通过|Pass|失败|Fail|N\/A)/i.test(c)) || ""
          );

    if (!targetCell || !/\[[ xX]\]/.test(targetCell)) continue;

    const hasPass = /\[x\]\s*(?:通过|Pass\b)/i.test(targetCell);
    const hasFail = /\[x\]\s*(?:失败|Fail\b)/i.test(targetCell);
    const hasNa = /\[x\]\s*N\/A(?![A-Za-z0-9])/i.test(targetCell);

    if ((hasPass && hasFail) || (hasPass && hasNa) || (hasFail && hasNa)) {
      errors.push(`L${lineNo}: 人工签核行状态单元格互斥选项被同时勾选（"${targetCell}"）`);
    }

    if (hasPass) passed += 1;
    if (hasFail) failed += 1;
    if (hasNa) naCount += 1;
    if (!hasPass && !hasFail && !hasNa) {
      uncheckedRows += 1;
    }
  }

  // 先过滤全部围栏代码块与 Markdown 表格行，再从末尾提取“最终结论”段落，防止代码样例或表格备注抢先截断
  let cFence = null;
  const safeSignoffLines = [];
  for (const l of lines) {
    const f = updateFenceState(l, cFence);
    cFence = f.nextState;
    if (f.insideFence || f.isFenceLine || splitTableRow(l)) continue;
    safeSignoffLines.push(l);
  }
  const hasDecisionBox = (text) => /\[[ xX]\]\s*(?:打回阻塞|准予放行|带条件放行)/.test(text);
  const collectWindow = (startIdx) => {
    const collected = [];
    for (let k = startIdx; k < Math.min(safeSignoffLines.length, startIdx + 6); k += 1) {
      const l = safeSignoffLines[k];
      if (k > startIdx && /^\s*#{1,6}\s/.test(l)) break;
      collected.push(l);
    }
    return collected.join("\n");
  };

  let conclusionIdx = -1;
  // 优先定位紧随复选框裁决选项的“最终结论”区块，防止文末备注再次提及“最终结论”引起误裁
  for (let idx = safeSignoffLines.length - 1; idx >= 0; idx -= 1) {
    if (/最终结论/.test(safeSignoffLines[idx]) && hasDecisionBox(collectWindow(idx))) {
      conclusionIdx = idx;
      break;
    }
  }
  if (conclusionIdx < 0) {
    for (let idx = safeSignoffLines.length - 1; idx >= 0; idx -= 1) {
      if (/^\s*(?:#{1,6}\s|[-*]\s*\*\*|\*\*).*最终结论/.test(safeSignoffLines[idx])) {
        conclusionIdx = idx;
        break;
      }
    }
  }
  const conclusionBlock = conclusionIdx >= 0 ? collectWindow(conclusionIdx) : safeSignoffLines.join("\n");
  const hitBlock = /\[x\]\s*打回阻塞/i.test(conclusionBlock);
  const hitShip = /\[x\]\s*准予放行/i.test(conclusionBlock);
  const hitCond = /\[x\]\s*带条件放行/i.test(conclusionBlock);

  if ([hitBlock, hitShip, hitCond].filter(Boolean).length > 1) {
    errors.push("人工签核单最终结论同时勾选了多个互斥结论选项。");
  }

  let releaseStatus = "PENDING";
  if (hitBlock || failed > 0) releaseStatus = "BLOCK";
  else if (hitShip) releaseStatus = "SHIP";
  else if (hitCond) releaseStatus = "CONDITIONAL_SHIP";

  if (failed > 0) {
    warnings.push(`人工手操验收单存在 ${failed} 项失败记录`);
  }

  if (release) {
    if (releaseStatus === "PENDING") {
      errors.push("发版模式下（--release）人工签核单最终结论仍为 PENDING，禁止放行。");
    }
    if (releaseStatus === "BLOCK") {
      errors.push("发版模式下（--release）人工签核单处于 BLOCK 阻塞状态，禁止放行。");
    }
    if (uncheckedRows > 0) {
      errors.push(`发版模式下（--release）人工签核单仍有 ${uncheckedRows} 项未勾选检查行。`);
    }
    if (todoCount > 0) {
      errors.push(`发版模式下（--release）人工签核单仍有 ${todoCount} 处未替换 {{TODO:...}} 占位符。`);
    }
    if (releaseStatus === "SHIP" && passed === 0) {
      errors.push("发版模式下（--release）不能在全勾 N/A（0 项真实通过）的情况下直接准予放行。");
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

  // 在 --release 模式下，任何阻断状态即使未传 --fail-on-block 也必然失败退出
  if (result.errors.length > 0 || ((args.failOnBlock || args.release) && result.blocked)) {
    process.exit(1);
  }
}

try {
  main();
} catch (err) {
  console.error(`[validate-catalog] 错误: ${err?.message || err}`);
  process.exit(1);
}
