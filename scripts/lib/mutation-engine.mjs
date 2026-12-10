/**
 * 跨语言零依赖增量微变异探针引擎（Mutation Probe）。
 * 核心特性：
 * - 基于 code-lexer.mjs 掩码安全发现高信噪比逻辑变异点（跳过注释、字符串、import 与类型定义行）
 * - 支持 --lines 与 --git-diff 仅针对改动行实施局部极速变异
 * - 强制基线校验（BASELINE_FAILED -> exit 2）、COMPILE_ERROR 自动剔除不虚增分
 * - 内存快照 + os.tmpdir 应急备份 + Windows 文件锁重试写回 + SIGINT/SIGTERM 信号恢复 + 字节级还原校验
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCleanTestEnv } from "./cli-args.mjs";
import { maskCommentsAndStrings } from "./code-lexer.mjs";
import { loadProjectConfig } from "./config-loader.mjs";
import { detectLanguageFamily, inferFallbackNativeMutationTool } from "./language-registry.mjs";
import { detectRepoAssets, getCachedRepoFiles, tryExecFile } from "./repo-detect.mjs";
import { globMatch } from "./test-auditor.mjs";
import { selectTestsForRepo } from "./test-selector.mjs";
import { buildLineStarts, offsetToLine } from "./text-lines.mjs";

const SKIP_LINE_RE =
  /^\s*(?:import\b|export\s+(?:declare\s+)?(?:type|interface)\b|declare\s+(?:type|interface)\b|type\s+[A-Za-z0-9_]+(?:\s*<[^>]*>)?\s*=|interface\s+[A-Za-z0-9_]+|package\s+|use\s+|from\s+[^\s]+\s+import\b|#include\b|using\s+)/;

const COMPILE_ERROR_RE =
  /(?:SyntaxError:\s*(?:Unexpected|Invalid|Unterminated|Missing|Cannot\s+use)|IndentationError:|TabError:|Parse\s+error:\s*syntax\s+error|syntax\s+error,\s*unexpected|syntax\s+error:\s*unexpected|error\s+TS\d+:|error\[E\d+\]:|error\s+CS\d+:|COMPILATION\s+ERROR|\[build\s+failed\]|cannot\s+find\s+symbol|Expecting\s+an\s+element|Type\s+mismatch:|syntax\s+error\s+(?:at|near|in)|(?:^|\s)undefined:\s+[A-Za-z0-9_]+)/i;

// 编译器诊断通常为小写 `error: ...`，区分大小写可避免误吞测试运行时断言 `Error: expected 'admin' but got 'guest'`
const CASE_SENSITIVE_COMPILE_ERROR_RE =
  /(?<![A-Za-z])error:\s*(?:bad\s+operand\s+types|incompatible\s+types|no\s+match\s+for|expected\s+(?:['"`(;\[{}\]]|identifier|token|expression|statement|declaration|type))/;

function isCompileErrorOutput(text) {
  return COMPILE_ERROR_RE.test(text) || CASE_SENSITIVE_COMPILE_ERROR_RE.test(text);
}

const ATOMICS_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  Atomics.wait(ATOMICS_WAIT_BUF, 0, 0, ms);
}

/**
 * 带重试的同步安全写文件（抵御 Windows 防病毒或索引瞬时文件锁）
 */
function writeBufferSafely(filePath, buf) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.writeFileSync(filePath, buf);
      return;
    } catch (err) {
      lastErr = err;
      sleepSyncMs(25);
    }
  }
  throw lastErr;
}

/**
 * 解析 --lines 参数（如 "10-40,55,70-90"）
 * @param {string | null | undefined} spec 行范围表达式
 * @returns {Array<{ start: number, end: number }> | null} 行范围数组
 */
export function parseLineRanges(spec) {
  if (!spec) return null;
  const parts = String(spec)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const ranges = [];
  for (const part of parts) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) {
      throw new Error(`Invalid --lines specification "${part}". Expected "N" or "N-M".`);
    }
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (start < 1 || end < start) {
      throw new Error(`Invalid --lines range "${part}": start must be >= 1 and <= end.`);
    }
    ranges.push({ start, end });
  }
  return ranges;
}

/**
 * 解析 git diff -U0 获取目标文件变更行号区间（若文件未跟踪则返回 null 表示整文件纳入）
 */
export function extractGitDiffChangedLines(repoDir, relTarget, baseRef = "HEAD") {
  const inside = tryExecFile("git", ["rev-parse", "--is-inside-work-tree"], repoDir);
  if (inside !== "true") return null;

  const untracked = tryExecFile(
    "git",
    ["ls-files", "--others", "--exclude-standard", "--", relTarget],
    repoDir
  );
  if (untracked) return null;

  const hasBase = tryExecFile("git", ["rev-parse", "--verify", baseRef], repoDir);
  if (!hasBase) {
    // 尚无首次 commit（新 git init 仓库）时无 HEAD 可比，整文件均属新变更
    return null;
  }

  const diffArgs = ["diff", "-U0", baseRef, "--", relTarget];

  let diffText = "";
  try {
    diffText = execFileSync("git", diffArgs, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
  } catch {
    return null;
  }

  if (!diffText.trim()) return [];

  const ranges = [];
  for (const m of diffText.matchAll(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) {
      ranges.push({ start, end: start + count - 1 });
    }
  }
  return ranges;
}

function isLineInRanges(lineNo, ranges) {
  if (!ranges) return true;
  return ranges.some((r) => lineNo >= r.start && lineNo <= r.end);
}

/**
 * 在掩码文本行上预判需整行跳过的 import / 多行 type / interface 声明块行号（1-based）
 * @param {string[]} maskedLines 经注释与字符串掩码后的行数组
 * @param {string} language 语言标识
 * @returns {Set<number>}
 */
const PURE_IMPORT_CALL_RE =
  /^\s*(?:(?:const|let|var|import)\s+[^=\n]+=\s*)?(?:await\s+)?(?:require|import)\s*\([^)\n]*\)\s*;?\s*$/;

/**
 * 在掩码文本行上预判需整行跳过的 import / 多行 type / interface 声明块行号（1-based）
 * @param {string[]} maskedLines 经注释与字符串掩码后的行数组
 * @param {string} language 语言标识
 * @returns {Set<number>}
 */
function buildSkippedLines(maskedLines, language) {
  const skip = new Set();
  const isJsLike = language === "js" || language === "ts" || language === "jsx" || language === "tsx";
  let skipDelimDepth = 0;
  let typeContinuation = false;

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const line = maskedLines[idx];
    const trimmed = line.trim();
    const opens = (line.match(/[{[\(]/g) || []).length;
    const closes = (line.match(/[}\])]/g) || []).length;

    if (skipDelimDepth > 0 || typeContinuation) {
      skip.add(idx + 1);
      if (skipDelimDepth > 0) {
        skipDelimDepth = Math.max(0, skipDelimDepth + opens - closes);
      }
      typeContinuation =
        skipDelimDepth === 0 &&
        isJsLike &&
        Boolean(trimmed) &&
        !/;\s*$/.test(trimmed) &&
        (/[=|&?]\s*$/.test(trimmed) || /^\s*[|&?:]/.test(line));
      continue;
    }

    if (SKIP_LINE_RE.test(line) || PURE_IMPORT_CALL_RE.test(line)) {
      skip.add(idx + 1);
      const startsImportOrType =
        /^\s*(?:import|export\s+(?:declare\s+)?(?:type|interface)|declare\s+(?:type|interface)|interface\s+[A-Za-z0-9_]+|type\s+[A-Za-z0-9_]+(?:\s*<[^>]*>)?\s*=)/.test(
          line
        );
      if (startsImportOrType && opens > closes) {
        skipDelimDepth = opens - closes;
      } else if (
        isJsLike &&
        /^\s*(?:export\s+)?(?:declare\s+)?type\s+[A-Za-z0-9_]+(?:\s*<[^>]*>)?\s*=/.test(line) &&
        !/;\s*$/.test(trimmed) &&
        (/[=|&?]\s*$/.test(trimmed) || /^\s*[|&?:]/.test(line))
      ) {
        typeContinuation = true;
      }
    }
  }

  return skip;
}

/**
 * 从源码与掩码发现安全高信噪比变异候选点，并在超出上限时分层均匀抽样
 * @param {string} source 原始源码文本
 * @param {string} relPath 相对路径（用于识别语言）
 * @param {{ maxMutants?: number, lineRanges?: Array<{start:number,end:number}> | null }} options 选项
 */
export function discoverMutants(source, relPath, options = {}) {
  const maxMutants = options.maxMutants ?? 15;
  const lineRanges = options.lineRanges ?? null;
  if (lineRanges && lineRanges.length === 0) {
    return [];
  }

  const { language } = detectLanguageFamily(relPath);
  const masked = maskCommentsAndStrings(source, language, { filePath: relPath });
  const lineStarts = buildLineStarts(source);
  const rawLines = source.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);
  const skippedLines = buildSkippedLines(maskedLines, language);

  const occupied = [];
  const candidates = [];

  const overlaps = (start, end) =>
    occupied.some((r) => !(end <= r.start || start >= r.end));

  const tryPush = (priority, op, start, end, original, mutated) => {
    if (overlaps(start, end)) return;
    const line = offsetToLine(lineStarts, start);
    if (!isLineInRanges(line, lineRanges)) return;
    if (skippedLines.has(line)) return;
    const rawLine = rawLines[line - 1] || "";

    occupied.push({ start, end });
    candidates.push({
      priority,
      operator: op,
      line,
      start,
      end,
      original,
      mutated,
      preview: `${rawLine.trim().slice(0, 72)} (${original} -> ${mutated})`
    });
  };

  // Priority 1: === / !== / == / !=（Python/Ruby 无 !==，跳过 === 以免触发必挂语法错）
  if (language !== "python" && language !== "ruby") {
    for (const m of masked.matchAll(/(===|!==)/g)) {
      const orig = m[1];
      tryPush(1, "EQ_NEGATE", m.index, m.index + orig.length, orig, orig === "===" ? "!==" : "===");
    }
  }
  for (const m of masked.matchAll(/(?<![=!<>])(==|!=)(?!=)/g)) {
    const orig = m[1];
    tryPush(1, "EQ_NEGATE", m.index, m.index + orig.length, orig, orig === "==" ? "!=" : "==");
  }

  // Priority 2: >= / <=
  for (const m of masked.matchAll(/(?<![<>=!])(>=|<=)(?![>=])/g)) {
    const orig = m[1];
    tryPush(2, "BOUNDARY_RELAX", m.index, m.index + orig.length, orig, orig === ">=" ? ">" : "<");
  }

  // Priority 3: 逻辑运算符 && / || 与 Python/Ruby and / or（C++/Rust 要求空白包围避开右值或双重引用 &&；Rust 跳过无参闭包 ||；排除 Ruby Symbol :and / :or）
  const logicOpRe = language === "cpp" || language === "rust" ? /(?<=\s)(&&|\|\|)(?=\s)/g : /(&&|\|\|)/g;
  for (const m of masked.matchAll(logicOpRe)) {
    const orig = m[1];
    if (language === "rust" && orig === "||") {
      const leftPrefix = masked.slice(Math.max(0, m.index - 24), m.index).trimEnd();
      const rightRest = masked.slice(m.index + 2).trimStart();
      const lastChar = leftPrefix[leftPrefix.length - 1] || "";
      const prevWordMatch = /([A-Za-z0-9_]+)$/.exec(leftPrefix);
      const prevWord = prevWordMatch ? prevWordMatch[1] : "";
      if (
        !leftPrefix ||
        "=([{,:;!&|?>".includes(lastChar) ||
        ["move", "return", "let", "else", "yield"].includes(prevWord) ||
        rightRest.startsWith("{")
      ) {
        continue;
      }
    }
    tryPush(3, "LOGICAL_FLIP", m.index, m.index + orig.length, orig, orig === "&&" ? "||" : "&&");
  }
  if (language === "python" || language === "ruby") {
    for (const m of masked.matchAll(/(?<![.:])\b(and|or)\b(?!\s*[:(])/g)) {
      const orig = m[1];
      tryPush(3, "LOGICAL_FLIP", m.index, m.index + orig.length, orig, orig === "and" ? "or" : "and");
    }
  }

  // Priority 3: 一元逻辑非 !expr -> expr（跳过 != / !==、TS 后缀断言 x!、Rust 宏 println!、Ruby 方法 save! 与 #![attr]）
  if (language !== "python") {
    const unaryBangRe = /(?<![A-Za-z0-9_$)\].!#?"'`])!(?:([A-Za-z_$][A-Za-z0-9_$]*)|(\())/g;
    for (const m of masked.matchAll(unaryBangRe)) {
      if (m[1]) {
        const orig = `!${m[1]}`;
        tryPush(3, "UNARY_NEGATE", m.index, m.index + orig.length, orig, m[1]);
      } else if (m[2]) {
        tryPush(3, "UNARY_NEGATE", m.index, m.index + 2, "!(", "(");
      }
    }
  }

  // Priority 4: 布尔字面量 true/false (Python True/False；排除属性访问与 Ruby Symbol :true / :false)
  if (language === "python") {
    for (const m of masked.matchAll(/(?<![.:])\b(True|False)\b/g)) {
      const orig = m[1];
      tryPush(4, "BOOL_FLIP", m.index, m.index + orig.length, orig, orig === "True" ? "False" : "True");
    }
  } else {
    for (const m of masked.matchAll(/(?<![.:])\b(true|false)\b(?!\s*:)/g)) {
      const orig = m[1];
      tryPush(4, "BOOL_FLIP", m.index, m.index + orig.length, orig, orig === "true" ? "false" : "true");
    }
  }

  // Priority 5: 严格比较符 > / <（空白包围 + 安全紧贴如 i<n/a>b/arr.length>0，严格避开泛型/JSX/箭头/移位）
  for (const m of masked.matchAll(/([ \t])(>|<)([ \t])/g)) {
    const opPos = m.index + m[1].length;
    const orig = m[2];
    const line = offsetToLine(lineStarts, opPos);
    const maskedLine = maskedLines[line - 1] || "";
    if (/\btemplate\s*<|::\s*<|\b(?:extends|implements)\s+[^\n]*[<>]/.test(maskedLine)) {
      continue;
    }
    tryPush(5, "STRICT_BOUNDARY", opPos, opPos + 1, orig, orig === ">" ? ">=" : "<=");
  }
  for (const m of masked.matchAll(/([A-Za-z0-9_$)\]])(>|<)(?![=<>])([A-Za-z0-9_$\(]|-\d)/g)) {
    const opPos = m.index + 1;
    const orig = m[2];
    const line = offsetToLine(lineStarts, opPos);
    const maskedLine = maskedLines[line - 1] || "";
    if (/\btemplate\s*<|::\s*<|\b(?:extends|implements)\s+[^\n]*[<>]/.test(maskedLine)) {
      continue;
    }
    const lineStartOff = lineStarts[line - 1] ?? 0;
    const lineEndOff = lineStarts[line] ?? masked.length;
    if (orig === "<") {
      const leftPrefix = masked.slice(lineStartOff, opPos);
      const leftIdent = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(leftPrefix)?.[1] || "";
      if (leftIdent && /^[A-Z]/.test(leftIdent) && !/^[A-Z0-9_]+$/.test(leftIdent)) continue;
      if (/^\s*[A-Za-z_$][A-Za-z0-9_$.[\]]*(?:\s*,\s*[A-Za-z_$][A-Za-z0-9_$.[\]]*)*\s*>/.test(masked.slice(opPos + 1, lineEndOff))) {
        continue;
      }
    } else {
      const beforeOnLine = masked.slice(lineStartOff, opPos);
      if (/<[A-Za-z_/][A-Za-z0-9_$.[\],\s]*$/.test(beforeOnLine)) continue;
    }
    tryPush(5, "STRICT_BOUNDARY", opPos, opPos + 1, orig, orig === ">" ? ">=" : "<=");
  }

  // Priority 5: 空白包围的二元算术 + / -（排除字符串字面量拼接与一元正负号）
  for (const m of masked.matchAll(/([ \t])(\+|-)([ \t])/g)) {
    const opPos = m.index + m[1].length;
    const orig = m[2];
    const line = offsetToLine(lineStarts, opPos);
    const lineStartOff = lineStarts[line - 1] ?? 0;
    const lineEndOff = lineStarts[line] ?? source.length;
    let lPos = m.index - 1;
    while (lPos >= lineStartOff && (source[lPos] === " " || source[lPos] === "\t")) lPos -= 1;
    let rPos = opPos + 1;
    while (rPos < lineEndOff && (source[rPos] === " " || source[rPos] === "\t")) rPos += 1;
    if (lPos < lineStartOff || rPos >= lineEndOff) continue;
    if (!/[A-Za-z0-9_$)\]]/.test(source[lPos]) || !/[A-Za-z0-9_$(]/.test(source[rPos])) continue;
    const leftSlice = masked.slice(lineStartOff, lPos + 1);
    if (/\b(?:return|case|throw|yield|await|typeof|delete|void|in|of|else)$/.test(leftSlice)) {
      continue;
    }
    tryPush(5, "ARITH_OP_FLIP", opPos, opPos + 1, orig, orig === "+" ? "-" : "+");
  }

  if (candidates.length <= maxMutants) {
    return candidates
      .sort((a, b) => a.line - b.line || a.start - b.start)
      .map((item, idx) => ({ id: `M${idx + 1}`, ...item }));
  }

  // 按优先级分桶并均匀步长抽样，保证头中尾分布
  const selected = [];
  for (let p = 1; p <= 5 && selected.length < maxMutants; p += 1) {
    const group = candidates.filter((c) => c.priority === p).sort((a, b) => a.start - b.start);
    if (group.length === 0) continue;
    const remain = maxMutants - selected.length;
    if (group.length <= remain) {
      selected.push(...group);
    } else {
      for (let i = 0; i < remain; i += 1) {
        const pickIdx = Math.floor((i * group.length) / remain);
        selected.push(group[pickIdx]);
      }
    }
  }

  return selected
    .sort((a, b) => a.line - b.line || a.start - b.start)
    .map((item, idx) => ({ id: `M${idx + 1}`, ...item }));
}

function parseSimpleDirectCommand(cmd) {
  if (!cmd || /[&|;<>`\n\r]/.test(cmd)) return null;
  const isWin = process.platform === "win32";
  const parts = [];
  let cur = "";
  let hasToken = false;
  let inQuote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else if (ch === "\\" && inQuote === '"') {
        const next = cmd[i + 1];
        if (isWin && next === '"') {
          i += 1;
          cur += '"';
        } else if (!isWin && (next === '"' || next === "\\" || next === "$" || next === "`")) {
          i += 1;
          cur += next;
        } else {
          cur += ch;
        }
      } else {
        // POSIX 双引号内未转义 `$VAR`/反引号及 Windows 双引号内 `%VAR%` 必须交还 shell 展开
        if (!isWin && inQuote === '"' && (ch === "$" || ch === "`")) return null;
        if (isWin && inQuote === '"' && ch === "%") return null;
        cur += ch;
      }
    } else if (ch === '"' || (!isWin && ch === "'")) {
      inQuote = ch;
      hasToken = true;
    } else if (isWin && (ch === "'" || ch === "%")) {
      // Windows cmd.exe 不剥离单引号且 %VAR% 环境变量需交由 shell 展开
      return null;
    } else if (
      !isWin &&
      (ch === "$" || ch === "*" || ch === "?" || ch === "[" || ch === "{" || ch === "(" || ch === ")" || (ch === "~" && !hasToken))
    ) {
      // POSIX 引号外变量、波浪号、子 shell 括号与 glob/花括号通配符必须交由 shell 展开
      return null;
    } else if (!isWin && ch === "\\" && i + 1 < cmd.length) {
      i += 1;
      cur += cmd[i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        parts.push(cur);
        cur = "";
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (inQuote) return null;
  if (hasToken) parts.push(cur);
  if (parts.length === 0) return null;
  // 前置环境变量赋值（如 FOO=1 node ...）需交给 shell 解析执行
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0])) return null;
  // Windows 下 npm/npx/pnpm/yarn/bun 通常是 .cmd 脚本，需走 shell；node/python/go/cargo/pytest 可直接无壳执行避免孙子进程管道挂起
  const head = parts[0].toLowerCase();
  const baseHead = path.basename(head).toLowerCase();
  const canDirect =
    !isWin ||
    ["node", "node.exe", "python", "python.exe", "python3", "go", "go.exe", "cargo", "cargo.exe", "deno", "deno.exe"].includes(
      baseHead
    ) ||
    head === process.execPath.toLowerCase();
  if (!canDirect) return null;
  return { bin: parts[0], args: parts.slice(1) };
}

const SHELL_TREE_MARKER = "__TC_SHELL_TREE_RES__:";
const PROCESS_TREE_RUNNER_SRC = `
const { spawn, execFileSync } = require("node:child_process");
const cfg = JSON.parse(process.argv[1]);
const timeoutMs = Math.max(100, Number(cfg.timeoutMs) || 10000);
let timedOut = false;
let flushed = false;
let out = "";
const spawnOpts = {
  detached: process.platform !== "win32",
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"]
};
const child = cfg.mode === "direct"
  ? spawn(cfg.bin, cfg.args, { ...spawnOpts, shell: false })
  : spawn(cfg.cmd, { ...spawnOpts, shell: true });
child.stdout.on("data", (d) => { if (out.length < 1024 * 1024) out += d.toString("utf8"); });
child.stderr.on("data", (d) => { if (out.length < 1024 * 1024) out += d.toString("utf8"); });
const killTree = () => {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
  }
};
const flushOnce = (status, extraErr) => {
  if (flushed) return;
  flushed = true;
  if (extraErr) out += extraErr;
  process.stdout.write(${JSON.stringify(SHELL_TREE_MARKER)} + JSON.stringify({ status, timedOut, output: out }));
};
const timer = setTimeout(() => {
  timedOut = true;
  killTree();
  setTimeout(() => { flushOnce(null); process.exit(0); }, 400).unref();
}, timeoutMs);
child.on("close", (code) => {
  clearTimeout(timer);
  flushOnce(code);
});
child.on("error", (err) => {
  clearTimeout(timer);
  flushOnce(1, String(err && err.message || err));
});
`;

function runCommandWithTimeout(cmd, cwd, timeoutMs, cleanEnv) {
  const startedAt = Date.now();
  const direct = parseSimpleDirectCommand(cmd);
  // direct 与 shell 统一经由进程树守卫运行：direct 保持 shell:false 无注入语义，同时超时统一清理孙子 worker 进程树
  const payload = direct
    ? { mode: "direct", bin: direct.bin, args: direct.args, timeoutMs }
    : { mode: "shell", cmd, timeoutMs };

  const guardRes = spawnSync(process.execPath, ["-e", PROCESS_TREE_RUNNER_SRC, JSON.stringify(payload)], {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: timeoutMs + 4000,
    killSignal: "SIGKILL",
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024
  });
  const durationMs = Date.now() - startedAt;
  const rawStdout = guardRes.stdout || "";
  const markerIdx = rawStdout.lastIndexOf(SHELL_TREE_MARKER);
  if (markerIdx >= 0) {
    try {
      const parsed = JSON.parse(rawStdout.slice(markerIdx + SHELL_TREE_MARKER.length));
      return {
        status: parsed.status,
        timedOut: Boolean(parsed.timedOut),
        durationMs,
        combinedOutput: parsed.output || ""
      };
    } catch {
      // 回退至常规兜底解析
    }
  }
  const timedOut = guardRes.error?.code === "ETIMEDOUT" || (guardRes.signal === "SIGKILL" && guardRes.status === null);
  return {
    status: guardRes.status,
    timedOut,
    durationMs,
    combinedOutput: `${rawStdout}\n${guardRes.stderr || ""}`
  };
}

function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略进程已退出的错误
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略进程已退出的错误
      }
    }
  }
}

function runCommandWithTimeoutAsync(cmd, cwd, timeoutMs, cleanEnv) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const direct = parseSimpleDirectCommand(cmd);
    let timedOut = false;
    let settled = false;
    let out = "";

    const spawnOpts = {
      cwd,
      env: cleanEnv,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    };
    const child = direct
      ? spawn(direct.bin, direct.args, { ...spawnOpts, shell: false })
      : spawn(cmd, { ...spawnOpts, shell: true });

    let killGraceTimer = null;
    const settle = (status, extraErr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (extraErr) out += extraErr;
      resolve({
        status: timedOut ? null : status,
        timedOut,
        durationMs: Date.now() - startedAt,
        combinedOutput: out
      });
    };

    const appendOut = (chunk) => {
      if (out.length < 1024 * 1024) {
        out += chunk.toString("utf8");
      }
    };
    child.stdout?.on("data", appendOut);
    child.stderr?.on("data", appendOut);

    const effectiveWaitMs = Math.max(100, Number(timeoutMs) || 10000);
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      killGraceTimer = setTimeout(() => settle(null), 400);
      killGraceTimer.unref?.();
    }, effectiveWaitMs);

    child.on("close", (code) => settle(code));
    child.on("error", (err) => settle(1, String(err?.message || err)));
  });
}

function applySingleMutant(originalText, mutant) {
  return (
    originalText.slice(0, mutant.start) +
    mutant.mutated +
    originalText.slice(mutant.end)
  );
}

function tryResolveMutationCommand(absRepo, relTarget, options, projectCfg, recon) {
  if (options.cmd && String(options.cmd).trim()) {
    return { cmd: String(options.cmd).trim(), cmdAutoResolved: false };
  }
  const selected = selectTestsForRepo(absRepo, {
    tier: "T0",
    target: relTarget,
    configPath: options.configPath || null,
    projectConfig: projectCfg,
    recon,
    precomputedFiles: getCachedRepoFiles(recon),
    directOnly: true
  });
  const commands = selected.suggestedCommands.map((c) => String(c || "").trim()).filter(Boolean);
  const isPureStaticCmd = (cmd) =>
    /(?:^|\s)(?:tsc|mypy|pyright|eslint|ruff|prettier|cargo\s+check|cargo\s+clippy|go\s+vet|flutter\s+analyze)\b|\bnpm\s+run\s+(?:typecheck|check-types|lint)\b|\b(?:pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|check-types|lint)\b/i.test(
      cmd
    ) && !/--test|\b(?:vitest|jest|pytest|mocha|ava|go\s+test|cargo\s+test|dotnet\s+test|phpunit|rspec|playwright|cypress)\b/i.test(cmd);

  const unitFiles = selected.selectedUnitTests.map((t) => t.file);
  const unitTestCmd = commands.find((c) => !isPureStaticCmd(c) && unitFiles.some((u) => c.includes(u)));
  const testCmd = unitTestCmd || commands.find((c) => !isPureStaticCmd(c));
  const candidate =
    testCmd ||
    commands[0] ||
    recon.suggestedCommands?.t0Unit ||
    recon.suggestedCommands?.t1 ||
    null;
  return {
    cmd: candidate ? String(candidate).trim() : null,
    cmdAutoResolved: Boolean(candidate && String(candidate).trim())
  };
}

function prepareMutationContext(options) {
  const rawAbsRepo = path.resolve(options.repoDir || process.cwd());
  const absRepo = fs.existsSync(rawAbsRepo) ? fs.realpathSync.native(rawAbsRepo) : rawAbsRepo;
  const rawAbsTarget = path.isAbsolute(options.targetPath)
    ? path.resolve(options.targetPath)
    : path.resolve(absRepo, options.targetPath);

  if (!fs.existsSync(rawAbsTarget) || !fs.statSync(rawAbsTarget).isFile()) {
    throw new Error(`Target source file does not exist: ${rawAbsTarget}`);
  }

  const absTarget = fs.realpathSync.native(rawAbsTarget);
  const relFromRepo = path.relative(absRepo, absTarget);
  if (
    !relFromRepo ||
    relFromRepo === ".." ||
    relFromRepo.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRepo)
  ) {
    throw new Error(`Target source file must stay inside repository (${absRepo}): ${absTarget}`);
  }

  const relTarget = relFromRepo.replace(/\\/g, "/");
  const projectCfg = loadProjectConfig(options.configPath || null, rawAbsRepo);
  const recon = detectRepoAssets(rawAbsRepo, { adapters: projectCfg.adapters });
  const maxMutants = options.maxMutants ?? projectCfg.mutation.maxMutants;
  const minScore = options.minScore ?? projectCfg.mutation.minScore;
  const configuredTimeout = options.timeoutMs ?? projectCfg.mutation.timeoutMs;

  const targetExt = path.extname(relTarget).toLowerCase();
  const matchedAdapter = projectCfg.adapters.find((ad) => {
    if (!ad.mutationCommand) return false;
    if (ad.extensions.length > 0 && ad.extensions.includes(targetExt)) return true;
    if (ad.testPattern && new RegExp(ad.testPattern, "i").test(relTarget)) return true;
    return false;
  });

  const recommendedNativeTool =
    (matchedAdapter && {
      id: `adapter:${matchedAdapter.name}`,
      name: matchedAdapter.name,
      command: matchedAdapter.mutationCommand
    }) ||
    recon.qualityTools.mutationEngines[0] || {
      id: "hint",
      name: "Native Mutation Engine",
      command: inferFallbackNativeMutationTool(recon)
    };

  if (projectCfg.mutation.excludePaths.some((pat) => globMatch(relTarget, pat))) {
    return {
      earlyReport: {
        mode: options.run ? "run" : "dry-run",
        repo: recon.repoDir,
        target: relTarget,
        cmd: options.cmd || null,
        cmdAutoResolved: false,
        totalMutants: 0,
        killed: 0,
        timeout: 0,
        survived: 0,
        compileErrors: 0,
        mutationScore: null,
        minScore,
        restoredVerified: true,
        recommendedNativeTool,
        mutants: [],
        results: [],
        status: "EXCLUDED",
        exitCode: 0
      }
    };
  }

  let lineRanges = parseLineRanges(options.lines);

  if (!options.run) {
    if (!lineRanges && options.gitDiff) {
      lineRanges = extractGitDiffChangedLines(absRepo, relTarget, options.base || "HEAD");
    }
    const originalText = fs.readFileSync(absTarget, "utf8");
    const mutants = discoverMutants(originalText, relTarget, { maxMutants, lineRanges });
    return {
      earlyReport: {
        mode: "dry-run",
        repo: recon.repoDir,
        target: relTarget,
        cmd: options.cmd || null,
        cmdAutoResolved: false,
        totalMutants: mutants.length,
        mutants: mutants.map(({ start: _s, end: _e, ...rest }) => rest),
        recommendedNativeTool,
        status: "DRY_RUN",
        exitCode: 0
      }
    };
  }

  const resolvedCmd = tryResolveMutationCommand(absRepo, relTarget, options, projectCfg, recon);
  const cleanEnv = createCleanTestEnv();

  const lockKey = process.platform === "win32" ? absTarget.toLowerCase() : absTarget;
  const lockHash = crypto.createHash("sha1").update(lockKey).digest("hex").slice(0, 12);
  const lockPath = path.join(os.tmpdir(), `tc-mutate-${lockHash}.lock`);

  const acquireLock = () => {
    const tmpLock = path.join(
      os.tmpdir(),
      `tc-mutate-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}.lock`
    );
    let acquired = false;
    for (let i = 0; i < 5; i += 1) {
      try {
        fs.writeFileSync(tmpLock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
        try {
          fs.linkSync(tmpLock, lockPath);
          acquired = true;
          return;
        } catch (linkErr) {
          if (linkErr?.code !== "EPERM" && linkErr?.code !== "EXDEV" && linkErr?.code !== "ENOSYS") {
            throw linkErr;
          }
          const fd = fs.openSync(lockPath, "wx");
          try {
            fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
          } finally {
            fs.closeSync(fd);
          }
          acquired = true;
          return;
        } finally {
          try {
            fs.rmSync(tmpLock, { force: true });
          } catch {
            // 忽略临时文件清理异常
          }
        }
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        try {
          const raw = fs.readFileSync(lockPath, "utf8");
          if (!raw.trim()) {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs < 2000) {
              sleepSyncMs(30);
              continue;
            }
            fs.rmSync(lockPath, { force: true });
            continue;
          }
          const info = JSON.parse(raw);
          const age = Date.now() - Number(info.ts || 0);
          let alive = false;
          if (Number.isInteger(info.pid) && info.pid > 0) {
            try {
              process.kill(info.pid, 0);
              alive = true;
            } catch (killErr) {
              alive = killErr?.code === "EPERM";
            }
          }
          if (alive && age < 10 * 60 * 1000) {
            throw new Error(`Concurrent mutation probe already active on ${relTarget} (pid=${info.pid}).`);
          }
          fs.rmSync(lockPath, { force: true });
        } catch (readLockErr) {
          if (readLockErr?.message?.includes("Concurrent mutation probe")) throw readLockErr;
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs < 2000) {
              sleepSyncMs(30);
              continue;
            }
          } catch {
            continue;
          }
          fs.rmSync(lockPath, { force: true });
        }
      }
    }
    if (!acquired) {
      throw new Error(`Failed to acquire mutation lock for ${relTarget} after 5 attempts.`);
    }
  };

  const releaseLock = () => {
    try {
      if (!fs.existsSync(lockPath)) return;
      const raw = fs.readFileSync(lockPath, "utf8");
      if (raw.trim()) {
        try {
          const info = JSON.parse(raw);
          if (info && info.pid !== undefined && info.pid !== process.pid) {
            return;
          }
        } catch {
          // 锁文件内容损坏时允许当前收尾清理
        }
      }
      fs.rmSync(lockPath, { force: true });
    } catch {
      // 忽略清理锁异常
    }
  };

  return {
    earlyReport: null,
    absRepo,
    absTarget,
    relTarget,
    recon,
    maxMutants,
    minScore,
    configuredTimeout,
    lineRanges,
    recommendedNativeTool,
    cmd: resolvedCmd.cmd,
    cmdAutoResolved: resolvedCmd.cmdAutoResolved,
    bail: Boolean(options.bail),
    cleanEnv,
    acquireLock,
    releaseLock
  };
}

function classifyMutantOutcome(execRes) {
  if (execRes.timedOut) return "TIMEOUT";
  if (execRes.status === 0) return "SURVIVED";
  if (isCompileErrorOutput(execRes.combinedOutput)) return "COMPILE_ERROR";
  return "KILLED";
}

function shouldBailEarly(results, totalPlanned, minScore) {
  const remaining = totalPlanned - results.length;
  if (remaining <= 0) return false;
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  for (const r of results) {
    if (r.outcome === "KILLED") killed += 1;
    else if (r.outcome === "TIMEOUT") timeout += 1;
    else if (r.outcome === "SURVIVED") survived += 1;
  }
  const effectiveNow = killed + timeout + survived;
  const maxPossibleDenominator = effectiveNow + remaining;
  if (maxPossibleDenominator === 0) return false;
  const bestPossibleScore = ((killed + timeout + remaining) / maxPossibleDenominator) * 100;
  return bestPossibleScore < minScore;
}

function finalizeMutationReport(ctx, baselineDurationMs, effectiveTimeoutMs, results, restoredVerified, bailedEarly) {
  const killed = results.filter((r) => r.outcome === "KILLED").length;
  const timeout = results.filter((r) => r.outcome === "TIMEOUT").length;
  const survived = results.filter((r) => r.outcome === "SURVIVED").length;
  const compileErrors = results.filter((r) => r.outcome === "COMPILE_ERROR").length;
  const effectiveTotal = killed + timeout + survived;
  const allCompileError = effectiveTotal === 0 && compileErrors > 0;
  const mutationScore =
    effectiveTotal === 0
      ? 0
      : Number((((killed + timeout) / effectiveTotal) * 100).toFixed(1));

  // 选项 A（100% 向下兼容 + 堵漏）：全编译报错仍维持 status="FAIL"/mutationScore=0/exitCode=1，并附加 allCompileError 标记且禁止 minScore=0 假绿通过
  const passed = restoredVerified && !allCompileError && mutationScore >= ctx.minScore;
  let failureReason = null;
  if (!restoredVerified) failureReason = "RESTORE_FAILED";
  else if (allCompileError) failureReason = "ALL_COMPILE_ERROR";
  else if (!passed) failureReason = bailedEarly ? "BAILED_EARLY" : "LOW_MUTATION_SCORE";

  return {
    mode: "run",
    repo: ctx.recon.repoDir,
    target: ctx.relTarget,
    cmd: ctx.cmd,
    cmdAutoResolved: ctx.cmdAutoResolved,
    baselineMs: baselineDurationMs,
    timeoutMs: effectiveTimeoutMs,
    totalMutants: results.length,
    killed,
    timeout,
    survived,
    compileErrors,
    allCompileError,
    bailedEarly,
    failureReason,
    mutationScore,
    minScore: ctx.minScore,
    restoredVerified,
    recommendedNativeTool: ctx.recommendedNativeTool,
    results,
    status: passed ? "PASS" : "FAIL",
    exitCode: passed ? 0 : 1
  };
}

function prepareBaselineAndMutants(ctx, options) {
  let lineRanges = ctx.lineRanges;
  if (!lineRanges && options.gitDiff) {
    lineRanges = extractGitDiffChangedLines(ctx.absRepo, ctx.relTarget, options.base || "HEAD");
  }
  const originalBuf = fs.readFileSync(ctx.absTarget);
  const originalText = originalBuf.toString("utf8");
  const mutants = discoverMutants(originalText, ctx.relTarget, {
    maxMutants: ctx.maxMutants,
    lineRanges
  });
  return { originalBuf, originalText, mutants };
}

function buildNoMutantsReport(ctx) {
  const passedZero = ctx.minScore === 0;
  return {
    mode: "run",
    repo: ctx.recon.repoDir,
    target: ctx.relTarget,
    cmd: ctx.cmd,
    cmdAutoResolved: ctx.cmdAutoResolved,
    baselineMs: 0,
    timeoutMs: ctx.configuredTimeout || 0,
    totalMutants: 0,
    killed: 0,
    timeout: 0,
    survived: 0,
    compileErrors: 0,
    allCompileError: false,
    bailedEarly: false,
    mutationScore: null,
    minScore: ctx.minScore,
    restoredVerified: true,
    recommendedNativeTool: ctx.recommendedNativeTool,
    results: [],
    status: "NO_MUTANTS",
    exitCode: passedZero ? 0 : 1
  };
}

function buildBaselineFailedReport(ctx, baseline, mutantsCount) {
  return {
    mode: "run",
    repo: ctx.recon.repoDir,
    target: ctx.relTarget,
    cmd: ctx.cmd,
    cmdAutoResolved: ctx.cmdAutoResolved,
    baselineMs: baseline.durationMs,
    baselineOutput: baseline.combinedOutput.trim().slice(0, 1000),
    totalMutants: mutantsCount,
    killed: 0,
    timeout: 0,
    survived: 0,
    compileErrors: 0,
    allCompileError: false,
    bailedEarly: false,
    mutationScore: 0,
    minScore: ctx.minScore,
    restoredVerified: true,
    recommendedNativeTool: ctx.recommendedNativeTool,
    results: [],
    status: "BASELINE_FAILED",
    exitCode: 2
  };
}

function setupBackupAndSignals(absTarget, originalBuf, releaseLock) {
  const backupPath = path.join(
    os.tmpdir(),
    `tc-mutate-backup-${process.pid}-${crypto.randomBytes(4).toString("hex")}.bak`
  );
  fs.writeFileSync(backupPath, originalBuf);

  let restoreFailed = false;
  const restoreOrigin = () => {
    try {
      const current = fs.readFileSync(absTarget);
      if (Buffer.compare(current, originalBuf) !== 0) {
        writeBufferSafely(absTarget, originalBuf);
      }
    } catch {
      try {
        writeBufferSafely(absTarget, originalBuf);
      } catch (restoreErr) {
        restoreFailed = true;
        process.stderr.write(
          `[CRITICAL] Failed to restore ${absTarget}: ${restoreErr?.message || restoreErr}; backup preserved at: ${backupPath}\n`
        );
        throw restoreErr;
      }
    }
  };

  const onSignal = (sig) => {
    try {
      restoreOrigin();
    } finally {
      releaseLock();
      if (!restoreFailed) {
        try {
          fs.rmSync(backupPath, { force: true });
        } catch {
          // 忽略临时备份清理异常
        }
      }
    }
    process.exit(sig === "SIGINT" ? 130 : 143);
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const cleanup = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (!restoreFailed) {
      try {
        fs.rmSync(backupPath, { force: true });
      } catch {
        // 忽略删除临时文件残余错误
      }
    }
  };

  return { restoreOrigin, cleanup };
}

/**
 * 执行微变异探针分析（同步版，保留 100% 既有 API 兼容性）
 */
export function runMutationProbe(options) {
  const ctx = prepareMutationContext(options);
  if (ctx.earlyReport) return ctx.earlyReport;

  ctx.acquireLock();
  try {
    const { originalBuf, originalText, mutants } = prepareBaselineAndMutants(ctx, options);
    if (mutants.length === 0) return buildNoMutantsReport(ctx);
    if (!ctx.cmd) {
      throw new Error("Missing --cmd <testCommand> when running mutation probe with --run.");
    }

    const baselineInitTimeout = Math.max(15000, ctx.configuredTimeout || 60000);
    const baseline = runCommandWithTimeout(ctx.cmd, ctx.absRepo, baselineInitTimeout, ctx.cleanEnv);
    if (baseline.timedOut || baseline.status !== 0) {
      return buildBaselineFailedReport(ctx, baseline, mutants.length);
    }

    const effectiveTimeoutMs =
      ctx.configuredTimeout || Math.max(5000, Math.min(60000, baseline.durationMs * 5));

    const { restoreOrigin, cleanup } = setupBackupAndSignals(ctx.absTarget, originalBuf, ctx.releaseLock);
    const results = [];
    let restoredVerified = false;
    let bailedEarly = false;

    try {
      for (const m of mutants) {
        const mutatedText = applySingleMutant(originalText, m);
        let outcome = "KILLED";
        let durationMs = 0;

        try {
          writeBufferSafely(ctx.absTarget, Buffer.from(mutatedText, "utf8"));
          const execRes = runCommandWithTimeout(ctx.cmd, ctx.absRepo, effectiveTimeoutMs, ctx.cleanEnv);
          durationMs = execRes.durationMs;
          outcome = classifyMutantOutcome(execRes);
        } finally {
          restoreOrigin();
        }

        results.push({
          id: m.id,
          operator: m.operator,
          line: m.line,
          original: m.original,
          mutated: m.mutated,
          outcome,
          durationMs
        });

        if (ctx.bail && outcome === "SURVIVED" && shouldBailEarly(results, mutants.length, ctx.minScore)) {
          bailedEarly = true;
          break;
        }
      }
    } finally {
      try {
        restoreOrigin();
        restoredVerified = Buffer.compare(fs.readFileSync(ctx.absTarget), originalBuf) === 0;
      } finally {
        cleanup();
      }
    }

    return finalizeMutationReport(
      ctx,
      baseline.durationMs,
      effectiveTimeoutMs,
      results,
      restoredVerified,
      bailedEarly
    );
  } finally {
    ctx.releaseLock();
  }
}

/**
 * 原生异步微变异探针执行（直接 spawn + 进程树清理，避免每轮派生冗余进程树守卫）
 */
export async function runMutationProbeAsync(options) {
  const ctx = prepareMutationContext(options);
  if (ctx.earlyReport) return ctx.earlyReport;

  ctx.acquireLock();
  try {
    const { originalBuf, originalText, mutants } = prepareBaselineAndMutants(ctx, options);
    if (mutants.length === 0) return buildNoMutantsReport(ctx);
    if (!ctx.cmd) {
      throw new Error("Missing --cmd <testCommand> when running mutation probe with --run.");
    }

    const baselineInitTimeout = Math.max(15000, ctx.configuredTimeout || 60000);
    const baseline = await runCommandWithTimeoutAsync(ctx.cmd, ctx.absRepo, baselineInitTimeout, ctx.cleanEnv);
    if (baseline.timedOut || baseline.status !== 0) {
      return buildBaselineFailedReport(ctx, baseline, mutants.length);
    }

    const effectiveTimeoutMs =
      ctx.configuredTimeout || Math.max(5000, Math.min(60000, baseline.durationMs * 5));

    const { restoreOrigin, cleanup } = setupBackupAndSignals(ctx.absTarget, originalBuf, ctx.releaseLock);
    const results = [];
    let restoredVerified = false;
    let bailedEarly = false;

    try {
      for (const m of mutants) {
        const mutatedText = applySingleMutant(originalText, m);
        let outcome = "KILLED";
        let durationMs = 0;

        try {
          writeBufferSafely(ctx.absTarget, Buffer.from(mutatedText, "utf8"));
          const execRes = await runCommandWithTimeoutAsync(
            ctx.cmd,
            ctx.absRepo,
            effectiveTimeoutMs,
            ctx.cleanEnv
          );
          durationMs = execRes.durationMs;
          outcome = classifyMutantOutcome(execRes);
        } finally {
          restoreOrigin();
        }

        results.push({
          id: m.id,
          operator: m.operator,
          line: m.line,
          original: m.original,
          mutated: m.mutated,
          outcome,
          durationMs
        });

        if (ctx.bail && outcome === "SURVIVED" && shouldBailEarly(results, mutants.length, ctx.minScore)) {
          bailedEarly = true;
          break;
        }
      }
    } finally {
      try {
        restoreOrigin();
        restoredVerified = Buffer.compare(fs.readFileSync(ctx.absTarget), originalBuf) === 0;
      } finally {
        cleanup();
      }
    }

    return finalizeMutationReport(
      ctx,
      baseline.durationMs,
      effectiveTimeoutMs,
      results,
      restoredVerified,
      bailedEarly
    );
  } finally {
    ctx.releaseLock();
  }
}
