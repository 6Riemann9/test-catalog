/**
 * 多技术栈仓库侦察与测试资产精准分类引擎。
 * 特性：
 * - git ls-files 全量无截断枚举（支持中文路径）
 * - 解析 playwright.config testDir，踢出 e2e/helpers 等非测试辅助文件，精确识别 *.cy.* 与自定义 fixture spec
 * - 剔除 :watch / :ui / dev / 写盘 format 等阻塞或改码脚本
 * - 识别 tsconfig.json、Svelte/Astro/Solid/Nuxt/Tauri，并感知子目录 Go/Python/Java 模块路径
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { matchesAdapterRule } from "./language-registry.mjs";
import { readJsonStrippingBom } from "./scoring.mjs";

const REPO_FILES_SYM = Symbol.for("testCatalog.repoFiles");

const FALLBACK_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "coverage",
  "playwright-report",
  "test-results"
]);

const E2E_PATH_RE = /(^|\/)(?:e2e|playwright|cypress|integration[-_]e2e)\//i;
const E2E_EXT_RE = /\.(?:e2e|cy)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const E2E_CONTENT_RE =
  /@playwright\/test|from\s+["']playwright["']|require\(\s*["'](?:playwright|@playwright\/test|cypress|puppeteer)["']\s*\)|\bcy\.(?:visit|get|intercept|request)\s*\(|webdriverio/i;

const JS_TEST_NAME_RE = /\.(?:test|spec|e2e|cy)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const PY_TEST_NAME_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_(?:test|e2e)\.py)$/i;
const GO_DART_TEST_NAME_RE = /_test\.(?:go|dart)$/i;
const PHP_TEST_NAME_RE = /(?:Tests?|Test)\.php$/i;
const RUBY_TEST_NAME_RE = /(?:_spec|_test)\.rb$/i;
const CPP_TEST_NAME_RE = /(?:(?:_test|_unittest)\.(?:c|cc|cpp|cxx)|Test[A-Za-z0-9_]*\.cpp)$/i;
const HELPER_FILE_RE =
  /(?:^|\/)(?:helpers?|fixtures?|utils?|setup|teardown|global[-_]setup|global[-_]teardown|page[-_]objects?|spec[-_]helper|test[-_]helper)\.[^/.]+$/i;

/**
 * 安全执行外部只读命令（避免 shell 字符串拼接风险）
 */
export function tryExecFile(bin, args, cwd) {
  try {
    return execFileSync(bin, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "";
  }
}

/**
 * 对路径按安全 Shell 参数规则加引号（保护空格、括号及中文字符；防 POSIX $变量/反引号展开与换行注入）
 * @param {string} arg 参数文本
 * @returns {string} 安全可拼接命令参数
 */
export function quoteShellArg(arg) {
  const str = String(arg ?? "");
  if (/[\0\r\n]/.test(str)) {
    throw new Error(`Unsafe argument containing control or newline character: ${JSON.stringify(str)}`);
  }
  if (/^[A-Za-z0-9_./:-]+$/.test(str)) return str;
  if (process.platform === "win32") {
    if (/[%!"]/.test(str)) {
      throw new Error(`Unsafe Windows shell metacharacter in argument: ${JSON.stringify(str)}`);
    }
    return `"${str}"`;
  }
  const escaped = str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
  return `"${escaped}"`;
}

/**
 * 安全读取 JSON 文件（自动剥离 UTF-8 BOM）
 */
export function readJsonSafe(filePath) {
  try {
    return readJsonStrippingBom(filePath);
  } catch {
    return null;
  }
}

/**
 * 检测项目包管理器（优先 packageManager 字段，其次 lockfile）
 */
export function detectPackageManager(repoDir, rootPkg) {
  const pmField = typeof rootPkg?.packageManager === "string" ? rootPkg.packageManager.toLowerCase() : "";
  if (pmField.startsWith("pnpm")) return "pnpm";
  if (pmField.startsWith("yarn")) return "yarn";
  if (pmField.startsWith("bun")) return "bun";
  if (pmField.startsWith("npm")) return "npm";

  if (fs.existsSync(path.join(repoDir, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(repoDir, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(repoDir, "bun.lockb")) || fs.existsSync(path.join(repoDir, "bun.lock"))) {
    return "bun";
  }
  return "npm";
}

/**
 * 根据包管理器与子包相对目录拼接正确的脚本运行命令
 */
export function formatPkgScriptCmd(pm, prefixDir, scriptName) {
  const isRoot = !prefixDir || prefixDir === ".";
  const quotedScript = /^[A-Za-z0-9_.:-]+$/.test(scriptName) ? scriptName : quoteShellArg(scriptName);
  const action = scriptName === "test" ? "test" : `run ${quotedScript}`;
  if (isRoot) {
    return `${pm} ${action}`;
  }
  const qDir = quoteShellArg(prefixDir);
  if (pm === "pnpm") return `pnpm --dir ${qDir} ${action}`;
  if (pm === "yarn") return `yarn --cwd ${qDir} ${action}`;
  if (pm === "bun") return `bun --cwd ${qDir} ${action}`;
  return `npm --prefix ${qDir} ${action}`;
}

function walkFilesFallback(rootDir, maxFiles = 20000) {
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (FALLBACK_IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile()) {
        results.push(path.relative(rootDir, abs).replace(/\\/g, "/"));
        if (results.length >= maxFiles) break;
      }
    }
  }
  results.sort();
  return results;
}

/**
 * 枚举仓库有效文件清单：优先使用 git ls-files（含未跟踪文件且自动遵守 .gitignore）
 */
export function enumerateRepoFiles(repoDir, maxFallbackFiles = 20000) {
  const inside = tryExecFile("git", ["rev-parse", "--is-inside-work-tree"], repoDir);
  if (inside === "true") {
    try {
      const rawBuf = execFileSync(
        "git",
        ["-c", "core.quotepath=false", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        {
          cwd: repoDir,
          maxBuffer: 64 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"]
        }
      );
      const deletedBuf = execFileSync(
        "git",
        ["-c", "core.quotepath=false", "ls-files", "--deleted", "-z"],
        {
          cwd: repoDir,
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"]
        }
      );
      const deletedSet = new Set(
        deletedBuf
          .toString("utf8")
          .split("\0")
          .filter(Boolean)
          .map((rel) => rel.replace(/\\/g, "/"))
      );
      const files = rawBuf
        .toString("utf8")
        .split("\0")
        .map((rel) => rel.replace(/\\/g, "/"))
        .filter((rel) => Boolean(rel) && !deletedSet.has(rel))
        .sort();
      return { files, mode: "git" };
    } catch {
      // git 异常时回退文件系统扫描
    }
  }
  return { files: walkFilesFallback(repoDir, maxFallbackFiles), mode: "fs" };
}

function readFileHeadSafe(absPath, maxBytes = 1536) {
  try {
    const fd = fs.openSync(absPath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * 从 playwright.config.* 轻解析自定义 testDir 目录列表
 */
function extractPlaywrightTestDirs(repoDir, files) {
  const dirs = [];
  const configs = files.filter((f) =>
    /(?:^|\/)playwright\.config\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f)
  );
  for (const cfg of configs) {
    const body = readFileHeadSafe(path.join(repoDir, cfg), 4096);
    const cfgDir = path.posix.dirname(cfg);
    for (const m of body.matchAll(/testDir\s*:\s*["'`]([^"'`]+)["'`]/g)) {
      const joined = path.posix.normalize(
        cfgDir === "." ? m[1] : path.posix.join(cfgDir, m[1])
      );
      const clean = joined.replace(/^\.\//, "").replace(/\/+$/, "");
      if (clean && clean !== ".") dirs.push(clean);
    }
  }
  return [...new Set(dirs)];
}

function hasRustInlineCfgTest(absPath) {
  const headSize = 256 * 1024;
  const head = readFileHeadSafe(absPath, headSize);
  if (/#\[\s*cfg\s*\(\s*test\s*\)\]/i.test(head)) return true;
  try {
    const stat = fs.statSync(absPath);
    if (stat.size <= headSize) return false;
    const tailLen = Math.min(64 * 1024, stat.size - headSize);
    const fd = fs.openSync(absPath, "r");
    try {
      const buf = Buffer.allocUnsafe(tailLen);
      const bytesRead = fs.readSync(fd, buf, 0, tailLen, stat.size - tailLen);
      return /#\[\s*cfg\s*\(\s*test\s*\)\]/i.test(buf.subarray(0, bytesRead).toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * 精确将测试文件分类为 E2E Spec 与单元/集成测试：
 * - 绝不把 e2e/helpers.ts、e2e/global-setup.ts、page-objects 或 .d.ts 误判为可运行 Spec
 * - 支持自定义 Playwright testDir 下的 *.spec.* 与任意 *.cy.*
 */
export function classifyTestFiles(repoDir, files, adapters = []) {
  const e2eSpecs = [];
  const unitTests = [];
  const customE2eDirs = extractPlaywrightTestDirs(repoDir, files);
  const compiledAdapters = (Array.isArray(adapters) ? adapters : [])
    .filter((a) => a && (a.testPattern || (Array.isArray(a.extensions) && a.extensions.length > 0)))
    .map((a) => ({ adapter: a, re: a.testPattern ? new RegExp(a.testPattern, "i") : null }));

  const isInCustomE2eDir = (rel) =>
    customE2eDirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`));

  for (const rel of files) {
    const base = path.posix.basename(rel);
    if (/\.d\.ts$/i.test(base)) continue;

    // Rust src/**/*.rs 中的内联 #[cfg(test)] 模块同样视为单元/模块测试资产
    const isRsInlineTest =
      /(?:^|\/)src\/.+\.rs$/i.test(rel) &&
      hasRustInlineCfgTest(path.join(repoDir, rel));

    // 1. 明确处于 E2E 测试命名且在 E2E 目录或带 .e2e./.cy. 标记
    const isJsTestName = JS_TEST_NAME_RE.test(base);
    const isPyE2eName = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_e2e\.py)$/i.test(rel);
    const matchedAdapters = compiledAdapters
      .filter(({ adapter, re }) => matchesAdapterRule(adapter, re, rel, true))
      .map(({ adapter }) => adapter);
    const matchesAdapter = matchedAdapters.length > 0;
    const isAdapterE2eOnly = matchedAdapters.some((a) => Boolean(a.e2eCommand) && !a.unitCommand);
    const isAdapterE2ePath =
      matchedAdapters.some((a) => Boolean(a.e2eCommand)) &&
      (E2E_PATH_RE.test(rel) || isInCustomE2eDir(rel) || E2E_EXT_RE.test(base));
    const isExplicitTestName =
      isJsTestName ||
      PY_TEST_NAME_RE.test(rel) ||
      GO_DART_TEST_NAME_RE.test(base) ||
      PHP_TEST_NAME_RE.test(base) ||
      RUBY_TEST_NAME_RE.test(base) ||
      CPP_TEST_NAME_RE.test(base) ||
      /(?:Tests?|Spec)\.(?:java|kt|cs|swift)$/.test(base) ||
      matchesAdapter ||
      isRsInlineTest;

    // 仅对非标准测试后缀的辅助文件执行过滤，绝不误吞 tests/utils.test.ts、tests/helpers.spec.ts 等真实测试
    if (!isExplicitTestName && (HELPER_FILE_RE.test(rel) || /(?:^|\/)page[-_]?objects?\//i.test(rel))) {
      continue;
    }

    if (
      E2E_EXT_RE.test(base) ||
      /_e2e\.py$/i.test(base) ||
      isAdapterE2eOnly ||
      isAdapterE2ePath ||
      ((E2E_PATH_RE.test(rel) || isInCustomE2eDir(rel)) && (isJsTestName || isPyE2eName))
    ) {
      e2eSpecs.push(rel);
      continue;
    }

    // 2. 非 E2E 目录的 *.spec.*：读文件头判断真实依赖
    if (/\.spec\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(base)) {
      const head = readFileHeadSafe(path.join(repoDir, rel));
      if (E2E_CONTENT_RE.test(head)) {
        e2eSpecs.push(rel);
      } else {
        unitTests.push(rel);
      }
      continue;
    }

    // 3. 标准单测/集成测试命名（覆盖 JS/TS、Python、Go、Rust 含 src 内联单测、Java/Kotlin、C#、Swift、Dart、PHP、Ruby、C++ 及自定义适配器）
    const isUnit =
      /\.test\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(base) ||
      /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|dart))$/i.test(rel) ||
      (/(?:^|\/)tests\/.+\.rs$/i.test(rel) &&
        !/(?:^|\/)tests\/(?:common|helpers|fixtures)\//i.test(rel) &&
        !/common|helpers|fixtures/i.test(base)) ||
      isRsInlineTest ||
      /(?:Tests?|Spec)\.(?:java|kt|cs|swift)$/.test(base) ||
      PHP_TEST_NAME_RE.test(base) ||
      RUBY_TEST_NAME_RE.test(base) ||
      CPP_TEST_NAME_RE.test(base) ||
      matchesAdapter;

    if (isUnit) {
      unitTests.push(rel);
    }
  }

  return { e2eSpecs, unitTests };
}

function readTextSafe(filePath, maxBytes = 65536) {
  return readFileHeadSafe(filePath, maxBytes);
}

/**
 * 探测仓库已装配的高阶质量保障工具（变异测试引擎、性质测试库、静态分析器）
 */
function detectQualityTools(absRepo, files, pkgFiles, cargoFiles, pyMarkers, goMods, javaMarkers, pm) {
  const pmExec = pm === "pnpm" ? "pnpm exec" : pm === "bun" ? "bunx" : "npx";
  const mutationEngines = [];
  const propertyTesting = [];
  const staticAnalyzers = [];
  const seenIds = new Set();

  const pushUnique = (list, item) => {
    if (seenIds.has(`${item.category || ""}:${item.id}`)) return;
    seenIds.add(`${item.category || ""}:${item.id}`);
    const { category: _c, ...rest } = item;
    list.push(rest);
  };

  for (const relPkg of pkgFiles) {
    const pkg = readJsonSafe(path.join(absRepo, relPkg));
    if (!pkg) continue;
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (allDeps["@stryker-mutator/core"] || allDeps["@stryker-mutator/api"]) {
      pushUnique(mutationEngines, {
        category: "mut",
        id: "stryker",
        name: "StrykerJS",
        detectedBy: relPkg,
        command: `${pmExec} stryker run`
      });
    }
    if (allDeps["fast-check"]) {
      pushUnique(propertyTesting, {
        category: "pbt",
        id: "fast-check",
        name: "fast-check",
        detectedBy: relPkg
      });
    }
    if (allDeps.eslint) {
      pushUnique(staticAnalyzers, { category: "sa", id: "eslint", name: "ESLint", detectedBy: relPkg });
    }
    if (allDeps["@biomejs/biome"]) {
      pushUnique(staticAnalyzers, { category: "sa", id: "biome", name: "Biome", detectedBy: relPkg });
    }
    if (allDeps.oxlint) {
      pushUnique(staticAnalyzers, { category: "sa", id: "oxlint", name: "Oxlint", detectedBy: relPkg });
    }
  }

  const strykerCfg = files.find((f) => /(?:^|\/)stryker\.config\.(?:mjs|cjs|js|json)$/i.test(f));
  if (strykerCfg) {
    pushUnique(mutationEngines, {
      category: "mut",
      id: "stryker",
      name: "StrykerJS",
      detectedBy: strykerCfg,
      command: `${pmExec} stryker run`
    });
  }

  for (const cfg of files) {
    const base = path.posix.basename(cfg).toLowerCase();
    if (base === "biome.json" || base === "biome.jsonc") {
      pushUnique(staticAnalyzers, { category: "sa", id: "biome", name: "Biome", detectedBy: cfg });
    } else if (/^tsconfig(?:\.[^.]+)?\.json$/i.test(base)) {
      pushUnique(staticAnalyzers, {
        category: "sa",
        id: "typescript",
        name: "TypeScript tsc",
        detectedBy: cfg
      });
    } else if (/^\.golangci\.ya?ml$/.test(base)) {
      pushUnique(staticAnalyzers, {
        category: "sa",
        id: "golangci-lint",
        name: "golangci-lint",
        detectedBy: cfg
      });
    } else if (/^\.?ruff\.toml$/.test(base)) {
      pushUnique(staticAnalyzers, { category: "sa", id: "ruff", name: "Ruff", detectedBy: cfg });
    } else if (base === ".gremlins.yml" || base === ".gremlins.yaml") {
      pushUnique(mutationEngines, {
        category: "mut",
        id: "gremlins",
        name: "Gremlins (Go)",
        detectedBy: cfg,
        command: "gremlins unleash"
      });
    } else if (/^\.semgrep/.test(base)) {
      pushUnique(staticAnalyzers, { category: "sa", id: "semgrep", name: "Semgrep", detectedBy: cfg });
    }
  }

  for (const pyFile of pyMarkers) {
    const content = readTextSafe(path.join(absRepo, pyFile)).toLowerCase();
    if (/\bmutmut\b/.test(content)) {
      pushUnique(mutationEngines, {
        category: "mut",
        id: "mutmut",
        name: "mutmut",
        detectedBy: pyFile,
        command: "mutmut run"
      });
    }
    if (/\bcosmic[-_]ray\b/.test(content)) {
      pushUnique(mutationEngines, {
        category: "mut",
        id: "cosmic-ray",
        name: "Cosmic Ray",
        detectedBy: pyFile,
        command: "cosmic-ray run"
      });
    }
    if (/\bhypothesis\b/.test(content)) {
      pushUnique(propertyTesting, {
        category: "pbt",
        id: "hypothesis",
        name: "Hypothesis",
        detectedBy: pyFile
      });
    }
    if (/\bruff\b/.test(content)) {
      pushUnique(staticAnalyzers, { category: "sa", id: "ruff", name: "Ruff", detectedBy: pyFile });
    }
    if (/\bmypy\b/.test(content)) {
      pushUnique(staticAnalyzers, { category: "sa", id: "mypy", name: "mypy", detectedBy: pyFile });
    }
    if (/\bpyright\b/.test(content)) {
      pushUnique(staticAnalyzers, { category: "sa", id: "pyright", name: "Pyright", detectedBy: pyFile });
    }
  }

  for (const relCargo of cargoFiles) {
    const content = readTextSafe(path.join(absRepo, relCargo)).toLowerCase();
    if (/\bproptest\b/.test(content)) {
      pushUnique(propertyTesting, {
        category: "pbt",
        id: "proptest",
        name: "proptest",
        detectedBy: relCargo
      });
    }
    if (/\bquickcheck\b/.test(content)) {
      pushUnique(propertyTesting, {
        category: "pbt",
        id: "quickcheck",
        name: "quickcheck",
        detectedBy: relCargo
      });
    }
    pushUnique(staticAnalyzers, {
      category: "sa",
      id: "clippy",
      name: "Clippy",
      detectedBy: relCargo
    });
  }
  if (files.some((f) => /(?:^|\/)\.config\/mutants\.toml$/i.test(f))) {
    pushUnique(mutationEngines, {
      category: "mut",
      id: "cargo-mutants",
      name: "cargo-mutants",
      detectedBy: ".config/mutants.toml",
      command: "cargo mutants"
    });
  }

  for (const relGo of goMods) {
    const content = readTextSafe(path.join(absRepo, relGo)).toLowerCase();
    if (/pgregory\.net\/rapid/.test(content)) {
      pushUnique(propertyTesting, { category: "pbt", id: "rapid", name: "rapid", detectedBy: relGo });
    }
  }

  for (const relJava of javaMarkers) {
    const content = readTextSafe(path.join(absRepo, relJava)).toLowerCase();
    if (/\bpitest\b/.test(content)) {
      pushUnique(mutationEngines, {
        category: "mut",
        id: "pitest",
        name: "PITest",
        detectedBy: relJava,
        command: relJava.endsWith("pom.xml") ? "mvn pitest:mutationCoverage" : "./gradlew pitest"
      });
    }
    if (/\bjqwik\b/.test(content)) {
      pushUnique(propertyTesting, { category: "pbt", id: "jqwik", name: "jqwik", detectedBy: relJava });
    }
  }

  return { mutationEngines, propertyTesting, staticAnalyzers };
}

export function getCachedRepoFiles(recon) {
  return recon && Array.isArray(recon[REPO_FILES_SYM]) ? recon[REPO_FILES_SYM] : null;
}

/**
 * 全量盘点目标仓库技术栈、可用门禁命令、质量工具、CI 工作流与存量测试资产
 */
export function detectRepoAssets(repoDir, customNameOrOptions = null) {
  let customName = null;
  let adapters = [];
  let precomputedFiles = null;
  let precomputedMode = null;
  if (typeof customNameOrOptions === "string") {
    customName = customNameOrOptions;
  } else if (customNameOrOptions && typeof customNameOrOptions === "object") {
    customName = customNameOrOptions.customName || null;
    adapters = Array.isArray(customNameOrOptions.adapters) ? customNameOrOptions.adapters : [];
    if (Array.isArray(customNameOrOptions.precomputedFiles)) {
      precomputedFiles = customNameOrOptions.precomputedFiles;
      precomputedMode = customNameOrOptions.fileEnumerationMode || "precomputed";
    }
  }
  const absRepo = path.resolve(repoDir);
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    throw new Error(`Target repo directory does not exist or is not a directory: ${absRepo}`);
  }

  const enumResult = precomputedFiles
    ? { files: precomputedFiles, mode: precomputedMode }
    : enumerateRepoFiles(absRepo);
  const { files, mode: fileEnumerationMode } = enumResult;
  const pkgFiles = files.filter((f) => path.posix.basename(f) === "package.json");
  const cargoFiles = files.filter((f) => path.posix.basename(f) === "Cargo.toml");
  const pyMarkers = files.filter((f) =>
    /^(?:pyproject\.toml|requirements.*\.txt|setup\.py|pytest\.ini|uv\.lock)$/i.test(
      path.posix.basename(f)
    )
  );
  const goMods = files.filter((f) => path.posix.basename(f) === "go.mod");
  const javaMarkers = files.filter((f) =>
    /^(?:pom\.xml|build\.gradle(?:\.kts)?)$/i.test(path.posix.basename(f))
  );
  const dotnetMarkers = files.filter((f) => /\.(?:csproj|sln)$/i.test(path.posix.basename(f)));
  const swiftMarkers = files.filter((f) => path.posix.basename(f) === "Package.swift");
  const flutterMarkers = files.filter((f) => path.posix.basename(f) === "pubspec.yaml");
  const phpMarkers = files.filter((f) =>
    /^(?:composer\.json|phpunit\.xml(?:\.dist)?)$/i.test(path.posix.basename(f))
  );
  const rubyMarkers = files.filter((f) =>
    /^(?:Gemfile|Rakefile|\.rspec)$/i.test(path.posix.basename(f))
  );
  const cmakeMarkers = files.filter((f) => path.posix.basename(f) === "CMakeLists.txt");
  const denoMarkers = files.filter((f) => /^deno\.jsonc?$/i.test(path.posix.basename(f)));
  const bunCfgMarkers = files.filter((f) => /^bunfig\.toml$/i.test(path.posix.basename(f)));
  const workflows = files.filter((f) =>
    /^(?:\.github\/workflows\/.+\.ya?ml|\.gitlab-ci\.yml)$/i.test(f)
  );

  const rootPkg = fs.existsSync(path.join(absRepo, "package.json"))
    ? readJsonSafe(path.join(absRepo, "package.json"))
    : null;

  const packageManager = detectPackageManager(absRepo, rootPkg);
  const projectName = customName || rootPkg?.name || path.basename(absRepo);
  const gitBranch = tryExecFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], absRepo) || "unknown";
  const gitSha = tryExecFile("git", ["rev-parse", "--short", "HEAD"], absRepo) || "unknown";
  const pkgVersion = rootPkg?.version ? `v${rootPkg.version}` : "unversioned";

  const stacks = new Set();
  const commands = { l0Static: [], l1l2Unit: [], l3E2e: [], smokeBuild: [] };
  const jsRunners = new Set();
  const jsRunnerDirs = {};
  const pkgJsRunners = {};
  const recordRunnerDir = (runnerName, dir, isUnitRunner = true) => {
    if (!jsRunnerDirs[runnerName]) jsRunnerDirs[runnerName] = [];
    if (!jsRunnerDirs[runnerName].includes(dir)) jsRunnerDirs[runnerName].push(dir);
    if (isUnitRunner) {
      if (!pkgJsRunners[dir]) pkgJsRunners[dir] = [];
      if (!pkgJsRunners[dir].includes(runnerName)) pkgJsRunners[dir].push(runnerName);
    }
  };

  if (files.some((f) => /(?:^|\/)tsconfig(?:\.[^.]+)?\.json$/i.test(f))) {
    stacks.add("TypeScript");
  }
  if (files.some((f) => /\.cy\.(?:ts|tsx|js|jsx)$/i.test(f))) {
    stacks.add("Cypress E2E");
    jsRunners.add("cypress");
  }

  for (const relPkg of pkgFiles) {
    const pkg = readJsonSafe(path.join(absRepo, relPkg));
    if (!pkg) continue;
    const prefixDir = path.posix.dirname(relPkg);
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };

    if (allDeps.electron || allDeps["@tauri-apps/api"]) stacks.add("Desktop UI");
    if (allDeps["@playwright/test"] || allDeps.playwright) {
      stacks.add("Playwright E2E");
      jsRunners.add("playwright");
      recordRunnerDir("playwright", prefixDir, false);
    }
    if (allDeps.cypress) {
      stacks.add("Cypress E2E");
      jsRunners.add("cypress");
      recordRunnerDir("cypress", prefixDir, false);
    }
    if (
      allDeps.react ||
      allDeps.next ||
      allDeps.vue ||
      allDeps.vite ||
      allDeps["@angular/core"] ||
      allDeps.svelte ||
      allDeps["@sveltejs/kit"] ||
      allDeps.astro ||
      allDeps["solid-js"] ||
      allDeps.nuxt
    ) {
      stacks.add("Frontend Web UI");
    }
    if (allDeps.typescript) stacks.add("TypeScript");
    if (allDeps.vitest) {
      stacks.add("Vitest");
      jsRunners.add("vitest");
      recordRunnerDir("vitest", prefixDir);
    }
    if (allDeps.jest) {
      stacks.add("Jest");
      jsRunners.add("jest");
      recordRunnerDir("jest", prefixDir);
    }
    if (allDeps.mocha) {
      stacks.add("Mocha");
      jsRunners.add("mocha");
      recordRunnerDir("mocha", prefixDir);
    }
    if (allDeps.ava) {
      stacks.add("AVA");
      jsRunners.add("ava");
      recordRunnerDir("ava", prefixDir);
    }
    if (allDeps["bun-types"] || packageManager === "bun") {
      jsRunners.add("bun-test");
      recordRunnerDir("bun-test", prefixDir);
    }
    if (prefixDir === "." && (Object.keys(allDeps).length > 0 || pkg.scripts)) {
      stacks.add("Node.js");
    }

    const scripts = pkg.scripts || {};
    for (const [k, v] of Object.entries(scripts)) {
      const kLower = k.toLowerCase();
      const vLower = String(v || "").toLowerCase();
      const combined = `${kLower} ${vLower}`;

      // 彻底排除阻塞式交互模式与开发预览脚本（watch / ui / open / dev / serve）
      if (
        /(?::|-|\s)(?:watch|ui|open)\b/.test(kLower) ||
        /--watch\b|--ui\b|cypress\s+open/.test(vLower) ||
        /^(?:dev|serve|start|preview)(?::|$|-)/.test(kLower)
      ) {
        continue;
      }

      const cmdStr = formatPkgScriptCmd(packageManager, prefixDir, k);
      if (/node\s+--test|run-tests\.mjs/.test(vLower)) {
        jsRunners.add("node-test");
        recordRunnerDir("node-test", prefixDir);
      } else if (/\bbun\s+test\b/.test(vLower)) {
        jsRunners.add("bun-test");
        recordRunnerDir("bun-test", prefixDir);
        stacks.add("Bun Test");
      } else if (/\bdeno\s+test\b/.test(vLower)) {
        jsRunners.add("deno-test");
        recordRunnerDir("deno-test", prefixDir);
        stacks.add("Deno Test");
      } else if (/\bvitest\b/.test(vLower)) {
        jsRunners.add("vitest");
        recordRunnerDir("vitest", prefixDir);
      } else if (/\bjest\b/.test(vLower)) {
        jsRunners.add("jest");
        recordRunnerDir("jest", prefixDir);
      } else if (/\bmocha\b/.test(vLower)) {
        jsRunners.add("mocha");
        recordRunnerDir("mocha", prefixDir);
      } else if (/\bava\b/.test(vLower)) {
        jsRunners.add("ava");
        recordRunnerDir("ava", prefixDir);
      }

      if (/e2e|playwright|cypress/.test(combined)) {
        commands.l3E2e.push(cmdStr);
      } else if (/^(?:smoke|build|pack|package)(?::|$|-)/.test(kLower)) {
        commands.smokeBuild.push(cmdStr);
      } else if (/^(?:format|fmt)(?::|$|-)/.test(kLower)) {
        // format 脚本仅在只读校验模式（--check / --verify）才纳入 L0 门禁，严禁把 prettier --write 塞进门禁
        if (/--check|--verify|\bcheck\b/.test(vLower)) {
          commands.l0Static.push(cmdStr);
        }
      } else if (/^(?:check|lint|typecheck)(?::|$|-)/.test(kLower)) {
        // 若 check 脚本本身已经捆绑全量 test，则归入 l1l2Unit 而非轻量 l0Static
        if (/\b(?:npm\s+test|vitest|jest|node\s+--test)\b/.test(vLower)) {
          commands.l1l2Unit.push(cmdStr);
        } else {
          commands.l0Static.push(cmdStr);
        }
      } else if (/^(?:test|bench|eval)(?::|$|-)/.test(kLower)) {
        commands.l1l2Unit.push(cmdStr);
      }
    }
  }

  if (denoMarkers.length > 0) {
    stacks.add("Deno Test");
    jsRunners.add("deno-test");
    commands.l1l2Unit.push("deno test");
  }
  if (bunCfgMarkers.length > 0) {
    stacks.add("Bun Test");
    jsRunners.add("bun-test");
    commands.l1l2Unit.push("bun test");
  }

  for (const relCargo of cargoFiles) {
    stacks.add("Rust (Cargo)");
    const mf = relCargo === "Cargo.toml" ? "" : ` --manifest-path ${quoteShellArg(relCargo)}`;
    commands.l0Static.push(`cargo fmt${mf} -- --check`);
    commands.l0Static.push(`cargo clippy${mf} --all-targets -- -D warnings`);
    commands.l1l2Unit.push(`cargo test${mf}`);
    commands.smokeBuild.push(`cargo build --release${mf}`);
  }

  let pyPrefix = "pytest";
  if (
    pyMarkers.length > 0 ||
    files.some((f) => /^test_.*\.py$|_test\.py$/i.test(path.posix.basename(f)))
  ) {
    stacks.add("Python");
    if (files.some((f) => path.posix.basename(f) === "uv.lock")) pyPrefix = "uv run pytest";
    else if (files.some((f) => path.posix.basename(f) === "poetry.lock")) pyPrefix = "poetry run pytest";
    const pyDirs = [
      ...new Set(
        pyMarkers.map((p) => path.posix.dirname(p)).filter((d) => d !== ".")
      )
    ];
    if (pyMarkers.some((p) => path.posix.dirname(p) === ".") || pyDirs.length === 0) {
      commands.l1l2Unit.push(pyPrefix);
    } else {
      for (const dir of pyDirs) commands.l1l2Unit.push(`${pyPrefix} ${quoteShellArg(dir)}`);
    }
  }

  for (const relGo of goMods) {
    stacks.add("Go");
    const goDir = path.posix.dirname(relGo);
    if (goDir === ".") {
      commands.l0Static.push("go vet ./...");
      commands.l1l2Unit.push("go test ./...");
    } else {
      const qGoDir = quoteShellArg(goDir);
      commands.l0Static.push(`go -C ${qGoDir} vet ./...`);
      commands.l1l2Unit.push(`go -C ${qGoDir} test ./...`);
    }
  }

  const mavenPoms = [];
  const gradleProjects = [];
  for (const relJava of javaMarkers) {
    stacks.add("Java / Kotlin");
    const jDir = path.posix.dirname(relJava);
    if (relJava.endsWith("pom.xml")) {
      mavenPoms.push(relJava);
      commands.l1l2Unit.push(jDir === "." ? "mvn test" : `mvn -f ${quoteShellArg(relJava)} test`);
    } else {
      const hasBat = files.some((f) => f === (jDir === "." ? "gradlew.bat" : `${jDir}/gradlew.bat`));
      const hasSh = files.some((f) => f === (jDir === "." ? "gradlew" : `${jDir}/gradlew`));
      let gradleBin = "gradle";
      if (process.platform === "win32" && hasBat) {
        gradleBin = jDir === "." ? "gradlew.bat" : `${jDir.replace(/\//g, "\\")}\\gradlew.bat`;
      } else if (hasSh) {
        gradleBin = jDir === "." ? "./gradlew" : `./${jDir}/gradlew`;
      }
      gradleProjects.push({ dir: jDir, bin: gradleBin });
      const qBin = quoteShellArg(gradleBin);
      commands.l1l2Unit.push(jDir === "." ? `${qBin} test` : `${qBin} -p ${quoteShellArg(jDir)} test`);
    }
  }

  if (dotnetMarkers.length > 0) {
    stacks.add("C# / .NET");
    if (dotnetMarkers.some((f) => path.posix.dirname(f) === ".")) {
      commands.l1l2Unit.push("dotnet test");
    } else {
      for (const m of dotnetMarkers) {
        commands.l1l2Unit.push(`dotnet test ${quoteShellArg(m)}`);
      }
    }
  }

  if (swiftMarkers.length > 0) {
    stacks.add("Swift");
    commands.l1l2Unit.push("swift test");
  }

  let dartMode = null;
  if (flutterMarkers.length > 0 || files.some((f) => /_test\.dart$/i.test(path.posix.basename(f)))) {
    const pubspecContent = flutterMarkers
      .map((p) => readTextSafe(path.join(absRepo, p), 16384))
      .join("\n");
    const hasFlutterSdk = /(?:^\s*flutter\s*:|sdk\s*:\s*flutter)/m.test(pubspecContent);
    if (hasFlutterSdk) {
      dartMode = "flutter";
      stacks.add("Flutter / Dart");
      commands.l1l2Unit.push("flutter test");
    } else {
      dartMode = "dart";
      stacks.add("Dart");
      commands.l1l2Unit.push("dart test");
    }
  }

  if (phpMarkers.length > 0 || files.some((f) => PHP_TEST_NAME_RE.test(path.posix.basename(f)))) {
    stacks.add("PHP");
    const composerPath =
      phpMarkers.find((p) => path.posix.basename(p).toLowerCase() === "composer.json") || null;
    const composerDir = composerPath ? path.posix.dirname(composerPath) : ".";
    const vendorBinPrefix = composerDir === "." ? "vendor/bin" : `${composerDir}/vendor/bin`;
    const composerJson = composerPath ? readJsonSafe(path.join(absRepo, composerPath)) : null;
    const composerDeps = { ...(composerJson?.require || {}), ...(composerJson?.["require-dev"] || {}) };
    if (composerDeps["pestphp/pest"] || files.includes(`${vendorBinPrefix}/pest`) || files.includes(`${vendorBinPrefix}/pest.bat`)) {
      const pestBin =
        process.platform === "win32"
          ? path.win32.normalize(`${vendorBinPrefix}/pest.bat`)
          : composerDir === "."
            ? "./vendor/bin/pest"
            : `./${vendorBinPrefix}/pest`;
      commands.l1l2Unit.push(quoteShellArg(pestBin));
    } else if (composerDeps["phpunit/phpunit"] || files.includes(`${vendorBinPrefix}/phpunit`) || files.includes(`${vendorBinPrefix}/phpunit.bat`)) {
      const unitBin =
        process.platform === "win32"
          ? path.win32.normalize(`${vendorBinPrefix}/phpunit.bat`)
          : composerDir === "."
            ? "./vendor/bin/phpunit"
            : `./${vendorBinPrefix}/phpunit`;
      commands.l1l2Unit.push(quoteShellArg(unitBin));
    } else {
      commands.l1l2Unit.push("phpunit");
    }
  }

  if (rubyMarkers.length > 0 || files.some((f) => RUBY_TEST_NAME_RE.test(path.posix.basename(f)))) {
    stacks.add("Ruby");
    const hasGemfile = files.some((f) => path.posix.basename(f) === "Gemfile");
    const prefix = hasGemfile ? "bundle exec " : "";
    if (
      files.some((f) => /_spec\.rb$/i.test(f)) ||
      files.some((f) => path.posix.basename(f) === ".rspec")
    ) {
      commands.l1l2Unit.push(`${prefix}rspec`);
    } else {
      commands.l1l2Unit.push(`${prefix}rake test`);
    }
  }

  if (cmakeMarkers.length > 0 || files.some((f) => CPP_TEST_NAME_RE.test(path.posix.basename(f)))) {
    stacks.add("C / C++");
    if (cmakeMarkers.length > 0) {
      commands.l1l2Unit.push("ctest --output-on-failure");
    }
  }

  if (files.some((f) => path.posix.basename(f) === "Dockerfile")) {
    stacks.add("Docker");
  }

  const staticScripts = files.filter((f) => /^scripts\/check-.*\.(?:mjs|js|ts|sh|ps1)$/i.test(f));
  const { e2eSpecs, unitTests } = classifyTestFiles(absRepo, files, adapters);

  // 将自定义适配器（含 {{files}} 占位符与固定命令）绑定到真实匹配资产后接入全链路命令
  for (const adapter of adapters) {
    stacks.add(adapter.name);
    const compiled = {
      adapter,
      re: adapter.testPattern ? new RegExp(adapter.testPattern, "i") : null
    };
    const renderCustom = (tpl, candidates) => {
      if (!tpl) return null;
      if (!tpl.includes("{{files}}")) return tpl;
      if (candidates.length === 0) return null;
      return tpl.replace(/\{\{files\}\}/g, candidates.map(quoteShellArg).join(" "));
    };

    const stCmd = renderCustom(adapter.staticCommand, staticScripts);
    if (stCmd) commands.l0Static.push(stCmd);

    const matchedUnits = unitTests.filter((f) => matchesAdapterRule(adapter, compiled.re, f, true));
    const uCmd = renderCustom(adapter.unitCommand, matchedUnits);
    if (uCmd) commands.l1l2Unit.push(uCmd);

    const matchedE2e = e2eSpecs.filter((f) => matchesAdapterRule(adapter, compiled.re, f, true));
    const eCmd = renderCustom(adapter.e2eCommand, matchedE2e);
    if (eCmd) commands.l3E2e.push(eCmd);
  }
  const qualityTools = detectQualityTools(
    absRepo,
    files,
    pkgFiles,
    cargoFiles,
    pyMarkers,
    goMods,
    javaMarkers,
    packageManager
  );

  const hasGuiStack =
    stacks.has("Frontend Web UI") ||
    stacks.has("Desktop UI") ||
    stacks.has("Playwright E2E") ||
    stacks.has("Cypress E2E") ||
    stacks.has("Flutter / Dart");

  const result = {
    projectName,
    repoDir: absRepo.replace(/\\/g, "/"),
    packageManager,
    pyPrefix,
    jsRunners: [...jsRunners],
    hasGuiStack,
    pkgVersion,
    gitBranch,
    gitSha,
    version: `${pkgVersion} (${gitBranch} @ ${gitSha})`,
    date: new Date().toISOString().slice(0, 10),
    stacks: [...stacks],
    workflows,
    fileEnumerationMode,
    moduleRoots: {
      cargoManifests: cargoFiles,
      mavenPoms,
      gradleProjects,
      dotnetMarkers,
      swiftMarkers,
      cmakeMarkers,
      dartMode,
      jsRunnerDirs,
      pkgJsRunners
    },
    qualityTools,
    commands: {
      l0Static: [...new Set(commands.l0Static)],
      l1l2Unit: [...new Set(commands.l1l2Unit)],
      l3E2e: [...new Set(commands.l3E2e)],
      smokeBuild: [...new Set(commands.smokeBuild)]
    },
    assets: {
      totalScannedFiles: files.length,
      staticScripts,
      unitTests,
      e2eSpecs
    }
  };
  Object.defineProperty(result, REPO_FILES_SYM, {
    value: files,
    enumerable: false,
    configurable: true
  });
  return result;
}
