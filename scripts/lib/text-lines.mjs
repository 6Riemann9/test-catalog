/**
 * 公共文本行索引、BOM 剥离、UTF-8 安全截断、Markdown 代码围栏与 CLI 入口判断原语。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 剥离文本开头可选 UTF-8 BOM */
export function stripBom(text) {
  return String(text ?? "").replace(/^\uFEFF/, "");
}

/**
 * 构建每行起始字符偏移数组（0-based 行索引 -> 字符偏移）
 * @param {string} text 原文本
 * @returns {number[]} 行起始偏移数组
 */
export function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/**
 * 基于行起始偏移数组二分查找字符偏移对应的 1-based 行号
 * @param {number[]} lineStarts buildLineStarts 返回数组
 * @param {number} offset 字符偏移
 * @returns {number} 1-based 行号
 */
export function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      if (mid === lineStarts.length - 1 || lineStarts[mid + 1] > offset) return mid + 1;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return 1;
}

/**
 * 按字节上限安全截断 UTF-8 Buffer，避免从多字节字符中间劈裂产生 \uFFFD
 * @param {Buffer} buf UTF-8 缓冲
 * @param {number} maxBytes 最大字节数
 * @returns {string} 完整 UTF-8 字符串
 */
export function sliceUtf8Safe(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = Math.max(0, maxBytes);
  const scanStart = Math.max(0, end - 4);
  for (let i = end - 1; i >= scanStart; i -= 1) {
    const b = buf[i];
    if (b < 0x80) break;
    if (b >= 0xc0) {
      const needLen = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : 4;
      if (end - i < needLen) {
        end = i;
      }
      break;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * 为内嵌代码挑选不会冲突的最短 Markdown 代码围栏长度
 * @param {string} text 代码文本
 * @returns {string} 围栏字符串（至少 ```）
 */
export function chooseCodeFence(text) {
  let maxLen = 2;
  for (const m of String(text || "").matchAll(/`{3,}/g)) {
    if (m[0].length > maxLen) maxLen = m[0].length;
  }
  return "`".repeat(maxLen + 1);
}

/**
 * 判断当前模块是否作为 CLI 入口脚本直接执行（解析 symlink 并兼容 Windows 大小写）
 * @param {string} importMetaUrl 调用方 import.meta.url
 * @returns {boolean} 是否直接运行
 */
export function isCliEntry(importMetaUrl) {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(fileURLToPath(importMetaUrl));
    return process.platform === "win32"
      ? argvReal.toLowerCase() === selfReal.toLowerCase()
      : argvReal === selfReal;
  } catch {
    return false;
  }
}
