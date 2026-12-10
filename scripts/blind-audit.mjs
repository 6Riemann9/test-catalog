#!/usr/bin/env node
/**
 * 零记忆独立盲审数据包生成与门禁报告校验器（blind-audit）。
 * - 生成模式：抽取纯代码（带行号）、测试、客观 diff 与静态假绿/变异红旗，刻意隔离主观注释/commit message，防止上下文污染
 * - 校验模式（--verify）：校验独立审计报告的总分、裁决、核查文件与开放 P0/P1 的精确行号证据
 */

import fs from "node:fs";
import path from "node:path";
import { readFlagValue, readInlineFlagValue } from "./lib/cli-args.mjs";
import { loadProjectConfig } from "./lib/config-loader.mjs";
import { CODE_FILE_EXT_RE } from "./lib/language-registry.mjs";
import { stripFencedCodeBlocks } from "./lib/markdown-table.mjs";
import { discoverMutants } from "./lib/mutation-engine.mjs";
import { detectRepoAssets, getCachedRepoFiles, tryExecFile } from "./lib/repo-detect.mjs";
import { auditTestFiles } from "./lib/test-auditor.mjs";
import { selectTestsForRepo } from "./lib/test-selector.mjs";
import { chooseCodeFence, isCliEntry, sliceUtf8Safe, stripBom } from "./lib/text-lines.mjs";

const PURE_NONE_RE = /^\s*[:：\-]?\s*(?:无|none|0|暂无|无发现|未发现)[。.]?\s*$/i;
const EXPLICIT_CLOSED_PREFIX_RE =
  /^\s*(?:\*\*|\[)*\s*(?:FIXED|CLOSED|RESOLVED|WAIVED|已修复|已关闭|已豁免)(?:\*\*|\])*(?:\s|$|[:：\-|])/i;
const EXPLICIT_CLOSED_TABLE_TAIL_RE =
  /\|\s*(?:[`*]+)?(?:FIXED|CLOSED|RESOLVED|WAIVED|已修复|已关闭|已豁免)(?:[`*]+)?\s*\|?\s*$/i;

function parseArgs(argv) {
  const args = {
    repo: process.cwd(),
    repoExplicit: false,
    target: null,
    changed: null,
    base: "HEAD",
    maxFileBytes: 16000,
    maxFiles: 12,
    config: null,
    out: null,
    verify: null,
    minScore: 80,
    failOnP0: true,
    failOnP1: false,
    json: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") args.json = true;
    else if (token === "--fail-on-p0") args.failOnP0 = true;
    else if (token === "--no-fail-on-p0") args.failOnP0 = false;
    else if (token === "--fail-on-p1") args.failOnP1 = true;
    else if (token === "--repo") {
      args.repo = readFlagValue(argv, i, "--repo");
      args.repoExplicit = true;
      i += 1;
    } else if (token.startsWith("--repo=")) {
      args.repo = readInlineFlagValue(token, "--repo=");
      args.repoExplicit = true;
    } else if (token === "--max-files") {
      args.maxFiles = Number(readFlagValue(argv, i, "--max-files"));
      i += 1;
    } else if (token.startsWith("--max-files=")) {
      args.maxFiles = Number(readInlineFlagValue(token, "--max-files="));
    } else if (token === "--target") {
      args.target = readFlagValue(argv, i, "--target");
      i += 1;
    } else if (token.startsWith("--target=")) args.target = readInlineFlagValue(token, "--target=");
    else if (token === "--changed") {
      args.changed = readFlagValue(argv, i, "--changed");
      i += 1;
    } else if (token.startsWith("--changed=")) args.changed = readInlineFlagValue(token, "--changed=");
    else if (token === "--base") {
      args.base = readFlagValue(argv, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) args.base = readInlineFlagValue(token, "--base=");
    else if (token === "--max-file-bytes") {
      args.maxFileBytes = Number(readFlagValue(argv, i, "--max-file-bytes"));
      i += 1;
    } else if (token.startsWith("--max-file-bytes=")) {
      args.maxFileBytes = Number(readInlineFlagValue(token, "--max-file-bytes="));
    } else if (token === "--config") {
      args.config = readFlagValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) args.config = readInlineFlagValue(token, "--config=");
    else if (token === "--out") {
      args.out = readFlagValue(argv, i, "--out");
      i += 1;
    } else if (token.startsWith("--out=")) args.out = readInlineFlagValue(token, "--out=");
    else if (token === "--verify") {
      args.verify = readFlagValue(argv, i, "--verify");
      i += 1;
    } else if (token.startsWith("--verify=")) args.verify = readInlineFlagValue(token, "--verify=");
    else if (token === "--min-score") {
      args.minScore = Number(readFlagValue(argv, i, "--min-score"));
      i += 1;
    } else if (token.startsWith("--min-score=")) {
      args.minScore = Number(readInlineFlagValue(token, "--min-score="));
    } else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node blind-audit.mjs --repo <dir> [--target <csv>] [--changed <csv>] [--base <ref>] [--max-file-bytes 16000] [--max-files 12] [--out <packet.md>] [--verify <report.md> [--repo <dir>] --min-score 80 --fail-on-p0 --fail-on-p1] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }

  if (!Number.isFinite(args.maxFileBytes) || args.maxFileBytes < 500) {
    console.error(`Invalid --max-file-bytes "${args.maxFileBytes}" (must be >= 500).`);
    process.exit(1);
  }
  if (!Number.isInteger(args.maxFiles) || args.maxFiles < 1) {
    console.error(`Invalid --max-files "${args.maxFiles}" (must be integer >= 1).`);
    process.exit(1);
  }
  if (!Number.isFinite(args.minScore) || args.minScore < 0 || args.minScore > 100) {
    console.error(`Invalid --min-score "${args.minScore}" (must be within [0, 100]).`);
    process.exit(1);
  }
  args.repo = path.resolve(args.repo);
  return args;
}

function formatNumberedSource(absPath, maxBytes) {
  if (!fs.existsSync(absPath)) {
    return { content: "[FILE NOT FOUND ON DISK]", truncated: false, totalBytes: 0 };
  }
  const rawBuf = fs.readFileSync(absPath);
  if (rawBuf.includes(0)) {
    return { content: "[BINARY FILE OMITTED]", truncated: false, totalBytes: rawBuf.length };
  }
  let sliceText = rawBuf.toString("utf8");
  let truncated = false;
  if (rawBuf.length > maxBytes) {
    sliceText = sliceUtf8Safe(rawBuf, maxBytes);
    truncated = true;
  }
  const numbered = sliceText
    .split(/\r?\n/)
    .map((line, i) => `L${i + 1}: ${line}`)
    .join("\n");
  const suffix = truncated
    ? `\n\n[... TRUNCATED: showed first ${maxBytes} / ${rawBuf.length} bytes; read remaining lines manually if auditing tail ...]`
    : "";
  return { content: numbered + suffix, truncated, totalBytes: rawBuf.length };
}

/**
 * 生成零记忆独立盲审数据包（Markdown + 结构摘要）
 */
export function generateBlindAuditPacket(options) {
  const absRepo = path.resolve(options.repoDir || process.cwd());
  const projectCfg = loadProjectConfig(options.configPath || null, absRepo);
  const recon = detectRepoAssets(absRepo, { adapters: projectCfg.adapters });
  const maxFileBytes = options.maxFileBytes ?? 16000;

  const selected = selectTestsForRepo(absRepo, {
    tier: "T0",
    base: options.base || "HEAD",
    changed: options.changed || null,
    target: options.target || null,
    configPath: options.configPath || null,
    projectConfig: projectCfg,
    recon,
    precomputedFiles: getCachedRepoFiles(recon),
    directOnly: Boolean(options.target)
  });

  const allTestsSet = new Set([...recon.assets.unitTests, ...recon.assets.e2eSpecs]);
  const isRustInlineTestSource = (f) =>
    /\.rs$/i.test(f) && !/(?:^|\/)tests\//i.test(f) && !/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.rs$/i.test(f);
  const directTargetFiles = selected.changedFiles.filter((f) => !allTestsSet.has(f) || isRustInlineTestSource(f));
  const relatedTestFiles = [
    ...new Set([
      ...selected.changedFiles.filter((f) => allTestsSet.has(f)),
      ...selected.selectedUnitTests.map((x) => x.file),
      ...selected.selectedE2eSpecs.map((x) => x.file)
    ])
  ].sort();

  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles >= 1 ? options.maxFiles : 12;
  const sourceFiles = directTargetFiles.slice(0, maxFiles);
  const omittedSourceFiles = directTargetFiles.slice(maxFiles);
  const testFiles = relatedTestFiles.slice(0, maxFiles);
  const omittedTestFiles = relatedTestFiles.slice(maxFiles);

  // 对全部关联测试跑自动化反假绿测试审计（不因 Markdown 快照截断漏审）
  const testAudit = auditTestFiles(absRepo, relatedTestFiles, {
    strict: true,
    tier2Mode: projectCfg.auditTests.tier2Mode,
    ignoreRules: projectCfg.auditTests.ignoreRules,
    ignorePaths: projectCfg.auditTests.ignorePaths,
    maxMockToAssertRatio: projectCfg.auditTests.maxMockToAssertRatio,
    minAssertsPerTest: projectCfg.auditTests.minAssertsPerTest
  });

  // 仅针对可执行源码文件（含自定义适配器语言扩展名）收集候选微变异点作为盲审切入线索（跳过 .md/.json/.yml 等非代码文档）
  const customExts = new Set(
    (projectCfg.adapters || []).flatMap((a) => (Array.isArray(a.extensions) ? a.extensions : []))
  );
  const mutationHints = [];
  for (const sf of sourceFiles) {
    const extLower = path.posix.extname(sf).toLowerCase();
    if (!CODE_FILE_EXT_RE.test(sf) && !customExts.has(extLower)) continue;
    const absSf = path.join(absRepo, sf);
    if (!fs.existsSync(absSf)) continue;
    const text = fs.readFileSync(absSf, "utf8");
    const mutants = discoverMutants(text, sf, { maxMutants: 6 });
    if (mutants.length > 0) {
      mutationHints.push({
        file: sf,
        candidates: mutants.map((m) => `L${m.line} [${m.operator}] ${m.original} -> ${m.mutated}`)
      });
    }
  }

  // 仅收集纯 git diff（刻意不拉取 git log / commit message 防止作者叙事锚定）
  const diffFiles = [...new Set([...sourceFiles, ...testFiles])];
  let pureDiff = "";
  if (diffFiles.length > 0) {
    pureDiff = tryExecFile(
      "git",
      ["-c", "core.quotepath=false", "diff", options.base || "HEAD", "--", ...diffFiles],
      absRepo
    );
    const diffBuf = Buffer.from(pureDiff, "utf8");
    if (diffBuf.length > maxFileBytes) {
      pureDiff =
        sliceUtf8Safe(diffBuf, maxFileBytes) + "\n\n[... DIFF TRUNCATED FOR CONTEXT BUDGET ...]";
    }
  }

  const lines = [];
  lines.push("# Zero-Memory Adversarial Blind Audit Packet");
  lines.push("");
  lines.push("> **零记忆审校指令（严格隔离规则）**：");
  lines.push("> 1. 你被假设为**完全不知道任何历史对话、设计动机、作者自述或既定辩解**的外部敌意安全/质量审计员。");
  lines.push("> 2. 禁止“替代码找补”：只相信下列实际文件原文、客观红旗与你能亲自核实的命令证据。");
  lines.push("> 3. 每一条开放态 `P0` / `P1` 缺陷**必须附带精确的 `文件路径:行号` 证据**；无行号证据的泛泛抱怨将不予验收。");
  lines.push("");
  lines.push("## 1. 审计对象与客观元数据");
  lines.push("");
  lines.push(`- 仓库: \`${recon.projectName}\` (\`${recon.stacks.join(", ") || "Generic"}\`)`);
  lines.push(`- 选中源码文件 (${sourceFiles.length}): ${sourceFiles.map((f) => `\`${f}\``).join(", ") || "（无显式源码变更，请核查以下测试/范围）"}`);
  if (omittedSourceFiles.length > 0) {
    lines.push(`- **[预算截断提示] 未内联源码文件 (${omittedSourceFiles.length})**: ${omittedSourceFiles.map((f) => `\`${f}\``).join(", ")}（请审查员按需手动读取）`);
  }
  lines.push(`- 关联测试文件 (${testFiles.length}): ${testFiles.map((f) => `\`${f}\``).join(", ") || "（未发现关联测试！请按高风险缺少回归覆盖处置）"}`);
  if (omittedTestFiles.length > 0) {
    lines.push(`- **[预算截断提示] 未内联测试文件 (${omittedTestFiles.length})**: ${omittedTestFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  lines.push(`- 建议验证命令: ${selected.suggestedCommands.map((c) => `\`${c}\``).join(" | ") || "无"}`);
  lines.push("");
  lines.push("## 2. 客观机器红旗（Deterministic Pre-Audit）");
  lines.push("");
  lines.push(`- **假绿静态审计（\`audit-tests --strict\`）**：\`${testAudit.status}\`（文件=${testAudit.scannedFiles}, 用例=${testAudit.scannedTests}, errors=${testAudit.errors}, warnings=${testAudit.warnings}, ignored=${testAudit.ignoredCount}）`);
  for (const f of testAudit.findings.slice(0, 20)) {
    lines.push(`  - [${f.severity.toUpperCase()}] \`${f.rule}\` \`${f.file}:${f.line}\` — ${f.message}`);
  }
  if (mutationHints.length > 0) {
    lines.push("- **建议重点拷打的边界与逻辑变异锚点（检查对应测试是否真能拦截这些改动）**：");
    for (const h of mutationHints) {
      lines.push(`  - \`${h.file}\`: ${h.candidates.join("；")}`);
    }
  }
  lines.push("");

  if (pureDiff) {
    const diffFence = chooseCodeFence(pureDiff);
    lines.push("## 3. 纯净 Git Diff（已剥离 Commit 叙事）");
    lines.push("");
    lines.push(`${diffFence}diff`);
    lines.push(pureDiff);
    lines.push(diffFence);
    lines.push("");
  }

  lines.push("## 4. 目标源码原文（带精确行号）");
  lines.push("");
  if (sourceFiles.length === 0) {
    lines.push("（本次目标未指定源码文件）");
  } else {
    for (const sf of sourceFiles) {
      const rendered = formatNumberedSource(path.join(absRepo, sf), maxFileBytes);
      const srcFence = chooseCodeFence(rendered.content);
      lines.push(`### \`${sf}\` (${rendered.totalBytes} bytes)`);
      lines.push("");
      lines.push(`${srcFence}text`);
      lines.push(rendered.content);
      lines.push(srcFence);
      lines.push("");
    }
  }

  lines.push("## 5. 关联测试源码原文（重点排查假 Mock / 永真断言 / 缺边界）");
  lines.push("");
  if (testFiles.length === 0) {
    lines.push("（警告：未匹配到关联测试文件）");
  } else {
    for (const tf of testFiles) {
      const rendered = formatNumberedSource(path.join(absRepo, tf), maxFileBytes);
      const testFence = chooseCodeFence(rendered.content);
      lines.push(`### \`${tf}\` (${rendered.totalBytes} bytes)`);
      lines.push("");
      lines.push(`${testFence}text`);
      lines.push(rendered.content);
      lines.push(testFence);
      lines.push("");
    }
  }

  lines.push("## 6. 标准盲审评分标尺与报告输出契约（供 `--verify` 机读校验）");
  lines.push("");
  lines.push("请独立审查后严格按以下 Markdown 结构输出你的盲审结论（满分 100）：");
  lines.push("- 真实集成兼容性（25 分）");
  lines.push("- 反假绿与测试真实度（25 分）");
  lines.push("- 边界与脏输入对抗能力（20 分）");
  lines.push("- 跨平台、并发与异常恢复健壮性（15 分）");
  lines.push("- 契约与文档一致性（15 分）");
  lines.push("");
  lines.push("```markdown");
  lines.push("# 盲审报告");
  lines.push("- 总分: <0-100> / 100");
  lines.push("- 裁决: APPROVE | CONDITIONAL | REJECT");
  lines.push("- 已核查文件:");
  lines.push("  - `path/to/file.ext`");
  lines.push("");
  lines.push("## 缺陷清单");
  lines.push("- [P1] `path/to/file.ext:42` - 具体缺陷与触发条件");
  lines.push("```");
  lines.push("");

  return {
    repo: recon.repoDir,
    sourceFiles,
    omittedSourceFiles,
    testFiles,
    omittedTestFiles,
    truncatedFiles: omittedSourceFiles.length + omittedTestFiles.length,
    mutationHints,
    testAudit: {
      status: testAudit.status,
      tier2Mode: testAudit.tier2Mode,
      errors: testAudit.errors,
      warnings: testAudit.warnings,
      ignoredCount: testAudit.ignoredCount
    },
    markdown: lines.join("\n")
  };
}

/**
 * 严格校验独立盲审报告（剥离 BOM、严格围栏配对、防加粗 **[P0]** 与正文关闭词绕过）
 */
export function verifyBlindAuditReport(reportPath, options = {}) {
  const absReport = path.resolve(reportPath);
  if (!fs.existsSync(absReport)) {
    throw new Error(`Audit report file not found: ${absReport}`);
  }

  const minScore = options.minScore ?? 80;
  const failOnP0 = options.failOnP0 ?? true;
  const failOnP1 = options.failOnP1 ?? false;

  const rawText = stripBom(fs.readFileSync(absReport, "utf8"));
  const lines = stripFencedCodeBlocks(rawText);
  const cleanText = lines.join("\n");

  const errors = [];

  // 1. 解析总分（兼容 `- **总分**: 92 / 100` 与 `- 总分: **92** / 100`）
  const scoreMatch =
    /^[ \t]*(?:[-*#>]+\s*)?\*?\*?(?:总分|评分|Total\s*Score|Overall\s*Score|Score)\*?\*?\s*[:：]\s*\*?\*?(\d+(?:\.\d+)?)\s*(?:\/\s*100|分)?/im.exec(
      cleanText
    );
  const score = scoreMatch ? Number(scoreMatch[1]) : null;
  if (score === null || !Number.isFinite(score) || score < 0 || score > 100) {
    errors.push({
      code: "missing_or_invalid_score",
      message: "盲审报告缺少合法总分字段（示例：`- 总分: 88 / 100`）。"
    });
  }

  // 2. 解析裁决（兼容 `- **裁决**: APPROVE` 与 `- 裁决: **APPROVE**`）
  const verdictMatch =
    /^[ \t]*(?:[-*#>]+\s*)?\*?\*?(?:裁决|结论|放行裁决|Verdict|Decision)\*?\*?\s*[:：]\s*\*?\*?(APPROVE|CONDITIONAL|REJECT|SHIP|BLOCK)\b/im.exec(
      cleanText
    );
  const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : null;
  if (!verdict) {
    errors.push({
      code: "missing_verdict",
      message: "盲审报告缺少明确裁决字段（APPROVE / CONDITIONAL / REJECT）。"
    });
  }

  // 3. 核查是否至少提及 1 个真实文件路径（排除 v3.0 版本号与 obj.length 等属性表达式）
  const fileEvidenceRe =
    /(?:`[^\s`]+(?:[\\/][^\s`]+|\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|kts|cs|php|rb|swift|dart|cpp|cxx|cc|c|h|hpp|hh|zig|md|json|ya?ml|toml|xml|sh|ps1|bat|cmd|sql|html|css|vue|svelte|txt|lock))(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?`|(?:^|[\s(])[^\s/()[\]]+[\\/][^\s()[\]]+\.[A-Za-z][A-Za-z0-9]{0,7})/mi;
  if (!fileEvidenceRe.test(cleanText)) {
    errors.push({
      code: "missing_audited_files",
      message: "盲审报告未列出任何具体的已核查文件路径（疑似空评）。"
    });
  }

  // 4. 解析活跃缺陷行与精确行号证据（支持中文与 Windows \ 路径；禁止数字如 "1 次" 冒充行号）
  const openFindings = [];
  const openCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
  const fileMentionRe = /(?:^|[\s`"'()（）])[^\s`"'()\[\]]+\.[A-Za-z][A-Za-z0-9]{0,7}(?=[\s`"'()（）:：#]|$)/;
  const lineLocRe =
    /[^\s`"'()\[\]]+\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?|`?\s*(?:[\(（]L?\d+(?:\s*[-–—~]\s*L?\d+)?[\)）]|第\s*\d+(?:\s*[-–—~]\s*\d+)?\s*行|lines?\s+\d+(?:\s*[-–—~]\s*\d+)?))/i;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/\{\{TODO:/i.test(line)) {
      errors.push({
        code: "placeholder_remaining",
        message: `盲审报告第 ${i + 1} 行仍残留 TODO 占位符。`
      });
      continue;
    }

    // 兼容 `- **[P0]** ...`、`1. **[P0]** ...`、`- **[P0]** 【安全越权】`、`- [P1] [认证]`、`- P0-1 ...`、`- **P1**: ...`、`### P0-1 ...`、`| P0 | ... |`
    // 对 `- P0 级别表示...` 等无方括号、无编号且无明确分隔符的常规说明列表直接忽略
    const defectMatch =
      /^[ \t]*(?:([-*]+|\d+\.)|(#{2,6})|(\|))\s*(?:\*\*\s*)?(?:(\[)\s*(P[0-3])(?:(-\d+))?\s*\]|(P[0-3])(?:(-\d+))?\b)(?:\s*\*\*)?(?:(\s*[:：\-\|]\s*)|\s+(?=\S))/i.exec(
        line
      );
    if (!defectMatch) continue;

    const isListBullet = Boolean(defectMatch[1]);
    const isHeading = Boolean(defectMatch[2]);
    const isTableRow = Boolean(defectMatch[3]);
    const hasBrackets = Boolean(defectMatch[4]);
    const severity = (defectMatch[5] || defectMatch[7]).toUpperCase();
    const hasIssueNumber = Boolean(defectMatch[6] || defectMatch[8]);
    const hasExplicitSep = Boolean(defectMatch[9]);

    if (isListBullet && !hasBrackets && !hasIssueNumber && !hasExplicitSep && !fileMentionRe.test(line)) {
      continue;
    }

    // Markdown 分节标题（如 `### P0（阻塞性...）` 或 `### P0 阻断缺陷`）无明确缺陷编号且不含文件引用时，不视为单条开放缺陷
    if (isHeading && !hasIssueNumber && !lineLocRe.test(line)) {
      continue;
    }

    const tail = line.slice(defectMatch.index + defectMatch[0].length);
    const tableTailCells = isTableRow
      ? tail
          .split("|")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const isZeroTableRow =
      isTableRow &&
      tableTailCells.length > 0 &&
      tableTailCells.every((c) => PURE_NONE_RE.test(c) || /^(?:[-—]+|PASS|通过|清零|已清零|0\s*[项个条])$/i.test(c));
    if (
      PURE_NONE_RE.test(tail) ||
      EXPLICIT_CLOSED_PREFIX_RE.test(tail) ||
      isZeroTableRow ||
      (isTableRow && EXPLICIT_CLOSED_TABLE_TAIL_RE.test(tail))
    ) {
      continue;
    }

    // 查看当前行及紧随最多 2 行缩进非边界续行是否包含精确文件路径 + 行号证据（遇列表项/标题/表格/新缺陷头即停，禁止跨项借用）
    const evidenceLines = [line];
    const defectHeadRe =
      /^[ \t]*(?:([-*]+|\d+\.)|(#{2,6})|(\|))\s*(?:\*\*\s*)?(?:(\[)\s*(P[0-3])(?:(-\d+))?\s*\]|(P[0-3])(?:(-\d+))?\b)/i;
    for (let k = 1; k <= 2 && i + k < lines.length; k += 1) {
      const nextLine = lines[i + k];
      if (!nextLine.trim()) break;
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(nextLine) || /^#{1,6}\s+/.test(nextLine) || /^\s*\|/.test(nextLine)) {
        break;
      }
      if (defectHeadRe.test(nextLine)) break;
      evidenceLines.push(nextLine);
    }
    const evidenceWindow = evidenceLines.join(" ");
    const hasLineEvidence = lineLocRe.test(evidenceWindow);
    openCounts[severity] += 1;
    openFindings.push({
      severity,
      line: i + 1,
      hasLineEvidence,
      evidenceWindow,
      summary: line.trim().slice(0, 140)
    });

    if ((severity === "P0" || severity === "P1") && !hasLineEvidence) {
      errors.push({
        code: "evidence_missing",
        message: `第 ${i + 1} 行的开放态 ${severity} 缺陷缺少精确 '文件:行号' 证据: ${line.trim()}`
      });
    }
  }

  // 若提供 --repo，则核验每条开放缺陷引用的 file:line 在仓库内真实存在且行号不越界
  if (options.repoDir) {
    const rawRepo = path.resolve(options.repoDir);
    const absRepo = fs.existsSync(rawRepo) ? fs.realpathSync.native(rawRepo) : rawRepo;
    const isInside = (candidate) => {
      const rel = path.relative(absRepo, candidate);
      return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    const lineCountCache = new Map();
    const refRe =
      /([^\s`"'()\[\]]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+)(?:-\d+)?|#L(\d+)(?:-L?\d+)?|`?\s*(?:[\(（]L?(\d+)(?:\s*[-–—~]\s*L?\d+)?[\)）]|第\s*(\d+)(?:\s*[-–—~]\s*\d+)?\s*行|lines?\s+(\d+)(?:\s*[-–—~]\s*\d+)?))/gi;
    for (const f of openFindings) {
      for (const rm of f.evidenceWindow.matchAll(refRe)) {
        const rawPath = rm[1].replace(/^[`"']+|[`"']+$/g, "").replace(/\\/g, "/");
        if (/:\/\//.test(rawPath)) continue;
        const lineNum = Number(rm[2] || rm[3] || rm[4] || rm[5] || rm[6]);
        const candidate = path.resolve(absRepo, rawPath);
        if (!isInside(candidate) || !fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
          errors.push({
            code: "hallucinated_evidence",
            message: `第 ${f.line} 行引用了仓库内不存在或越界的文件证据: ${rawPath}:${lineNum}`
          });
          continue;
        }
        const realCandidate = fs.realpathSync.native(candidate);
        if (!isInside(realCandidate)) {
          errors.push({
            code: "hallucinated_evidence",
            message: `第 ${f.line} 行引用的文件越出仓库根边界: ${rawPath}:${lineNum}`
          });
          continue;
        }
        let totalLines = lineCountCache.get(realCandidate);
        if (totalLines === undefined) {
          totalLines = fs.readFileSync(realCandidate, "utf8").split(/\r?\n/).length;
          lineCountCache.set(realCandidate, totalLines);
        }
        if (!Number.isInteger(lineNum) || lineNum < 1 || lineNum > totalLines) {
          errors.push({
            code: "hallucinated_evidence",
            message: `第 ${f.line} 行引用的行号越界 (${rawPath}:${lineNum} > 总行数 ${totalLines})`
          });
        }
      }
    }
  }

  if ((verdict === "APPROVE" || verdict === "SHIP") && (openCounts.P0 > 0 || (score !== null && score < minScore))) {
    errors.push({
      code: "verdict_inconsistent",
      message: `盲审裁决 ${verdict} 与现实指标矛盾（score=${score}, minScore=${minScore}, openP0=${openCounts.P0}）。`
    });
  }

  if (verdict === "REJECT" || verdict === "BLOCK") {
    errors.push({
      code: "verdict_rejected",
      message: `盲审裁决为 ${verdict}，阻断放行。`
    });
  }
  if (score !== null && score < minScore) {
    errors.push({
      code: "score_below_threshold",
      message: `盲审总分 ${score} 低于放行门槛 ${minScore}。`
    });
  }
  if (failOnP0 && openCounts.P0 > 0) {
    errors.push({
      code: "open_p0_remaining",
      message: `存在 ${openCounts.P0} 条未修复 P0 阻断缺陷。`
    });
  }
  if (failOnP1 && openCounts.P1 > 0) {
    errors.push({
      code: "open_p1_remaining",
      message: `存在 ${openCounts.P1} 条未修复 P1 严重缺陷。`
    });
  }

  const passed = errors.length === 0;
  return {
    report: absReport.replace(/\\/g, "/"),
    status: passed ? "PASS" : "FAIL",
    score,
    minScore,
    verdict,
    openCounts,
    openFindings: openFindings.map(({ evidenceWindow: _ew, ...rest }) => rest),
    errors,
    exitCode: passed ? 0 : 1
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.verify) {
    const res = verifyBlindAuditReport(args.verify, {
      repoDir: args.repoExplicit ? args.repo : null,
      minScore: args.minScore,
      failOnP0: args.failOnP0,
      failOnP1: args.failOnP1
    });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[blind-audit --verify] status=${res.status}, score=${res.score ?? "N/A"} (min=${res.minScore}), verdict=${res.verdict ?? "N/A"}, openP0=${res.openCounts.P0}, openP1=${res.openCounts.P1}`
      );
      for (const e of res.errors) {
        console.log(`  [ERROR] ${e.code}: ${e.message}`);
      }
    }
    if (res.exitCode !== 0) process.exit(res.exitCode);
    return;
  }

  const packet = generateBlindAuditPacket({
    repoDir: args.repo,
    target: args.target,
    changed: args.changed,
    base: args.base,
    maxFileBytes: args.maxFileBytes,
    maxFiles: args.maxFiles,
    configPath: args.config
  });

  if (args.out) {
    const absOut = path.resolve(args.out);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, packet.markdown, "utf8");
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          repo: packet.repo,
          out: args.out ? path.resolve(args.out).replace(/\\/g, "/") : null,
          sourceFiles: packet.sourceFiles,
          omittedSourceFiles: packet.omittedSourceFiles,
          testFiles: packet.testFiles,
          omittedTestFiles: packet.omittedTestFiles,
          truncatedFiles: packet.truncatedFiles,
          testAudit: packet.testAudit,
          markdownBytes: Buffer.byteLength(packet.markdown, "utf8")
        },
        null,
        2
      )
    );
  } else if (args.out) {
    console.log(
      `[blind-audit] 已生成零记忆盲审数据包: ${path.resolve(args.out)} (sources=${packet.sourceFiles.length}, tests=${packet.testFiles.length}, testAudit=${packet.testAudit.status})`
    );
  } else {
    console.log(packet.markdown);
  }
}

if (isCliEntry(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`[blind-audit] 错误: ${err?.message || err}`);
    process.exit(1);
  }
}
