// @covers resources/worst-case-fixtures.ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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

test("generateLargeTextPayload 严格满足 <= targetBytes（含 32 字节小值与中文边界），非法值抛 RangeError", () => {
  const pSmall = generateLargeTextPayload(32, "中文");
  assert.equal(Buffer.byteLength(pSmall, "utf8") <= 32, true);
  assert.equal(Buffer.byteLength(pSmall, "utf8") > 0, true);
  assert.equal(pSmall.includes("\uFFFD"), false);

  const pMed = generateLargeTextPayload(128, "中文测试前缀🚀");
  assert.equal(Buffer.byteLength(pMed, "utf8") <= 128, true);
  assert.equal(pMed.includes("\uFFFD"), false);

  assert.throws(() => generateLargeTextPayload(0), RangeError);
  assert.throws(() => generateLargeTextPayload(NaN), RangeError);
  assert.throws(() => generateLargeTextPayload(-10), RangeError);
});

test("generateDeepNestedJson 与 generateScaleRecords 边界健壮性", () => {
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

  assert.deepEqual(generateScaleRecords(-5), []);
  const recsA = generateScaleRecords(50, 1000);
  const recsB = generateScaleRecords(50, 1000);
  assert.deepEqual(recsA, recsB);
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

  // 经过完整事件循环迭代让出调度权，确认仍未满足人数前 2 个协程不会提前越过栅栏
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ["w1-before", "w2-before"]);

  const p3 = (async () => {
    events.push("w3-before");
    await barrier.arrive();
    events.push("w3-after");
  })();

  await Promise.all([p1, p2, p3]);
  assert.equal(events.filter((e) => e.endsWith("-after")).length, 3);
});

test("removeJunctionOrSymlinkSafely 正确清理真实链接、悬空软链，并拒绝误删真实目录", async (t) => {
  assert.equal(EXTREME_STRINGS.empty, "");
  assert.equal(makeRepeatedMessages("好", 4).length, 4);
  assert.equal(SECURITY_PAYLOADS.prototypePollution.length >= 3, true);
  assert.equal(SECURITY_PAYLOADS.sqlAndTemplateInjection.length >= 3, true);
  assert.equal(SECURITY_PAYLOADS.windowsReservedNames.includes("CON"), true);
  assert.equal(FAKE_SECRETS.bearerHeader.includes("dummy-test-fixture-token"), true);
  assert.equal(CORRUPT_DATA.utf8BomJson.startsWith("\uFEFF"), true);

  const tmpDir = createIsolatedTempDir("tc-iso-test-");
  try {
    const realDir = path.join(tmpDir, "real-folder");
    fs.mkdirSync(realDir, { recursive: true });
    const realFile = path.join(realDir, "keep.txt");
    fs.writeFileSync(realFile, "ok");

    // 1. 拒绝删除普通真实目录
    assert.throws(() => removeJunctionOrSymlinkSafely(realDir), /Refusing to unlink non-symlink/);
    assert.equal(fs.existsSync(realFile), true);

    // 2. 不存在的路径安全返回 false
    assert.equal(removeJunctionOrSymlinkSafely(path.join(tmpDir, "non-existent")), false);

    // 3. 测试真实与悬空符号链接清理（Windows 若无 Developer Mode 权限创建文件 symlink 则用 junction 测目录联接点）
    const linkDir = path.join(tmpDir, "link-to-real");
    try {
      fs.symlinkSync(realDir, linkDir, os.platform() === "win32" ? "junction" : "dir");
      assert.equal(removeJunctionOrSymlinkSafely(linkDir), true);
      // 卸载链接后必须毫发无伤保留真实目标内容
      assert.equal(fs.existsSync(realFile), true);

      // 悬空链接测试（仅 POSIX 或有权限创建悬空 file/dir symlink 时测）
      const danglingLink = path.join(tmpDir, "dangling-link");
      fs.symlinkSync(path.join(tmpDir, "missing-target"), danglingLink, os.platform() === "win32" ? "junction" : "dir");
      assert.equal(removeJunctionOrSymlinkSafely(danglingLink), true);
      assert.throws(() => fs.lstatSync(danglingLink));
    } catch (err) {
      if (err && err.code === "EPERM") {
        t.diagnostic("当前 Windows 账户无符号链接创建权限，跳过文件 symlink 分支。");
      } else {
        throw err;
      }
    }
  } finally {
    await cleanupTempDirWithRetry(tmpDir);
    assert.equal(fs.existsSync(tmpDir), false);
  }
});

test("worst-case-payloads.json v3.1 安全占位格式（无真实密钥前缀）与完整边界载荷", () => {
  const payloadUrl = new URL("../resources/worst-case-payloads.json", import.meta.url);
  const data = JSON.parse(fs.readFileSync(payloadUrl, "utf8"));
  assert.equal(data.version, "3.1.0");
  assert.deepEqual(Object.keys(data.fakeSecrets), [
    "openaiStylePlaceholder",
    "githubPatPlaceholder",
    "awsAccessKeyPlaceholder",
    "bearerPlaceholder",
    "pemBlockPlaceholder"
  ]);
  const joinedSecrets = Object.values(data.fakeSecrets).join("\n");
  assert.equal(/\bsk-proj-|\bghp_|\bAKIA[0-9A-Z]{16}/.test(joinedSecrets), false);
  assert.equal(joinedSecrets.includes("dummy-test-fixture-"), true);
  assert.equal(Array.isArray(data.prototypePollution) && data.prototypePollution.length >= 3, true);
  assert.equal(Array.isArray(data.windowsReservedNames) && data.windowsReservedNames.includes("CON"), true);
});
