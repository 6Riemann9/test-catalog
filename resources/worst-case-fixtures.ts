import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 常见 UI 与业务边界测试极值字符串集合 */
export const EXTREME_STRINGS = {
  empty: "",
  whitespaceOnly: "   \t\r\n  ",
  longCommand:
    "git commit --amend --no-edit && npm --prefix packages/core run test:integration -- --reporter=spec --grep=extremely-long-command-prefix-truncation-expand-boundary-verification-1234567890",
  longUrl:
    "https://example.invalid/very/long/unbreakable/path/segment/alpha/beta/gamma/delta/epsilon/zeta/eta/theta/iota/kappa/lambda/mu/nu/xi/omicron/pi/rho/sigma/tau?query=overflow_check_1234567890",
  unicodeMix: "中文标题🚀混合English\u200B零宽\u202E控制符RTL_end",
  nulByteString: "safe_prefix\0injected_tail",
  cjkAndSpacesPath: "测试目录 含空格/子模块 (v2)/说明 文档.md",
  jsonLookalikeText: '{"broken": true, "type": "assistant_tool_preview", '
} as const;

/** 生成连续重复的短文本序列，专门检测编辑/重试/分叉时因文本首匹配引发的锚点错位 */
export function makeRepeatedMessages(text = "继续", count = 5): string[] {
  return Array.from({ length: Math.max(1, count) }, () => text);
}

/** 安全边界、HTML 清洗与非法输入验证载荷（不含真实攻击行为） */
export const SECURITY_PAYLOADS = {
  htmlSanitizeBypass: [
    "<script></script/x><meta http-equiv=\"&#114;efresh\" content=\"0;url=https://evil.invalid\">",
    "<img src=x onerror=\"window.__xss_hit=1\">",
    "<a href=\"javascript:alert(1)\">click</a>",
    "<svg onload=\"eval('1+1')\">"
  ],
  pathTraversal: [
    "../outside-secret.txt",
    "..\\..\\Windows\\System32\\drivers\\etc\\hosts",
    "subdir/../../outside/target.ts",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "foo\0bar.txt"
  ],
  invalidIdentifiers: {
    ports: [-1, 0, 65536, 99999, NaN, Infinity],
    cronExpressions: ["* * *", "61 * * * *", "not-a-cron", "* * * * * *", ""],
    providerIdsWithSlash: ["vendor/sub/nested", "../escape", "bad space id"]
  }
} as const;

/**
 * 脱敏与隐私泄漏检查用假凭据夹具。
 * 故意使用安全测试标记前缀，避免命中远端密钥扫描规则，同时验证脱敏逻辑对常见键名/凭据形态生效。
 */
export const FAKE_SECRETS = {
  bearerHeader: "Authorization: Bearer dummy-test-fixture-token-9876543210-not-real",
  envAssignment: "APP_TEST_API_KEY=dummy_test_secret_value_0123456789abcdef",
  jsonCredentialField: '{"apiKey":"dummy-fixture-secret-0000-1111-2222-3333","password":"fixture-pass-word"}',
  pemBlock:
    "-----BEGIN TEST FIXTURE PRIVATE KEY-----\nTEST_FIXTURE_ONLY_NOT_REAL_KEY_MATERIAL\n-----END TEST FIXTURE PRIVATE KEY-----"
} as const;

/** 损坏数据与大规模载荷生成器 */
export const CORRUPT_DATA = {
  malformedJson: '{"schema": 1, "items": [1, 2, ',
  utf8BomJson: "\uFEFF{\"ok\": true, \"bomStripped\": true}",
  truncatedJsonl: [
    '{"type":"session","id":"s-1","version":1}',
    '{"type":"message","role":"user","text":"valid line"}',
    '{"type":"message","role":"assistant","text":"truncated_without_closing'
  ].join("\n")
} as const;

/** 生成指定字节大小的文本内容（用于验证 Diff 截断、大文件上传或滚动虚拟化上限） */
export function generateLargeTextPayload(targetBytes: number, linePrefix = "payload-line"): string {
  const safeBytes = Math.max(64, targetBytes);
  const sampleLine = `${linePrefix}: 0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n`;
  const repeatCount = Math.ceil(safeBytes / Buffer.byteLength(sampleLine, "utf8"));
  return sampleLine.repeat(repeatCount).slice(0, safeBytes);
}

export interface ScaleFixtureRecord {
  id: string;
  title: string;
  cwd: string;
  text: string;
  updatedAtMs: number;
}

/** 确定性生成万级中英文混合数据记录，供搜索 p95、分页与虚拟滚动性能基准使用 */
export function generateScaleRecords(count = 10_000, baseTimeMs = 1_760_000_000_000): ScaleFixtureRecord[] {
  const topics = [
    "索引性能优化",
    "流水线诊断",
    "自动化巡检任务",
    "审批沙箱护栏",
    "workbench_split_sync",
    "checkpoint_restore_flow"
  ];
  const out: ScaleFixtureRecord[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const topic = topics[i % topics.length];
    const token = `signature_token_${i % 250}`;
    const modTag = `模块_${i % 120}`;
    out[i] = {
      id: `rec-${String(i).padStart(6, "0")}`,
      title: `${topic} #${i} (${modTag})`,
      cwd: `/workspace/project-${i % 12}`,
      text: `Record ${i}: ${topic} ${token} ${modTag} validation baseline entry.`,
      updatedAtMs: baseTimeMs - i * 1000
    };
  }
  return out;
}

/** 创建隔离临时工作目录（绝不触碰用户真实配置与工作区） */
export function createIsolatedTempDir(prefix = "test-catalog-iso-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 兼容 Windows 文件句柄短时占用的重试删除辅助函数 */
export async function cleanupTempDirWithRetry(targetDir: string, maxRetries = 8): Promise<void> {
  if (!targetDir || !fs.existsSync(targetDir)) return;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!retryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
    }
  }
}
