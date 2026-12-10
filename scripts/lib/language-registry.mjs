/**
 * 跨语言元数据、Tier 1/2 支持分级、自定义适配器匹配与原生工具推荐的单一真相源。
 */

import fs from "node:fs";
import path from "node:path";

/** Tier 1 深度支持语言：全量 FG01–FG07 强门禁阻断 + 增量微变异 */
export const TIER1_AUDIT_LANGUAGES = new Set(["js", "ts", "python", "go", "rust"]);

/** 可参与微变异与盲审代码线索抽取的源码扩展名正则 */
export const CODE_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyw|go|rs|java|kt|kts|cs|php|rb|swift|dart|c|cc|cpp|cxx|h|hpp|hh)$/i;

/** 供 doctor 分级的 Tier 1 技术栈名称集合 */
export const TIER1_STACKS = new Set([
  "Node.js",
  "TypeScript",
  "Frontend Web UI",
  "Desktop UI",
  "Playwright E2E",
  "Cypress E2E",
  "Vitest",
  "Jest",
  "Mocha",
  "AVA",
  "Bun Test",
  "Deno Test",
  "Python",
  "Go",
  "Rust (Cargo)"
]);

/** 非语言运行时类基础设施栈名称 */
export const INFRA_STACKS = new Set(["Docker"]);

/** Tier 2 技术栈原生分析/变异工具建议映射 */
export const TIER2_NATIVE_HINTS = {
  "Java / Kotlin": "PITest (mvn pitest:mutationCoverage / ./gradlew pitest) + SpotBugs / ErrorProne",
  "C# / .NET": "Stryker.NET (dotnet stryker) + Roslyn Analyzers",
  PHP: "Infection (vendor/bin/infection) + PHPStan / Psalm",
  Ruby: "Mutant + RuboCop",
  Swift: "SwiftLint + swift test",
  Dart: "dart analyze",
  "Flutter / Dart": "flutter analyze",
  "C / C++": "clang-tidy + AddressSanitizer / UBSan"
};

/**
 * 识别文件路径对应的语言标识与词法族别
 * @param {string} filePath 文件路径
 * @returns {{ language: string, family: "c-like" | "hash-lang" }} 语言识别结果
 */
export function detectLanguageFamily(filePath) {
  const lower = String(filePath || "").toLowerCase();
  if (/\.(?:py|pyw)$/.test(lower)) return { language: "python", family: "hash-lang" };
  if (/\.rb$/.test(lower)) return { language: "ruby", family: "hash-lang" };
  if (/\.(?:ts|tsx|mts|cts)$/.test(lower)) return { language: "ts", family: "c-like" };
  if (/\.(?:js|jsx|mjs|cjs)$/.test(lower)) return { language: "js", family: "c-like" };
  if (/\.go$/.test(lower)) return { language: "go", family: "c-like" };
  if (/\.rs$/.test(lower)) return { language: "rust", family: "c-like" };
  if (/\.java$/.test(lower)) return { language: "java", family: "c-like" };
  if (/\.(?:kt|kts)$/.test(lower)) return { language: "kotlin", family: "c-like" };
  if (/\.cs$/.test(lower)) return { language: "csharp", family: "c-like" };
  if (/\.php$/.test(lower)) return { language: "php", family: "c-like" };
  if (/\.(?:c|cc|cpp|cxx|h|hpp|hh)$/.test(lower)) return { language: "cpp", family: "c-like" };
  if (/\.swift$/.test(lower)) return { language: "swift", family: "c-like" };
  if (/\.dart$/.test(lower)) return { language: "dart", family: "c-like" };
  return { language: "unknown", family: "c-like" };
}

/**
 * 返回语言对应的静态审计支持级别（"tier1" 强门禁 | "tier2" 启发式）
 * @param {string} language 词法分析器识别出的语言标识
 * @returns {"tier1" | "tier2"} 支持级别
 */
export function getLanguageSupportTier(language) {
  return TIER1_AUDIT_LANGUAGES.has(language) ? "tier1" : "tier2";
}

/**
 * 统一判断文件是否匹配自定义适配器（testPattern + extensions 组合语义）
 * @param {{ extensions?: string[], testPattern?: string | null }} adapter 适配器配置
 * @param {RegExp | null} compiledRe 预编译正则
 * @param {string} relPath 仓库相对路径
 * @param {boolean} requireTestShapeWhenExtOnly 仅指定 extensions 且无 testPattern 时，是否要求命中测试路径命名
 * @returns {boolean} 是否命中
 */
export function matchesAdapterRule(adapter, compiledRe, relPath, requireTestShapeWhenExtOnly = false) {
  const lower = String(relPath || "").toLowerCase();
  const hasExts = Array.isArray(adapter?.extensions) && adapter.extensions.length > 0;
  const extOk = hasExts ? adapter.extensions.some((ext) => lower.endsWith(ext)) : false;
  const re = compiledRe ?? (adapter?.testPattern ? new RegExp(adapter.testPattern, "i") : null);
  const patOk = re ? re.test(relPath) : false;

  if (re && hasExts) return patOk && extOk;
  if (re) return patOk;
  if (hasExts) {
    if (!extOk) return false;
    if (!requireTestShapeWhenExtOnly) return true;
    return (
      /(?:^|\/)(?:tests?|specs?|e2e|integration)\//i.test(relPath) ||
      /(?:[._-](?:test|spec)|(?:Tests?|Spec))\.[^/]+$/i.test(relPath)
    );
  }
  return false;
}

/**
 * 根据仓库扫描技术栈推断默认的原生全量变异工具命令
 * @param {{ stacks?: string[], repoDir?: string }} recon 仓库盘点结果
 * @returns {string} 推荐命令
 */
export function inferFallbackNativeMutationTool(recon) {
  const stacks = recon?.stacks || [];
  if (stacks.includes("Python")) return "mutmut run";
  if (stacks.includes("Rust (Cargo)")) return "cargo mutants";
  if (stacks.includes("Go")) return "gremlins unleash";
  if (stacks.includes("Java / Kotlin")) {
    const repoDir = recon?.repoDir || process.cwd();
    const hasGradle =
      fs.existsSync(path.join(repoDir, "build.gradle")) ||
      fs.existsSync(path.join(repoDir, "build.gradle.kts"));
    return hasGradle ? "./gradlew pitest" : "mvn pitest:mutationCoverage";
  }
  if (stacks.includes("C# / .NET")) return "dotnet stryker";
  if (stacks.includes("PHP")) {
    return process.platform === "win32" ? "vendor\\bin\\infection.bat" : "vendor/bin/infection";
  }
  if (stacks.includes("Ruby")) return "bundle exec mutant";
  return "npx stryker run";
}

/**
 * 对技术栈进行 Tier 1 / Tier 2 / Infra 分类并生成原生工具建议
 * @param {string[]} stacks 技术栈列表
 * @param {Array<{ name?: string, staticCommand?: string | null, mutationCommand?: string | null }>} adapters 自定义适配器
 */
export function classifyStacksAndHints(stacks, adapters = []) {
  const tier1 = [];
  const tier2 = [];
  const infra = [];
  const tier2NativeHints = [];

  for (const s of stacks) {
    if (INFRA_STACKS.has(s)) {
      infra.push(s);
    } else if (TIER1_STACKS.has(s)) {
      tier1.push(s);
    } else {
      tier2.push(s);
      if (TIER2_NATIVE_HINTS[s]) {
        tier2NativeHints.push({ stack: s, tool: TIER2_NATIVE_HINTS[s] });
      }
    }
  }

  const adaptersWithoutTools = (adapters || []).filter(
    (a) => a && a.name && !a.staticCommand && !a.mutationCommand && !TIER2_NATIVE_HINTS[a.name]
  );
  if (adaptersWithoutTools.length > 0) {
    tier2NativeHints.push({
      stack: adaptersWithoutTools.map((a) => a.name).join(", "),
      tool: "可在 test-catalog.config.json 配置 staticCommand / mutationCommand 接入项目原生工具"
    });
  }

  return {
    supportTiers: { tier1, tier2, infra },
    tier2NativeHints
  };
}
