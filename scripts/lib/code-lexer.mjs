/**
 * 轻量零依赖多语言词法掩码与测试块结构抽取引擎。
 * 核心特性：
 * - maskCommentsAndStrings 严格保持返回串与源码逐字符等长并保留全部换行符，确保坐标与行号零偏移
 * - 支持 JS/TS 嵌套模板与 `/="/` 正则；TSX/JSX `</Tag>` 闭合防正则误触发、英文撇号保护与 `'<div>'` 字符串完整屏蔽
 * - 支持 Python 3.12+ f-string、Black 多行签名参数与长装饰器提取
 * - 支持 Ruby 字符字面量/插值/后置 if/单行花括号，Kotlin 原始三引号与单表达式体，C# 表达式体 `=>` 与多特性 `{}`，Dart/Swift 及 Zig 等扩展块
 * - 支持 JS/TS/Playwright `describe.skip` / `xdescribe` 套件级跳过、`node:test` `{ skip: true }` / `{ todo: true }` 与回调 `t.skip()`
 */

import { detectLanguageFamily } from "./language-registry.mjs";
import { extractTestBlocksFromLex } from "./test-block-extractor.mjs";

export { detectLanguageFamily };

export const LEX_KIND = {
  CODE: 0,
  COMMENT: 1,
  STRING: 2
};

const PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "in",
  "of",
  "new",
  "export",
  "default"
]);

const PREFIX_CHARS = new Set([
  "=",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<"
]);

const CONTROL_PARENS_KEYWORDS = new Set(["if", "while", "for", "with"]);

function maskCharKeepNewline(ch) {
  return ch === "\n" || ch === "\r" ? ch : " ";
}

function canStartRegexLiteral(source, slashIndex, prevNonSpaceType, jsx = false, language = "") {
  const next = source[slashIndex + 1];
  if (!next || next === "/" || next === "*") return false;
  // TSX/JSX 中的 `</` 闭合标签绝不是正则字面量起点
  if (jsx && slashIndex > 0 && source[slashIndex - 1] === "<") return false;
  // x++ / 2 或 x-- / 2 中的递增/递减运算符之后是除法，非正则起点
  let back = slashIndex - 1;
  while (back >= 0 && /[ \t]/.test(source[back])) back -= 1;
  if (
    back >= 1 &&
    ((source[back] === "+" && source[back - 1] === "+") ||
      (source[back] === "-" && source[back - 1] === "-"))
  ) {
    return false;
  }
  // Ruby 无括号方法调用 regex，如 `match /a"b/`（前有空白且后紧跟非空白非 `=`）
  if (
    language === "ruby" &&
    slashIndex > 0 &&
    /[ \t]/.test(source[slashIndex - 1]) &&
    !/[\s=]/.test(next)
  ) {
    return true;
  }
  if (prevNonSpaceType === null || prevNonSpaceType === "prefix") {
    return true;
  }
  if (language === "ruby") return false;
  // 无分号风格换行后独立行首的 `/regex/.method`：行首前导为空白、`/` 后非空白且闭合 `/` 紧随调用或分隔符
  let ls = slashIndex - 1;
  while (ls >= 0 && (source[ls] === " " || source[ls] === "\t")) ls -= 1;
  if ((ls === -1 || source[ls] === "\n") && !/\s/.test(next)) {
    let inCls = false;
    for (let k = slashIndex + 1; k < source.length; k += 1) {
      const c = source[k];
      if (c === "\n" || c === "\r") break;
      if (c === "\\") {
        k += 1;
        continue;
      }
      if (c === "[") inCls = true;
      else if (c === "]") inCls = false;
      else if (c === "/" && !inCls) {
        let p = k + 1;
        while (p < source.length && /[a-z]/i.test(source[p])) p += 1;
        const tailChar = source[p];
        const twoChar = source.slice(p, p + 2);
        return (
          tailChar === undefined ||
          ".;,)]?:\r\n".includes(tailChar) ||
          twoChar === "//" ||
          twoChar === "||" ||
          twoChar === "&&" ||
          ((tailChar === " " || tailChar === "\t") &&
            /^[ \t]*(?:\n|\r|$|\/\/|\|\||&&|[.,;)\]:?])/.test(source.slice(p, p + 16)))
        );
      }
    }
  }
  return false;
}

function hasClosingQuoteOnSameLine(source, startIdx, quote) {
  for (let k = startIdx; k < source.length; k += 1) {
    const c = source[k];
    if (c === "\n" || c === "\r") return false;
    if (c === "\\" && k + 1 < source.length) {
      k += 1;
      continue;
    }
    if (c === quote) return true;
  }
  return false;
}

function maskHashLanguage(source, language) {
  const n = source.length;
  const out = new Array(n);
  const kinds = new Uint8Array(n);
  const stack = [{ type: "code", braceDepth: 0 }];
  let i = 0;
  let lastTokenType = null;

  const setComment = (idx, val) => {
    out[idx] = val;
    kinds[idx] = LEX_KIND.COMMENT;
  };
  const setString = (idx, val) => {
    out[idx] = val;
    kinds[idx] = LEX_KIND.STRING;
  };

  while (i < n) {
    const top = stack[stack.length - 1];

    if (top.type === "fstring") {
      const ch = source[i];
      if (top.triple) {
        if (source.startsWith(top.quote, i)) {
          setString(i, " ");
          setString(i + 1, " ");
          setString(i + 2, top.quote[0]);
          i += 3;
          stack.pop();
          lastTokenType = "expr";
          continue;
        }
      } else if (ch === top.quote) {
        setString(i, ch);
        i += 1;
        stack.pop();
        lastTokenType = "expr";
        continue;
      } else if (ch === "\n") {
        out[i] = "\n";
        i += 1;
        stack.pop();
        lastTokenType = null;
        continue;
      }

      if (ch === "\\" && i + 1 < n) {
        setString(i, " ");
        setString(i + 1, maskCharKeepNewline(source[i + 1]));
        i += 2;
        continue;
      }
      if ((ch === "{" && source[i + 1] === "{") || (ch === "}" && source[i + 1] === "}")) {
        setString(i, " ");
        setString(i + 1, " ");
        i += 2;
        continue;
      }
      if (ch === "{") {
        setString(i, "{");
        stack.push({ type: "code", braceDepth: 1 });
        lastTokenType = "prefix";
        i += 1;
        continue;
      }
      setString(i, maskCharKeepNewline(ch));
      i += 1;
      continue;
    }

    if (top.type === "rstring") {
      const ch = source[i];
      if (ch === "\\" && i + 1 < n) {
        setString(i, " ");
        setString(i + 1, maskCharKeepNewline(source[i + 1]));
        i += 2;
        continue;
      }
      if (ch === "#" && source[i + 1] === "{") {
        setString(i, "#");
        setString(i + 1, "{");
        stack.push({ type: "code", braceDepth: 1 });
        lastTokenType = "prefix";
        i += 2;
        continue;
      }
      if (ch === top.quote) {
        setString(i, ch);
        i += 1;
        stack.pop();
        lastTokenType = "expr";
        continue;
      }
      setString(i, maskCharKeepNewline(ch));
      i += 1;
      continue;
    }

    const ch = source[i];

    if (ch === "#") {
      while (i < n && source[i] !== "\n") {
        setComment(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      continue;
    }

    if (
      language === "ruby" &&
      (i === 0 || source[i - 1] === "\n") &&
      source.startsWith("=begin", i) &&
      (source[i + 6] === undefined || /[\s\r\n]/.test(source[i + 6]))
    ) {
      while (i < n) {
        if (
          (i === 0 || source[i - 1] === "\n") &&
          source.startsWith("=end", i) &&
          (source[i + 4] === undefined || /[\s\r\n]/.test(source[i + 4]))
        ) {
          for (let k = 0; k < 4 && i < n; k += 1, i += 1) {
            setComment(i, " ");
          }
          break;
        }
        setComment(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      continue;
    }

    if (
      language === "ruby" &&
      ch === "?" &&
      i + 1 < n &&
      (i === 0 || /[\s=([,;:{!+\-*/<>?]/.test(source[i - 1])) &&
      !/\s/.test(source[i + 1])
    ) {
      const litLen = source[i + 1] === "\\" && i + 2 < n ? 3 : 2;
      const afterPos = i + litLen;
      if (afterPos >= n || /[\s),;\]\}.\r\n]/.test(source[afterPos])) {
        setString(i, "?");
        if (litLen === 3) {
          setString(i + 1, " ");
          setString(i + 2, maskCharKeepNewline(source[i + 2]));
        } else {
          setString(i + 1, " ");
        }
        i = afterPos;
        lastTokenType = "expr";
        continue;
      }
    }

    if (language === "python" && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))) {
      const fMatch = /^(?:[fr]{1,2})(?="""|'''|"|')/i.exec(source.slice(i, i + 5));
      if (fMatch && /f/i.test(fMatch[0])) {
        const prefixLen = fMatch[0].length;
        for (let k = 0; k < prefixLen; k += 1) {
          setString(i, source[i]);
          i += 1;
        }
        if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
          const tripleQ = source.slice(i, i + 3);
          setString(i, tripleQ[0]);
          setString(i + 1, " ");
          setString(i + 2, " ");
          i += 3;
          stack.push({ type: "fstring", quote: tripleQ, triple: true, braceDepth: 0 });
        } else {
          const q = source[i];
          setString(i, q);
          i += 1;
          stack.push({ type: "fstring", quote: q, triple: false, braceDepth: 0 });
        }
        continue;
      }
    }

    if (language === "python" && (source.startsWith('"""', i) || source.startsWith("'''", i))) {
      const quote = source.slice(i, i + 3);
      setString(i, quote[0]);
      setString(i + 1, " ");
      setString(i + 2, " ");
      i += 3;
      while (i < n) {
        if (source.startsWith(quote, i)) {
          setString(i, " ");
          setString(i + 1, " ");
          setString(i + 2, quote[0]);
          i += 3;
          break;
        }
        if (source[i] === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
        setString(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      lastTokenType = "expr";
      continue;
    }

    if (language === "ruby" && (ch === '"' || ch === "`")) {
      setString(i, ch);
      i += 1;
      stack.push({ type: "rstring", quote: ch, braceDepth: 0 });
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      setString(i, quote);
      i += 1;
      while (i < n) {
        const cur = source[i];
        if (cur === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
        if (cur === quote) {
          setString(i, quote);
          i += 1;
          break;
        }
        if (language === "python" && cur === "\n") {
          out[i] = "\n";
          i += 1;
          // 单行 f-string 插值内部出现未闭合换行时同步回退栈，防止整文件卡死在 fstring 状态
          const badFstrIdx = stack.findLastIndex((item) => item.type === "fstring" && !item.triple);
          if (badFstrIdx >= 0) {
            stack.length = badFstrIdx;
          }
          break;
        }
        setString(i, maskCharKeepNewline(cur));
        i += 1;
      }
      lastTokenType = "expr";
      continue;
    }

    if (language === "ruby" && ch === "/" && canStartRegexLiteral(source, i, lastTokenType, false, "ruby")) {
      setString(i, "/");
      i += 1;
      let inClass = false;
      while (i < n) {
        const cur = source[i];
        if (cur === "\n") break;
        if (cur === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
        if (cur === "[") inClass = true;
        else if (cur === "]") inClass = false;
        else if (cur === "/" && !inClass) {
          setString(i, "/");
          i += 1;
          while (i < n && /[a-z]/i.test(source[i])) {
            setString(i, source[i]);
            i += 1;
          }
          break;
        }
        setString(i, maskCharKeepNewline(cur));
        i += 1;
      }
      lastTokenType = "expr";
      continue;
    }

    if (ch === "{") {
      top.braceDepth += 1;
      out[i] = ch;
      lastTokenType = "prefix";
      i += 1;
      continue;
    }
    if (ch === "}") {
      out[i] = ch;
      if (top.braceDepth > 0) {
        top.braceDepth -= 1;
        if (top.braceDepth === 0 && stack.length > 1) {
          stack.pop();
        }
      }
      lastTokenType = "expr";
      i += 1;
      continue;
    }

    out[i] = ch;
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) {
        out[j] = source[j];
        j += 1;
      }
      const word = source.slice(i, j);
      lastTokenType = PREFIX_KEYWORDS.has(word) ? "prefix" : "expr";
      i = j;
      continue;
    }
    if (/[0-9)]/.test(ch) || ch === "]") {
      lastTokenType = "expr";
    } else if (!/\s/.test(ch)) {
      lastTokenType = PREFIX_CHARS.has(ch) ? "prefix" : "expr";
    }
    i += 1;
  }

  return { masked: out.join(""), kinds };
}

function maskCLikeLanguage(source, language, jsx = false) {
  const n = source.length;
  const out = new Array(n);
  const kinds = new Uint8Array(n);
  const stack = [{ type: "code", braceDepth: 0 }];
  const parenControlStack = [];
  let i = 0;
  let lastTokenType = null;
  let lastWord = "";

  const setComment = (idx, val) => {
    out[idx] = val;
    kinds[idx] = LEX_KIND.COMMENT;
  };
  const setString = (idx, val) => {
    out[idx] = val;
    kinds[idx] = LEX_KIND.STRING;
  };

  const isJsTs = language === "js" || language === "ts" || language === "unknown";
  const isTripleDoubleLang =
    language === "kotlin" ||
    language === "java" ||
    language === "dart" ||
    language === "swift" ||
    language === "csharp";

  while (i < n) {
    const top = stack[stack.length - 1];

    if (top.type === "template") {
      const ch = source[i];
      if (ch === "\\" && i + 1 < n) {
        setString(i, " ");
        setString(i + 1, maskCharKeepNewline(source[i + 1]));
        i += 2;
        continue;
      }
      if (ch === "`") {
        setString(i, "`");
        stack.pop();
        lastTokenType = "expr";
        i += 1;
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        setString(i, "$");
        setString(i + 1, "{");
        stack.push({ type: "code", braceDepth: 1 });
        lastTokenType = "prefix";
        i += 2;
        continue;
      }
      setString(i, maskCharKeepNewline(ch));
      i += 1;
      continue;
    }

    // C-like 插值字符串内部表达式栈（支持 Kotlin/Dart `${...}`、C# `$"{...}"` / `@$"..."` 与 Swift `"\(...)"`，隔绝内嵌 `{`/`}`）
    if (top.type === "interp") {
      const ch = source[i];
      if (top.verbatim) {
        if (ch === '"' && source[i + 1] === '"') {
          setString(i, " ");
          setString(i + 1, " ");
          i += 2;
          continue;
        }
      } else {
        if (top.mode === "swift_paren" && ch === "\\" && source[i + 1] === "(") {
          setString(i, "\\");
          setString(i + 1, "(");
          stack.push({ type: "code", braceDepth: 0, parenDepth: 1, isParenInterp: true });
          lastTokenType = "prefix";
          i += 2;
          continue;
        }
        if (ch === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
      }
      if (top.mode === "dollar_brace" && ch === "$" && source[i + 1] === "{") {
        setString(i, "$");
        setString(i + 1, "{");
        stack.push({ type: "code", braceDepth: 1 });
        lastTokenType = "prefix";
        i += 2;
        continue;
      }
      if (top.mode === "csharp_brace") {
        if ((ch === "{" && source[i + 1] === "{") || (ch === "}" && source[i + 1] === "}")) {
          setString(i, " ");
          setString(i + 1, " ");
          i += 2;
          continue;
        }
        if (ch === "{") {
          setString(i, "{");
          stack.push({ type: "code", braceDepth: 1 });
          lastTokenType = "prefix";
          i += 1;
          continue;
        }
      }
      if (ch === top.quote) {
        setString(i, ch);
        stack.pop();
        lastTokenType = "expr";
        i += 1;
        continue;
      }
      if (ch === "\n") {
        if (top.multiline) {
          setString(i, "\n");
          i += 1;
          continue;
        }
        out[i] = "\n";
        stack.pop();
        lastTokenType = null;
        i += 1;
        continue;
      }
      setString(i, maskCharKeepNewline(ch));
      i += 1;
      continue;
    }

    const ch = source[i];

    // 1. // 行注释（TSX/JSX 文本节点中的 https:// 或含关闭标签同行片段不误判为行注释）
    if (ch === "/" && source[i + 1] === "/") {
      if (jsx && i >= 2 && source[i - 1] === ":") {
        const prevSlice = source.slice(Math.max(0, i - 10), i);
        const lineEnd = source.indexOf("\n", i);
        const afterOnLine = source.slice(i + 2, lineEnd === -1 ? n : lineEnd);
        if (/(?:https?|wss?|ftp|file):$/i.test(prevSlice) || /<\/[A-Za-z0-9_$.]*>/.test(afterOnLine)) {
          out[i] = "/";
          out[i + 1] = "/";
          i += 2;
          continue;
        }
      }
      while (i < n && source[i] !== "\n") {
        setComment(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      continue;
    }

    // PHP # 行注释（放行 PHP 8 属性注解 `#[Test]`）
    if (language === "php" && ch === "#" && source[i + 1] !== "[") {
      while (i < n && source[i] !== "\n") {
        setComment(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      continue;
    }

    // 2. /* ... */ 块注释
    if (ch === "/" && source[i + 1] === "*") {
      setComment(i, " ");
      setComment(i + 1, " ");
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          setComment(i, " ");
          setComment(i + 1, " ");
          i += 2;
          break;
        }
        setComment(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      continue;
    }

    // 3. Kotlin / Java / Dart / Swift / C# 原始三引号 """...""" 与 Dart '''...'''
    if (
      (isTripleDoubleLang && source.startsWith('"""', i)) ||
      (language === "dart" && source.startsWith("'''", i))
    ) {
      const tripleQ = source.slice(i, i + 3);
      const isRawDart = language === "dart" && i > 0 && source[i - 1] === "r";
      setString(i, tripleQ[0]);
      setString(i + 1, " ");
      setString(i + 2, " ");
      i += 3;
      while (i < n) {
        if (source.startsWith(tripleQ, i)) {
          setString(i, " ");
          setString(i + 1, " ");
          setString(i + 2, tripleQ[0]);
          i += 3;
          break;
        }
        if (language === "dart" && !isRawDart && source[i] === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
        setString(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      lastTokenType = "expr";
      lastWord = "";
      continue;
    }

    // 3b. C++ 原始字符串 R"delim(...)delim"
    if (
      language === "cpp" &&
      ch === "R" &&
      source[i + 1] === '"' &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      const rawMatch = /^R"([^\s\\()]{0,16})\(/.exec(source.slice(i, i + 24));
      if (rawMatch) {
        const openLen = rawMatch[0].length;
        const closeMarker = `)${rawMatch[1]}"`;
        setString(i, "R");
        setString(i + 1, '"');
        for (let k = 2; k < openLen; k += 1) setString(i + k, " ");
        i += openLen;
        while (i < n) {
          if (source.startsWith(closeMarker, i)) {
            for (let k = 0; k < closeMarker.length - 1; k += 1) setString(i + k, " ");
            setString(i + closeMarker.length - 1, '"');
            i += closeMarker.length;
            break;
          }
          setString(i, maskCharKeepNewline(source[i]));
          i += 1;
        }
        lastTokenType = "expr";
        lastWord = "";
        continue;
      }
    }

    // 3c. PHP Heredoc / Nowdoc (<<<IDENT / <<<'IDENT' / <<<"IDENT")
    if (language === "php" && ch === "<" && source.startsWith("<<<", i)) {
      const hdMatch = /^<<<[ \t]*(?:(["'])([A-Za-z_][A-Za-z0-9_]*)\1|([A-Za-z_][A-Za-z0-9_]*))[ \t]*\r?\n/.exec(
        source.slice(i, i + 128)
      );
      if (hdMatch) {
        const ident = hdMatch[2] || hdMatch[3];
        setString(i, '"');
        for (let k = 1; k < hdMatch[0].length; k += 1) {
          setString(i + k, maskCharKeepNewline(source[i + k]));
        }
        i += hdMatch[0].length;
        const endLineRe = new RegExp(`^[ \\t]*${ident}(?=\\b|;|\\r?\\n|$)`);
        while (i < n) {
          const nlIdx = source.indexOf("\n", i);
          const lineEnd = nlIdx === -1 ? n : nlIdx;
          const curLine = source.slice(i, lineEnd);
          if (endLineRe.test(curLine)) {
            for (let k = 0; k < curLine.length; k += 1) {
              setString(i + k, k === 0 ? '"' : maskCharKeepNewline(curLine[k]));
            }
            i = lineEnd;
            break;
          }
          for (let k = i; k < lineEnd; k += 1) setString(k, maskCharKeepNewline(source[k]));
          if (nlIdx !== -1) {
            setString(nlIdx, "\n");
            i = nlIdx + 1;
          } else {
            i = n;
          }
        }
        lastTokenType = "expr";
        lastWord = "";
        continue;
      }
    }

    // 4. Rust 原始字符串 r#"..."# / br#"..."#
    if (
      language === "rust" &&
      (ch === "r" || (ch === "b" && source[i + 1] === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      let j = ch === "b" ? i + 2 : i + 1;
      let hashes = 0;
      while (j < n && source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        while (i <= j) {
          setString(i, i === j ? '"' : source[i]);
          i += 1;
        }
        const closeMarker = '"' + "#".repeat(hashes);
        while (i < n) {
          if (source.startsWith(closeMarker, i)) {
            setString(i, '"');
            for (let k = 1; k < closeMarker.length; k += 1) setString(i + k, " ");
            i += closeMarker.length;
            break;
          }
          setString(i, maskCharKeepNewline(source[i]));
          i += 1;
        }
        lastTokenType = "expr";
        continue;
      }
    }

    // 5. Rust 单引号字符字面量 vs 生命周期（生命周期保持 CODE）
    if (language === "rust" && ch === "'") {
      const next = source[i + 1];
      if (next === "\\") {
        setString(i, "'");
        i += 1;
        while (i < n && source[i] !== "\n") {
          if (source[i] === "\\" && i + 1 < n) {
            setString(i, " ");
            setString(i + 1, maskCharKeepNewline(source[i + 1]));
            i += 2;
            continue;
          }
          if (source[i] === "'") {
            setString(i, "'");
            i += 1;
            break;
          }
          setString(i, maskCharKeepNewline(source[i]));
          i += 1;
        }
        lastTokenType = "expr";
        continue;
      }
      const cp = source.codePointAt(i + 1);
      const cpLen = cp !== undefined && cp > 0xffff ? 2 : 1;
      if (next !== undefined && source[i + 1 + cpLen] === "'") {
        setString(i, "'");
        for (let k = 1; k <= cpLen; k += 1) {
          setString(i + k, " ");
        }
        setString(i + 1 + cpLen, "'");
        i += cpLen + 2;
        lastTokenType = "expr";
        continue;
      }
      out[i] = ch;
      lastTokenType = "expr";
      i += 1;
      continue;
    }

    // 5.9 C# 复合逐字插值字符串 @$"..." 与 $@"..."
    if (
      language === "csharp" &&
      ((ch === "@" && source[i + 1] === "$" && source[i + 2] === '"') ||
        (ch === "$" && source[i + 1] === "@" && source[i + 2] === '"'))
    ) {
      setString(i, ch);
      setString(i + 1, source[i + 1]);
      setString(i + 2, '"');
      stack.push({ type: "interp", quote: '"', mode: "csharp_brace", verbatim: true, multiline: true });
      i += 3;
      continue;
    }

    // 6. C# 逐字字符串 @"..."
    if (language === "csharp" && ch === "@" && source[i + 1] === '"') {
      setString(i, "@");
      setString(i + 1, '"');
      i += 2;
      while (i < n) {
        if (source[i] === '"' && source[i + 1] === '"') {
          setString(i, " ");
          setString(i + 1, " ");
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          setString(i, '"');
          i += 1;
          break;
        }
        setString(i, maskCharKeepNewline(source[i]));
        i += 1;
      }
      lastTokenType = "expr";
      continue;
    }

    // 7. JS/TS 模板字符串 vs Go 原始反引号字符串 vs Kotlin 反引号转义标识符（保持 CODE 语义并保护内部撇号）
    if (ch === "`" && (isJsTs || language === "go")) {
      setString(i, "`");
      i += 1;
      if (isJsTs) {
        stack.push({ type: "template", braceDepth: 0 });
      } else {
        while (i < n) {
          const cur = source[i];
          if (cur === "`") {
            setString(i, "`");
            i += 1;
            break;
          }
          setString(i, maskCharKeepNewline(cur));
          i += 1;
        }
        lastTokenType = "expr";
      }
      continue;
    }
    if (language === "kotlin" && ch === "`") {
      out[i] = "`";
      i += 1;
      while (i < n && source[i] !== "\n") {
        const cur = source[i];
        out[i] = cur;
        i += 1;
        if (cur === "`") break;
      }
      lastTokenType = "expr";
      continue;
    }

    // 8. TSX/JSX 闭合标签 </Tag> 或 <>...</>：整体跳过为 expr，彻底杜绝 `/` 被误判成正则字面量
    if (jsx && ch === "<" && source[i + 1] === "/") {
      out[i] = "<";
      out[i + 1] = "/";
      i += 2;
      while (i < n && source[i] !== "\n") {
        const cur = source[i];
        out[i] = cur;
        i += 1;
        if (cur === ">") break;
      }
      lastTokenType = "expr";
      continue;
    }

    // 9. JS/TS 正则字面量（支持 /="/、行首独立 /re/.test，免疫 JSX </Tag> 与 x++ / 2）
    if (isJsTs && ch === "/" && canStartRegexLiteral(source, i, lastTokenType, jsx, language)) {
      setString(i, "/");
      i += 1;
      let inClass = false;
      while (i < n) {
        const cur = source[i];
        if (cur === "\n") break;
        if (cur === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
        if (cur === "[") inClass = true;
        else if (cur === "]") inClass = false;
        else if (cur === "/" && !inClass) {
          setString(i, "/");
          i += 1;
          while (i < n && /[a-z]/i.test(source[i])) {
            setString(i, source[i]);
            i += 1;
          }
          break;
        }
        setString(i, maskCharKeepNewline(cur));
        i += 1;
      }
      lastTokenType = "expr";
      continue;
    }

    // 10. TSX/JSX 英文文本撇号保护（Don't / users'，或同行无闭合 '）；而 '<div>...</div>' 同行闭合正常屏蔽
    if (jsx && ch === "'") {
      const prevAlphaNum = i > 0 && /[A-Za-z0-9]/.test(source[i - 1]);
      if (prevAlphaNum || !hasClosingQuoteOnSameLine(source, i + 1, "'")) {
        out[i] = " ";
        i += 1;
        continue;
      }
    }

    // 10.5 C++14 单引号数字分隔符保护（如 1'000 / 0xFF'FF / 0b1010'0001），避免误作字符字面量吞噬后续断言
    if (
      language === "cpp" &&
      ch === "'" &&
      i > 0 &&
      i + 1 < n &&
      /[0-9A-Fa-f]/.test(source[i - 1]) &&
      /[0-9A-Fa-f]/.test(source[i + 1])
    ) {
      let back = i - 1;
      while (back > 0 && /[0-9A-Fa-f_']/.test(source[back - 1])) back -= 1;
      const isCppNumSep =
        (/[0-9]/.test(source[back]) && (back === 0 || !/[A-Za-z_]/.test(source[back - 1]))) ||
        (back >= 2 &&
          source[back - 2] === "0" &&
          /[xXoO]/.test(source[back - 1]) &&
          (back === 2 || !/[A-Za-z0-9_]/.test(source[back - 3])));
      if (isCppNumSep) {
        out[i] = ch;
        i += 1;
        continue;
      }
    }

    // 11. 常规单/双引号字符串（含 Kotlin/Dart/Swift/C# 插值帧进入与 Dart r'...' 原始串；除 PHP/Dart 多行安全场景外遇无转义 \n 止损闭合）
    if (ch === '"' || ch === "'") {
      const isDartRaw =
        language === "dart" &&
        i > 0 &&
        source[i - 1] === "r" &&
        (i === 1 || !/[A-Za-z0-9_]/.test(source[i - 2]));
      const isKotlinInterp = language === "kotlin" && ch === '"';
      const isDartInterp = language === "dart" && (ch === '"' || ch === "'") && !isDartRaw;
      const isSwiftInterp = ch === '"' && language === "swift";
      const isCsharpInterp =
        ch === '"' && language === "csharp" && i > 0 && source[i - 1] === "$" && !(i >= 2 && source[i - 2] === "@");
      if (isKotlinInterp || isDartInterp || isSwiftInterp || isCsharpInterp) {
        setString(i, ch);
        stack.push({
          type: "interp",
          quote: ch,
          mode: isSwiftInterp ? "swift_paren" : isCsharpInterp ? "csharp_brace" : "dollar_brace"
        });
        i += 1;
        continue;
      }
      const quote = ch;
      setString(i, quote);
      i += 1;
      while (i < n) {
        const cur = source[i];
        if (!isDartRaw && cur === "\\" && i + 1 < n) {
          setString(i, " ");
          setString(i + 1, maskCharKeepNewline(source[i + 1]));
          i += 2;
          continue;
        }
        if (cur === quote) {
          setString(i, quote);
          i += 1;
          break;
        }
        if (cur === "\n" && language !== "php") {
          out[i] = "\n";
          i += 1;
          break;
        }
        setString(i, maskCharKeepNewline(cur));
        i += 1;
      }
      lastTokenType = "expr";
      continue;
    }

    // 12. 代码块花括号对
    if (ch === "{") {
      top.braceDepth += 1;
      out[i] = ch;
      lastTokenType = "prefix";
      i += 1;
      continue;
    }
    if (ch === "}") {
      out[i] = ch;
      if (top.braceDepth > 0) {
        top.braceDepth -= 1;
        if (top.braceDepth === 0 && !top.isParenInterp && stack.length > 1) {
          stack.pop();
        }
      }
      lastTokenType = "expr";
      i += 1;
      continue;
    }

    // 13. 常规标识符/标点扫描（追踪 if/while/for/with 控制流括号对以支持 `if (cond) /re/.test(s)`）
    out[i] = ch;
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) {
        out[j] = source[j];
        j += 1;
      }
      const word = source.slice(i, j);
      lastTokenType = PREFIX_KEYWORDS.has(word) ? "prefix" : "expr";
      lastWord = word;
      i = j;
      continue;
    }
    if (ch === "(") {
      if (top.isParenInterp) top.parenDepth += 1;
      parenControlStack.push(CONTROL_PARENS_KEYWORDS.has(lastWord));
      lastTokenType = "prefix";
      lastWord = "";
    } else if (ch === ")" ) {
      const closedControl = parenControlStack.length > 0 ? parenControlStack.pop() : false;
      if (top.isParenInterp) {
        top.parenDepth -= 1;
        if (top.parenDepth === 0 && stack.length > 1) {
          stack.pop();
          lastTokenType = "expr";
          lastWord = "";
          i += 1;
          continue;
        }
      }
      lastTokenType = closedControl ? "prefix" : "expr";
      lastWord = "";
    } else if (ch === "=" && source[i + 1] === ">") {
      // JS/TS 箭头函数 `=>` 后紧随 `/re/` 时必须视为前缀表达式，允许开启正则字面量
      out[i] = "=";
      out[i + 1] = ">";
      lastTokenType = "prefix";
      lastWord = "";
      i += 2;
      continue;
    } else if (/[0-9\]]/.test(ch)) {
      lastTokenType = "expr";
      lastWord = "";
    } else if (!/\s/.test(ch)) {
      if (language === "ts" && ch === "!" && source[i + 1] !== "=" && lastTokenType === "expr") {
        // TypeScript 后置非空断言（如 a! / 2）保持 expr 状态，防止后续 `/` 被误判为正则字面量
        lastTokenType = "expr";
      } else {
        lastTokenType = PREFIX_CHARS.has(ch) ? "prefix" : "expr";
      }
      lastWord = "";
    }
    i += 1;
  }

  return { masked: out.join(""), kinds };
}

/**
 * 统一词法分析器：返回与源码等长的掩码文本及每个偏移的词法类别表（CODE=0 / COMMENT=1 / STRING=2）
 * @param {string} source 源码文本
 * @param {string} language 由 detectLanguageFamily 返回的语言标识
 * @param {{ jsx?: boolean, filePath?: string }} [options] 可选词法提示
 * @returns {{ masked: string, kinds: Uint8Array }}
 */
export function analyzeSourceLexemes(source, language, options = {}) {
  const text = String(source || "");
  if (!text) return { masked: "", kinds: new Uint8Array(0) };
  if (language === "python" || language === "ruby") {
    return maskHashLanguage(text, language);
  }
  const isJsx = Boolean(options.jsx || (options.filePath && /\.[jt]sx$/i.test(options.filePath)));
  return maskCLikeLanguage(text, language, isJsx);
}

/**
 * 掩码源码中的注释与字符串主体，保留行号对齐与真实结构符号
 * @param {string} source 源码文本
 * @param {string} language 由 detectLanguageFamily 返回的语言标识
 * @param {{ jsx?: boolean, filePath?: string }} options 可选词法提示
 * @returns {string} 与 source 等长的掩码文本
 */
export function maskCommentsAndStrings(source, language, options = {}) {
  return analyzeSourceLexemes(source, language, options).masked;
}

/**
 * 基于掩码源码匹配成对分隔符位置（() / {} / []），支持导出复用
 * @param {string} masked 已掩码源码
 * @param {number} openIdx 起始分隔符偏移
 * @param {string} openChar 左符号
 * @param {string} closeChar 右符号
 * @returns {number} 匹配闭符号偏移，未找到返回末尾或 -1
 */
export function findMatchingDelimiter(masked, openIdx, openChar, closeChar) {
  if (openIdx < 0 || masked[openIdx] !== openChar) return -1;
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    if (masked[i] === openChar) depth += 1;
    else if (masked[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 按顶层括号/花括号平衡拆分函数调用参数区间列表（用于准确拆分 test(name, opts, fn) 或 expect(fn(1,2))）
 * @param {string} masked 已掩码文本
 * @param {number} openParen 外层左括号偏移
 * @param {number} closeParen 外层右括号偏移
 * @returns {Array<{ start: number, end: number }>} 各顶层参数的偏移起止区间
 */
export function splitTopLevelArgs(masked, openParen, closeParen) {
  const args = [];
  if (openParen < 0 || closeParen <= openParen + 1) return args;
  let argStart = openParen + 1;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = openParen + 1; i < closeParen; i += 1) {
    const ch = masked[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      args.push({ start: argStart, end: i });
      argStart = i + 1;
    }
  }
  args.push({ start: argStart, end: closeParen });
  return args;
}

/**
 * 基于真实语法与掩码抽取单份测试文件内的所有叶子测试用例块
 * @param {string} source 测试文件原始文本
 * @param {string} maskedSource maskCommentsAndStrings 输出的掩码文本
 * @param {string} language 语言标识
 */
export function extractTestBlocks(source, maskedSource, language, options = {}) {
  return extractTestBlocksFromLex(source, maskedSource, language, {
    ...options,
    analyze: analyzeSourceLexemes
  });
}
