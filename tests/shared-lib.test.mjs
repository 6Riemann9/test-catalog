// @covers scripts/lib/text-lines.mjs scripts/lib/language-registry.mjs scripts/lib/cli-args.mjs scripts/lib/markdown-table.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { CliUsageError, createCleanTestEnv, parseCliFlags } from "../scripts/lib/cli-args.mjs";
import {
  classifyStacksAndHints,
  detectLanguageFamily,
  getLanguageSupportTier,
  matchesAdapterRule
} from "../scripts/lib/language-registry.mjs";
import { stripFencedCodeBlocks } from "../scripts/lib/markdown-table.mjs";
import {
  buildLineStarts,
  chooseCodeFence,
  offsetToLine,
  sliceUtf8Safe,
  stripBom
} from "../scripts/lib/text-lines.mjs";

test("text-lines 精确处理 BOM、行号二分映射、多字节 UTF-8 安全截断与围栏长度选择", () => {
  assert.equal(stripBom("\uFEFFhello"), "hello");
  const text = "alpha\nbeta\ngamma";
  const starts = buildLineStarts(text);
  assert.deepEqual(starts, [0, 6, 11]);
  assert.equal(offsetToLine(starts, 0), 1);
  assert.equal(offsetToLine(starts, 6), 2);
  assert.equal(offsetToLine(starts, 12), 3);

  const zhBuf = Buffer.from("中文🚀测试", "utf8");
  const sliced = sliceUtf8Safe(zhBuf, 7);
  assert.equal(sliced.includes("\uFFFD"), false);
  assert.equal(Buffer.byteLength(sliced, "utf8") <= 7, true);

  assert.equal(chooseCodeFence("plain"), "```");
  assert.equal(chooseCodeFence("contains ```fence``` inside"), "````");
});

test("language-registry 集中维护语言识别、Tier 分级、适配器匹配与技术栈建议", () => {
  assert.equal(detectLanguageFamily("a.rs").language, "rust");
  assert.equal(getLanguageSupportTier("rust"), "tier1");
  assert.equal(getLanguageSupportTier("java"), "tier2");

  const adapter = { name: "Zig", extensions: [".zig"], testPattern: "_test\\.zig$" };
  assert.equal(matchesAdapterRule(adapter, null, "tests/math_test.zig", true), true);
  assert.equal(matchesAdapterRule(adapter, null, "src/math.zig", true), false);

  const info = classifyStacksAndHints(["Node.js", "Java / Kotlin", "Docker"], []);
  assert.deepEqual(info.supportTiers, {
    tier1: ["Node.js"],
    tier2: ["Java / Kotlin"],
    infra: ["Docker"]
  });
  assert.equal(info.tier2NativeHints.length, 1);
});

test("parseCliFlags 与 stripFencedCodeBlocks 边界稳健", () => {
  const parsed = parseCliFlags(["--repo", "sub", "--max=12", "--strict"], {
    flags: {
      repo: { type: "string", default: "." },
      max: { type: "number", default: 5 },
      strict: { type: "boolean", default: false }
    }
  });
  assert.equal(parsed.help, false);
  assert.deepEqual(parsed.values, { repo: "sub", max: 12, strict: true });

  assert.throws(
    () =>
      parseCliFlags(["--repo", "--strict"], {
        flags: { repo: { type: "string" }, strict: { type: "boolean" } }
      }),
    CliUsageError
  );
  assert.throws(
    () =>
      parseCliFlags(["--max="], {
        flags: { max: { type: "number" } }
      }),
    CliUsageError
  );

  const env = createCleanTestEnv({ CI: "true" });
  assert.equal(env.NODE_TEST_CONTEXT, undefined);
  assert.equal(env.CI, "true");

  const stripped = stripFencedCodeBlocks("ok\n```md\n- [P0] fake\n```\nreal");
  assert.deepEqual(stripped, ["ok", "", "", "", "real"]);
});
