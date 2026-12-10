/**
 * Markdown 表格与安全占位符解析工具模块。
 * 特性：
 * - {{TODO:...}} 专用占位符判定，不误杀尖括号技术文本
 * - 严格反引号配对与奇偶反斜杠转义切分（正确处理 \\| 与未闭合 `）
 * - 支持 GFM 单横杠分隔行 |-|
 * - 支持 Unicode 中文路径、全角标点与标准文档单文件名死链提取
 */

/** 专用模板待填占位符正则，仅匹配 {{TODO}} 或 {{TODO: 说明}} */
export const TODO_PLACEHOLDER_RE = /\{\{TODO(?::[^}\r\n]{0,80})?\}\}/;

/** 根目录常见配置与治理文档单文件名白名单 */
const ROOT_FILE_NAMES = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "Cargo.toml",
  "pyproject.toml",
  "pytest.ini",
  "requirements.txt",
  "setup.py",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Package.swift",
  "pubspec.yaml",
  "Makefile",
  "Dockerfile",
  "TEST-CATALOG.md",
  "MANUAL-QA-SIGNOFF.md",
  "BUG-AUDIT-LEDGER.md",
  "test-catalog.config.json"
]);

const ROOT_CONFIG_RE =
  /^(?:playwright|vitest|jest|eslint|prettier|tailwind|vite|next|nuxt|svelte|astro)\.config\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/i;

const ROOT_TEST_FILE_RE =
  /^(?:[\p{L}\p{N}_.-]+\.(?:test|spec|e2e|cy)\.(?:tsx|ts|mts|cts|jsx|js|mjs|cjs)|test_[\p{L}\p{N}_.-]+\.py|[\p{L}\p{N}_.-]+_(?:test|e2e)\.(?:py|go)|[\p{L}\p{N}_.-]+_test\.(?:dart|zig)|[\p{L}\p{N}_.-]+(?:Tests?|Test)\.php|[\p{L}\p{N}_.-]+(?:_spec|_test)\.rb|(?:[\p{L}\p{N}_.-]+(?:_test|_unittest)|Test[\p{L}\p{N}_]*)\.(?:cpp|cxx|cc|c))$/iu;

const SUBPATH_TOKEN_RE =
  /(?:^|[\s`(\[,，、：:（【《])([\p{L}\p{N}_.@-]+(?:\/[\p{L}\p{N}_.@-]+)+\.(?:tsx|ts|mts|cts|mjs|cjs|jsx|js|py|rs|go|java|kt|cs|swift|dart|php|rb|cpp|cxx|cc|c|hpp|h|zig|sh|ps1|md|yaml|yml|json|toml|ini))(?=$|[\s`\])）,，、：:）】》|#])(?:#[^\s`\])）,，、：:）】》|]*)?/gu;

const BARE_TOKEN_RE =
  /(?:^|[\s`(\[,，、：:（【《])([\p{L}\p{N}_.-]+(?:#[^\s`\])）,，、：:）】》|]*)?)(?=$|[\s`)\],，、：:）】》|])/gu;

/**
 * 检测文本中是否包含未替换的 {{TODO:...}} 模板占位符
 * @param {string | null | undefined} text 待检测文本
 * @returns {boolean} 是否存在模板占位符
 */
export function hasPlaceholder(text) {
  return TODO_PLACEHOLDER_RE.test(text || "");
}

/**
 * 去除字段首尾空白以及成对或单个外层反引号
 * @param {string | null | undefined} value 原始单元格内容
 * @returns {string} 清理后的文本
 */
export function stripBackticks(value) {
  return (value || "").trim().replace(/^`+|`+$/g, "").trim();
}

/**
 * 状态机式解析单行 Markdown 表格行：
 * - 两遍反引号扫描：优先配对不跨 "|" 的同列代码片段，再配对剩余跨 "|" 的代码片段，彻底防止单个孤立反引号吞并后续列
 * - 正确识别转义序列 \\ 与 \|（奇偶反斜杠严格区分，不再吞并 \\|）
 * @param {string} line Markdown 单行文本
 * @returns {string[] | null} 若不是表格行返回 null，否则返回各单元格文本数组
 */
export function splitTableRow(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;

  // 先标记所有被反引号合法包裹的索引区间 [start, end]
  const protectedRanges = [];
  const usedTickIndices = new Set();

  // 第一步：先在未保护的同一段（不跨越未转义 "|"）内配对反引号
  const tickTokens = [];
  for (let i = 1; i < trimmed.length; i += 1) {
    if (trimmed[i] === "`") {
      let len = 1;
      while (i + len < trimmed.length && trimmed[i + len] === "`") len += 1;
      tickTokens.push({ start: i, end: i + len - 1, len });
      i += len - 1;
    }
  }

  const hasUnescapedPipeBetween = (fromIdx, toIdx) => {
    for (let k = fromIdx; k < toIdx; k += 1) {
      if (trimmed[k] === "\\") {
        k += 1;
        continue;
      }
      if (trimmed[k] === "|") return true;
    }
    return false;
  };

  // Pass 1：仅配对中间不含 "|" 的反引号对（例如 `TC-02`、`R0`）
  for (let a = 0; a < tickTokens.length; a += 1) {
    if (usedTickIndices.has(a)) continue;
    const open = tickTokens[a];
    for (let b = a + 1; b < tickTokens.length; b += 1) {
      if (usedTickIndices.has(b)) continue;
      const close = tickTokens[b];
      if (hasUnescapedPipeBetween(open.end + 1, close.start)) break;
      if (close.len === open.len) {
        usedTickIndices.add(a);
        usedTickIndices.add(b);
        protectedRanges.push([open.start, close.end]);
        break;
      }
    }
  }

  // Pass 2：剩余反引号若仍有成对相同长度，允许跨 "|" 配对（例如 `a || b`）
  for (let a = 0; a < tickTokens.length; a += 1) {
    if (usedTickIndices.has(a)) continue;
    const open = tickTokens[a];
    for (let b = a + 1; b < tickTokens.length; b += 1) {
      if (usedTickIndices.has(b)) continue;
      const close = tickTokens[b];
      if (close.len === open.len) {
        usedTickIndices.add(a);
        usedTickIndices.add(b);
        protectedRanges.push([open.start, close.end]);
        break;
      }
    }
  }

  const isInsideProtectedCode = (idx) =>
    protectedRanges.some(([s, e]) => idx >= s && idx <= e);

  const cells = [];
  let cur = "";
  let endedWithPipe = false;

  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const inCode = isInsideProtectedCode(i);

    if (!inCode && ch === "\\") {
      const next = trimmed[i + 1];
      if (next === "\\" || next === "|") {
        cur += next;
        i += 1;
        endedWithPipe = false;
        continue;
      }
    }

    if (!inCode && ch === "|") {
      cells.push(cur.trim());
      cur = "";
      endedWithPipe = true;
      continue;
    }

    cur += ch;
    endedWithPipe = false;
  }

  if (!endedWithPipe || cur.trim().length > 0) {
    cells.push(cur.trim());
  }

  return cells;
}

/**
 * 判断解析后的单元格数组是否为 GFM Markdown 表格分隔行（兼容单横杠 |-| 与对齐符 |:---|）
 * @param {string[] | null} cells 单元格数组
 * @returns {boolean} 是否为分隔行
 */
export function isSeparatorRow(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

/**
 * 从单元格或描述文本中提取仓库路径 token（兼容 Unicode 中文目录、全角标点与根目录标准文件）
 * @param {string | null | undefined} text 原始文本
 * @returns {string[]} 去重后的相对路径列表
 */
export function extractPathTokens(text) {
  if (!text) return [];
  const normalized = String(text)
    .replace(/\\/g, "/")
    .replace(/https?:\/\/[^\s`\])>]+/gi, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");

  const found = new Set();

  SUBPATH_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = SUBPATH_TOKEN_RE.exec(normalized)) !== null) {
    const token = match[1];
    if (token && !hasPlaceholder(token)) {
      found.add(token);
    }
  }

  BARE_TOKEN_RE.lastIndex = 0;
  while ((match = BARE_TOKEN_RE.exec(normalized)) !== null) {
    const raw = match[1];
    if (!raw || raw.includes("/")) continue;
    const base = raw.split("#")[0];
    if (!base || hasPlaceholder(base)) continue;
    if (ROOT_FILE_NAMES.has(base) || ROOT_CONFIG_RE.test(base) || ROOT_TEST_FILE_RE.test(base)) {
      found.add(base);
    }
  }

  return [...found];
}

/**
 * 追踪 Markdown 围栏代码块状态（``` 或 ~~~，不把行内自闭合反引号误判为多行围栏）
 * @param {string} line 当前行
 * @param {{ char: string, len: number } | null} fenceState 当前围栏状态
 * @returns {{ insideFence: boolean, nextState: { char: string, len: number } | null, isFenceLine: boolean }}
 */
export function updateFenceState(line, fenceState) {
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

/**
 * 剥除 Markdown 围栏代码块内容，保持原始行号一一对齐（围栏内外行均保留空行占位）
 * @param {string} mdText Markdown 原文
 * @returns {string[]} 与原文等长行数的文本行数组
 */
export function stripFencedCodeBlocks(mdText) {
  const lines = String(mdText || "").split(/\r?\n/);
  const kept = [];
  let fenceState = null;
  for (const line of lines) {
    const fence = updateFenceState(line, fenceState);
    fenceState = fence.nextState;
    kept.push(fence.insideFence || fence.isFenceLine ? "" : line);
  }
  return kept;
}
