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
 * 读取并合并健康分配置文件（若指定 --config 不存在则直接报错；否则尝试读取默认目录下的 test-catalog.config.json）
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

  const raw = JSON.parse(fs.readFileSync(targetPath, "utf8"));
  const merged = {
    baseScore: Number.isFinite(raw.baseScore) ? raw.baseScore : DEFAULT_SCORING_CONFIG.baseScore,
    passThreshold: Number.isFinite(raw.passThreshold)
      ? raw.passThreshold
      : DEFAULT_SCORING_CONFIG.passThreshold,
    blockOnP0: typeof raw.blockOnP0 === "boolean" ? raw.blockOnP0 : DEFAULT_SCORING_CONFIG.blockOnP0,
    penalties: {
      P0: Number.isFinite(raw?.penalties?.P0) ? raw.penalties.P0 : DEFAULT_SCORING_CONFIG.penalties.P0,
      P1: Number.isFinite(raw?.penalties?.P1) ? raw.penalties.P1 : DEFAULT_SCORING_CONFIG.penalties.P1,
      P2: Number.isFinite(raw?.penalties?.P2) ? raw.penalties.P2 : DEFAULT_SCORING_CONFIG.penalties.P2,
      P3: Number.isFinite(raw?.penalties?.P3) ? raw.penalties.P3 : DEFAULT_SCORING_CONFIG.penalties.P3
    }
  };
  return merged;
}

/**
 * 计算应用健康度总分与放行决策。
 * 若在严格或发版模式下证据链为空（auditComplete === false），返回 INCOMPLETE 而非假绿 100 分 SHIP。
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
    P0: Number(activeCounts?.P0 || 0),
    P1: Number(activeCounts?.P1 || 0),
    P2: Number(activeCounts?.P2 || 0),
    P3: Number(activeCounts?.P3 || 0)
  };

  const p = config.penalties;
  const rawPenalty = Number(
    (counts.P0 * p.P0 + counts.P1 * p.P1 + counts.P2 * p.P2 + counts.P3 * p.P3).toFixed(2)
  );
  const computedHealthScore = Math.max(0, Number((config.baseScore - rawPenalty).toFixed(1)));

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
