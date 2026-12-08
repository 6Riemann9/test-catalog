/**
 * 统一项目配置加载与严格校验模块（test-catalog.config.json）。
 * - 100% 向下兼容 v2.1 扁平评分配置，同时支持 v3.0 的 scoring / adapters / auditTests / mutation 分组配置
 * - 禁止静默吞掉非法字段：无效正则、负数阈值或类型错误直接抛出明确异常
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SCORING_CONFIG,
  parseStrictFiniteNumber,
  readJsonStrippingBom,
  validateAndNormalizeScoringConfig
} from "./scoring.mjs";

const VALID_AUDIT_RULE_RE = /^FG0[1-7]$/i;

/** 默认完整项目配置 */
export const DEFAULT_PROJECT_CONFIG = {
  scoring: {
    ...DEFAULT_SCORING_CONFIG,
    penalties: { ...DEFAULT_SCORING_CONFIG.penalties }
  },
  adapters: [],
  auditTests: {
    ignoreRules: [],
    ignorePaths: [],
    maxMockToAssertRatio: 1.5,
    minAssertsPerTest: 1,
    tier2Mode: "warn"
  },
  mutation: {
    maxMutants: 15,
    minScore: 60,
    timeoutMs: null,
    excludePaths: []
  }
};

function assertPlainObject(val, label) {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new Error(`Invalid ${label}: must be a plain JSON object.`);
  }
}

function assertStringArray(val, label) {
  if (val === undefined) return [];
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
    throw new Error(`Invalid ${label}: must be an array of strings.`);
  }
  return val.map((x) => x.trim()).filter(Boolean);
}

function assertOptionalCommand(val, label) {
  if (val === undefined || val === null) return null;
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`Invalid ${label}: must be a non-empty command string.`);
  }
  return val.trim();
}

/**
 * 校验单个自定义语言/框架适配器配置
 * @param {any} rawAdapter 原始适配器对象
 * @param {number} index 索引位置
 */
function validateAdapter(rawAdapter, index) {
  assertPlainObject(rawAdapter, `adapters[${index}]`);
  if (typeof rawAdapter.name !== "string" || !rawAdapter.name.trim()) {
    throw new Error(`Invalid adapters[${index}].name: must be a non-empty string.`);
  }

  const rawExts = assertStringArray(rawAdapter.extensions, `adapters[${index}].extensions`);
  const extensions = rawExts.map((ext) => {
    const clean = ext.toLowerCase();
    return clean.startsWith(".") ? clean : `.${clean}`;
  });

  let testPattern = null;
  if (rawAdapter.testPattern !== undefined && rawAdapter.testPattern !== null) {
    if (typeof rawAdapter.testPattern !== "string" || !rawAdapter.testPattern.trim()) {
      throw new Error(`Invalid adapters[${index}].testPattern: must be a non-empty regex string.`);
    }
    try {
      new RegExp(rawAdapter.testPattern, "i");
    } catch (err) {
      throw new Error(
        `Invalid adapters[${index}].testPattern ("${rawAdapter.testPattern}"): ${err?.message || err}`
      );
    }
    testPattern = rawAdapter.testPattern;
  }

  const unitCommand = assertOptionalCommand(rawAdapter.unitCommand, `adapters[${index}].unitCommand`);
  const e2eCommand = assertOptionalCommand(rawAdapter.e2eCommand, `adapters[${index}].e2eCommand`);
  const staticCommand = assertOptionalCommand(
    rawAdapter.staticCommand,
    `adapters[${index}].staticCommand`
  );
  const mutationCommand = assertOptionalCommand(
    rawAdapter.mutationCommand,
    `adapters[${index}].mutationCommand`
  );

  if (extensions.length === 0 && !testPattern) {
    throw new Error(
      `Invalid adapters[${index}] ("${rawAdapter.name}"): must specify extensions or testPattern.`
    );
  }

  return {
    name: rawAdapter.name.trim(),
    extensions,
    testPattern,
    unitCommand,
    e2eCommand,
    staticCommand,
    mutationCommand
  };
}

/**
 * 校验并规范化完整项目配置
 * @param {any} raw 原始解析后的 JSON 配置
 * @returns {typeof DEFAULT_PROJECT_CONFIG} 规范化配置对象
 */
export function validateAndNormalizeConfig(raw) {
  assertPlainObject(raw, "config");

  // 1. 评分配置：优先读取 raw.scoring，若不存在则向下兼容顶层扁平字段
  let scoringInput = {};
  if (raw.scoring !== undefined) {
    scoringInput = raw.scoring;
  } else {
    for (const key of ["baseScore", "passThreshold", "blockOnP0", "penalties"]) {
      if (raw[key] !== undefined) {
        scoringInput[key] = raw[key];
      }
    }
  }
  const scoring = validateAndNormalizeScoringConfig(scoringInput);

  // 2. 自定义适配器
  let adapters = [];
  if (raw.adapters !== undefined) {
    if (!Array.isArray(raw.adapters)) {
      throw new Error("Invalid adapters: must be an array.");
    }
    adapters = raw.adapters.map((item, idx) => validateAdapter(item, idx));
  }

  // 3. 反假绿静态审计配置
  const rawAudit = raw.auditTests === undefined ? {} : raw.auditTests;
  assertPlainObject(rawAudit, "auditTests");
  const ignoreRules = assertStringArray(rawAudit.ignoreRules, "auditTests.ignoreRules").map((r) => {
    const up = r.toUpperCase();
    if (!VALID_AUDIT_RULE_RE.test(up)) {
      throw new Error(`Invalid auditTests.ignoreRules entry "${r}": expected FG01..FG07.`);
    }
    return up;
  });
  const ignorePaths = assertStringArray(rawAudit.ignorePaths, "auditTests.ignorePaths").map((p) =>
    p.replace(/\\/g, "/")
  );
  const maxMockToAssertRatio =
    rawAudit.maxMockToAssertRatio === undefined
      ? DEFAULT_PROJECT_CONFIG.auditTests.maxMockToAssertRatio
      : parseStrictFiniteNumber(rawAudit.maxMockToAssertRatio, "auditTests.maxMockToAssertRatio");
  if (maxMockToAssertRatio < 0) {
    throw new Error(
      `Invalid auditTests.maxMockToAssertRatio (${rawAudit.maxMockToAssertRatio}): must be >= 0.`
    );
  }
  const minAssertsPerTest =
    rawAudit.minAssertsPerTest === undefined
      ? DEFAULT_PROJECT_CONFIG.auditTests.minAssertsPerTest
      : parseStrictFiniteNumber(rawAudit.minAssertsPerTest, "auditTests.minAssertsPerTest");
  if (minAssertsPerTest < 0) {
    throw new Error(
      `Invalid auditTests.minAssertsPerTest (${rawAudit.minAssertsPerTest}): must be >= 0.`
    );
  }
  let tier2Mode = DEFAULT_PROJECT_CONFIG.auditTests.tier2Mode;
  if (rawAudit.tier2Mode !== undefined) {
    if (rawAudit.tier2Mode !== "warn" && rawAudit.tier2Mode !== "strict") {
      throw new Error(
        `Invalid auditTests.tier2Mode (${JSON.stringify(rawAudit.tier2Mode)}): expected "warn" or "strict".`
      );
    }
    tier2Mode = rawAudit.tier2Mode;
  }

  // 4. 微变异探针配置
  const rawMut = raw.mutation === undefined ? {} : raw.mutation;
  assertPlainObject(rawMut, "mutation");
  const maxMutants =
    rawMut.maxMutants === undefined
      ? DEFAULT_PROJECT_CONFIG.mutation.maxMutants
      : parseStrictFiniteNumber(rawMut.maxMutants, "mutation.maxMutants");
  if (!Number.isInteger(maxMutants) || maxMutants < 1) {
    throw new Error(`Invalid mutation.maxMutants (${rawMut.maxMutants}): must be an integer >= 1.`);
  }
  const minScore =
    rawMut.minScore === undefined
      ? DEFAULT_PROJECT_CONFIG.mutation.minScore
      : parseStrictFiniteNumber(rawMut.minScore, "mutation.minScore");
  if (minScore < 0 || minScore > 100) {
    throw new Error(`Invalid mutation.minScore (${rawMut.minScore}): must be within [0, 100].`);
  }
  let timeoutMs = DEFAULT_PROJECT_CONFIG.mutation.timeoutMs;
  if (rawMut.timeoutMs !== undefined && rawMut.timeoutMs !== null) {
    const t = parseStrictFiniteNumber(rawMut.timeoutMs, "mutation.timeoutMs");
    if (t <= 0) {
      throw new Error(`Invalid mutation.timeoutMs (${rawMut.timeoutMs}): must be > 0 or null.`);
    }
    timeoutMs = Math.round(t);
  }
  const excludePaths = assertStringArray(rawMut.excludePaths, "mutation.excludePaths").map((p) =>
    p.replace(/\\/g, "/")
  );

  return {
    scoring,
    adapters,
    auditTests: {
      ignoreRules,
      ignorePaths,
      maxMockToAssertRatio,
      minAssertsPerTest,
      tier2Mode
    },
    mutation: {
      maxMutants,
      minScore,
      timeoutMs,
      excludePaths
    }
  };
}

/**
 * 读取项目配置文件（优先显式路径，其次目标仓库根目录下的 test-catalog.config.json）
 * @param {string | null | undefined} explicitConfigPath 显式配置文件路径
 * @param {string | null | undefined} fallbackDir 默认搜索目录
 * @returns {typeof DEFAULT_PROJECT_CONFIG & { configPath: string | null }} 规范化配置与来源路径
 */
export function loadProjectConfig(explicitConfigPath, fallbackDir) {
  let targetPath = null;
  if (explicitConfigPath) {
    targetPath = path.resolve(explicitConfigPath);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Config file not found: ${targetPath}`);
    }
  } else if (fallbackDir) {
    const candidate = path.join(path.resolve(fallbackDir), "test-catalog.config.json");
    if (fs.existsSync(candidate)) {
      targetPath = candidate;
    }
  }

  if (!targetPath) {
    return {
      scoring: {
        ...DEFAULT_PROJECT_CONFIG.scoring,
        penalties: { ...DEFAULT_PROJECT_CONFIG.scoring.penalties }
      },
      adapters: [],
      auditTests: {
        ...DEFAULT_PROJECT_CONFIG.auditTests,
        ignoreRules: [],
        ignorePaths: []
      },
      mutation: {
        ...DEFAULT_PROJECT_CONFIG.mutation,
        excludePaths: []
      },
      configPath: null
    };
  }

  const raw = readJsonStrippingBom(targetPath);
  return {
    ...validateAndNormalizeConfig(raw),
    configPath: targetPath
  };
}
