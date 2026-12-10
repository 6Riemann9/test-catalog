/**
 * 跨语言测试用例块结构抽取器（与词法掩码内核解耦）。
 * 覆盖：
 * - JS/TS（含 Vitest/Jest/Playwright/AVA/Bun/Deno/Mocha/test.each 模板标签与嵌套块去重）
 * - Python（含 Black 多行签名、类级跳过、Tab/Space 混排缩进与顶格三引号防护）
 * - Java/Kotlin/C#/Swift（含多注解 `{}`、类级 `@Disabled`/`[Ignore]`、表达式体 `=>`/`=`）
 * - Go/Rust/PHP/Ruby/Dart/C++/Zig，并精确区分无条件 skip 与条件守卫 skip
 */

import { buildLineStarts, offsetToLine } from "./text-lines.mjs";

const KNOWN_BRACE_LANGS = new Set(["go", "rust", "java", "kotlin", "csharp", "php", "cpp", "swift"]);

function findMatchingDelimiter(masked, openIdx, openChar, closeChar) {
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

function splitTopLevelArgs(masked, openParen, closeParen) {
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

/** 从已掩码模板字面量中配对结束反引号（允许内部包含 `${...}` 嵌套表达式） */
function findTemplateLiteralEnd(masked, openTickIdx) {
  if (openTickIdx < 0 || masked[openTickIdx] !== "`") return -1;
  let braceDepth = 0;
  for (let i = openTickIdx + 1; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === "$" && masked[i + 1] === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (braceDepth > 0) {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth -= 1;
      continue;
    }
    if (ch === "`") return i;
  }
  return -1;
}

function extractFirstStringLiteral(rawSlice) {
  const m = /(["'`])((?:\\.|(?!\1)[^\r\n])+)\1/.exec(rawSlice);
  return m ? m[2] : "(anonymous)";
}

/** 计算 Python 行前导缩进列宽（将 Tab 展开到 4 列边界，兼容 space/tab 混排） */
function measurePythonIndent(rawLine) {
  let col = 0;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (ch === " ") {
      col += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
    } else {
      break;
    }
  }
  return col;
}

/**
 * 判断测试体内的 skip 调用是否处于条件守卫内且仍有主体测试逻辑（避免把环境跳过误报为 FG04 并漏审主体）
 */
function isConditionalSkipCall(maskedBody, matchIndex, matchLen, language) {
  const lineStart = maskedBody.lastIndexOf("\n", matchIndex) + 1;
  const beforeOnLine = maskedBody.slice(lineStart, matchIndex);
  if (/\b(?:if|else|unless|switch|catch)\b|\|\||&&|\?(?![.:?])/.test(beforeOnLine)) {
    return true;
  }

  // 检查调用点之前紧邻 1–2 行是否存在未闭合的 if/unless 条件头部
  const prevText = maskedBody.slice(0, lineStart);
  const prevLines = prevText.split(/\r?\n/);
  const recentLines = prevLines.slice(-3).join("\n");
  if (language === "python") {
    const curIndent = measurePythonIndent(maskedBody.slice(lineStart));
    for (let k = prevLines.length - 1; k >= Math.max(0, prevLines.length - 4); k -= 1) {
      const pl = prevLines[k];
      if (!pl.trim()) continue;
      if (measurePythonIndent(pl) < curIndent) {
        if (/^\s*(?:if|elif|else)\b.*:\s*$/.test(pl)) return true;
        break;
      }
    }
  } else if (/\b(?:if|else\s+if|switch|catch)\s*\([^\n]*\)\s*\{?\s*$/.test(recentLines)) {
    return true;
  }

  // 若整个代码块内剥离当前 skip 调用与函数头后没有其他语句，视为纯跳过测试而非条件跳过
  const afterSkip = maskedBody.slice(matchIndex + matchLen);
  const restStatements = afterSkip.replace(/[);}\s]/g, "");
  return Boolean(restStatements) && /\b(?:if|else)\b/.test(recentLines);
}

function evaluateBodySkipCalls(maskedBody, callRe, language) {
  let hasUnconditional = false;
  let hasConditional = false;
  for (const m of maskedBody.matchAll(callRe)) {
    if (isConditionalSkipCall(maskedBody, m.index, m[0].length, language)) {
      hasConditional = true;
    } else {
      hasUnconditional = true;
    }
  }
  return { hasUnconditional, hasConditional };
}

function findSkippedSuiteRanges(masked) {
  const ranges = [];
  const suiteSkipRe =
    /(?:^|[^\w$.])((?:test\.)?describe\.(?:skip|fixme)|xdescribe|suite\.skip)\s*\(/g;
  for (const m of masked.matchAll(suiteSkipRe)) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingDelimiter(masked, openParen, "(", ")");
    if (closeParen > openParen) {
      ranges.push({ start: openParen, end: closeParen });
    }
  }
  return ranges;
}

function extractJsLikeTests(source, masked, lineStarts, language = "js") {
  const rawBlocks = [];
  const skippedSuites = findSkippedSuiteRanges(masked);
  const callRe =
    language === "dart"
      ? /(?:^|[^\w$.])(testWidgets|test|it)(?:\.(?:skip|only))?\s*\(/g
      : /(?:^|[^\w$.])((?:(?:Deno|Bun|t)\.)?(?:test|it|specify|xit|xtest|xspecify)(?:\.(?:skip|only|todo|concurrent|each|fixme|serial|fails|sequential|for|skipIf|runIf)){0,2})\s*(?:\(|(?=`))/g;

  for (const m of masked.matchAll(callRe)) {
    const fnName = m[1];
    const afterMatchPos = m.index + m[0].length;
    const triggerPos = afterMatchPos - 1;
    const isTaggedTemplate = masked[afterMatchPos] === "`";
    let bodyOpenParen = -1;
    let callEnd = -1;

    if (masked[triggerPos] === "(") {
      bodyOpenParen = triggerPos;
      callEnd = findMatchingDelimiter(masked, bodyOpenParen, "(", ")");
      if (callEnd < 0) continue;

      if (/\.(?:each|for|skipIf|runIf)$/.test(fnName)) {
        let after = callEnd + 1;
        while (after < masked.length && /\s/.test(masked[after])) after += 1;
        if (masked[after] === "(") {
          const secondEnd = findMatchingDelimiter(masked, after, "(", ")");
          if (secondEnd > after) {
            bodyOpenParen = after;
            callEnd = secondEnd;
          }
        }
      }
    } else if (isTaggedTemplate && /\.(?:each|for)$/.test(fnName)) {
      let tickPos = afterMatchPos;
      while (tickPos < masked.length && /\s/.test(masked[tickPos])) tickPos += 1;
      if (masked[tickPos] !== "`") continue;
      const tickEnd = findTemplateLiteralEnd(masked, tickPos);
      if (tickEnd < 0) continue;
      let afterTick = tickEnd + 1;
      while (afterTick < masked.length && /\s/.test(masked[afterTick])) afterTick += 1;
      if (masked[afterTick] !== "(") continue;
      bodyOpenParen = afterTick;
      callEnd = findMatchingDelimiter(masked, bodyOpenParen, "(", ")");
      if (callEnd < 0) continue;
    } else {
      continue;
    }

    const maskedSlice = masked.slice(bodyOpenParen, callEnd + 1);
    const isTodoOrSkipDecl = /\.(?:todo|skip|fixme)\b|^x(?:it|test|specify)\b/i.test(fnName);
    if (!isTodoOrSkipDecl && !/(?:=>|\bfunction\b|\{)/.test(maskedSlice)) continue;

    const startLine = offsetToLine(lineStarts, m.index + (/^[^\w$]/.test(m[0][0]) ? 1 : 0));
    const endLine = offsetToLine(lineStarts, callEnd);
    const rawBody = source.slice(bodyOpenParen, callEnd + 1);

    const topArgs = splitTopLevelArgs(masked, bodyOpenParen, callEnd);
    const hasOptionSkip = topArgs.some((argSpan) => {
      const argText = masked.slice(argSpan.start, argSpan.end).trim();
      return (
        argText.startsWith("{") &&
        /\b(?:skip|todo|ignore)\s*:\s*(?:true\b|["'`])/.test(argText)
      );
    });
    const hasDartSkipArg =
      language === "dart" &&
      topArgs.some((argSpan) => /^\s*skip\s*:\s*(?:true\b|["'`])/.test(masked.slice(argSpan.start, argSpan.end)));

    let hasPhpChainSkip = false;
    if (language === "php") {
      let tailEnd = callEnd + 1;
      while (tailEnd < masked.length && tailEnd - callEnd < 180 && masked[tailEnd] !== ";") {
        tailEnd += 1;
      }
      const phpTail = masked.slice(callEnd + 1, tailEnd);
      hasPhpChainSkip = /->\s*(?:skip|todo)\s*\(/.test(phpTail);
    }

    const insideSkippedSuite = skippedSuites.some((r) => bodyOpenParen >= r.start && callEnd <= r.end);
    const ctxSkipStats = evaluateBodySkipCalls(
      maskedSlice,
      /\b(?:t|test)\.(?:skip|fixme)\s*\(/g,
      language
    );

    const skipped =
      isTodoOrSkipDecl ||
      hasOptionSkip ||
      hasDartSkipArg ||
      hasPhpChainSkip ||
      insideSkippedSuite ||
      ctxSkipStats.hasUnconditional;

    const headerEnd = source.indexOf("\n", m.index);
    const headerLine = source.slice(m.index, headerEnd === -1 ? callEnd : headerEnd).trim();
    const name = extractFirstStringLiteral(
      source.slice(bodyOpenParen, Math.min(callEnd, bodyOpenParen + 320))
    );

    rawBlocks.push({
      name,
      startLine,
      endLine,
      rawBody,
      maskedBody: maskedSlice,
      skipped,
      conditionalSkip: !skipped && ctxSkipStats.hasConditional,
      headerLine,
      _bodyStart: bodyOpenParen,
      _bodyEnd: callEnd
    });
  }

  // 计算嵌套 test() 子块区间，供审计器跳过重复扫描，并移除纯元字段露出
  return rawBlocks.map((b, idx) => {
    const childRelativeSpans = [];
    for (let j = 0; j < rawBlocks.length; j += 1) {
      if (j === idx) continue;
      const other = rawBlocks[j];
      if (other._bodyStart > b._bodyStart && other._bodyEnd < b._bodyEnd) {
        childRelativeSpans.push({
          start: other._bodyStart - b._bodyStart,
          end: other._bodyEnd - b._bodyStart
        });
      }
    }
    const { _bodyStart, _bodyEnd, ...cleanBlock } = b;
    if (childRelativeSpans.length > 0) {
      cleanBlock.childRelativeSpans = childRelativeSpans;
    }
    return cleanBlock;
  });
}

function extractPythonTests(source, masked, lineStarts, kinds = null) {
  const blocks = [];
  const rawLines = source.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const rawMaskedLine = maskedLines[idx];
    const lineForIndent = idx === 0 ? rawMaskedLine.replace(/^\uFEFF/, "") : rawMaskedLine;
    const defMatch = /^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/.exec(lineForIndent);
    if (!defMatch) continue;

    const baseIndent = measurePythonIndent(defMatch[1]);
    const name = defMatch[2];

    let skipped = false;
    let hitClassLine = -1;
    let hitClassIndent = -1;
    for (let up = idx - 1; up >= Math.max(0, idx - 30); up -= 1) {
      const upMasked = up === 0 ? maskedLines[0].replace(/^\uFEFF/, "") : maskedLines[up];
      const upRaw = up === 0 ? rawLines[0].replace(/^\uFEFF/, "") : rawLines[up];
      const trimmedRaw = upRaw.trim();
      if (!trimmedRaw) continue;
      const upIndent = measurePythonIndent(upRaw);
      if (upIndent < baseIndent) {
        if (/^class\s+/.test(upMasked.trim())) {
          hitClassLine = up;
          hitClassIndent = upIndent;
        }
        break;
      }
      if (/^(?:async\s+)?def\s+|^class\s+/.test(upMasked.trim())) break;
      if (/@(?:pytest\.mark\.(?:skip(?:if)?|xfail)|unittest\.skip(?:If|Unless)?)\b/i.test(upMasked)) {
        skipped = true;
      }
    }
    if (!skipped && hitClassLine >= 0) {
      for (let up = hitClassLine - 1; up >= Math.max(0, hitClassLine - 20); up -= 1) {
        const upMasked = up === 0 ? maskedLines[0].replace(/^\uFEFF/, "") : maskedLines[up];
        const upRaw = up === 0 ? rawLines[0].replace(/^\uFEFF/, "") : rawLines[up];
        if (!upRaw.trim()) continue;
        const upIndent = measurePythonIndent(upRaw);
        if (upIndent < hitClassIndent || /^(?:(?:async\s+)?def|class)\s+/.test(upMasked.trim())) break;
        if (
          upIndent === hitClassIndent &&
          /@(?:pytest\.mark\.(?:skip(?:if)?|xfail)|unittest\.skip(?:If|Unless)?)\b/i.test(upMasked)
        ) {
          skipped = true;
          break;
        }
      }
    }

    const lineStartOff = lineStarts[idx] ?? 0;
    const openParenOff = lineStartOff + rawMaskedLine.indexOf("(");
    const closeParenOff = findMatchingDelimiter(masked, openParenOff, "(", ")");
    let sigEndOff = closeParenOff > openParenOff ? closeParenOff : openParenOff;
    const colonAfterSig = masked.indexOf(":", sigEndOff);
    if (colonAfterSig >= sigEndOff && colonAfterSig - sigEndOff < 200) {
      sigEndOff = colonAfterSig;
    }
    const sigEndLineIdx = Math.max(idx, offsetToLine(lineStarts, sigEndOff) - 1);

    let endIdx = sigEndLineIdx;
    for (let j = sigEndLineIdx + 1; j < rawLines.length; j += 1) {
      const mLine = maskedLines[j];
      if (!mLine.trim()) continue;
      const rawLineForIndent = j === 0 ? rawLines[0].replace(/^\uFEFF/, "") : rawLines[j];
      const leadingWsLen = /^(\s*)/.exec(rawLineForIndent)[1].length;
      const curIndent = measurePythonIndent(rawLineForIndent);
      const firstNonWsOff = (lineStarts[j] ?? 0) + leadingWsLen;
      const prevLineEndOff = Math.max(0, (lineStarts[j] ?? 0) - 1);
      if (
        kinds &&
        j > sigEndLineIdx + 1 &&
        kinds[firstNonWsOff] === 2 &&
        kinds[prevLineEndOff] === 2
      ) {
        endIdx = j;
        continue;
      }
      if (curIndent <= baseIndent) break;
      endIdx = j;
    }

    const rawBody = rawLines.slice(idx, endIdx + 1).join("\n");
    const maskedBody = maskedLines.slice(idx, endIdx + 1).join("\n");
    let conditionalSkip = false;
    if (!skipped) {
      const pySkipStats = evaluateBodySkipCalls(
        maskedBody,
        /\b(?:pytest\.skip|self\.skipTest|unittest\.SkipTest)\s*\(/g,
        "python"
      );
      if (pySkipStats.hasUnconditional) skipped = true;
      else if (pySkipStats.hasConditional) conditionalSkip = true;
    }

    blocks.push({
      name,
      startLine: idx + 1,
      endLine: endIdx + 1,
      rawBody,
      maskedBody,
      skipped,
      conditionalSkip,
      headerLine: rawLines[idx].trim()
    });
  }
  return blocks;
}

function findDisabledClassRanges(source, masked, language) {
  const ranges = [];
  for (const cm of masked.matchAll(/\b(?:class|interface|object|struct|actor)\s+[A-Za-z0-9_]+/g)) {
    const braceIdx = masked.indexOf("{", cm.index + cm[0].length);
    if (braceIdx < 0 || braceIdx - cm.index > 240) continue;
    const between = masked.slice(cm.index, braceIdx);
    if (/[;}]/.test(between)) continue;
    const endBrace = findMatchingDelimiter(masked, braceIdx, "{", "}");
    if (endBrace < braceIdx) continue;
    let prevBound = Math.max(0, cm.index - 400);
    for (let k = cm.index - 1; k >= prevBound; k -= 1) {
      if (masked[k] === "}" || masked[k] === ";") {
        prevBound = k + 1;
        break;
      }
    }
    const classMeta = masked.slice(prevBound, cm.index);
    const isDisabledClass =
      (language === "csharp" && (/\[Ignore\b/i.test(classMeta) || /\bSkip\s*=/.test(classMeta))) ||
      ((language === "java" || language === "kotlin") && /@(?:[A-Za-z0-9_.]+\.)?(?:Disabled|Ignore)\b/.test(classMeta)) ||
      (language === "swift" && /\.disabled\b/.test(classMeta));
    if (isDisabledClass) {
      ranges.push({ start: braceIdx, end: endBrace });
    }
  }
  return ranges;
}

function extractAnnotatedMethodTests(source, masked, lineStarts, language) {
  const blocks = [];
  const disabledClassRanges = findDisabledClassRanges(source, masked, language);
  const markerRe =
    language === "csharp"
      ? /\[(?:Fact|Theory|Test|TestMethod|TestCase)\b/g
      : language === "swift"
        ? /@Test\b/g
        : /@(?:[A-Za-z0-9_.]+\.)?(?:Test|ParameterizedTest|RepeatedTest)\b/g;

  let cursor = 0;
  for (const m of masked.matchAll(markerRe)) {
    if (m.index < cursor) continue;
    const startOffset = m.index;
    let prevBound = Math.max(cursor, startOffset - 800);
    for (let k = startOffset - 1; k >= prevBound; k -= 1) {
      if (masked[k] === "}" || masked[k] === ";" || masked[k] === "{") {
        prevBound = k + 1;
        break;
      }
    }
    if (language === "kotlin") {
      const preSeg = masked.slice(prevBound, startOffset);
      let annoParenD = 0;
      let lineStartRel = 0;
      let cutRel = 0;
      for (let p = 0; p <= preSeg.length; p += 1) {
        if (p < preSeg.length) {
          if (preSeg[p] === "(") annoParenD += 1;
          else if (preSeg[p] === ")") annoParenD = Math.max(0, annoParenD - 1);
        }
        if (p === preSeg.length || preSeg[p] === "\n") {
          const lineTxt = preSeg.slice(lineStartRel, p).trim();
          if (
            annoParenD === 0 &&
            lineTxt &&
            !/^@/.test(lineTxt) &&
            (/\b(?:fun|val|var|class|object|interface|typealias)\b/.test(lineTxt) ||
              /(?:^|[^!=<>])=(?!=)/.test(lineTxt) ||
              /\)\s*$/.test(lineTxt))
          ) {
            cutRel = p + 1;
          }
          lineStartRel = p + 1;
        }
      }
      prevBound += cutRel;
    }
    let attrMetaRaw = masked.slice(prevBound, startOffset) + "\n";

    let pos = startOffset;
    while (pos < masked.length) {
      while (pos < masked.length && /\s/.test(masked[pos])) pos += 1;
      if (pos >= masked.length) break;

      if (language === "csharp" && masked[pos] === "[") {
        const endBr = findMatchingDelimiter(masked, pos, "[", "]");
        if (endBr <= pos) break;
        attrMetaRaw += masked.slice(pos, endBr + 1) + "\n";
        pos = endBr + 1;
        continue;
      }

      if (language !== "csharp" && masked[pos] === "@") {
        let endAnno = pos + 1;
        while (endAnno < masked.length && /[A-Za-z0-9_.]/.test(masked[endAnno])) endAnno += 1;
        while (endAnno < masked.length && /[ \t]/.test(masked[endAnno])) endAnno += 1;
        if (masked[endAnno] === "(") {
          const endParen = findMatchingDelimiter(masked, endAnno, "(", ")");
          if (endParen > endAnno) endAnno = endParen + 1;
        }
        attrMetaRaw += masked.slice(pos, endAnno) + "\n";
        pos = endAnno;
        continue;
      }

      break;
    }

    const sigSlice = masked.slice(pos, Math.min(masked.length, pos + 400));
    const sigParenRel = sigSlice.indexOf("(");
    if (sigParenRel < 0) continue;
    const openSigParen = pos + sigParenRel;
    const beforeParen = masked.slice(pos, openSigParen);
    const backtickName = /`([^`\r\n]+)`\s*$/.exec(beforeParen);
    const plainName = /([A-Za-z0-9_]+)\s*$/.exec(beforeParen);
    const methodName = backtickName ? backtickName[1].trim() : plainName ? plainName[1] : "(anonymous)";
    const closeSigParen = findMatchingDelimiter(masked, openSigParen, "(", ")");
    if (closeSigParen < openSigParen) continue;

    let p = closeSigParen + 1;
    let bodyMode = null;
    let bodyStart = -1;
    let parenD = 0;
    while (p < masked.length && p < closeSigParen + 320) {
      const c = masked[p];
      if (c === "(") parenD += 1;
      else if (c === ")") parenD = Math.max(0, parenD - 1);
      else if (parenD === 0) {
        if (c === "{") {
          bodyMode = "brace";
          bodyStart = p;
          break;
        }
        if (language === "csharp" && c === "=" && masked[p + 1] === ">") {
          bodyMode = "csharp_arrow";
          bodyStart = p;
          break;
        }
        if (language === "kotlin" && c === "=" && masked[p + 1] !== "=") {
          bodyMode = "kotlin_expr";
          bodyStart = p;
          break;
        }
        if (c === ";") {
          bodyMode = "abstract";
          break;
        }
        if (c === "@") break;
      }
      p += 1;
    }

    if (!bodyMode || bodyMode === "abstract") continue;

    let endOffset = -1;
    if (bodyMode === "brace") {
      endOffset = findMatchingDelimiter(masked, bodyStart, "{", "}");
    } else if (bodyMode === "csharp_arrow") {
      let pd = 0;
      let bd = 0;
      let endSemi = bodyStart;
      for (let q = bodyStart + 2; q < masked.length; q += 1) {
        const ch = masked[q];
        if (ch === "(") pd += 1;
        else if (ch === ")") pd = Math.max(0, pd - 1);
        else if (ch === "{") bd += 1;
        else if (ch === "}") bd = Math.max(0, bd - 1);
        else if (ch === ";" && pd === 0 && bd === 0) {
          endSemi = q;
          break;
        }
      }
      endOffset = endSemi;
    } else if (bodyMode === "kotlin_expr") {
      let pd = 0;
      let bd = 0;
      let sd = 0;
      let exprStart = bodyStart + 1;
      while (exprStart < masked.length && /\s/.test(masked[exprStart])) exprStart += 1;
      let endExpr = Math.min(masked.length - 1, exprStart);
      if (exprStart < masked.length && masked[exprStart] !== "}" && masked[exprStart] !== "@") {
        for (let q = exprStart; q < masked.length; q += 1) {
          const ch = masked[q];
          if (ch === "(") pd += 1;
          else if (ch === ")") pd = Math.max(0, pd - 1);
          else if (ch === "{") bd += 1;
          else if (ch === "}") {
            if (bd === 0 && pd === 0 && sd === 0) {
              endExpr = q - 1;
              break;
            }
            bd = Math.max(0, bd - 1);
          } else if (ch === "[") sd += 1;
          else if (ch === "]") sd = Math.max(0, sd - 1);
          else if (ch === ";" && pd === 0 && bd === 0 && sd === 0) {
            endExpr = q;
            break;
          } else if (ch === "\n" && pd === 0 && bd === 0 && sd === 0) {
            let peek = q + 1;
            while (peek < masked.length && (masked[peek] === " " || masked[peek] === "\t")) peek += 1;
            const nextTwo = masked.slice(peek, peek + 2);
            if (nextTwo.startsWith(".") || nextTwo === "?.") {
              endExpr = q;
              continue;
            }
            endExpr = q;
            break;
          }
          endExpr = q;
        }
      }
      endOffset = Math.max(bodyStart + 1, endExpr);
    }

    if (endOffset < startOffset) continue;
    cursor = endOffset + 1;

    const rawBody = source.slice(startOffset, endOffset + 1);
    const maskedBody = masked.slice(startOffset, endOffset + 1);
    const insideDisabledClass = disabledClassRanges.some(
      (r) => startOffset >= r.start && startOffset <= r.end
    );
    const swiftSkipStats =
      language === "swift"
        ? evaluateBodySkipCalls(maskedBody, /\bXCTSkip(?:If|Unless)?\s*\(/g, "swift")
        : { hasUnconditional: false, hasConditional: false };

    const skipped =
      insideDisabledClass ||
      (language === "csharp" && (/\[Ignore\b/i.test(attrMetaRaw) || /\bSkip\s*=/.test(attrMetaRaw))) ||
      ((language === "java" || language === "kotlin") && /@(?:[A-Za-z0-9_.]+\.)?(?:Disabled|Ignore)\b/.test(attrMetaRaw)) ||
      (language === "swift" && (/\.disabled\b/.test(attrMetaRaw) || swiftSkipStats.hasUnconditional));

    blocks.push({
      name: methodName,
      startLine: offsetToLine(lineStarts, startOffset),
      endLine: offsetToLine(lineStarts, endOffset),
      rawBody,
      maskedBody,
      skipped,
      conditionalSkip: !skipped && swiftSkipStats.hasConditional,
      headerLine: source.slice(startOffset, Math.min(endOffset, openSigParen + 40)).split(/\r?\n/)[0].trim(),
      attrMetaRaw
    });
  }

  return blocks;
}

function extractBraceTests(source, masked, lineStarts, language) {
  if (language === "java" || language === "kotlin" || language === "csharp") {
    return extractAnnotatedMethodTests(source, masked, lineStarts, language);
  }

  const blocks = [];
  let declRe = null;
  if (language === "go") {
    declRe = /^\s*func\s+(Test[A-Za-z0-9_]*)\s*\(/gm;
  } else if (language === "rust") {
    declRe = /#\[(?:[A-Za-z0-9_]+::)*test(?:\([^\]]*\))?\][\s\S]{0,200}?\bfn\s+([A-Za-z0-9_]+)\s*\(/gm;
  } else if (language === "php") {
    declRe = /\bfunction\s+([A-Za-z0-9_]+)\s*\(/gm;
  } else if (language === "cpp") {
    declRe = /\b(?:TEST|TEST_F|TEST_P|TYPED_TEST)\s*\(\s*([^)]+)\)/gm;
  } else if (language === "swift") {
    blocks.push(...extractAnnotatedMethodTests(source, masked, lineStarts, "swift"));
    declRe = /\bfunc\s+(test[A-Za-z0-9_]*)\s*\(/gm;
  } else if (language === "generic-test") {
    declRe = /^\s*(?:test\s+(?:["'`][^"'`\r\n]*["'`])?|(?:fn|func)\s+(test[A-Za-z0-9_]+)\s*\([^)]*\))\s*\{/gm;
  }

  if (declRe) {
    for (const m of masked.matchAll(declRe)) {
      const startOffset = m.index;
      if (
        language === "swift" &&
        blocks.some((b) => offsetToLine(lineStarts, startOffset) >= b.startLine && offsetToLine(lineStarts, startOffset) <= b.endLine)
      ) {
        continue;
      }
      const afterHead = startOffset + m[0].length - (m[0].endsWith("{") ? 1 : 0);
      const braceIdx = masked.indexOf("{", afterHead);
      if (braceIdx < 0) continue;
      const semiIdx = masked.indexOf(";", afterHead);
      if (semiIdx >= 0 && semiIdx < braceIdx) continue;
      if (language === "go" && m[1] === "TestMain" && /\*\s*testing\.M\b/.test(masked.slice(startOffset, braceIdx))) {
        continue;
      }
      const endOffset = findMatchingDelimiter(masked, braceIdx, "{", "}");
      if (endOffset < braceIdx) continue;

      let prevBound = Math.max(0, startOffset - 400);
      for (let k = startOffset - 1; k >= prevBound; k -= 1) {
        if (masked[k] === "}" || masked[k] === ";" || masked[k] === "{") {
          prevBound = k + 1;
          break;
        }
      }
      const preContext = masked.slice(prevBound, startOffset);
      if (language === "php" && !/^test/i.test(m[1] || "")) {
        const hasPhpAttrTest = /#\[(?:[^\]"'\r\n]*\\)?Test\b/.test(preContext);
        let hasPhpDocTest = false;
        if (!hasPhpAttrTest) {
          const srcPre = source.slice(prevBound, startOffset);
          for (const docMatch of srcPre.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
            const docInMasked = preContext.slice(docMatch.index, docMatch.index + docMatch[0].length);
            if (docInMasked.trim() === "" && /@test\b/.test(docMatch[0])) {
              hasPhpDocTest = true;
              break;
            }
          }
        }
        if (!hasPhpAttrTest && !hasPhpDocTest) continue;
      }

      const rawBody = source.slice(startOffset, endOffset + 1);
      const maskedBody = masked.slice(startOffset, endOffset + 1);
      const attrWindow = preContext + "\n" + masked.slice(startOffset, braceIdx);

      let skipStats = { hasUnconditional: false, hasConditional: false };
      if (language === "go") {
        skipStats = evaluateBodySkipCalls(maskedBody, /\bt\.Skip(?:f|Now)?\s*\(/g, "go");
      } else if (language === "php") {
        skipStats = evaluateBodySkipCalls(maskedBody, /\$this->markTest(?:Skipped|Incomplete)\s*\(/g, "php");
      } else if (language === "swift") {
        skipStats = evaluateBodySkipCalls(maskedBody, /\bXCTSkip(?:If|Unless)?\s*\(/g, "swift");
      }

      const skipped =
        (language === "rust" && /#\[ignore\b/.test(attrWindow)) || skipStats.hasUnconditional;

      const rawTitleSlice = source.slice(startOffset, braceIdx);
      const extractedName = m[1]?.trim() || extractFirstStringLiteral(rawTitleSlice);

      blocks.push({
        name: extractedName,
        startLine: offsetToLine(lineStarts, startOffset),
        endLine: offsetToLine(lineStarts, endOffset),
        rawBody,
        maskedBody,
        skipped,
        conditionalSkip: !skipped && skipStats.hasConditional,
        headerLine: rawTitleSlice.split(/\r?\n/)[0].trim(),
        attrMetaRaw: attrWindow
      });
    }
  }

  if (language === "php") {
    blocks.push(...extractJsLikeTests(source, masked, lineStarts, "php"));
  }
  return blocks;
}

function countRubyBlockOpens(maskedLine) {
  let opens = 0;
  const stmtRe = /(?:^|[;=])[ \t]*(?:if|unless|while|until|for|case|begin|def|class|module)\b/g;
  const stmtMatches = maskedLine.match(stmtRe);
  if (stmtMatches) opens += stmtMatches.length;

  const withoutLoopDo = maskedLine.replace(
    /(?:^|[;=])[ \t]*(?:while|until|for)\b[^\r\n;]*?\bdo\b(?=\s|$)/g,
    " "
  );
  const doMatches = withoutLoopDo.match(/(?:^|\s|\)|["'`])do(?:\s*\|[^|]*\|)?(?=\s|$)/g);
  if (doMatches) opens += doMatches.length;
  return opens;
}

function extractRubyTests(source, masked, lineStarts) {
  const blocks = [];
  const rawLines = source.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);

  for (let i = 0; i < maskedLines.length; i += 1) {
    const mLine = maskedLines[i];
    const itDoMatch = /^\s*(x?it)\s+.+\bdo(?:\s*\|[^|]*\|)?\s*$/.exec(mLine);
    const itBraceMatch = /^\s*(x?it)\s+.+\{/.exec(mLine);
    const defMatch = /^\s*def\s+(test_[A-Za-z0-9_?!]+)/.exec(mLine);

    if (!itDoMatch && !itBraceMatch && !defMatch) continue;

    if (itBraceMatch && !itDoMatch) {
      const lineStartOffset = lineStarts[i] ?? 0;
      const openBraceInLine = mLine.indexOf("{");
      if (openBraceInLine < 0) continue;
      const openIdx = lineStartOffset + openBraceInLine;
      const endIdx = findMatchingDelimiter(masked, openIdx, "{", "}");
      if (endIdx < openIdx) continue;
      const endLine = offsetToLine(lineStarts, endIdx);
      blocks.push({
        name: extractFirstStringLiteral(rawLines[i]),
        startLine: i + 1,
        endLine,
        rawBody: source.slice(lineStartOffset, endIdx + 1),
        maskedBody: masked.slice(lineStartOffset, endIdx + 1),
        skipped: itBraceMatch[1] === "xit" || /\bskip\b/.test(mLine),
        conditionalSkip: false,
        headerLine: rawLines[i].trim()
      });
      i = Math.max(i, endLine - 1);
      continue;
    }

    const name = itDoMatch ? extractFirstStringLiteral(rawLines[i]) : defMatch[1];
    const skipped = Boolean(itDoMatch && (itDoMatch[1] === "xit" || /\bskip\b/.test(mLine)));

    let depth = 1;
    let endIdx = i;
    for (let j = i + 1; j < maskedLines.length; j += 1) {
      const cur = maskedLines[j];
      const opens = countRubyBlockOpens(cur);
      const closes = (cur.match(/(?<![.:&])\bend\b(?!\s*:)/g) || []).length;
      depth += opens - closes;
      endIdx = j;
      if (depth <= 0) break;
    }

    if (i < lineStarts.length) {
      blocks.push({
        name,
        startLine: i + 1,
        endLine: endIdx + 1,
        rawBody: rawLines.slice(i, endIdx + 1).join("\n"),
        maskedBody: maskedLines.slice(i, endIdx + 1).join("\n"),
        skipped,
        conditionalSkip: false,
        headerLine: rawLines[i].trim()
      });
    }
  }
  return blocks;
}

/**
 * 基于真实语法与掩码抽取单份测试文件内的所有叶子测试用例块
 * @param {string} source 测试文件原始文本
 * @param {string} maskedSource maskCommentsAndStrings 输出的掩码文本
 * @param {string} language 语言标识
 * @param {{ kinds?: Uint8Array | null, analyze?: (src: string, lang: string, opts?: any) => { masked: string, kinds: Uint8Array } }} [options]
 */
export function extractTestBlocksFromLex(source, maskedSource, language, options = {}) {
  const text = String(source || "");
  let lex = null;
  if (!maskedSource || (language === "python" && !options.kinds)) {
    if (typeof options.analyze === "function") {
      lex = options.analyze(text, language, options);
    }
  }
  const masked = maskedSource ?? (lex ? lex.masked : text);
  const kinds = options.kinds ?? (lex ? lex.kinds : null);
  const lineStarts = buildLineStarts(text);

  if (language === "js" || language === "ts" || language === "dart") {
    return extractJsLikeTests(text, masked, lineStarts, language);
  }
  if (language === "python") {
    return extractPythonTests(text, masked, lineStarts, kinds);
  }
  if (language === "ruby") {
    return extractRubyTests(text, masked, lineStarts);
  }
  if (!KNOWN_BRACE_LANGS.has(language)) {
    const jsBlocks = extractJsLikeTests(text, masked, lineStarts, "js");
    if (jsBlocks.length > 0) return jsBlocks;
    return extractBraceTests(text, masked, lineStarts, "generic-test");
  }
  return extractBraceTests(text, masked, lineStarts, language);
}
