import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  cleanupTempDirWithRetry,
  CORRUPT_DATA,
  createIsolatedTempDir,
  createRaceBarrier,
  EXTREME_STRINGS,
  FAKE_SECRETS,
  generateDeepNestedJson,
  generateLargeTextPayload,
  generateScaleRecords,
  makeRepeatedMessages,
  removeJunctionOrSymlinkSafely,
  SECURITY_PAYLOADS
} from "../resources/worst-case-fixtures.ts";

test("generateLargeTextPayload 严格按 UTF-8 字节上限安全截断且绝不产生乱码字符 (D-13)", () => {
  const payload = generateLargeTextPayload(128, "中文测试前缀🚀");
  const byteLen = Buffer.byteLength(payload, "utf8");
  assert.equal(byteLen <= 128, true, `期望 <= 128 字节，实测为 ${byteLen}`);
  assert.equal(byteLen >= 64, true);
  assert.equal(payload.includes("\uFFFD"), false);
});

test("generateDeepNestedJson 可准确构造并解析指定嵌套深度", () => {
  const raw = generateDeepNestedJson(24);
  const parsed = JSON.parse(raw);
  let cur = parsed;
  let depth = 0;
  while (cur && typeof cur === "object" && "node" in cur) {
    depth += 1;
    cur = cur.node;
  }
  assert.equal(depth, 24);
  assert.equal(cur, "leaf");
});

test("createRaceBarrier 阻塞并发协程直到全员到齐才同时唤醒", async () => {
  const barrier = createRaceBarrier(3);
  const events = [];

  const p1 = (async () => {
    events.push("w1-before");
    await barrier.arrive();
    events.push("w1-after");
  })();
  const p2 = (async () => {
    events.push("w2-before");
    await barrier.arrive();
    events.push("w2-after");
  })();

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["w1-before", "w2-before"]);

  const p3 = (async () => {
    events.push("w3-before");
    await barrier.arrive();
    events.push("w3-after");
  })();

  await Promise.all([p1, p2, p3]);
  assert.equal(events.filter((e) => e.endsWith("-after")).length, 3);
});

test("极值夹具常量、万级数据集确定性与安全清理函数可用性验证", async () => {
  assert.equal(EXTREME_STRINGS.empty, "");
  assert.equal(makeRepeatedMessages("好", 4).length, 4);
  assert.equal(SECURITY_PAYLOADS.prototypePollution.length >= 3, true);
  assert.equal(SECURITY_PAYLOADS.sqlAndTemplateInjection.length >= 3, true);
  assert.equal(SECURITY_PAYLOADS.windowsReservedNames.includes("CON"), true);
  assert.equal(FAKE_SECRETS.bearerHeader.includes("dummy-test-fixture-token"), true);
  assert.equal(CORRUPT_DATA.utf8BomJson.startsWith("\uFEFF"), true);

  const recsA = generateScaleRecords(50, 1000);
  const recsB = generateScaleRecords(50, 1000);
  assert.deepEqual(recsA, recsB);
  assert.equal(JSON.stringify(recsA).includes("workbench_split_sync"), false);

  const tmpDir = createIsolatedTempDir("tc-iso-test-");
  const realDir = path.join(tmpDir, "real-folder");
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, "keep.txt"), "ok");

  assert.throws(() => removeJunctionOrSymlinkSafely(realDir), /Refusing to unlink non-symlink/);
  assert.equal(fs.existsSync(path.join(realDir, "keep.txt")), true);

  await cleanupTempDirWithRetry(tmpDir);
  assert.equal(fs.existsSync(tmpDir), false);
});
