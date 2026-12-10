/**
 * 多语言反假绿静态测试审计引擎（FG01–FG07）。
 * 分级支持策略：
 * - Tier 1 深度支持（JS/TS、Python、Go、Rust）：全量 FG01–FG07 确定性扫描与严格阻断（error）
 * - Tier 2 轻量启发式支持（Java/Kotlin、C#、PHP、Ruby、Dart、Swift、C++ 与自定义扩展）：默认以 warn 提示不误杀 CI，支持按需 --tier2-strict 升阻断
 * - 基于 code-lexer.mjs 精确词法掩码与括号配对解析，彻底防止嵌套调用与字符串夹具伪造豁免
 */

import fs from "node:fs";
import path from "node:path";
import {
  analyzeSourceLexemes,
  extractTestBlocks,
  findMatchingDelimiter,
  LEX_KIND,
  maskCommentsAndStrings,
  splitTopLevelArgs
} from "./code-lexer.mjs";
import {
  detectLanguageFamily,
  getLanguageSupportTier,
  TIER1_AUDIT_LANGUAGES
} from "./language-registry.mjs";
import { buildLineStarts, offsetToLine } from "./text-lines.mjs";

export { getLanguageSupportTier, TIER1_AUDIT_LANGUAGES };

const WEAK_EXPECT_MATCHER_RE =
  /^(?:\.(?:toBeDefined|toBeTruthy|toBeFalsy|not\.toBeNull|not\.toBeUndefined|to\.exist|to\.be\.ok|to\.not\.be\.null|to\.not\.be\.undefined)|->(?:toBeDefined|toBeTruthy|toBeFalsy|not->toBeNull|not->toBeUndefined))(?:\s*\(\s*\))?/;

const WEAK_OTHER_ASSERT_CALL_RE =
  /\b(?:assert\.ok|t\.(?:truthy|falsy)|(?:self\.|unittest\.)?(?:assertIsNotNone|assertNotNull)|Assertions?\.assertNotNull|Assert\.(?:IsNotNull|NotNull))\s*\(/g;

// 非 expect 类的强/普通断言原语（涵盖 JS 裸 assert()、AVA t.*、Rust assert!/debug_assert*!/matches!、Kotlin 泛型 assertFailsWith<E>、Python unittest、Ruby Minitest、Swift #expect/#require、C# 泛型 Assert、Go tb.*/suite 与 PHPUnit）
const NON_EXPECT_ASSERT_RE =
  /(?!\bconsole\.assert\b)(?:\b(?:(?:debug_)?assert(?:_[A-Za-z0-9_]+)?!|matches!|assertThat|pytest\.raises|XCTAssert[A-Za-z0-9_]*|Mockito\.verify)\s*\(|\bassert(?:FailsWith|Throws)\s*<[^>]+>\s*(?:\(|\{)|(?<![.$])\bassert\s*\(|\b(?:assert|refute|must|wont)(?:_[A-Za-z0-9_]+)+(?:\s*\(|\s+(?![ \t]*(?:\r?\n|$)))|\brefute(?:\s*\(|\s+(?![ \t]*(?:\r?\n|$)))|\bassert\.[A-Za-z0-9_]+\s*\(|\.\s*Should\s*\(\s*\)\s*\.|(?:\.|->)\s*should(?:\s*\(|\.(?:equal|eql|be|have|include|contain|match|throw|exist|not)\b)|(?:^|[;:\n])[ \t]*assert\s+(?![ \t]*(?:\r?\n|$))|\b(?:self\.|unittest\.)?assert[A-Z][A-Za-z0-9_]*\s*\(|\b(?:t|tb)\.(?:is|not|deepEqual|notDeepEqual|like|true|false|throws|throwsAsync|notThrows|notThrowsAsync|regex|notRegex|assert|pass|fail|snapshot|Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\bs\.(?:Equal|NotEqual|True|False|NoError|Error|Nil|NotNil)\s*\(|\bs\.Require\s*\(\s*\)|\brequire\.[A-Za-z0-9_]+\s*\(|\b(?:Assert|Assertions?)\.[A-Za-z0-9_]+(?:\s*<[^>]+>)?\s*\(|\$this->(?:assert|expect)[A-Za-z0-9_]*\s*\(|\b(?:EXPECT|ASSERT)_[A-Z0-9_]+\s*\(|(?<![A-Za-z0-9_])#(?:expect|require)\s*\(|\b(?:assert[A-Z][A-Za-z0-9_]*|expect[A-Z][A-Za-z0-9_]*|auditPageUI|std\.testing\.expect[A-Za-z0-9_]*)\s*\()/gm;

const STANDALONE_MOCK_RE =
  /\b(?:t\.)?mock\.(?:method|fn|module|getter)\s*\(|\b(?:page|context)\.route\s*\(|\bunittest\.mock\b|\bMagicMock\b|\bmocker\.patch\b|\bgomock\.NewController\b|\bmockall::|\bMockito\.mock\s*\(|@Mock\b|\bnew\s+Mock\s*<|\.(?:mockImplementation|mockReturnValue|mockResolvedValue|mockRejectedValue)(?:Once)?\s*\(/gm;
const PYTHON_PATCH_RE = /(?:^|[\s\n])@(?:unittest\.mock\.)?patch\b|(?<![.\w$])patch\s*\(/gm;

/**
 * 精准统计活跃代码中的 Mock 次数（将跨行链式 vi.spyOn(...).mockReturnValue(...) 合并记为 1 次）
 */
function countMockOccurrences(maskedText, language = "") {
  const buf = maskedText.split("");
  let count = 0;
  const chainStarterRe = /\b(?:vi|jest|sinon)\.(?:mock|spyOn|stub|fn)\s*\(/g;

  for (const m of maskedText.matchAll(chainStarterRe)) {
    if (buf[m.index] === " ") continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingDelimiter(maskedText, openParen, "(", ")");
    if (closeParen < openParen) continue;
    count += 1;

    let chainEnd = closeParen;
    // 沿 `.mockXxx(...)` 跨行链式调用继续消费并合并计数
    while (chainEnd + 1 < maskedText.length) {
      let pos = chainEnd + 1;
      while (pos < maskedText.length && /\s/.test(maskedText[pos])) pos += 1;
      if (maskedText[pos] !== ".") break;
      const tailSlice = maskedText.slice(pos);
      const chainMethod =
        /^\.\s*(?:mockImplementation|mockReturnValue|mockResolvedValue|mockRejectedValue|mockName)(?:Once)?\s*\(/.exec(
          tailSlice
        );
      if (!chainMethod) break;
      const mOpen = pos + chainMethod[0].length - 1;
      const mClose = findMatchingDelimiter(maskedText, mOpen, "(", ")");
      if (mClose < mOpen) break;
      chainEnd = mClose;
    }

    for (let k = m.index; k <= chainEnd && k < buf.length; k += 1) {
      if (buf[k] !== "\n") buf[k] = " ";
    }
  }

  const remaining = buf.join("");
  const extraMatches = remaining.match(STANDALONE_MOCK_RE) || [];
  const pythonMatches = language === "python" ? remaining.match(PYTHON_PATCH_RE) || [] : [];
  return count + extraMatches.length + pythonMatches.length;
}

/** 擦除嵌套子 test() 块区间（保持字符索引与换行完全对齐），避免外层块重复计数 */
function eraseSpansPreservingLines(text, spans) {
  if (!spans || spans.length === 0) return text;
  const buf = text.split("");
  for (const sp of spans) {
    const start = Math.max(0, sp.start);
    const end = Math.min(buf.length - 1, sp.end);
    for (let k = start; k <= end; k += 1) {
      if (buf[k] !== "\n") buf[k] = " ";
    }
  }
  return buf.join("");
}

/**
 * 统一路径通配匹配（兼容顶层目录通配，如 `prefix/fixtures/**` 与递归目录前缀匹配 `fixtures/a.ts`）
 */
export function globMatch(relPath, pattern) {
  const cleanPat = String(pattern || "").replace(/\\/g, "/").trim();
  if (!cleanPat) return false;
  if (!cleanPat.includes("*")) {
    return relPath === cleanPat || relPath.startsWith(`${cleanPat.replace(/\/+$/, "")}/`);
  }
  const regexBody = cleanPat
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__GLOBDIR__")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__GLOBDIR__/g, "(?:.*/)?")
    .replace(/__GLOBSTAR__/g, ".*");
  return new RegExp(`^${regexBody}$`).test(relPath);
}

/**
 * 仅从 LEX_KIND.COMMENT 真实注释偏移解析 test-catalog-ignore 指令，彻底免疫单/多行三引号与模板字符串绕过
 */
function parseIgnoreDirectives(rawLines, lineStarts, kinds) {
  const fileIgnored = new Set();
  const lineIgnored = new Map();

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const rawLine = rawLines[idx];
    const m = /test-catalog-ignore(-file)?\s+([A-Z0-9_,\s]+)/i.exec(rawLine);
    if (!m) continue;

    const absStart = (lineStarts[idx] ?? 0) + m.index;
    const absEnd = absStart + m[0].length - 1;
    if (kinds[absStart] !== LEX_KIND.COMMENT || kinds[absEnd] !== LEX_KIND.COMMENT) {
      continue;
    }

    const rules = m[2]
      .split(/[\s,]+/)
      .map((r) => r.toUpperCase())
      .filter((r) => /^FG0[1-7]$/.test(r));
    if (rules.length === 0) continue;

    if (m[1]) {
      if (idx < 12) {
        for (const r of rules) fileIgnored.add(r);
      }
    } else {
      lineIgnored.set(idx + 1, new Set(rules));
    }
  }

  return { fileIgnored, lineIgnored };
}

function isRuleIgnoredForBlock(rule, startLine, endLine, rawLines, directives) {
  if (directives.fileIgnored.has(rule)) return true;
  // 检查块内行
  for (let ln = startLine; ln <= endLine; ln += 1) {
    if (directives.lineIgnored.get(ln)?.has(rule)) return true;
  }
  // 向上回扫紧邻声明的连续注释、装饰器/特性及多行装饰器参数括号体，遇到普通代码行即止
  let parenSkipBalance = 0;
  for (let ln = startLine - 1; ln >= 1; ln -= 1) {
    const raw = (rawLines[ln - 1] || "").trim();
    if (!raw) continue;
    if (directives.lineIgnored.get(ln)?.has(rule)) return true;
    if (/^(?:def|async\s+def|class|func|fn|test|it|describe)\b/.test(raw)) break;
    const closes = (raw.match(/[)\]]/g) || []).length;
    const opens = (raw.match(/[(\[]/g) || []).length;
    if (/^(?:\/\/|#|\/\*|\*|@|\[|#\[)/.test(raw)) {
      if (/^(?:@|\[|#\[)/.test(raw)) {
        parenSkipBalance = Math.max(0, parenSkipBalance + closes - opens);
      }
      continue;
    }
    if (
      parenSkipBalance > 0 ||
      (closes > opens && !/^[A-Za-z0-9_.]+\s*\(/.test(raw) && !raw.endsWith(";") && !raw.endsWith("}"))
    ) {
      parenSkipBalance = Math.max(0, parenSkipBalance + closes - opens);
      continue;
    }
    break;
  }
  return false;
}

function isSimpleSelfIdentity(rawLeft, rawRight) {
  const left = rawLeft.trim();
  const right = rawRight.trim();
  if (!left || !right || left !== right) return false;
  if (left.includes("(") || left.includes("[")) return false;
  return (
    /^(?:true|false|null|undefined|None|True|False|-?\d+(?:\.\d+)?)$/.test(left) ||
    /^["'`].*["'`]$/.test(left) ||
    /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(left)
  );
}

/**
 * 基于已掩码文本收紧首尾空白区间后再从源码切片，自动剥除前后注释空格并保留字符串引号
 */
function sliceRawByMaskedTrim(raw, masked, start, end) {
  let s = Math.max(0, start);
  let e = Math.min(raw.length, end);
  while (s < e && /\s/.test(masked[s])) s += 1;
  while (e > s && /\s/.test(masked[e - 1])) e -= 1;
  return raw.slice(s, e);
}

/**
 * 剥离 Python `assert (lhs == rhs)` 场景下包裹整组等式的外层配对括号
 */
function stripOuterEqualityParens(left, right) {
  let l = left.trim();
  let r = right.trim();
  const countChar = (str, ch) => {
    let c = 0;
    for (let i = 0; i < str.length; i += 1) {
      if (str[i] === ch) c += 1;
    }
    return c;
  };
  while (
    l.startsWith("(") &&
    r.endsWith(")") &&
    countChar(l, "(") > countChar(l, ")") &&
    countChar(r, ")") > countChar(r, "(")
  ) {
    l = l.slice(1).trim();
    r = r.slice(0, -1).trim();
  }
  return [l, r];
}

/**
 * 基于真实括号平衡精准解析测试块内的 expect(...)、弱断言与永真自嗨断言
 */
function analyzeBlockAssertions(block, language) {
  const masked = block.maskedBody;
  const raw = block.rawBody;

  let strongExpects = 0;
  let weakExpects = 0;
  const expectSpans = [];
  const tautologies = [];

  // 1. 先识别 expect.assertions(n) / expect.hasAssertions() 显式异步断言数契约
  const expectCountRe = /\bexpect\.(?:assertions|hasAssertions)\s*\(/g;
  for (const cm of masked.matchAll(expectCountRe)) {
    const openParen = cm.index + cm[0].length - 1;
    const closeParen = findMatchingDelimiter(masked, openParen, "(", ")");
    if (closeParen < openParen) continue;
    strongExpects += 1;
    expectSpans.push({ start: cm.index, end: closeParen + 1 });
  }

  // 2. 匹配所有 expect(...) / Expect(...) / expect.poll(...) / expect.soft(...) 调用并消费完整参数括号与链式方法
  const expectCallRe = /\b(?:expect|Expect)(?:\.(?:poll|soft))?\s*\(/g;
  for (const m of masked.matchAll(expectCallRe)) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingDelimiter(masked, openParen, "(", ")");
    if (closeParen < openParen) continue;

    // 向下检查链式调用 `.matcher(...)` 或 Pest `->matcher(...)`
    let after = closeParen + 1;
    while (after < masked.length && /\s/.test(masked[after])) after += 1;

    const restMasked = masked.slice(after);
    const chainMatch =
      /^(?:(?:\.|->)\s*[A-Za-z0-9_]+)(?:\s*(?:\.|->)\s*[A-Za-z0-9_]+)*(?:\s+(?:eq|eql|be|equal|be_truthy|be_falsy|be_nil|match|include|raise_error)\b)?/.exec(
        restMasked
      );

    if (chainMatch) {
      let spanEnd = after + chainMatch[0].length - 1;
      let tailPos = after + chainMatch[0].length;
      while (tailPos < masked.length && /[ \t]/.test(masked[tailPos])) tailPos += 1;

      let matcherArgOpen = -1;
      let matcherArgClose = -1;
      if (masked[tailPos] === "(") {
        matcherArgOpen = tailPos;
        matcherArgClose = findMatchingDelimiter(masked, matcherArgOpen, "(", ")");
        if (matcherArgClose >= matcherArgOpen) {
          spanEnd = matcherArgClose;
        }
      }

      const fullChain = chainMatch[0].trim().replace(/\s+/g, ".");
      // 提取最终方法名与完整链段（兼容 .not.toBe / ->toBe / .to eq / .to.exist，防止 "noticeable" 误命中 "not"）
      const segments = fullChain.split(/\.|->/).filter(Boolean);
      const lastSegment = segments[segments.length - 1] || "";
      const hasNegation = segments.some((s) => s === "not" || s === "to_not" || s === "not_to");

      const isWeakMatcher =
        WEAK_EXPECT_MATCHER_RE.test(fullChain) ||
        ["toBeDefined", "toBeTruthy", "toBeFalsy", "be_truthy", "be_falsy"].includes(lastSegment) ||
        (lastSegment === "exist" && segments.includes("to") && !hasNegation) ||
        (lastSegment === "ok" && segments.includes("be") && segments.includes("to") && !hasNegation) ||
        ((lastSegment === "toBeNull" ||
          lastSegment === "toBeUndefined" ||
          lastSegment === "null" ||
          lastSegment === "undefined") &&
          hasNegation);

      if (isWeakMatcher) {
        weakExpects += 1;
      } else {
        strongExpects += 1;
      }

      // FG02 恒等/永真检查（括号配对取完整左/右表达式并剥除行内注释空格）
      const rawLeft = sliceRawByMaskedTrim(raw, masked, openParen + 1, closeParen).trim();
      const innerEqMatch = /^\(?\s*([^=!<>()]+?)\s*(?:===|==)\s*([^=!<>()]+?)\s*\)?$/.exec(rawLeft);
      const isBooleanTrueExpr =
        rawLeft === "true" ||
        (innerEqMatch !== null && isSimpleSelfIdentity(innerEqMatch[1], innerEqMatch[2]));

      if (
        (["toBeTruthy", "be_truthy"].includes(lastSegment) && !hasNegation && (isBooleanTrueExpr || rawLeft === "1")) ||
        (["toBeFalsy", "be_falsy"].includes(lastSegment) &&
          !hasNegation &&
          (rawLeft === "false" || rawLeft === "0" || rawLeft === "null" || rawLeft === "undefined")) ||
        (lastSegment === "toBeTrue" && !hasNegation && isBooleanTrueExpr) ||
        (lastSegment === "toBeFalse" && !hasNegation && rawLeft === "false") ||
        (lastSegment === "true" && segments.includes("to") && !hasNegation && isBooleanTrueExpr)
      ) {
        tautologies.push(`expect(${rawLeft}).${lastSegment}()`);
      } else if (
        matcherArgOpen >= 0 &&
        matcherArgClose > matcherArgOpen &&
        ["toBe", "toEqual", "toStrictEqual", "equal", "eql", "eq", "be"].includes(lastSegment)
      ) {
        const rawRight = sliceRawByMaskedTrim(raw, masked, matcherArgOpen + 1, matcherArgClose).trim();
        if (!hasNegation) {
          if (
            isSimpleSelfIdentity(rawLeft, rawRight) ||
            (["true", "True"].includes(rawRight) &&
              innerEqMatch !== null &&
              isSimpleSelfIdentity(innerEqMatch[1], innerEqMatch[2]))
          ) {
            tautologies.push(`${rawLeft} === ${rawRight}`);
          }
        } else if (
          (rawLeft === "true" && rawRight === "false") ||
          (rawLeft === "false" && rawRight === "true")
        ) {
          tautologies.push(`expect(${rawLeft}).not.${lastSegment}(${rawRight})`);
        }
      }

      expectSpans.push({ start: m.index, end: spanEnd + 1 });
      continue;
    }

    // Ruby RSpec `expect(x).to eq(1)` 以外：若无链式调用且属 Dart 双参数 `expect(a, b)`
    if (language === "dart") {
      const topArgs = splitTopLevelArgs(masked, openParen, closeParen);
      if (topArgs.length >= 2) {
        strongExpects += 1;
        const arg0 = sliceRawByMaskedTrim(raw, masked, topArgs[0].start, topArgs[0].end).trim();
        const arg1 = sliceRawByMaskedTrim(raw, masked, topArgs[1].start, topArgs[1].end).trim();
        if (
          isSimpleSelfIdentity(arg0, arg1) ||
          (arg0 === "true" && arg1 === "isTrue") ||
          (arg0 === "false" && arg1 === "isFalse")
        ) {
          tautologies.push(`expect(${arg0}, ${arg1})`);
        }
        expectSpans.push({ start: m.index, end: closeParen + 1 });
        continue;
      }
    }
    // 否则为孤立无 matcher 的 `expect(add(1, 2));` —— 故意不计入，交由 FG01 检出！
  }

  // Ruby RSpec 块形式：`expect { fn }.to raise_error`
  const rspecBlockRe = /\bexpect\s*\{/g;
  for (const m of masked.matchAll(rspecBlockRe)) {
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = findMatchingDelimiter(masked, openBrace, "{", "}");
    if (closeBrace < openBrace) continue;
    const tail = masked.slice(closeBrace + 1);
    if (/^\s*\.\s*(?:to|not_to|to_not)\b/.test(tail)) {
      strongExpects += 1;
    }
  }

  // 2. 从块中剔除已处理完毕的 expect(...) 跨度后再扫描非 expect 断言
  const maskedBuf = masked.split("");
  for (const span of expectSpans) {
    for (let k = span.start; k < span.end && k < maskedBuf.length; k += 1) {
      if (maskedBuf[k] !== "\n") maskedBuf[k] = " ";
    }
  }
  const restMasked = maskedBuf.join("");

  // 提取其它弱存在性断言（assert.ok / assertIsNotNone / assertNotNull / is not None）
  let weakOtherCount = 0;
  const restCleanBuf = restMasked.split("");
  for (const m of restMasked.matchAll(WEAK_OTHER_ASSERT_CALL_RE)) {
    const openP = m.index + m[0].length - 1;
    const closeP = findMatchingDelimiter(restMasked, openP, "(", ")");
    if (closeP < openP) continue;
    weakOtherCount += 1;
    const innerRaw = sliceRawByMaskedTrim(raw, restMasked, openP + 1, closeP).trim();
    if (/^(?:assert\.ok|t\.truthy)\b/.test(m[0]) && (innerRaw === "true" || innerRaw === "1")) {
      tautologies.push(`${m[0].replace(/\($/, "")}(${innerRaw})`);
    } else if (/^t\.falsy\b/.test(m[0]) && (innerRaw === "false" || innerRaw === "0" || innerRaw === "null" || innerRaw === "undefined")) {
      tautologies.push(`t.falsy(${innerRaw})`);
    }
    for (let k = m.index; k <= closeP && k < restCleanBuf.length; k += 1) {
      if (restCleanBuf[k] !== "\n") restCleanBuf[k] = " ";
    }
  }

  const pyWeakNoneRe =
    /(?:^|[;:\n])[ \t]*assert\s+(?![^\r\n;]*\b(?:and|or)\b)[^\r\n;]+?\s+is\s+not\s+None(?:\s*,[^\r\n;]*)?(?=[ \t]*(?:\r?\n|;|$))/gm;
  let restAfterPyWeak = restCleanBuf.join("");
  for (const m of restAfterPyWeak.matchAll(pyWeakNoneRe)) {
    weakOtherCount += 1;
  }
  restAfterPyWeak = restAfterPyWeak.replace(pyWeakNoneRe, " ");

  const nonExpectStrongMatches = restAfterPyWeak.match(NON_EXPECT_ASSERT_RE) || [];
  let annotationAssertCount = 0;
  const metaText = block.attrMetaRaw || (block.maskedBody || "").slice(0, 200);
  if (language === "rust" && /#\[\s*should_panic\b/.test(metaText)) {
    annotationAssertCount += 1;
  }
  if ((language === "java" || language === "kotlin") && /@Test\s*\([^)]*\bexpected\s*=/.test(metaText)) {
    annotationAssertCount += 1;
  }
  const strongNonExpectCount = nonExpectStrongMatches.length + annotationAssertCount;

  // 非 expect 类永真自嗨检测（覆盖 Node assert / AVA t.is / Rust assert_eq! / xUnit / Java / PHP / Python unittest）
  const pairAssertRe =
    /(?:\b(?:assert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)|t\.(?:is|deepEqual)|assert_eq!|Assert\.(?:AreEqual|Equal|StrictEqual|Same)|assertEquals|(?:self\.|unittest\.)?assertEqual)\s*\(|\$this->assert(?:Same|Equals)\s*\()/g;
  for (const m of restMasked.matchAll(pairAssertRe)) {
    const openP = m.index + m[0].length - 1;
    const closeP = findMatchingDelimiter(restMasked, openP, "(", ")");
    if (closeP < openP) continue;
    const args = splitTopLevelArgs(restMasked, openP, closeP);
    if (args.length >= 2) {
      const rLeft = sliceRawByMaskedTrim(raw, restMasked, args[0].start, args[0].end);
      const rRight = sliceRawByMaskedTrim(raw, restMasked, args[1].start, args[1].end);
      if (isSimpleSelfIdentity(rLeft, rRight)) {
        tautologies.push(`pair(${rLeft.trim()}, ${rRight.trim()})`);
      }
    }
  }

  if (/(?:\bassert!?|\bAssert\.True|\bassertTrue|\$this->assertTrue|\bself\.assertTrue|\bt\.true)\s*\(\s*(?:true|True|1)\s*\)/.test(restMasked)) {
    tautologies.push("assert(true)");
  }
  if (/(?:\bAssert\.False|\bassertFalse|\$this->assertFalse|\bself\.assertFalse|\bt\.false)\s*\(\s*(?:false|False|0)\s*\)/.test(restMasked)) {
    tautologies.push("assertFalse(false)");
  }
  if (/(?:^|[;:\n])[ \t]*assert\s+(?:True|1)\s*(?:,[^;\r\n]*)?(?=[ \t]*(?:;|\r?\n|$))/m.test(restMasked)) {
    tautologies.push("assert True");
  }
  if (/(?:^|[;:\n])[ \t]*assert\s+not\s+(?:False|0)\s*(?:,[^;\r\n]*)?(?=[ \t]*(?:;|\r?\n|$))/m.test(restMasked)) {
    tautologies.push("assert not False");
  }
  if (/(?:^|[;:\n])[ \t]*assert\s+(?:True\s+is\s+True|False\s+is\s+False)\s*(?:,[^;\r\n]*)?(?=[ \t]*(?:;|\r?\n|$))/m.test(restMasked)) {
    tautologies.push("assert True is True");
  }
  const pyEqRe = /(?:^|[;:\n])[ \t]*assert\s+([^=;\r\n]+?)\s*==\s*([^,;\r\n]+?)(?:\s*,[^;\r\n]*)?(?=[ \t]*(?:;|\r?\n|$))/gm;
  for (const m of restMasked.matchAll(pyEqRe)) {
    const leftOffset = m[0].indexOf(m[1]);
    const eqPos = m[0].indexOf("==", leftOffset + m[1].length);
    if (leftOffset < 0 || eqPos < 0) continue;
    const rightOffset = m[0].indexOf(m[2], eqPos + 2);
    if (rightOffset < 0) continue;
    const idx1 = m.index + leftOffset;
    const idx2 = m.index + rightOffset;
    const rawLeft = sliceRawByMaskedTrim(raw, restMasked, idx1, idx1 + m[1].length);
    const rawRight = sliceRawByMaskedTrim(raw, restMasked, idx2, idx2 + m[2].length);
    const [rLeft, rRight] = stripOuterEqualityParens(rawLeft, rawRight);
    if (isSimpleSelfIdentity(rLeft, rRight)) {
      tautologies.push(`assert ${rLeft.trim()} == ${rRight.trim()}`);
    }
  }

  const weakTotal = weakExpects + weakOtherCount;
  const strongTotal = strongExpects + strongNonExpectCount;
  return {
    totalAsserts: strongTotal + weakTotal,
    strongTotal,
    weakTotal,
    tautologies
  };
}

/**
 * 审计单份测试文件并返回全部违规与豁免明细
 */
export function auditSingleTestFile(repoDir, relFile, options = {}) {
  const absPath = path.join(repoDir, relFile);
  if (!fs.existsSync(absPath)) {
    return {
      file: relFile,
      language: "unknown",
      supportTier: "tier2",
      testCount: 0,
      findings: [],
      ignoredFindings: []
    };
  }

  const source = fs.readFileSync(absPath, "utf8");
  const { language } = detectLanguageFamily(relFile);
  const supportTier = getLanguageSupportTier(language);
  const tier2Mode = options.tier2Mode === "strict" ? "strict" : "warn";
  const { masked, kinds } = analyzeSourceLexemes(source, language, { filePath: relFile });
  const rawLines = source.split(/\r?\n/);
  const lineStarts = buildLineStarts(source);
  const directives = parseIgnoreDirectives(rawLines, lineStarts, kinds);
  const globalIgnores = new Set((options.ignoreRules || []).map((r) => String(r).toUpperCase()));
  const strict = Boolean(options.strict);
  const minAsserts = options.minAssertsPerTest ?? 1;
  const maxMockRatio = options.maxMockToAssertRatio ?? 1.5;

  const blocks = extractTestBlocks(source, masked, language, { kinds });

  // 计算按文件顶层 + 各 describe / test.describe 区间精确作用域化的 FakeTimers，绝不跨兄弟套件污染
  const offsetToLineNo = (off) => offsetToLine(lineStarts, off);
  const eraseRange = (buf, sOff, eOff) => {
    for (let k = sOff; k <= eOff && k < buf.length; k += 1) {
      if (buf[k] !== "\n") buf[k] = " ";
    }
  };
  const blockSpanOffsets = blocks.map((b) => ({
    block: b,
    startOff: lineStarts[b.startLine - 1] ?? 0,
    endOff: (lineStarts[b.endLine] ?? masked.length) - 1
  }));

  const describeRanges = [];
  const descHeadRe =
    /(?:^|[^\w$])(?:(?:test|it)\.)?(?:describe|context|suite)(?:\.(?:skip|only|parallel|serial|fixme))*\s*\(/g;
  for (const dm of masked.matchAll(descHeadRe)) {
    const openParen = dm.index + dm[0].length - 1;
    const closeParen = findMatchingDelimiter(masked, openParen, "(", ")");
    if (closeParen < openParen) continue;
    describeRanges.push({
      startOffset: openParen,
      endOffset: closeParen,
      startLine: offsetToLineNo(openParen),
      endLine: offsetToLineNo(closeParen),
      hasFakeTimersHook: false
    });
  }

  const fakeHookRe =
    /\b(?:(?:test|it)\.)?(?:beforeEach|beforeAll|setUp)\b[\s\S]{0,400}?\b(?:useFakeTimers|mock\.timers|freezegun|lolex)\b/i;

  const globalTopBuf = masked.split("");
  for (const d of describeRanges) eraseRange(globalTopBuf, d.startOffset, d.endOffset);
  for (const bs of blockSpanOffsets) eraseRange(globalTopBuf, bs.startOff, bs.endOff);
  const globalHooksFakeTimers = fakeHookRe.test(globalTopBuf.join(""));

  for (const d of describeRanges) {
    const dBuf = masked.slice(d.startOffset, d.endOffset + 1).split("");
    for (const other of describeRanges) {
      if (other.startOffset > d.startOffset && other.endOffset <= d.endOffset) {
        eraseRange(dBuf, other.startOffset - d.startOffset, other.endOffset - d.startOffset);
      }
    }
    for (const bs of blockSpanOffsets) {
      if (bs.startOff >= d.startOffset && bs.endOff <= d.endOffset) {
        eraseRange(dBuf, bs.startOff - d.startOffset, bs.endOff - d.startOffset);
      }
    }
    d.hasFakeTimersHook = fakeHookRe.test(dBuf.join(""));
  }

  const findings = [];
  const ignoredFindings = [];

  const resolveSeverity = (rule, baseSeverity) => {
    const rawSev = rule === "FG04" && strict ? "error" : baseSeverity;
    return supportTier === "tier2" && tier2Mode !== "strict" ? "warn" : rawSev;
  };

  const emitFileLevel = (rule, baseSeverity, line, testName, message) => {
    const severity = resolveSeverity(rule, baseSeverity);
    const item = { rule, severity, supportTier, file: relFile, line, testName, message };
    if (globalIgnores.has(rule) || isRuleIgnoredForBlock(rule, line, line, rawLines, directives)) {
      ignoredFindings.push(item);
      return;
    }
    findings.push(item);
  };

  let fileAssertTotal = 0;

  for (const block of blocks) {
    const checkIgnore = (rule) =>
      globalIgnores.has(rule) ||
      isRuleIgnoredForBlock(rule, block.startLine, block.endLine, rawLines, directives);

    const record = (rule, baseSeverity, message) => {
      const severity = resolveSeverity(rule, baseSeverity);
      const item = {
        rule,
        severity,
        supportTier,
        file: relFile,
        line: block.startLine,
        testName: block.name,
        message
      };
      if (checkIgnore(rule)) {
        ignoredFindings.push(item);
      } else {
        findings.push(item);
      }
    };

    if (block.skipped) {
      record("FG04", "warn", `测试 "${block.name}" 被显式跳过或禁用`);
      continue;
    }

    const effMaskedBody = eraseSpansPreservingLines(block.maskedBody, block.childRelativeSpans);
    const effRawBody = eraseSpansPreservingLines(block.rawBody, block.childRelativeSpans);
    const analysis = analyzeBlockAssertions(
      { ...block, rawBody: effRawBody, maskedBody: effMaskedBody },
      language
    );
    fileAssertTotal += analysis.totalAsserts;

    if (analysis.totalAsserts < minAsserts && minAsserts > 0) {
      record("FG01", "error", `测试 "${block.name}" 缺少真实断言（当前断言数=${analysis.totalAsserts}）`);
    }

    if (analysis.tautologies.length > 0) {
      record("FG02", "error", `测试 "${block.name}" 存在永真/恒等自嗨断言: ${analysis.tautologies[0]}`);
    }

    const hasEmptyCatch =
      /\bcatch\s*(?:\([^)]*\))?\s*\{\s*;*\s*\}/.test(effMaskedBody) ||
      /\.catch\s*\(\s*(?:(?:function(?:\s+[A-Za-z0-9_$]+)?\s*\([^)]*\)\s*\{\s*;*\s*\})|(?:(?:\([^)]*\)|[A-Za-z0-9_$]+)?\s*=>\s*(?:\{\s*;*\s*\}|null|undefined|void\s+0)))\s*\)/.test(
        effMaskedBody
      ) ||
      /\bexcept(?:\s+[^:\r\n]+)?:\s*(?:\s*\r?\n)*[ \t]*(?:pass|\.\.\.)(?=[ \t]*(?:\r?\n|$))/.test(
        effMaskedBody
      );
    if (hasEmptyCatch) {
      record("FG03", "error", `测试 "${block.name}" 存在空 catch / Promise .catch 吞错或 except: pass`);
    }

    if (analysis.weakTotal > 0 && analysis.strongTotal === 0) {
      record("FG06", "warn", `测试 "${block.name}" 仅包含弱存在性断言，缺乏对真实值的校验`);
    }

    const enclosingDescribeFakeTimers = describeRanges.some(
      (d) => d.startLine <= block.startLine && d.endLine >= block.endLine && d.hasFakeTimersHook
    );
    const blockHasFakeTimers =
      globalHooksFakeTimers ||
      enclosingDescribeFakeTimers ||
      /\b(?:useFakeTimers|mock\.timers|freezegun|lolex)\b/i.test(effMaskedBody);
    const hasHardSleep =
      /\b(?:time\.[Ss]leep|Thread\.[Ss]leep|Task\.Delay)\s*\(/.test(effMaskedBody) ||
      /\.waitForTimeout\s*\(/.test(effMaskedBody) ||
      (/\bsetTimeout\s*\(/.test(effMaskedBody) && !blockHasFakeTimers);
    if (hasHardSleep && !blockHasFakeTimers) {
      record(
        "FG07",
        "warn",
        `测试 "${block.name}" 使用硬等待（sleep / setTimeout / waitForTimeout / Thread.Sleep / Task.Delay），建议改用显式状态轮询或 Fake Timers`
      );
    }
    let retryCount = null;
    if ((language === "js" || language === "ts") && effMaskedBody.startsWith("(")) {
      const topArgs = splitTopLevelArgs(effMaskedBody, 0, effMaskedBody.length - 1);
      for (const argSpan of topArgs) {
        const argText = effMaskedBody.slice(argSpan.start, argSpan.end).trim();
        if (argText.startsWith("{")) {
          const optRetry = /\bretr(?:y|ies)\s*:\s*([3-9]|\d{2,})\b/.exec(argText);
          if (optRetry) {
            retryCount = optRetry[1];
            break;
          }
        }
      }
    }
    if (!retryCount) {
      const highRetryMatch =
        /(?:test\.use|test\.describe\.configure|describe\.configure)\s*\([^)]*\bretr(?:y|ies)\s*:\s*([3-9]|\d{2,})\b|\bjest\.retryTimes\s*\(\s*([3-9]|\d{2,})|\bthis\.retries\s*\(\s*([3-9]|\d{2,})/.exec(
          effMaskedBody
        );
      if (highRetryMatch) {
        retryCount = highRetryMatch[1] || highRetryMatch[2] || highRetryMatch[3];
      }
    }
    if (retryCount) {
      record(
        "FG07",
        "warn",
        `测试 "${block.name}" 配置高重试次数 (retries: ${retryCount})，可能掩盖 Flaky 竞态`
      );
    }
  }

  // 文件级高重试配置（仅扫描测试块外层顶层区域，防止与块级配置重复双重告警）
  const fileLevelMaskedBuf = masked.split("");
  for (const bs of blockSpanOffsets) {
    eraseRange(fileLevelMaskedBuf, bs.startOff, bs.endOff);
  }
  const fileLevelMasked = fileLevelMaskedBuf.join("");
  const fileRetryRe =
    /\btest\.describe\.configure\s*\(\s*\{[^}]*\bretr(?:y|ies)\s*:\s*([3-9]|\d{2,})|\bjest\.retryTimes\s*\(\s*([3-9]|\d{2,})/g;
  for (const rm of fileLevelMasked.matchAll(fileRetryRe)) {
    const n = rm[1] || rm[2];
    const lineNo = offsetToLineNo(rm.index);
    emitFileLevel(
      "FG07",
      "warn",
      lineNo,
      path.posix.basename(relFile),
      `文件配置全局高重试 (retries=${n})，可能掩盖 Flaky 竞态`
    );
  }

  // 文件级过度 Mock 检查（FG05）：剥除已跳过测试块避免将其 Mock 计入活跃密度
  const activeMockBuf = masked.split("");
  for (const bs of blockSpanOffsets) {
    if (bs.block.skipped) eraseRange(activeMockBuf, bs.startOff, bs.endOff);
  }
  const mockCount = countMockOccurrences(activeMockBuf.join(""), language);
  if (blocks.length === 0) {
    const wholeAnalysis = analyzeBlockAssertions({ rawBody: source, maskedBody: masked }, language);
    fileAssertTotal = wholeAnalysis.totalAsserts;
  }
  const effectiveAsserts = Math.max(1, fileAssertTotal);
  const mockRatio = mockCount / effectiveAsserts;
  if (mockCount >= 4 && mockRatio > maxMockRatio) {
    emitFileLevel(
      "FG05",
      "warn",
      1,
      path.posix.basename(relFile),
      `文件 Mock 密度过高（mock=${mockCount}, assertions=${fileAssertTotal}, ratio=${mockRatio.toFixed(2)} > ${maxMockRatio}），易形成假绿测试`
    );
  }

  return {
    file: relFile,
    language,
    supportTier,
    testCount: blocks.length,
    findings,
    ignoredFindings
  };
}

/**
 * 批量审计多份测试文件，输出统计与汇总裁决
 */
export function auditTestFiles(repoDir, testFiles, options = {}) {
  const absRepo = path.resolve(repoDir);
  const ignorePaths = Array.isArray(options.ignorePaths) ? options.ignorePaths : [];
  const tier2Mode = options.tier2Mode === "strict" ? "strict" : "warn";
  const findings = [];
  const ignoredFindings = [];
  let scannedFiles = 0;
  let scannedTests = 0;
  let tier1Files = 0;
  let tier2Files = 0;
  let tier1Errors = 0;
  let tier2Warnings = 0;

  for (const rel of testFiles) {
    const normalizedRel = rel.replace(/\\/g, "/");
    if (ignorePaths.some((pat) => globMatch(normalizedRel, pat))) {
      continue;
    }
    const res = auditSingleTestFile(absRepo, normalizedRel, { ...options, tier2Mode });
    scannedFiles += 1;
    scannedTests += res.testCount;
    if (res.supportTier === "tier1") {
      tier1Files += 1;
      tier1Errors += res.findings.filter((f) => f.severity === "error").length;
    } else {
      tier2Files += 1;
      tier2Warnings += res.findings.filter((f) => f.severity === "warn").length;
    }
    findings.push(...res.findings);
    ignoredFindings.push(...res.ignoredFindings);
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;

  return {
    repo: absRepo.replace(/\\/g, "/"),
    strict: Boolean(options.strict),
    tier2Mode,
    scannedFiles,
    scannedTests,
    errors,
    warnings,
    ignoredCount: ignoredFindings.length,
    tierSummary: {
      tier1Files,
      tier2Files,
      tier1Errors,
      tier2Warnings
    },
    status: errors > 0 ? "FAIL" : "PASS",
    findings,
    ignoredFindings
  };
}

const SARIF_RULES_META = [
  { id: "FG01", name: "EmptyTestWithoutAssertions", shortDescription: "测试用例缺少真实断言" },
  { id: "FG02", name: "TautologicalAssertion", shortDescription: "测试用例存在永真或恒等自嗨断言" },
  { id: "FG03", name: "SwallowedException", shortDescription: "存在空 catch / Promise .catch 吞错或 except: pass" },
  { id: "FG04", name: "SkippedOrDisabledTest", shortDescription: "测试用例或套件被显式跳过或禁用" },
  { id: "FG05", name: "ExcessiveMockDensity", shortDescription: "文件 Mock 密度过高，易形成假绿测试" },
  { id: "FG06", name: "WeakExistenceAssertionsOnly", shortDescription: "仅含弱存在性断言，缺乏真实值契约校验" },
  { id: "FG07", name: "HardWaitOrExcessiveRetries", shortDescription: "使用硬等待或高重试次数掩盖并发竞态" }
];

/**
 * 将 auditTestFiles 结果序列化为合规的 SARIF 2.1.0 日志对象
 * @param {ReturnType<typeof auditTestFiles>} report 审计报告
 * @param {{ toolVersion?: string }} [options] 选项
 */
export function formatAuditReportAsSarif(report, options = {}) {
  const version = options.toolVersion || "3.1.0";
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "test-catalog",
            version,
            informationUri: "https://github.com/6Riemann9/test-catalog",
            rules: SARIF_RULES_META.map((r) => ({
              id: r.id,
              name: r.name,
              shortDescription: { text: r.shortDescription }
            }))
          }
        },
        results: (report.findings || []).map((f) => ({
          ruleId: f.rule,
          level: f.severity === "error" ? "error" : "warning",
          message: { text: `${f.testName ? `[${f.testName}] ` : ""}${f.message}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: String(f.file || "").replace(/\\/g, "/")
                },
                region: {
                  startLine: Math.max(1, Number(f.line || 1))
                }
              }
            }
          ],
          properties: {
            supportTier: f.supportTier,
            testName: f.testName
          }
        }))
      }
    ]
  };
}
