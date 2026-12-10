/**
 * 基于 Git 变更半径、单点目标（--target）、与源码标注（@T0/@T1/@R0/@covers/import）的多语言选测核心库。
 * 特性：
 * - 修复 git status --porcelain -z 重命名双路径切片截断 Bug
 * - 支持 --target 单文件/单模块/非 Git 目录定向选测
 * - 仅解析真实注释与多语言测试声明中的标签，绝不误抓测试夹具字符串
 * - 支持自定义 adapters、Vitest/Jest/Bun/Deno/Mocha/AVA/Node、Pytest/uv、Go、Rust、Java/Kotlin、C#、PHP、Ruby、Flutter、Swift
 * - runCommands 清理 NODE_TEST_CONTEXT 防止从 node --test 内调用子测试时退出码失真
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createCleanTestEnv } from "./cli-args.mjs";
import { analyzeSourceLexemes, LEX_KIND } from "./code-lexer.mjs";
import { loadProjectConfig } from "./config-loader.mjs";
import { detectLanguageFamily, matchesAdapterRule } from "./language-registry.mjs";
import {
  detectRepoAssets,
  enumerateRepoFiles,
  getCachedRepoFiles,
  quoteShellArg,
  tryExecFile
} from "./repo-detect.mjs";
import { buildLineStarts, stripBom } from "./text-lines.mjs";

export { quoteShellArg };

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

const CODE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|swift|dart|php|rb|c|cc|cpp|cxx|h|hpp)$/i;

/**
 * 归一化路径并提取核心文件主干名（移除各类语言测试后缀及扩展名）
 * @param {string} relPath 相对路径
 * @returns {string} 小写主干名
 */
export function normalizeStem(relPath) {
  let base = path.posix.basename(relPath);
  base = base.replace(/\.(?:test|spec|e2e|cy)\.[^.]+$/i, "");
  base = base.replace(/(?:Tests?|Spec)\.(?:java|kt|cs|swift|php)$/i, "");
  base = base.replace(/^test_/i, "").replace(/_(?:test|spec|e2e|unittest)\.[^.]+$/i, "");
  base = base.replace(/Test[A-Z0-9_]*\.cpp$/i, "");
  base = base.replace(/\.[^.]+$/, "");
  return base.toLowerCase();
}

/**
 * 仅剥除真正的源码扩展名，保留 .service / .controller 等语义后缀
 * @param {string} relPath 文件相对路径
 * @returns {string} 剥除源码扩展名后的路径
 */
export function stripCodeExtension(relPath) {
  return relPath.replace(CODE_EXT_RE, "");
}

function toPosixRelative(repoDir, inputPath) {
  const cleaned = String(inputPath || "").trim();
  if (!cleaned) return "";
  const rawAbsRepo = path.resolve(repoDir);
  const absRepo = fs.existsSync(rawAbsRepo) ? fs.realpathSync.native(rawAbsRepo) : rawAbsRepo;
  const rawAbsTarget = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(absRepo, cleaned);
  const absTarget = fs.existsSync(rawAbsTarget) ? fs.realpathSync.native(rawAbsTarget) : rawAbsTarget;
  const rel = path.relative(absRepo, absTarget).replace(/\\/g, "/");
  if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
    throw new Error(`Target path escapes repository root: ${inputPath}`);
  }
  const normalized = rel.replace(/^\.\//, "").replace(/\/+$/, "");
  return normalized || ".";
}

/**
 * 展开 --target 指定的单文件或目录清单（支持 `--target .`、防符号链接穿越、兼容 Windows 大小写映射）
 * @param {string} repoDir 仓库绝对路径
 * @param {string} targetCsv 逗号分隔的文件或目录列表
 * @returns {string[]} 归一化的目标文件路径列表
 */
export function expandTargetPaths(repoDir, targetCsv, precomputedFiles = null) {
  if (!targetCsv) return [];
  const absRepo = path.resolve(repoDir);
  const rawItems = targetCsv
    .split(",")
    .map((s) => toPosixRelative(absRepo, s))
    .filter(Boolean);

  const resolved = new Set();
  const repoFiles = Array.isArray(precomputedFiles)
    ? precomputedFiles
    : enumerateRepoFiles(absRepo).files;
  const canonicalLookup = new Map();
  for (const f of repoFiles) {
    const key = process.platform === "win32" ? f.toLowerCase() : f;
    canonicalLookup.set(key, f);
  }

  for (const item of rawItems) {
    if (item === ".") {
      for (const f of repoFiles) resolved.add(f);
      continue;
    }
    const abs = path.join(absRepo, item);
    if (!fs.existsSync(abs)) {
      throw new Error(`Target path does not exist: ${item}`);
    }
    if (fs.statSync(abs).isDirectory()) {
      const prefix = `${item}/`;
      for (const f of repoFiles) {
        const hit =
          process.platform === "win32"
            ? f.toLowerCase() === item.toLowerCase() || f.toLowerCase().startsWith(prefix.toLowerCase())
            : f === item || f.startsWith(prefix);
        if (hit) resolved.add(f);
      }
    } else {
      const key = process.platform === "win32" ? item.toLowerCase() : item;
      resolved.add(canonicalLookup.get(key) || item);
    }
  }

  return [...resolved].sort();
}

/**
 * 收集当前仓库变更或指定目标文件集合（支持 monorepo 子目录 --repo 时对齐 Git 相对前缀）
 * @param {string} repoDir 仓库目录
 * @param {string} baseRef git diff 基线引用
 * @param {string | null} changedCsv 显式变更文件列表
 * @param {string | null} targetCsv 显式目标功能文件/目录列表
 * @returns {string[]} 排序去重后的目标路径列表
 */
export function collectChangedFiles(
  repoDir,
  baseRef = "HEAD",
  changedCsv = null,
  targetCsv = null,
  precomputedFiles = null
) {
  if (targetCsv) {
    return expandTargetPaths(repoDir, targetCsv, precomputedFiles);
  }
  if (changedCsv) {
    const items = changedCsv
      .split(",")
      .map((s) => toPosixRelative(repoDir, s))
      .filter(Boolean);
    if (process.platform === "win32" && items.length > 0) {
      const canonical = new Map();
      const repoFiles = Array.isArray(precomputedFiles)
        ? precomputedFiles
        : enumerateRepoFiles(path.resolve(repoDir)).files;
      for (const f of repoFiles) {
        canonical.set(f.toLowerCase(), f);
      }
      return [...new Set(items.map((x) => canonical.get(x.toLowerCase()) || x))].sort();
    }
    return [...new Set(items)].sort();
  }

  const changed = new Set();
  const inside = tryExecFile("git", ["rev-parse", "--is-inside-work-tree"], repoDir);
  if (inside !== "true") {
    return [];
  }

  // 当 --repo 位于 Git monorepo 子目录时获取相对前缀，保证与 repo-detect 资产相对路径一致
  const rawPrefix = tryExecFile("git", ["rev-parse", "--show-prefix"], repoDir).replace(/\\/g, "/");
  const showPrefix = rawPrefix && !rawPrefix.endsWith("/") ? `${rawPrefix}/` : rawPrefix;
  const stripSubdirPrefix = (rel) => {
    const clean = rel.trim().replace(/\\/g, "/");
    if (!clean) return "";
    if (!showPrefix) return clean;
    const match =
      process.platform === "win32"
        ? clean.toLowerCase().startsWith(showPrefix.toLowerCase())
        : clean.startsWith(showPrefix);
    return match ? clean.slice(showPrefix.length) : "";
  };

  const hasBase = tryExecFile("git", ["rev-parse", "--verify", baseRef], repoDir);
  if (hasBase) {
    const diffOut = tryExecFile(
      "git",
      ["-c", "core.quotepath=false", "diff", "--relative", "--name-only", baseRef, "--", "."],
      repoDir
    );
    for (const line of diffOut.split(/\r?\n/)) {
      const cleaned = line.trim().replace(/\\/g, "/");
      if (cleaned) changed.add(cleaned);
    }
  }

  try {
    const rawStatus = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all", "-z", "--", "."],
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
      const primaryPath = stripSubdirPrefix(entry.slice(3));
      if (primaryPath) changed.add(primaryPath);

      // 在 -z 模式下，R（重命名）与 C（复制）紧随的第二条记录直接是源路径，不带 3 字符状态前缀
      if (xy.includes("R") || xy.includes("C")) {
        const secondaryPath = stripSubdirPrefix(tokens[i + 1] || "");
        if (secondaryPath) changed.add(secondaryPath);
        i += 1;
      }
    }
  } catch {
    // 忽略状态读取异常
  }

  return [...changed].sort();
}

/**
 * 解析测试文件中的元数据标签与相对 import 引用的目标路径（跳过字符串夹具，仅扫注释与多语言测试声明行）
 * @param {string} repoDir 仓库目录
 * @param {string} relFile 测试文件相对路径
 */
const PYTHON_STDLIB_SKIP = new Set([
  "sys", "os", "re", "json", "math", "time", "typing", "pathlib", "unittest", "pytest",
  "collections", "itertools", "functools", "dataclasses", "asyncio", "logging", "enum",
  "abc", "io", "copy", "datetime", "uuid", "random", "hashlib", "subprocess", "tempfile",
  "shutil", "http", "warnings"
]);

function stripJsonCommentsAndTrailingCommas(raw) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        if (raw[i] === "\n") out += "\n";
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }

  let clean = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += ch;
  }
  return clean;
}

function buildRepoResolutionContext(repoDir) {
  const absRepo = path.resolve(repoDir);
  let baseUrl = null;
  const pathRules = [];

  for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
    const cfgPath = path.join(absRepo, cfgName);
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(
        stripJsonCommentsAndTrailingCommas(stripBom(fs.readFileSync(cfgPath, "utf8")))
      );
      const co = parsed?.compilerOptions;
      if (!co || typeof co !== "object") continue;
      if (typeof co.baseUrl === "string" && co.baseUrl.trim()) {
        baseUrl = path.posix.normalize(co.baseUrl.trim().replace(/\\/g, "/")).replace(/\/+$/, "");
      }
      if (co.paths && typeof co.paths === "object") {
        const basePrefix = !baseUrl || baseUrl === "." ? "" : `${baseUrl}/`;
        for (const [pattern, targets] of Object.entries(co.paths)) {
          if (!Array.isArray(targets)) continue;
          const starIdx = pattern.indexOf("*");
          pathRules.push({
            pattern,
            starIdx,
            prefix: starIdx >= 0 ? pattern.slice(0, starIdx) : pattern,
            suffix: starIdx >= 0 ? pattern.slice(starIdx + 1) : "",
            targets: targets.map((t) => {
              const normTarget = String(t).replace(/\\/g, "/").replace(/^\.\//, "");
              return basePrefix && !normTarget.startsWith(basePrefix)
                ? path.posix.normalize(`${basePrefix}${normTarget}`)
                : path.posix.normalize(normTarget);
            })
          });
        }
      }
      if (pathRules.length > 0 || baseUrl) break;
    } catch {
      // 忽略损坏的 tsconfig/jsconfig
    }
  }

  let goModulePrefix = null;
  const goModPath = path.join(absRepo, "go.mod");
  if (fs.existsSync(goModPath)) {
    try {
      const gm = /^\s*module\s+([^\s]+)/m.exec(stripBom(fs.readFileSync(goModPath, "utf8")));
      if (gm) goModulePrefix = gm[1].trim();
    } catch {
      // 忽略读取失败
    }
  }

  const resolveTsAlias = (spec) => {
    const results = [];
    for (const rule of pathRules) {
      if (rule.starIdx < 0) {
        if (spec === rule.pattern) {
          for (const tgt of rule.targets) results.push(stripCodeExtension(tgt));
        }
      } else if (
        spec.startsWith(rule.prefix) &&
        spec.endsWith(rule.suffix) &&
        spec.length >= rule.prefix.length + rule.suffix.length
      ) {
        const captured = spec.slice(rule.prefix.length, spec.length - rule.suffix.length);
        for (const tgt of rule.targets) {
          results.push(stripCodeExtension(path.posix.normalize(tgt.replace("*", captured))));
        }
      }
    }
    if (baseUrl && !spec.startsWith(".") && !spec.startsWith("/") && !spec.includes(":")) {
      const joined = baseUrl === "." ? spec : path.posix.join(baseUrl, spec);
      results.push(stripCodeExtension(path.posix.normalize(joined)));
    }
    return results;
  };

  return { baseUrl, pathRules, goModulePrefix, resolveTsAlias };
}

export function inspectTestFile(repoDir, relFile, repoContext = null) {
  let content = "";
  try {
    content = fs.readFileSync(path.join(repoDir, relFile), "utf8").slice(0, 262144);
  } catch {
    return { tags: new Set(), covers: [], imports: [], caseIds: [] };
  }

  const ctx = repoContext || buildRepoResolutionContext(repoDir);
  const tags = new Set();
  const caseIds = [];
  const covers = [];

  const { language } = detectLanguageFamily(relFile);
  const { masked, kinds } = analyzeSourceLexemes(content, language, { filePath: relFile });
  const rawLines = content.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);
  const lineStarts = buildLineStarts(content);

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (!line.includes("@")) continue;
    const maskedLine = maskedLines[i] || "";
    const lineOff = lineStarts[i] ?? 0;
    // 严格通过 kinds 确认注释真实性（兼容无前导 * 的多行块注释），并允许在真实测试声明中解析
    const isTestDecl =
      /^\s*(?:export\s+)?(?:async\s+)?(?:(?:test|it|describe)\b|def\s+test_|func\s+Test|#\[test\]|public\s+function\s+test|function\s+test|TEST(?:_F|_P)?\s*\(|it\s+["'])/.test(
        maskedLine
      );

    const isAllowedTagLoc = (idx, len) => {
      const absStart = lineOff + idx;
      const absEnd = absStart + len - 1;
      if (kinds[absStart] === LEX_KIND.COMMENT && kinds[absEnd] === LEX_KIND.COMMENT) {
        return true;
      }
      return isTestDecl;
    };

    for (const m of line.matchAll(/@(?:T[0-3]|R[0-3])\b/g)) {
      if (!isAllowedTagLoc(m.index, m[0].length)) continue;
      tags.add(m[0].slice(1));
    }
    for (const m of line.matchAll(/@((?:TC|LIVE|MAN)-[A-Za-z0-9_-]+)/g)) {
      if (!isAllowedTagLoc(m.index, m[0].length)) continue;
      caseIds.push(m[1]);
    }
    const covMatch = /@covers\s+([^\r\n]+)/.exec(line);
    if (covMatch && isAllowedTagLoc(covMatch.index, 7)) {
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
  // 1. JS/TS：支持 import/export ... from "..."、副作用 import "..."、require("...")、动态 import("...") 与 tsconfig paths 别名
  for (const m of content.matchAll(/(?:from\s+|import\s+|require\s*\(\s*|import\s*\(\s*)["']([^"']+)["']/g)) {
    if (kinds[m.index] !== LEX_KIND.CODE) continue;
    const spec = m[1];
    if (spec.startsWith(".")) {
      const resolved = path.posix.normalize(path.posix.join(fileDir, spec));
      imports.push(stripCodeExtension(resolved));
    } else if (ctx.pathRules.length > 0 || ctx.baseUrl) {
      imports.push(...ctx.resolveTsAlias(spec));
    }
  }
  // 2. Python 相对导入、多段绝对导入与单段同目录/src 模块导入
  if (relFile.endsWith(".py")) {
    for (const m of masked.matchAll(/^\s*from\s+(\.+)([A-Za-z0-9_.]+)?\s+import\b/gm)) {
      const dots = m[1].length;
      const modPart = m[2] ? m[2].replace(/\./g, "/") : "";
      let baseDir = fileDir;
      for (let d = 1; d < dots; d += 1) {
        baseDir = path.posix.dirname(baseDir);
      }
      if (modPart) {
        const joined = baseDir === "." ? modPart : path.posix.join(baseDir, modPart);
        imports.push(path.posix.normalize(joined));
      }
    }
    for (const m of masked.matchAll(/^\s*(?:from\s+([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\s+import\b|import\s+([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+))/gm)) {
      const dotted = m[1] || m[2];
      const modPath = dotted.replace(/\./g, "/");
      imports.push(modPath, `src/${modPath}`);
      const parts = modPath.split("/");
      if (parts.length > 1) {
        const parentMod = parts.slice(0, -1).join("/");
        imports.push(parentMod, `src/${parentMod}`);
      }
    }
    for (const m of masked.matchAll(/^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_]*)\s+import\b|import\s+([A-Za-z_][A-Za-z0-9_]*)(?=\s*(?:$|,|#|\bas\b)))/gm)) {
      const modName = m[1] || m[2];
      if (!modName || PYTHON_STDLIB_SKIP.has(modName)) continue;
      imports.push(modName, `src/${modName}`);
      if (fileDir && fileDir !== ".") {
        imports.push(`${fileDir}/${modName}`);
      }
    }
  }
  // 3. Rust use crate::foo / mod bar; 解析
  if (relFile.endsWith(".rs")) {
    for (const m of masked.matchAll(/\buse\s+crate::([A-Za-z0-9_:]+)/g)) {
      const segs = m[1].split("::").filter(Boolean);
      if (segs.length === 0) continue;
      imports.push(`src/${segs.join("/")}`, `src/${segs[0]}`, `src/${segs[0]}/mod`);
      if (segs.length > 1) {
        const modSlice = segs.slice(0, -1).join("/");
        imports.push(`src/${modSlice}`, `src/${modSlice}/mod`);
      }
    }
    for (const m of masked.matchAll(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z0-9_]+)\s*;/gm)) {
      const modName = m[1];
      const prefix = fileDir === "." ? "" : `${fileDir}/`;
      imports.push(`${prefix}${modName}`, `${prefix}${modName}/mod`, `src/${modName}`, `src/${modName}/mod`);
    }
  }
  // 4. Go go.mod 模块包导入解析
  if (relFile.endsWith(".go") && ctx.goModulePrefix) {
    const goImportRe = /\bimport\s*(?:\(([^)]*)\)|(?:[A-Za-z0-9_.]+)?\s*"([^"]+)")/g;
    for (const m of content.matchAll(goImportRe)) {
      if (kinds[m.index] !== LEX_KIND.CODE) continue;
      const specs = m[2]
        ? [m[2]]
        : [...String(m[1] || "").matchAll(/"([^"]+)"/g)].map((sm) => sm[1]);
      for (const spec of specs) {
        if (spec === ctx.goModulePrefix) {
          imports.push(".*");
        } else if (spec.startsWith(`${ctx.goModulePrefix}/`)) {
          const pkgRel = spec.slice(ctx.goModulePrefix.length + 1).replace(/\/+$/, "");
          if (pkgRel) imports.push(`${pkgRel}/*`, pkgRel);
        }
      }
    }
  }

  return { tags, covers: [...new Set(covers)], imports: [...new Set(imports)], caseIds: [...new Set(caseIds)] };
}

/**
 * 计算单份测试文件对当前变更/目标集合的命中原因（Windows 下支持大小写无关路径比对）
 */
export function scoreTestMatch(repoDir, relFile, isE2e, changedFiles, changedStems, changedNoExt, repoContext = null) {
  const meta = inspectTestFile(repoDir, relFile, repoContext);
  const reasons = [];
  const normCmp = (p) => (process.platform === "win32" ? String(p).toLowerCase() : String(p));
  const changedFileSet = new Set(changedFiles.map(normCmp));
  const changedNoExtSet = new Set([...changedNoExt].map(normCmp));
  const changedDirSet = new Set(changedFiles.map((cf) => normCmp(path.posix.dirname(cf))));

  if (changedFileSet.has(normCmp(relFile))) {
    reasons.push("changed-test-file");
  }

  const stem = normalizeStem(relFile);
  if (stem && !GENERIC_STEMS.has(stem) && changedStems.has(stem)) {
    reasons.push(`stem-match:${stem}`);
  }

  for (const imp of meta.imports) {
    const normImp = normCmp(imp);
    if (normImp.endsWith("/*")) {
      const dirKey = normImp === ".*" ? "." : normImp.slice(0, -2);
      if (changedDirSet.has(dirKey)) {
        reasons.push(`import-match:${imp}`);
        break;
      }
      continue;
    }
    if (normImp === ".*" && changedDirSet.has(".")) {
      reasons.push(`import-match:${imp}`);
      break;
    }
    if (
      changedNoExtSet.has(normImp) ||
      changedNoExtSet.has(`${normImp}/index`) ||
      changedNoExtSet.has(`${normImp}/__init__`)
    ) {
      reasons.push(`import-match:${imp}`);
      break;
    }
  }

  for (const cov of meta.covers) {
    const normCov = normCmp(cov);
    const normCovNoExt = normCmp(stripCodeExtension(cov));
    if (
      changedFiles.some((cf) => {
        const ncf = normCmp(cf);
        return (
          ncf === normCov ||
          ncf.startsWith(`${normCov}/`) ||
          normCmp(stripCodeExtension(cf)) === normCovNoExt
        );
      })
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

function resolveRunnerPrefix(pm) {
  if (pm === "pnpm") return "pnpm exec";
  if (pm === "yarn") return "yarn";
  if (pm === "bun") return "bunx";
  return "npx";
}

function matchesAdapter(adapter, relFile) {
  return matchesAdapterRule(adapter, null, relFile, false);
}

function renderAdapterCommand(template, files) {
  const quoted = files.map(quoteShellArg).join(" ");
  if (template.includes("{{files}}")) {
    return template.replace(/\{\{files\}\}/g, quoted);
  }
  return `${template} ${quoted}`.trim();
}

function findDeepestOwnerDir(filePath, markerFiles) {
  const fileDir = path.posix.dirname(filePath);
  const candidates = markerFiles
    .map((m) => ({ marker: m, dir: path.posix.dirname(m) }))
    .sort((a, b) => b.dir.length - a.dir.length);
  return candidates.find((c) => c.dir === "." || fileDir === c.dir || fileDir.startsWith(`${c.dir}/`)) || null;
}

function readJvmQualifiedClassName(repoDir, relFile) {
  const baseClass = path.posix.basename(relFile).replace(/\.(?:java|kt)$/i, "");
  try {
    const head = fs.readFileSync(path.join(repoDir, relFile), "utf8").slice(0, 1024);
    const pkgMatch = /^\s*package\s+([A-Za-z0-9_.]+)/m.exec(head);
    if (pkgMatch) return `${pkgMatch[1]}.${baseClass}`;
  } catch {
    // 忽略读取异常，降级为通配类名
  }
  return baseClass;
}

function formatMonorepoSubRunner(pm, pkgDir, runnerBin, subFiles) {
  const quoted = subFiles.map(quoteShellArg).join(" ");
  if (pkgDir === ".") {
    const pmExec = resolveRunnerPrefix(pm);
    return `${pmExec} ${runnerBin} ${quoted}`;
  }
  if (pm === "pnpm") return `pnpm --dir ${quoteShellArg(pkgDir)} exec ${runnerBin} ${quoted}`;
  if (pm === "yarn") return `yarn --cwd ${quoteShellArg(pkgDir)} ${runnerBin} ${quoted}`;
  if (pm === "bun") return `bun --cwd ${quoteShellArg(pkgDir)} x ${runnerBin} ${quoted}`;
  return `npm --prefix ${quoteShellArg(pkgDir)} exec -- ${runnerBin} ${quoted}`;
}

/**
 * 依项目真实栈生成可直接执行的定向/分级命令列表（多语言、多模块与子包互不吞没，优先自定义适配器）
 */
export function buildSuggestedCommands(recon, tier, selectedUnit, selectedE2e, adapters = []) {
  const cmds = [];
  const pmExec = resolveRunnerPrefix(recon.packageManager);
  const unitFiles = selectedUnit.map((x) => x.file);
  const e2eFiles = selectedE2e.map((x) => x.file);
  const roots = recon.moduleRoots || {};

  // 1. L0 静态检查
  if (recon.commands.l0Static.length > 0) {
    if (tier === "T0") cmds.push(recon.commands.l0Static[0]);
    else cmds.push(...recon.commands.l0Static);
  }

  // 2. 单元与集成测试命令
  if (tier === "T0") {
    if (unitFiles.length > 0) {
      const handledByAdapter = new Set();

      for (const adapter of adapters) {
        if (!adapter.unitCommand) continue;
        const matched = unitFiles.filter((f) => !handledByAdapter.has(f) && matchesAdapter(adapter, f));
        if (matched.length > 0) {
          for (const f of matched) handledByAdapter.add(f);
          cmds.push(renderAdapterCommand(adapter.unitCommand, matched));
        }
      }

      const restUnit = unitFiles.filter((f) => !handledByAdapter.has(f));
      const jsUnitFiles = restUnit.filter((f) => /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f));
      const pyUnitFiles = restUnit.filter((f) => f.endsWith(".py"));
      const goUnitFiles = restUnit.filter((f) => f.endsWith("_test.go"));
      const rsUnitFiles = restUnit.filter((f) => f.endsWith(".rs"));
      const jvmUnitFiles = restUnit.filter((f) => /\.(?:java|kt)$/i.test(f));
      const csUnitFiles = restUnit.filter((f) => /\.cs$/i.test(f));
      const phpUnitFiles = restUnit.filter((f) => /\.php$/i.test(f));
      const rbUnitFiles = restUnit.filter((f) => /\.rb$/i.test(f));
      const dartUnitFiles = restUnit.filter((f) => /\.dart$/i.test(f));
      const swiftUnitFiles = restUnit.filter((f) => /\.swift$/i.test(f));
      const cppUnitFiles = restUnit.filter((f) => /\.(?:c|cc|cpp|cxx)$/i.test(f));

      if (jsUnitFiles.length > 0) {
        const pkgJsRunners = roots.pkgJsRunners || {};
        const registeredPkgMarkers = Object.keys(pkgJsRunners).map((d) =>
          d === "." ? "package.json" : `${d}/package.json`
        );
        const runnerPriority = ["vitest", "jest", "bun-test", "deno-test", "mocha", "ava", "node-test"];
        const globalFallbackRunner =
          ["vitest", "jest", "bun-test", "deno-test", "mocha", "ava"].find((r) =>
            recon.jsRunners.includes(r)
          ) || "node-test";

        const grouped = new Map();
        for (const jf of jsUnitFiles) {
          const owner = findDeepestOwnerDir(jf, registeredPkgMarkers);
          const ownerDir = owner ? owner.dir : ".";
          const localRunners = (owner && pkgJsRunners[ownerDir]) || [];
          const chosenRunner =
            runnerPriority.find((r) => localRunners.includes(r)) || globalFallbackRunner;

          let execDir = ownerDir;
          let relTargetFile = execDir === "." ? jf : path.posix.relative(execDir, jf);
          if (
            chosenRunner === "bun-test" ||
            chosenRunner === "deno-test" ||
            chosenRunner === "node-test"
          ) {
            execDir = ".";
            relTargetFile = jf;
          }

          const groupKey = `${chosenRunner}::${execDir}`;
          if (!grouped.has(groupKey)) grouped.set(groupKey, { chosenRunner, execDir, files: [] });
          grouped.get(groupKey).files.push(relTargetFile);
        }

        for (const { chosenRunner, execDir, files: gFiles } of grouped.values()) {
          if (chosenRunner === "bun-test") {
            cmds.push(`bun test ${gFiles.map(quoteShellArg).join(" ")}`);
          } else if (chosenRunner === "deno-test") {
            cmds.push(`deno test ${gFiles.map(quoteShellArg).join(" ")}`);
          } else if (chosenRunner === "node-test") {
            cmds.push(`node --test ${gFiles.map(quoteShellArg).join(" ")}`);
          } else {
            const binCmd = chosenRunner === "vitest" ? "vitest run" : chosenRunner;
            cmds.push(formatMonorepoSubRunner(recon.packageManager, execDir, binCmd, gFiles));
          }
        }
      }

      if (pyUnitFiles.length > 0) {
        const pyRunner = recon.pyPrefix || "pytest";
        cmds.push(`${pyRunner} ${pyUnitFiles.map(quoteShellArg).join(" ")}`);
      }

      if (goUnitFiles.length > 0) {
        const allFiles = getCachedRepoFiles(recon) || enumerateRepoFiles(recon.repoDir).files;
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
          cmds.push(modDir === "." ? `go test ${pkgArgs}` : `go -C ${quoteShellArg(modDir)} test ${pkgArgs}`);
        }
      }

      if (rsUnitFiles.length > 0) {
        const manifests = roots.cargoManifests || [];
        for (const rf of rsUnitFiles) {
          const owner = findDeepestOwnerDir(rf, manifests);
          const mfFlag =
            owner && owner.marker !== "Cargo.toml"
              ? ` --manifest-path ${quoteShellArg(owner.marker)}`
              : "";
          if (/(?:^|\/)tests\/[^/]+\.rs$/i.test(rf)) {
            const stem = path.posix.basename(rf, ".rs");
            cmds.push(`cargo test${mfFlag} --test ${quoteShellArg(stem)}`);
          } else if (/(?:^|\/)src\/lib\.rs$/i.test(rf)) {
            cmds.push(`cargo test${mfFlag} --lib`);
          } else if (/(?:^|\/)src\/main\.rs$/i.test(rf)) {
            cmds.push(`cargo test${mfFlag} --bins`);
          } else if (/(?:^|\/)mod\.rs$/i.test(rf)) {
            const parentMod = path.posix.basename(path.posix.dirname(rf));
            if (parentMod && parentMod !== "src" && parentMod !== ".") {
              cmds.push(`cargo test${mfFlag} ${quoteShellArg(parentMod)}`);
            } else {
              cmds.push(`cargo test${mfFlag} --lib`);
            }
          } else {
            const stem = normalizeStem(rf);
            cmds.push(`cargo test${mfFlag} ${quoteShellArg(stem)}`);
          }
        }
      }

      if (jvmUnitFiles.length > 0) {
        const gradleProjs = roots.gradleProjects || [];
        const mvnPoms = roots.mavenPoms || [];
        const gradleMarkers = gradleProjs.map((g) => (g.dir === "." ? "build.gradle" : `${g.dir}/build.gradle`));

        const gradleGroups = new Map();
        const mvnGroups = new Map();

        for (const jf of jvmUnitFiles) {
          const ownerGradle = findDeepestOwnerDir(jf, gradleMarkers);
          const ownerMvn = findDeepestOwnerDir(jf, mvnPoms);
          if (ownerGradle && (!ownerMvn || ownerGradle.dir.length >= ownerMvn.dir.length)) {
            const proj = gradleProjs.find((g) => g.dir === ownerGradle.dir) || gradleProjs[0];
            const key = proj.dir;
            if (!gradleGroups.has(key)) gradleGroups.set(key, { proj, files: [] });
            gradleGroups.get(key).files.push(jf);
          } else {
            const pomKey = ownerMvn ? ownerMvn.marker : "pom.xml";
            if (!mvnGroups.has(pomKey)) mvnGroups.set(pomKey, []);
            mvnGroups.get(pomKey).push(jf);
          }
        }

        for (const { proj, files: gFiles } of gradleGroups.values()) {
          const testsFlags = gFiles
            .map((f) => `--tests ${quoteShellArg(readJvmQualifiedClassName(recon.repoDir, f))}`)
            .join(" ");
          const qBin = quoteShellArg(proj.bin);
          const base = proj.dir === "." ? `${qBin} test` : `${qBin} -p ${quoteShellArg(proj.dir)} test`;
          cmds.push(`${base} ${testsFlags}`);
        }
        for (const [pomPath, mFiles] of mvnGroups.entries()) {
          const classNames = mFiles.map((f) => path.posix.basename(f).replace(/\.(?:java|kt)$/i, ""));
          const filter = quoteShellArg(classNames.join(","));
          const baseMvn = pomPath === "pom.xml" ? "mvn" : `mvn -f ${quoteShellArg(pomPath)}`;
          cmds.push(`${baseMvn} -Dtest=${filter} test`);
        }
      }

      if (csUnitFiles.length > 0) {
        const csMarkers = roots.dotnetMarkers || [];
        const byProject = new Map();
        for (const cf of csUnitFiles) {
          const owner = findDeepestOwnerDir(cf, csMarkers);
          const key = owner ? owner.marker : ".";
          if (!byProject.has(key)) byProject.set(key, []);
          byProject.get(key).push(cf);
        }
        for (const [marker, cFiles] of byProject.entries()) {
          const filters = cFiles
            .map((f) => `FullyQualifiedName~${path.posix.basename(f, ".cs")}`)
            .join("|");
          const targetArg = marker === "." ? "" : ` ${quoteShellArg(marker)}`;
          cmds.push(`dotnet test${targetArg} --filter ${quoteShellArg(filters)}`);
        }
      }

      if (phpUnitFiles.length > 0) {
        const phpRunner = recon.commands.l1l2Unit.find((c) => /pest|phpunit/i.test(c)) || "phpunit";
        cmds.push(`${phpRunner} ${phpUnitFiles.map(quoteShellArg).join(" ")}`);
      }

      if (rbUnitFiles.length > 0) {
        const rspecFiles = rbUnitFiles.filter((f) => /_spec\.rb$/i.test(f));
        const rakeFiles = rbUnitFiles.filter((f) => !/_spec\.rb$/i.test(f));
        const rspecCmd = recon.commands.l1l2Unit.find((c) => /\brspec\b/i.test(c)) || "rspec";
        if (rspecFiles.length > 0) {
          cmds.push(`${rspecCmd} ${rspecFiles.map(quoteShellArg).join(" ")}`);
        }
        if (rakeFiles.length > 0 && recon.commands.l1l2Unit.some((c) => /rake/i.test(c))) {
          cmds.push(recon.commands.l1l2Unit.find((c) => /rake/i.test(c)));
        }
      }

      if (dartUnitFiles.length > 0) {
        const dartBin = roots.dartMode === "dart" ? "dart test" : "flutter test";
        cmds.push(`${dartBin} ${dartUnitFiles.map(quoteShellArg).join(" ")}`);
      }

      if (swiftUnitFiles.length > 0) {
        const manifests = roots.swiftMarkers || [];
        const byPkg = new Map();
        for (const sf of swiftUnitFiles) {
          const owner = findDeepestOwnerDir(sf, manifests);
          const pkgDir = owner ? owner.dir : ".";
          if (!byPkg.has(pkgDir)) byPkg.set(pkgDir, new Set());
          byPkg.get(pkgDir).add(path.posix.basename(sf, ".swift"));
        }
        for (const [pkgDir, filters] of byPkg.entries()) {
          const pkgFlag = pkgDir === "." ? "" : ` --package-path ${quoteShellArg(pkgDir)}`;
          const filterPattern = [...filters].join("|");
          cmds.push(`swift test${pkgFlag} --filter ${quoteShellArg(filterPattern)}`);
        }
      }

      if (cppUnitFiles.length > 0) {
        const cmakes = roots.cmakeMarkers || [];
        if (cmakes.length > 0) {
          const byDir = new Map();
          for (const cf of cppUnitFiles) {
            const owner = findDeepestOwnerDir(cf, cmakes);
            const dir = owner ? owner.dir : ".";
            if (!byDir.has(dir)) byDir.set(dir, new Set());
            byDir.get(dir).add(normalizeStem(cf));
          }
          for (const [dir, stems] of byDir.entries()) {
            const dirFlag = dir === "." ? "" : ` --test-dir ${quoteShellArg(`${dir}/build`)}`;
            const regex = [...stems].join("|");
            cmds.push(`ctest${dirFlag} --output-on-failure -R ${quoteShellArg(regex)}`);
          }
        } else if (recon.commands.l1l2Unit.some((c) => /\bctest\b/i.test(c))) {
          cmds.push("ctest --output-on-failure");
        }
      }

      if (
        handledByAdapter.size === 0 &&
        jsUnitFiles.length === 0 &&
        pyUnitFiles.length === 0 &&
        goUnitFiles.length === 0 &&
        rsUnitFiles.length === 0 &&
        jvmUnitFiles.length === 0 &&
        csUnitFiles.length === 0 &&
        phpUnitFiles.length === 0 &&
        rbUnitFiles.length === 0 &&
        dartUnitFiles.length === 0 &&
        swiftUnitFiles.length === 0 &&
        cppUnitFiles.length === 0 &&
        recon.commands.l1l2Unit[0]
      ) {
        cmds.push(recon.commands.l1l2Unit[0]);
      }
    }
  } else {
    cmds.push(...recon.commands.l1l2Unit);
  }

  // 3. E2E 定向/分级命令
  if (e2eFiles.length > 0) {
    if (tier === "T2" && recon.commands.l3E2e.length > 0) {
      cmds.push(...recon.commands.l3E2e);
    } else {
      const handledE2e = new Set();
      for (const adapter of adapters) {
        if (!adapter.e2eCommand) continue;
        const matched = e2eFiles.filter((f) => !handledE2e.has(f) && matchesAdapter(adapter, f));
        if (matched.length > 0) {
          for (const f of matched) handledE2e.add(f);
          cmds.push(renderAdapterCommand(adapter.e2eCommand, matched));
        }
      }

      const restE2e = e2eFiles.filter((f) => !handledE2e.has(f));
      const pyE2eFiles = restE2e.filter((f) => f.endsWith(".py"));
      const nonPyE2e = restE2e.filter((f) => !f.endsWith(".py"));
      const cyFiles = nonPyE2e.filter(
        (f) => /\.cy\./i.test(f) || (recon.jsRunners.includes("cypress") && !recon.jsRunners.includes("playwright"))
      );
      const pwFiles = nonPyE2e.filter((f) => !cyFiles.includes(f));

      if (pyE2eFiles.length > 0) {
        cmds.push(`${recon.pyPrefix || "pytest"} ${pyE2eFiles.map(quoteShellArg).join(" ")}`);
      }
      if (cyFiles.length > 0) {
        const cyDirs = (roots.jsRunnerDirs && roots.jsRunnerDirs.cypress) || [];
        const cyMarkers = cyDirs.map((d) => (d === "." ? "package.json" : `${d}/package.json`));
        const byCyPkg = new Map();
        for (const cf of cyFiles) {
          const owner = findDeepestOwnerDir(cf, cyMarkers);
          const execDir = owner ? owner.dir : ".";
          if (!byCyPkg.has(execDir)) byCyPkg.set(execDir, []);
          byCyPkg.get(execDir).push(execDir === "." ? cf : path.posix.relative(execDir, cf));
        }
        for (const [execDir, relFiles] of byCyPkg.entries()) {
          const quotedSpec = relFiles.map(quoteShellArg).join(",");
          if (execDir === ".") {
            cmds.push(`${pmExec} cypress run --spec ${quotedSpec}`);
          } else {
            const qDir = quoteShellArg(execDir);
            if (recon.packageManager === "pnpm") {
              cmds.push(`pnpm --dir ${qDir} exec cypress run --spec ${quotedSpec}`);
            } else if (recon.packageManager === "yarn") {
              cmds.push(`yarn --cwd ${qDir} cypress run --spec ${quotedSpec}`);
            } else if (recon.packageManager === "bun") {
              cmds.push(`bun --cwd ${qDir} x cypress run --spec ${quotedSpec}`);
            } else {
              cmds.push(`npm --prefix ${qDir} exec -- cypress run --spec ${quotedSpec}`);
            }
          }
        }
      }
      if (pwFiles.length > 0) {
        if (recon.jsRunners.includes("playwright") || pwFiles.some((f) => /\.(?:ts|tsx|js|jsx|mjs)$/i.test(f))) {
          const pwDirs = (roots.jsRunnerDirs && roots.jsRunnerDirs.playwright) || [];
          const pwMarkers = pwDirs.map((d) => (d === "." ? "package.json" : `${d}/package.json`));
          const byPwPkg = new Map();
          for (const pf of pwFiles) {
            const owner = findDeepestOwnerDir(pf, pwMarkers);
            const execDir = owner ? owner.dir : ".";
            if (!byPwPkg.has(execDir)) byPwPkg.set(execDir, []);
            byPwPkg.get(execDir).push(execDir === "." ? pf : path.posix.relative(execDir, pf));
          }
          for (const [execDir, relFiles] of byPwPkg.entries()) {
            cmds.push(formatMonorepoSubRunner(recon.packageManager, execDir, "playwright test", relFiles));
          }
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
 * 综合目标仓库与变更半径计算选中测试列表与可执行命令
 * @param {string} repoDir 仓库目录
 * @param {{ tier?: string, base?: string, changed?: string | null, target?: string | null, maxT0E2e?: number, configPath?: string | null, directOnly?: boolean }} options 选测参数
 */
export function selectTestsForRepo(repoDir, options = {}) {
  const absRepo = path.resolve(repoDir);
  const tier = String(options.tier || "T0").toUpperCase();
  const maxT0E2e = options.maxT0E2e ?? 3;
  const directOnly = options.directOnly ?? Boolean(options.target);
  const projectCfg = options.projectConfig || loadProjectConfig(options.configPath || null, absRepo);
  const recon = options.recon || detectRepoAssets(absRepo, { adapters: projectCfg.adapters });
  const precomputedFiles = options.precomputedFiles || getCachedRepoFiles(recon);
  const changedFiles = collectChangedFiles(
    absRepo,
    options.base || "HEAD",
    options.changed || null,
    options.target || null,
    precomputedFiles
  );
  const changedStems = new Set(
    changedFiles.map(normalizeStem).filter((s) => Boolean(s) && !GENERIC_STEMS.has(s))
  );
  const changedNoExt = new Set(changedFiles.map(stripCodeExtension));

  const repoContext = buildRepoResolutionContext(absRepo);
  const unitScored = recon.assets.unitTests.map((f) =>
    scoreTestMatch(absRepo, f, false, changedFiles, changedStems, changedNoExt, repoContext)
  );
  const e2eScored = recon.assets.e2eSpecs.map((f) =>
    scoreTestMatch(absRepo, f, true, changedFiles, changedStems, changedNoExt, repoContext)
  );

  let selectedUnit = [];
  let selectedE2e = [];

  if (tier === "T0") {
    const directHits = (r) =>
      r.reasons.some(
        (msg) =>
          msg === "changed-test-file" ||
          msg.startsWith("stem-match:") ||
          msg.startsWith("import-match:") ||
          msg.startsWith("covers:")
      );

    if (directOnly) {
      selectedUnit = unitScored.filter((r) => directHits(r));
      selectedE2e = e2eScored.filter((r) => directHits(r));
    } else {
      selectedUnit = unitScored.filter((r) => directHits(r) || r.reasons.includes("tag:@T0"));
      const e2eDirect = e2eScored.filter((r) => directHits(r));
      const e2eTaggedT0 = e2eScored.filter((r) => !directHits(r) && r.reasons.includes("tag:@T0"));
      selectedE2e = [...e2eDirect, ...e2eTaggedT0].slice(0, maxT0E2e);
    }
  } else if (tier === "T1") {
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

  const suggestedCommands = buildSuggestedCommands(
    recon,
    tier,
    selectedUnit,
    selectedE2e,
    projectCfg.adapters
  );

  return {
    repo: recon.repoDir,
    tier,
    packageManager: recon.packageManager,
    changedFiles,
    selectedUnitTests: selectedUnit,
    selectedE2eSpecs: selectedE2e,
    suggestedCommands,
    recon,
    projectConfig: projectCfg
  };
}

/**
 * 顺序执行选测生成的命令，任意命令非零退出时透传真实退出码
 * @param {string} repoDir 执行目录
 * @param {string[]} commands 命令数组
 * @param {{ quietStdout?: boolean }} [options] 执行选项
 * @returns {number} 最终退出码
 */
export function runCommands(repoDir, commands, options = {}) {
  const quietStdout = Boolean(options?.quietStdout);
  const logStream = quietStdout ? process.stderr : process.stdout;
  if (commands.length === 0) {
    logStream.write("[select-tests] --run: 当前无关联测试命令需执行。\n");
    return 0;
  }
  const cleanEnv = createCleanTestEnv();
  if (!cleanEnv.CI) cleanEnv.CI = "true";

  for (const cmd of commands) {
    logStream.write(`[select-tests] EXEC: ${cmd}\n`);
    const res = spawnSync(cmd, {
      cwd: repoDir,
      shell: true,
      env: cleanEnv,
      // 当处于 --json 模式时，将子进程标准输出重定向到 stderr，保障主 stdout 输出纯净 JSON
      stdio: quietStdout ? ["inherit", 2, 2] : "inherit"
    });
    if (res.status !== 0) {
      return res.status ?? 1;
    }
  }
  return 0;
}
