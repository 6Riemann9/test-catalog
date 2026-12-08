/**
 * 统一缺陷证据标签、健康度算分公式与放行门禁裁决模块。
 * 文档（bug-evidence-and-ci-governance.md）与校验脚本共享同一份权重模型，避免口径分歧。
 */

import fs from "node:fs";
import path from "node:path";

/** 7 类客观实证标签（禁止无证据凭空立项） */
export const EVIDENCE_TAGS = [
  "[E2E实锤]",
  "[Live实锤]",
  "[目视实锤]",
  "[手操实锤]",
  "[白盒实锤]",
  "[单测实锤]",
  "[静态检查]"
];

/** 默认健康分评分与门禁配置 */
export const DEFAULT_SCORING_CONFIG = {
  baseScore: 100,
  passThreshold: 80,
  blockOnP0: true,
  penalties: {
    P0: 25,
    P1: 7,
    P2: 2,
    P3: 0.5
  }
};

/**
 * 严格解析有限数值，禁止 null / false / "" / 数组 被 Number() 静默强转成 0 破坏门禁
 * @param {any} rawValue 待检值
 * @param {string} fieldLabel 字段名
 * @returns {number} 合法数字
 */
export function parseStrictFiniteNumber(rawValue, fieldLabel) {
  if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
    throw new Error(`Invalid ${fieldLabel} (${JSON.stringify(rawValue)}): must be a finite number.`);
  }
  return rawValue;
}

/**
 * 读取 JSON 文件并自动剥离 UTF-8 BOM
 * @param {string} filePath 文件绝对路径
 */
export function readJsonStrippingBom(filePath) {
  const rawText = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(rawText);
}

/**
 * 校验评分配置合法性：禁止 null/非对象/非数字、负数扣分权重、非法基准分或越界放行阈值
 * @param {any} raw 待校验原始 JSON 对象
 * @returns {typeof DEFAULT_SCORING_CONFIG} 校验并合并后的安全评分配置
 */
export function validateAndNormalizeScoringConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Scoring config must be a non-null JSON object.");
  }

  const baseScore =
    raw.baseScore === undefined
      ? DEFAULT_SCORING_CONFIG.baseScore
      : parseStrictFiniteNumber(raw.baseScore, "baseScore");
  if (baseScore <= 0) {
    throw new Error(`Invalid baseScore (${raw.baseScore}): must be a finite number > 0.`);
  }

  const passThreshold =
    raw.passThreshold === undefined
      ? DEFAULT_SCORING_CONFIG.passThreshold
      : parseStrictFiniteNumber(raw.passThreshold, "passThreshold");
  if (passThreshold < 0 || passThreshold > baseScore) {
    throw new Error(
      `Invalid passThreshold (${raw.passThreshold}): must be within [0, ${baseScore}].`
    );
  }

  const blockOnP0 =
    raw.blockOnP0 === undefined ? DEFAULT_SCORING_CONFIG.blockOnP0 : raw.blockOnP0;
  if (typeof blockOnP0 !== "boolean") {
    throw new Error(`Invalid blockOnP0 (${raw.blockOnP0}): must be a boolean.`);
  }

  const rawPenalties = raw.penalties === undefined ? {} : raw.penalties;
  if (!rawPenalties || typeof rawPenalties !== "object" || Array.isArray(rawPenalties)) {
    throw new Error("Invalid penalties: must be a plain object.");
  }

  const penalties = {};
  for (const level of ["P0", "P1", "P2", "P3"]) {
    const val =
      rawPenalties[level] === undefined
        ? DEFAULT_SCORING_CONFIG.penalties[level]
        : parseStrictFiniteNumber(rawPenalties[level], `penalties.${level}`);
    if (val < 0) {
      throw new Error(`Invalid penalties.${level} (${rawPenalties[level]}): must be >= 0.`);
    }
    penalties[level] = val;
  }

  return {
    baseScore,
    passThreshold,
    blockOnP0,
    penalties
  };
}

/**
 * 读取并校验健康分配置文件（若指定 --config 不存在或非法则直接抛错；否则尝试读取默认目录下的 test-catalog.config.json）
 * @param {string | null | undefined} explicitConfigPath 显式指定的配置文件路径
 * @param {string | null | undefined} fallbackDir 默认搜索目录（通常为 repo 根目录）
 * @returns {typeof DEFAULT_SCORING_CONFIG} 合并后的评分配置
 */
export function loadScoringConfig(explicitConfigPath, fallbackDir) {
  let targetPath = null;
  if (explicitConfigPath) {
    targetPath = path.resolve(explicitConfigPath);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Scoring config file not found: ${targetPath}`);
    }
  } else if (fallbackDir) {
    const candidate = path.join(path.resolve(fallbackDir), "test-catalog.config.json");
    if (fs.existsSync(candidate)) {
      targetPath = candidate;
    }
  }

  if (!targetPath) {
    return {
      ...DEFAULT_SCORING_CONFIG,
      penalties: { ...DEFAULT_SCORING_CONFIG.penalties }
    };
  }

  const raw = readJsonStrippingBom(targetPath);
  const targetScoring =
    raw && typeof raw === "object" && !Array.isArray(raw) && raw.scoring !== undefined
      ? raw.scoring
      : raw;
  return validateAndNormalizeScoringConfig(targetScoring);
}

/**
 * 计算应用健康度总分与放行决策（严格钳制到 [0, baseScore]）。
 * 若在严格或发版模式下证据链不完整（auditComplete === false），返回 INCOMPLETE 而非假绿 SHIP。
 * @param {{ P0: number, P1: number, P2: number, P3: number }} activeCounts 未关闭缺陷计数
 * @param {typeof DEFAULT_SCORING_CONFIG} config 评分配置
 * @param {boolean} auditComplete 证据盘点表是否存在有效已执行检查
 * @param {boolean} strictOrRelease 是否启用了 --strict 或 --release
 * @returns {{ computedHealthScore: number, rawPenalty: number, gateDecision: "SHIP" | "BLOCK" | "INCOMPLETE" }} 评分结果
 */
export function computeHealthScore(
  activeCounts,
  config = DEFAULT_SCORING_CONFIG,
  auditComplete = true,
  strictOrRelease = false
) {
  const counts = {
    P0: Math.max(0, Number(activeCounts?.P0 || 0)),
    P1: Math.max(0, Number(activeCounts?.P1 || 0)),
    P2: Math.max(0, Number(activeCounts?.P2 || 0)),
    P3: Math.max(0, Number(activeCounts?.P3 || 0))
  };

  const p = config.penalties;
  const rawPenalty = Number(
    (counts.P0 * p.P0 + counts.P1 * p.P1 + counts.P2 * p.P2 + counts.P3 * p.P3).toFixed(2)
  );
  const computedHealthScore = Math.min(
    config.baseScore,
    Math.max(0, Number((config.baseScore - rawPenalty).toFixed(1)))
  );

  let gateDecision = "SHIP";
  if ((config.blockOnP0 && counts.P0 > 0) || computedHealthScore < config.passThreshold) {
    gateDecision = "BLOCK";
  } else if (!auditComplete && strictOrRelease) {
    gateDecision = "INCOMPLETE";
  }

  return {
    computedHealthScore,
    rawPenalty,
    gateDecision
  };
}
