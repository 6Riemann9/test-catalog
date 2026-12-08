import test from "node:test";
import assert from "node:assert/strict";
import {
  extractPathTokens,
  hasPlaceholder,
  isSeparatorRow,
  splitTableRow,
  stripBackticks
} from "../scripts/lib/markdown-table.mjs";

test("hasPlaceholder 仅匹配 {{TODO:...}} 而不误杀尖括号技术文本 (D-01)", () => {
  assert.equal(hasPlaceholder("{{TODO}}"), true);
  assert.equal(hasPlaceholder("{{TODO: 填写源码路径}}"), true);

  assert.equal(hasPlaceholder("输入 <script>alert(1)</script> 应转义"), false);
  assert.equal(hasPlaceholder("返回 Promise<void> 且满足 a < b && c > d"), false);
  assert.equal(hasPlaceholder("禁止泄露 <user_preferences> 标签"), false);
});

test("splitTableRow 正确处理转义竖线与行内代码中的双竖线 (D-05)", () => {
  const row = "| `TC-01` | 逻辑校验 | 判断 `a || b` 与转义 \\| 条件 | `R0` | 自动 |";
  const cells = splitTableRow(row);
  assert.deepEqual(cells, ["`TC-01`", "逻辑校验", "判断 `a || b` 与转义 | 条件", "`R0`", "自动"]);

  const multiTick = "| `TC-02` | ``code | pipe`` | normal |";
  assert.deepEqual(splitTableRow(multiTick), ["`TC-02`", "``code | pipe``", "normal"]);

  assert.equal(splitTableRow("普通非表格文本"), null);
});

test("isSeparatorRow 与 stripBackticks 行为正确", () => {
  assert.equal(isSeparatorRow(["---", ":---", "---:", ":---:"]), true);
  assert.equal(isSeparatorRow(["---", "text"]), false);
  assert.equal(isSeparatorRow([]), false);
  assert.equal(stripBackticks("  ``TC-01``  "), "TC-01");
});

test("extractPathTokens 兼容带目录路径、根目录配置文件并忽略 URL 与邮箱 (D-14)", () => {
  const raw =
    "运行 `specs/auth.spec.ts#TC-01` 与根目录 `playwright.config.ts` 及 `package.json`，参考 https://example.com/a/b.ts 与 dev@example.com";
  const tokens = extractPathTokens(raw);
  assert.equal(tokens.includes("specs/auth.spec.ts"), true);
  assert.equal(tokens.includes("playwright.config.ts"), true);
  assert.equal(tokens.includes("package.json"), true);
  assert.equal(tokens.includes("example.com/a/b.ts"), false);
});
