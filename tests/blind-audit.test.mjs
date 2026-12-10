// @covers scripts/blind-audit.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateBlindAuditPacket, verifyBlindAuditReport } from "../scripts/blind-audit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "tc-blind-audit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("generateBlindAuditPacket 生成带行号源码、红旗与隔离盲审材料，且刻意排除 commit message", () => {
  const tmp = makeTmpDir();
  try {
    execFileSync("git", ["init"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "CI"], { cwd: tmp, stdio: "ignore" });

    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "price.mjs"), "export const fee = (n) => (n >= 10 ? 1 : 2);\n");
    fs.writeFileSync(
      path.join(tmp, "tests", "price.test.mjs"),
      'import test from "node:test";\ntest("empty", () => { const a = 1; void a; });\n'
    );
    execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "SECRET_AUTHOR_EXCUSE_DO_NOT_LEAK"], { cwd: tmp, stdio: "ignore" });

    const packet = generateBlindAuditPacket({
      repoDir: tmp,
      target: "src/price.mjs"
    });

    assert.equal(packet.sourceFiles.includes("src/price.mjs"), true);
    assert.equal(packet.testFiles.includes("tests/price.test.mjs"), true);
    assert.equal(packet.testAudit.status, "FAIL");
    assert.equal(packet.markdown.includes("L1: export const fee"), true);
    assert.equal(packet.markdown.includes("FG01"), true);
    assert.equal(packet.markdown.includes("SECRET_AUTHOR_EXCUSE_DO_NOT_LEAK"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verifyBlindAuditReport 严格拦截缺分数、空泛 P1 无行号、低分与 REJECT，合法报告返回 PASS", () => {
  const tmp = makeTmpDir();
  try {
    const missingScoreMd = path.join(tmp, "no-score.md");
    fs.writeFileSync(
      missingScoreMd,
      "# 盲审报告\n- 裁决: APPROVE\n- 已核查文件: `src/a.mjs`\n"
    );
    const r1 = verifyBlindAuditReport(missingScoreMd);
    assert.equal(r1.status, "FAIL");
    assert.equal(r1.errors.some((e) => e.code === "missing_or_invalid_score"), true);

    const noEvidenceP1Md = path.join(tmp, "no-line-p1.md");
    fs.writeFileSync(
      noEvidenceP1Md,
      [
        "# 盲审报告",
        "- 总分: 85 / 100",
        "- 裁决: CONDITIONAL",
        "- 已核查文件: `src/a.mjs`",
        "- [P1] 某个地方好像有点问题但没写行号"
      ].join("\n")
    );
    const r2 = verifyBlindAuditReport(noEvidenceP1Md, { minScore: 80, failOnP1: true });
    assert.equal(r2.status, "FAIL");
    assert.equal(r2.errors.some((e) => e.code === "evidence_missing"), true);
    assert.equal(r2.errors.some((e) => e.code === "open_p1_remaining"), true);

    const goodMd = path.join(tmp, "good.md");
    fs.writeFileSync(
      goodMd,
      [
        "# 盲审报告",
        "- 总分: 92 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件:",
        "  - `src/a.mjs`",
        "- [P0] 无",
        "- [P2] `src/a.mjs:18` - 已验证小风格建议"
      ].join("\n")
    );
    const cliGood = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "blind-audit.mjs"),
        "--verify",
        goodMd,
        "--min-score",
        "90",
        "--fail-on-p0",
        "--fail-on-p1",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliGood.status, 0);
    const parsedGood = JSON.parse(cliGood.stdout);
    assert.equal(parsedGood.status, "PASS");
    assert.equal(parsedGood.openCounts.P0, 0);
    assert.equal(parsedGood.openCounts.P2, 1);

    // 回归校验：严防 v3.0 冒充已核查文件名；严防描述里写 NONE/FIXED/无 单词绕过 P0 拦截、或 "1 次" 冒充行号
    const onlyVersionMd = path.join(tmp, "only-ver.md");
    fs.writeFileSync(
      onlyVersionMd,
      "# 盲审报告\n- 总分: 95 / 100\n- 裁决: APPROVE\n- 已核查文件: `v3.0`\n- [P0] 无\n"
    );
    const rVer = verifyBlindAuditReport(onlyVersionMd);
    assert.equal(rVer.status, "FAIL");
    assert.equal(rVer.errors.some((e) => e.code === "missing_audited_files"), true);

    const bypassMd = path.join(tmp, "bypass.md");
    fs.writeFileSync(
      bypassMd,
      [
        "# 盲审报告",
        "- 总分: 95 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `scripts/auth.mjs`",
        "- P0 `scripts/auth.mjs` 未对 NONE 枚举鉴权",
        "- [P1] `foo.js` 出现 1 次崩溃"
      ].join("\n")
    );
    const rBypass = verifyBlindAuditReport(bypassMd, { minScore: 80, failOnP0: true, failOnP1: true });
    assert.equal(rBypass.status, "FAIL");
    assert.equal(rBypass.openCounts.P0, 1);
    assert.equal(rBypass.openCounts.P1, 1);
    assert.equal(rBypass.errors.filter((e) => e.code === "evidence_missing").length, 2);

    // 校验中文文件 UTF-8 截断不出现 U+FFFD 替换符
    const zhSrc = path.join(tmp, "zh_mod.mjs");
    fs.writeFileSync(zhSrc, `export const s = "${"中文测试".repeat(200)}";\n`, "utf8");
    const zhPkt = generateBlindAuditPacket({
      repoDir: tmp,
      target: "zh_mod.mjs",
      maxFileBytes: 500
    });
    assert.equal(zhPkt.markdown.includes("\uFFFD"), false);

    // 校验二轮回归：BOM 报告、~~~ 围栏隔离、加粗 **[P0]** 检出、正文含“已修复”不误豁免与 --verify= 空值拦截
    const trickyReport = path.join(tmp, "tricky-report.md");
    fs.writeFileSync(
      trickyReport,
      [
        "\uFEFF# 独立盲审报告",
        "- 总分: 70 / 100",
        "- 裁决: REJECT",
        "- 已核查文件: `scripts/auth.mjs`",
        "~~~markdown",
        "- [P0] `fenced.mjs:1` 代码围栏内样例不应计数",
        "~~~",
        "- **[P0]** `scripts/auth.mjs:42` 存在未处理已修复标记导致的回退漏洞"
      ].join("\n"),
      "utf8"
    );
    const trickyRes = verifyBlindAuditReport(trickyReport, {
      minScore: 80,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(trickyRes.status, "FAIL");
    assert.equal(trickyRes.openCounts.P0, 1);
    assert.equal(trickyRes.errors.some((e) => e.code === "evidence_missing"), false);

    const closedBomReport = path.join(tmp, "closed-bom.md");
    fs.writeFileSync(
      closedBomReport,
      [
        "\uFEFF# 独立盲审报告",
        "- 总分: 94 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `scripts/auth.mjs`",
        "~~~markdown",
        "- **[P0]** `fenced.mjs:1` 示例不应计数",
        "~~~",
        "- **[P0]** FIXED: `scripts/auth.mjs:42` 已在前一轮闭环",
        "| 级别 | 位置 | 状态 |",
        "| --- | --- | --- |",
        "| P1 | `scripts/auth.mjs:55` | 已修复 |"
      ].join("\n"),
      "utf8"
    );
    const closedRes = verifyBlindAuditReport(closedBomReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(closedRes.status, "PASS");
    assert.equal(closedRes.openCounts.P0, 0);
    assert.equal(closedRes.openCounts.P1, 0);

    const emptyVerifyCli = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "blind-audit.mjs"), "--verify="],
      { encoding: "utf8" }
    );
    assert.equal(emptyVerifyCli.status, 1);

    // 三轮回归：加粗闭合在冒号前（- **总分**: / - **裁决**:）与 Markdown ### P0/P1 分节标题不得误判拦截
    const boldHeadingReport = path.join(tmp, "bold-heading.md");
    fs.writeFileSync(
      boldHeadingReport,
      [
        "# 独立终审报告",
        "- **总分**: 91 / 100",
        "- **裁决**: APPROVE",
        "- **已核查文件**: `scripts/lib/scoring.mjs`, `tests/blind-audit.test.mjs`",
        "",
        "### P0（阻塞性致命漏洞）",
        "- 无",
        "",
        "### P1 重要缺陷清单",
        "- 无",
        "",
        "### P2（可改进建议）",
        "- **[P2]** `scripts/doctor.mjs:50` 示例说明可再细化"
      ].join("\n"),
      "utf8"
    );
    const boldHeadingRes = verifyBlindAuditReport(boldHeadingReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(boldHeadingRes.status, "PASS");
    assert.equal(boldHeadingRes.score, 91);
    assert.equal(boldHeadingRes.verdict, "APPROVE");
    assert.equal(boldHeadingRes.openCounts.P0, 0);
    assert.equal(boldHeadingRes.openCounts.P1, 0);
    assert.equal(boldHeadingRes.openCounts.P2, 1);

    // 四轮回归：中文标点【】/[] 开头缺陷必拦截、"- **[P0]** 无" 仍放行、--target 不拉无关 T0 测试
    const cnPunctReport = path.join(tmp, "cn-punct.md");
    fs.writeFileSync(
      cnPunctReport,
      [
        "# 独立终审报告",
        "- 总分: 65 / 100",
        "- 裁决: REJECT",
        "- 已核查文件: `src/a.mjs`",
        "- **[P0]** 【安全越权】 `src/a.mjs:10` 未校验租户边界",
        "- [P1] [认证] `src/a.mjs:22` token 失效逻辑缺失"
      ].join("\n"),
      "utf8"
    );
    const cnPunctRes = verifyBlindAuditReport(cnPunctReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(cnPunctRes.status, "FAIL");
    assert.equal(cnPunctRes.openCounts.P0, 1);
    assert.equal(cnPunctRes.openCounts.P1, 1);

    const noneAndClosedReport = path.join(tmp, "none-closed.md");
    fs.writeFileSync(
      noneAndClosedReport,
      [
        "# 独立终审报告",
        "- 总分: 92 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `src/a.mjs`",
        "- **[P0]** 无",
        "- **[P1]** 已修复：`src/a.mjs:22` 已补齐 token 校验"
      ].join("\n"),
      "utf8"
    );
    const noneClosedRes = verifyBlindAuditReport(noneAndClosedReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(noneClosedRes.status, "PASS");
    assert.equal(noneClosedRes.openCounts.P0, 0);
    assert.equal(noneClosedRes.openCounts.P1, 0);

    const targetRepo = makeTmpDir("tc-blind-target-");
    try {
      fs.mkdirSync(path.join(targetRepo, "src"), { recursive: true });
      fs.mkdirSync(path.join(targetRepo, "tests"), { recursive: true });
      fs.writeFileSync(path.join(targetRepo, "src", "foo.mjs"), "export const foo = (n) => n > 0;\n");
      fs.writeFileSync(path.join(targetRepo, "src", "bar.mjs"), "export const bar = (n) => n < 0;\n");
      fs.writeFileSync(
        path.join(targetRepo, "tests", "foo.test.mjs"),
        'import { foo } from "../src/foo.mjs";\ntest("foo", () => { expect(foo(1)).toBe(true); });\n'
      );
      fs.writeFileSync(
        path.join(targetRepo, "tests", "bar.test.mjs"),
        '// @T0\nimport { bar } from "../src/bar.mjs";\ntest("bar", () => { expect(bar(-1)).toBe(true); });\n'
      );
      const packet = generateBlindAuditPacket({ repoDir: targetRepo, target: "src/foo.mjs" });
      assert.equal(packet.testFiles.includes("tests/foo.test.mjs"), true);
      assert.equal(packet.testFiles.includes("tests/bar.test.mjs"), false);
    } finally {
      fs.rmSync(targetRepo, { recursive: true, force: true });
    }

    // 五轮回归：行内自闭合 ```inline_fence``` 绝不触发围栏吞掉开放 P0；表格零计数行 | P0 | 0 | 与 (L10-L20) 写法准确解析
    const inlineFenceBypass = path.join(tmp, "inline-fence-bypass.md");
    fs.writeFileSync(
      inlineFenceBypass,
      [
        "# 独立终审报告",
        "- 总分: 90 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `src/auth.mjs`",
        "```inline_fence``` 说明文字不应开启多行围栏",
        "- **[P0]** `src/auth.mjs:10` 存在真实越权漏洞"
      ].join("\n"),
      "utf8"
    );
    const inlineBypassRes = verifyBlindAuditReport(inlineFenceBypass, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(inlineBypassRes.status, "FAIL");
    assert.equal(inlineBypassRes.openCounts.P0, 1);

    const tableAndRangeReport = path.join(tmp, "table-and-range.md");
    fs.writeFileSync(
      tableAndRangeReport,
      [
        "# 独立终审报告",
        "- 总分: 88 / 100",
        "- 裁决: CONDITIONAL",
        "- 已核查文件: `src/a.mjs`",
        "| 级别 | 计数 | 状态 |",
        "| --- | --- | --- |",
        "| P0 | 0 | 清零 |",
        "| P1 | 无 | 已清零 |",
        "- **[P2]** `src/a.mjs` (L10-L20) 建议优化边界日志"
      ].join("\n"),
      "utf8"
    );
    const tableRangeRes = verifyBlindAuditReport(tableAndRangeReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(tableRangeRes.status, "PASS");
    assert.equal(tableRangeRes.openCounts.P0, 0);
    assert.equal(tableRangeRes.openCounts.P1, 0);
    assert.equal(tableRangeRes.openCounts.P2, 1);

    const rangeEvidenceReport = path.join(tmp, "range-evidence.md");
    fs.writeFileSync(
      rangeEvidenceReport,
      [
        "# 独立终审报告",
        "- 总分: 76 / 100",
        "- 裁决: REJECT",
        "- 已核查文件: `src/a.mjs`",
        "- **[P1]** `src/a.mjs` (L10-L20) 跨块污染未修复"
      ].join("\n"),
      "utf8"
    );
    const rangeEvidenceRes = verifyBlindAuditReport(rangeEvidenceReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(rangeEvidenceRes.status, "FAIL");
    assert.equal(rangeEvidenceRes.openCounts.P1, 1);
    assert.equal(rangeEvidenceRes.errors.some((e) => e.code === "evidence_missing"), false);

    // 六轮回归：源码含三反引号（```）时，数据包外层自动升级为 4+ 反引号动态围栏绝不提前闭合
    const fenceRepo = makeTmpDir("tc-blind-fence-");
    try {
      fs.mkdirSync(path.join(fenceRepo, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(fenceRepo, "src", "docgen.mjs"),
        [
          "export function renderSample() {",
          '  return "```markdown\\n# heading\\n```";',
          "}"
        ].join("\n"),
        "utf8"
      );
      const fencePacket = generateBlindAuditPacket({ repoDir: fenceRepo, target: "src/docgen.mjs" });
      assert.equal(fencePacket.markdown.includes("````text"), true);
      assert.equal(fencePacket.markdown.includes("````\n"), true);
    } finally {
      fs.rmSync(fenceRepo, { recursive: true, force: true });
    }

    // 七轮回归：表格含反引号 `FIXED` 不误判开放 P0；仅有 `obj.length` 伪路径时拦截 missing_audited_files
    const backtickClosedReport = path.join(tmp, "backtick-closed.md");
    fs.writeFileSync(
      backtickClosedReport,
      [
        "# 独立终审报告",
        "- 总分: 91 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `scripts/blind-audit.mjs`",
        "| 级别 | 位置 | 状态 |",
        "| --- | --- | --- |",
        "| P0 | `scripts/blind-audit.mjs:22` | `FIXED` |"
      ].join("\n"),
      "utf8"
    );
    const backtickClosedRes = verifyBlindAuditReport(backtickClosedReport, {
      minScore: 85,
      failOnP0: true,
      failOnP1: true
    });
    assert.equal(backtickClosedRes.status, "PASS");
    assert.equal(backtickClosedRes.openCounts.P0, 0);

    const fakePropReport = path.join(tmp, "fake-prop.md");
    fs.writeFileSync(
      fakePropReport,
      [
        "# 独立终审报告",
        "- 总分: 90 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: 审查时检查了 `obj.length` 和 `v3.0` 版本"
      ].join("\n"),
      "utf8"
    );
    const fakePropRes = verifyBlindAuditReport(fakePropReport, { minScore: 85 });
    assert.equal(fakePropRes.status, "FAIL");
    assert.equal(fakePropRes.errors.some((e) => e.code === "missing_audited_files"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.0 八轮盲审回归：tier2Mode 透传、Rust 内联测试保留源码线索与综述 - P0 说明行不误报缺失证据", () => {
  const tmp = makeTmpDir("tc-ba-r8-");
  try {
    // 1. tier2Mode: "strict" 必须透传到 blind-audit 内嵌测试审计
    fs.writeFileSync(
      path.join(tmp, "test-catalog.config.json"),
      JSON.stringify({ auditTests: { tier2Mode: "strict" } })
    );
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "AccountTest.java"),
      "import org.junit.jupiter.api.Test;\nclass AccountTest { @Test void emptyCase() { int x = 1; } }\n"
    );
    const t2Pkt = generateBlindAuditPacket({ repoDir: tmp, target: "src/AccountTest.java" });
    assert.equal(t2Pkt.testAudit.tier2Mode, "strict");
    assert.equal(t2Pkt.testAudit.status, "FAIL");
    assert.equal(t2Pkt.testAudit.errors >= 1, true);

    // 2. Rust 内联 #[cfg(test)] 文件作为 --target 时保留 sourceFiles 与 mutationHints
    fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[package]\nname = "pricing"\nversion = "0.1.0"\n');
    fs.writeFileSync(
      path.join(tmp, "src", "pricing.rs"),
      [
        "pub fn discount(price: i32) -> i32 {",
        "    if price >= 100 { price - 10 } else { price }",
        "}",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::*;",
        "    #[test]",
        "    fn test_discount() { assert_eq!(discount(100), 90); }",
        "}"
      ].join("\n")
    );
    const rsPkt = generateBlindAuditPacket({ repoDir: tmp, target: "src/pricing.rs" });
    assert.equal(rsPkt.sourceFiles.includes("src/pricing.rs"), true);
    assert.equal(rsPkt.testFiles.includes("src/pricing.rs"), true);
    assert.equal(rsPkt.mutationHints.some((h) => h.file === "src/pricing.rs"), true);
    assert.equal(rsPkt.markdown.includes("建议重点拷打的边界与逻辑变异锚点"), true);

    // 3. 综述列表行 `- P0 级别定义...` 不误报，同时真实格式 `- **[P0]**` / `- P0-1` / `- **P1**:` 精确捕获
    const noteReport = path.join(tmp, "note-only.md");
    fs.writeFileSync(
      noteReport,
      [
        "# 独立终审报告",
        "- 总分: 91 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `src/pricing.rs`",
        "## 级别说明",
        "- P0 级别定义：代表阻断级缺陷",
        "- P1 级别定义：代表重要逻辑缺陷",
        "## 问题清单",
        "- **[P0]** 无",
        "- **[P1]** 无"
      ].join("\n"),
      "utf8"
    );
    const noteRes = verifyBlindAuditReport(noteReport, { minScore: 85, failOnP0: true, failOnP1: true });
    assert.equal(noteRes.status, "PASS");
    assert.equal(noteRes.openCounts.P0, 0);
    assert.equal(noteRes.openCounts.P1, 0);

    const realFormatsReport = path.join(tmp, "real-formats.md");
    fs.writeFileSync(
      realFormatsReport,
      [
        "# 独立终审报告",
        "- 总分: 70 / 100",
        "- 裁决: REJECT",
        "- 已核查文件: `src/a.mjs`",
        "- **[P0]** `src/a.mjs:10` 越权访问",
        "- P0-1 `src/a.mjs:20` 二次问题",
        "- **P1**: `src/a.mjs:30` 缺边界校验"
      ].join("\n"),
      "utf8"
    );
    const realRes = verifyBlindAuditReport(realFormatsReport, { minScore: 85, failOnP0: true, failOnP1: true });
    assert.equal(realRes.openCounts.P0, 2);
    assert.equal(realRes.openCounts.P1, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3.1 盲审加固：禁止跨行借用兄弟行证据、--verify --repo 实盘核验幻觉证据、裁决矛盾检测与 --max-files 全量审计", () => {
  const tmp = makeTmpDir("tc-ba-v31-");
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "a.mjs"), "export const a = 1;\nexport const b = 2;\n");

    // 1. 紧邻兄弟列表项的 `[P2] src/a.mjs:1` 绝不能被上一行无行号的 `[P1]` 借走
    const borrowReport = path.join(tmp, "borrow.md");
    fs.writeFileSync(
      borrowReport,
      [
        "# 独立盲审报告",
        "- 总分: 88 / 100",
        "- 裁决: CONDITIONAL",
        "- 已核查文件: `src/a.mjs`",
        "- [P1] 未说明行号的逻辑漏洞",
        "- [P2] `src/a.mjs:1` 下一条列表项里的文件行号"
      ].join("\n"),
      "utf8"
    );
    const borrowRes = verifyBlindAuditReport(borrowReport, { minScore: 80, failOnP1: true });
    assert.equal(borrowRes.status, "FAIL");
    assert.equal(borrowRes.errors.some((e) => e.code === "evidence_missing"), true);

    // 2. --verify --repo 拦截不存在文件、越界路径、越界行号，及 APPROVE + P0/低分矛盾
    const hallucinatedReport = path.join(tmp, "hallucinated.md");
    fs.writeFileSync(
      hallucinatedReport,
      [
        "# 独立盲审报告",
        "- 总分: 75 / 100",
        "- 裁决: APPROVE",
        "- 已核查文件: `src/a.mjs`",
        "- [P0] `src/ghost.mjs:5` 不存在的文件",
        "- [P1] `src/a.mjs:99` 行号超出总行数",
        "- [P1] `../outside.mjs:1` 越界路径",
        "- [P2] `src/a.mjs:2` 合法真实行号"
      ].join("\n"),
      "utf8"
    );
    const cliVerify = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "blind-audit.mjs"),
        "--verify",
        hallucinatedReport,
        "--repo",
        tmp,
        "--min-score",
        "80",
        "--json"
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliVerify.status, 1);
    const parsedVerify = JSON.parse(cliVerify.stdout);
    const hallucinatedErrs = parsedVerify.errors.filter((e) => e.code === "hallucinated_evidence");
    assert.equal(hallucinatedErrs.length, 3);
    assert.equal(parsedVerify.errors.some((e) => e.code === "verdict_inconsistent"), true);

    // 3. --max-files 2 限制快照数并输出 truncatedFiles，但 auditTestFiles 仍全量审计所有关联测试
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "ba-max", type: "module" }));
    fs.writeFileSync(path.join(tmp, "src", "b.mjs"), "export const x = 1;\n");
    fs.writeFileSync(path.join(tmp, "src", "c.mjs"), "export const y = 2;\n");
    fs.writeFileSync(path.join(tmp, "tests", "t1.test.mjs"), 'test("ok1", () => { expect(val1).toBe(1); });\n');
    fs.writeFileSync(path.join(tmp, "tests", "t2.test.mjs"), 'test("ok2", () => { expect(val2).toBe(2); });\n');
    fs.writeFileSync(
      path.join(tmp, "tests", "t3.test.mjs"),
      '// @covers src/a.mjs\ntest("empty3", () => { const z = 1; void z; });\n'
    );
    const pkt = generateBlindAuditPacket({
      repoDir: tmp,
      changed: "src/a.mjs,src/b.mjs,src/c.mjs,tests/t1.test.mjs,tests/t2.test.mjs,tests/t3.test.mjs",
      maxFiles: 2
    });
    assert.equal(pkt.sourceFiles.length, 2);
    assert.equal(pkt.testFiles.length, 2);
    assert.equal(pkt.truncatedFiles, 2);
    assert.equal(pkt.testAudit.errors >= 1, true, "截断至前 2 个快照文件时，第 3 个关联测试 t3 仍应被 auditTestFiles 检出 FG01");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
