// @covers scripts/lib/markdown-table.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  extractPathTokens,
  hasPlaceholder,
  isSeparatorRow,
  splitTableRow,
  stripBackticks
} from "../scripts/lib/markdown-table.mjs";

test("hasPlaceholder 仅匹配 {{TODO:...}} 而不误杀尖括号技术文本", () => {
  assert.equal(hasPlaceholder("{{TODO}}"), true);
  assert.equal(hasPlaceholder("{{TODO: 填写源码路径}}"), true);

  assert.equal(hasPlaceholder("输入 <script>alert(1)</script> 应转义"), false);
  assert.equal(hasPlaceholder("返回 Promise<void> 且满足 a < b && c > d"), false);
  assert.equal(hasPlaceholder("禁止泄露 <user_preferences> 标签"), false);
});

test("splitTableRow 正确处理转义竖线、双反斜杠竖线、行内代码双竖线及未闭合反引号", () => {
  const row = "| `TC-01` | 逻辑校验 | 判断 `a || b` 与转义 \\| 条件 | `R0` | 自动 |";
  assert.deepEqual(splitTableRow(row), [
    "`TC-01`",
    "逻辑校验",
    "判断 `a || b` 与转义 | 条件",
    "`R0`",
    "自动"
  ]);

  // \\| 必须正确切分为两列（前者末尾保留 \）
  assert.deepEqual(splitTableRow("| a \\\\| b |"), ["a \\", "b"]);

  // 单个未闭合反引号不得锁死吞并后续列
  assert.deepEqual(splitTableRow("| `TC-02` | 描述含单反引号 ` 符号 | `R0` |"), [
    "`TC-02`",
    "描述含单反引号 ` 符号",
    "`R0`"
  ]);

  const multiTick = "| `TC-03` | ``code | pipe`` | normal |";
  assert.deepEqual(splitTableRow(multiTick), ["`TC-03`", "``code | pipe``", "normal"]);
  assert.equal(splitTableRow("普通非表格文本"), null);
});

test("isSeparatorRow 支持 GFM 单横杠与对齐语法，stripBackticks 清理带空格反引号", () => {
  assert.equal(isSeparatorRow(["-", ":-", "-:", ":-:"]), true);
  assert.equal(isSeparatorRow(["---", ":---", "---:", ":---:"]), true);
  assert.equal(isSeparatorRow(["---", "text"]), false);
  assert.equal(isSeparatorRow([]), false);
  assert.equal(stripBackticks("  ``TC-01``  "), "TC-01");
});

test("extractPathTokens 兼容中文路径、全角标点、签核单文件名，并排除 URL 与邮箱", () => {
  const raw =
    "参见：`specs/auth.spec.ts#TC-01`、中文（tests/中文_handler_test.go）与 `MANUAL-QA-SIGNOFF.md` 及 `playwright.config.ts`，忽略 https://example.com/a/b.ts 与 dev@example.com";
  const tokens = extractPathTokens(raw);
  assert.equal(tokens.includes("specs/auth.spec.ts"), true);
  assert.equal(tokens.includes("tests/中文_handler_test.go"), true);
  assert.equal(tokens.includes("MANUAL-QA-SIGNOFF.md"), true);
  assert.equal(tokens.includes("playwright.config.ts"), true);
  assert.equal(tokens.includes("example.com/a/b.ts"), false);
});
