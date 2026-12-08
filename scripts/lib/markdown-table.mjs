/**
 * Markdown 表格与安全占位符解析工具模块。
 * 彻底消除尖括号误杀、竖线转义错位与根目录路径漏检问题。
 */

/** 专用模板待填占位符正则，仅匹配 {{TODO}} 或 {{TODO: 说明}}，避免误伤 HTML/泛型标签 */
export const TODO_PLACEHOLDER_RE = /\{\{TODO(?::[^}\r\n]{0,80})?\}\}/;

/**
 * 常见根目录单文件配置/源码文件名正则（即使路径不含斜杠也需纳入死链校验）
 */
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
  "Dockerfile"
]);

const ROOT_CONFIG_RE =
  /^(?:playwright|vitest|jest|eslint|prettier|tailwind|vite|next|nuxt|svelte|astro)\.config\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/i;

const ROOT_TEST_FILE_RE =
  /^(?:[A-Za-z0-9_.-]+\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)|test_[A-Za-z0-9_.-]+\.py|[A-Za-z0-9_.-]+_(?:test|e2e)\.(?:py|go)|[A-Za-z0-9_.-]+_test\.dart)$/i;

const SUBPATH_TOKEN_RE =
  /(?:^|[\s`(\[,，、])([A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx|py|rs|go|java|kt|cs|swift|dart|sh|ps1|md|yml|yaml|json|toml|ini))(?:#[^\s`\])）,，、]*)?/g;

const BARE_TOKEN_RE = /(?:^|[\s`(\[,，、])([A-Za-z0-9_.-]+(?:#[^\s`\])）,，、]*)?)(?=$|[\s`)\],，、|])/g;

/**
 * 检测文本中是否包含未替换的 {{TODO:...}} 模板占位符
 * @param {string | null | undefined} text 待检测文本
 * @returns {boolean} 是否存在模板占位符
 */
export function hasPlaceholder(text) {
  return TODO_PLACEHOLDER_RE.test(text || "");
}

/**
 * 去除字段首尾成对或单个反引号及前后空白
 * @param {string | null | undefined} value 原始单元格内容
 * @returns {string} 清理后的文本
 */
export function stripBackticks(value) {
  return (value || "").trim().replace(/^`+|`+$/g, "").trim();
}

/**
 * 状态机式解析单行 Markdown 表格行：
 * 正确跳过反引号 code span 内部的 "|"（如 `a || b`）以及转义竖线 "\|"。
 * @param {string} line Markdown 单行文本
 * @returns {string[] | null} 若不是表格行返回 null，否则返回各单元格文本数组
 */
export function splitTableRow(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;

  const cells = [];
  let cur = "";
  let inCodeTickLen = 0;
  let endedWithPipe = false;

  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];

    // 统计连续反引号，用于精准闭合行内代码片段
    if (ch === "`") {
      let tickCount = 1;
      while (i + tickCount < trimmed.length && trimmed[i + tickCount] === "`") {
        tickCount += 1;
      }
      cur += "`".repeat(tickCount);
      if (inCodeTickLen === 0) {
        inCodeTickLen = tickCount;
      } else if (inCodeTickLen === tickCount) {
        inCodeTickLen = 0;
      }
      i += tickCount - 1;
      endedWithPipe = false;
      continue;
    }

    // 处理反斜杠转义竖线 \|
    if (inCodeTickLen === 0 && ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      endedWithPipe = false;
      continue;
    }

    // 在代码片段外部遇到未转义的 "|" 时切分单元格
    if (inCodeTickLen === 0 && ch === "|") {
      cells.push(cur.trim());
      cur = "";
      endedWithPipe = true;
      continue;
    }

    cur += ch;
    endedWithPipe = false;
  }

  // 若行尾不是以未转义的 "|" 收尾（或有尾部内容），保留最后一列
  if (!endedWithPipe || cur.trim().length > 0) {
    cells.push(cur.trim());
  }

  return cells;
}

/**
 * 判断解析后的单元格数组是否为 Markdown 表格分隔行（例如 |---|:---:|）
 * @param {string[] | null} cells 单元格数组
 * @returns {boolean} 是否为分隔行
 */
export function isSeparatorRow(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

/**
 * 从单元格或描述文本中提取仓库路径 token（兼容子目录路径与根目录单文件），自动排除 URL 与邮箱
 * @param {string | null | undefined} text 原始文本
 * @returns {string[]} 去重后的相对路径列表
 */
export function extractPathTokens(text) {
  if (!text) return [];
  const normalized = String(text)
    .replace(/\\/g, "/")
    // 剔除 HTTP(S) URL 与邮箱，避免把外链路径当成仓库文件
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
