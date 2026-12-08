/**
 * 多技术栈仓库侦察与测试资产精准分类引擎。
 * 特性：
 * - 使用 git ls-files 全量无截断扫描（非 git 仓库回退 20,000 文件 DFS）
 * - 按 lockfile/packageManager 字段识别 npm / pnpm / yarn / bun
 * - 精准区分 Angular/NestJS/Vitest 的 *.spec.ts 单测与 Playwright/Cypress E2E
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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
const E2E_EXT_RE = /\.e2e\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const E2E_CONTENT_RE =
  /@playwright\/test|from\s+["']playwright["']|require\(\s*["'](?:playwright|@playwright\/test|cypress|puppeteer)["']\s*\)|\bcy\.(?:visit|get|intercept|request)\s*\(|webdriverio/i;

/**
 * 安全执行外部只读命令（避免 shell 字符串拼接风险）
 * @param {string} bin 可执行程序名
 * @param {string[]} args 参数列表
 * @param {string} cwd 工作目录
 * @returns {string} 标准输出（失败返回空串）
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
 * 安全读取 JSON 文件
 * @param {string} filePath 文件绝对路径
 * @returns {any | null} 解析结果
 */
export function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 检测项目包管理器（优先 packageManager 字段，其次 lockfile）
 * @param {string} repoDir 仓库根目录
 * @param {Record<string, any> | null} rootPkg 根 package.json 对象
 * @returns {"pnpm" | "yarn" | "bun" | "npm"} 包管理器标识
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
 * @param {"pnpm" | "yarn" | "bun" | "npm"} pm 包管理器
 * @param {string} prefixDir 相对仓库根的目录（"." 表示根目录）
 * @param {string} scriptName package.json scripts 键名
 * @returns {string} 可直接运行的命令串
 */
export function formatPkgScriptCmd(pm, prefixDir, scriptName) {
  const isRoot = !prefixDir || prefixDir === ".";
  const action = scriptName === "test" ? "test" : `run ${scriptName}`;
  if (isRoot) {
    return `${pm} ${action}`;
  }
  if (pm === "pnpm") return `pnpm --dir ${prefixDir} ${action}`;
  if (pm === "yarn") return `yarn --cwd ${prefixDir} ${action}`;
  if (pm === "bun") return `bun --cwd ${prefixDir} ${action}`;
  return `npm --prefix ${prefixDir} ${action}`;
}

/**
 * 回退目录遍历（非 Git 仓库或 git 不可用时启用，默认上限 20,000 文件）
 * @param {string} rootDir 仓库根目录
 * @param {number} maxFiles 最大文件数上限
 * @returns {string[]} 规范化后的 POSIX 相对路径数组
 */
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
 * 枚举仓库有效文件清单：优先使用 git ls-files（含未跟踪文件且自动遵守 .gitignore），无硬性 3000 截断
 * @param {string} repoDir 仓库根目录
 * @param {number} maxFallbackFiles 非 Git 目录回退上限
 * @returns {{ files: string[], mode: "git" | "fs" }} 文件列表及枚举模式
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
      const files = rawBuf
        .toString("utf8")
        .split("\0")
        .filter((rel) => Boolean(rel) && fs.existsSync(path.join(repoDir, rel)))
        .map((rel) => rel.replace(/\\/g, "/"))
        .sort();
      return { files, mode: "git" };
    } catch {
      // git 命令异常时安全回退文件系统扫描
    }
  }
  return { files: walkFilesFallback(repoDir, maxFallbackFiles), mode: "fs" };
}

/**
 * 读取文件头部分片（用于按导入库精确判定 *.spec.ts 归属 E2E 还是单元测试）
 * @param {string} absPath 绝对路径
 * @param {number} maxBytes 最大读取字节数
 * @returns {string} UTF-8 片段
 */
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
 * 精确将测试文件分类为 E2E Spec 与 单元/集成测试（杜绝将 Angular/NestJS/Vitest 的 *.spec.ts 误算为 E2E）
 * @param {string} repoDir 仓库根目录
 * @param {string[]} files 仓库相对路径列表
 * @returns {{ e2eSpecs: string[], unitTests: string[] }} 分类结果
 */
export function classifyTestFiles(repoDir, files) {
  const e2eSpecs = [];
  const unitTests = [];

  for (const rel of files) {
    const base = path.posix.basename(rel);

    // 1. 明确处于 E2E 目录或带有 .e2e. 标记
    if (
      (E2E_PATH_RE.test(rel) && /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i.test(base)) ||
      E2E_EXT_RE.test(base) ||
      /_e2e\.py$/i.test(base)
    ) {
      e2eSpecs.push(rel);
      continue;
    }

    // 2. *.spec.* 文件：读文件头检查是否真实导入了 Playwright / Cypress / Puppeteer / WebdriverIO
    if (/\.spec\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(base)) {
      const head = readFileHeadSafe(path.join(repoDir, rel));
      if (E2E_CONTENT_RE.test(head)) {
        e2eSpecs.push(rel);
      } else {
        unitTests.push(rel);
      }
      continue;
    }

    // 3. 标准单测/集成测试命名（覆盖 JS/TS、Python、Go、Rust、Java/Kotlin、C#、Swift、Dart）
    const isUnit =
      /\.test\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(base) ||
      /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|dart))$/i.test(rel) ||
      (/(?:^|\/)tests\/.+\.rs$/i.test(rel) && !/common|helpers|fixtures/i.test(base)) ||
      /(?:Tests?|Spec)\.(?:java|kt|cs|swift)$/.test(base);

    if (isUnit) {
      unitTests.push(rel);
    }
  }

  return { e2eSpecs, unitTests };
}

/**
 * 全量盘点目标仓库技术栈、可用门禁命令、CI 工作流与存量测试资产
 * @param {string} repoDir 目标仓库路径
 * @param {string | null} [customName] 自定义项目名称
 * @returns {Record<string, any>} 结构化仓库资产画像
 */
export function detectRepoAssets(repoDir, customName = null) {
  const absRepo = path.resolve(repoDir);
  if (!fs.existsSync(absRepo)) {
    throw new Error(`Target repo directory does not exist: ${absRepo}`);
  }

  const { files, mode: fileEnumerationMode } = enumerateRepoFiles(absRepo);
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

  for (const relPkg of pkgFiles) {
    const pkg = readJsonSafe(path.join(absRepo, relPkg));
    if (!pkg) continue;
    const prefixDir = path.posix.dirname(relPkg);
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };

    if (allDeps.electron) stacks.add("Electron Desktop");
    if (allDeps["@playwright/test"] || allDeps.playwright) {
      stacks.add("Playwright E2E");
      jsRunners.add("playwright");
    }
    if (allDeps.cypress) {
      stacks.add("Cypress E2E");
      jsRunners.add("cypress");
    }
    if (allDeps.react || allDeps.next || allDeps.vue || allDeps.vite || allDeps["@angular/core"]) {
      stacks.add("Frontend Web UI");
    }
    if (allDeps.typescript) stacks.add("TypeScript");
    if (allDeps.vitest) {
      stacks.add("Vitest");
      jsRunners.add("vitest");
    }
    if (allDeps.jest) {
      stacks.add("Jest");
      jsRunners.add("jest");
    }
    if (prefixDir === "." && (Object.keys(allDeps).length > 0 || pkg.scripts)) {
      stacks.add("Node.js");
    }

    const scripts = pkg.scripts || {};
    for (const [k, v] of Object.entries(scripts)) {
      const cmdStr = formatPkgScriptCmd(packageManager, prefixDir, k);
      const lower = `${k} ${v}`.toLowerCase();
      if (/node\s+--test/.test(lower)) {
        jsRunners.add("node-test");
      }
      if (/e2e|playwright|cypress/.test(lower)) {
        commands.l3E2e.push(cmdStr);
      } else if (/^(?:smoke|build|pack|package)(?::|$|-)/.test(k.toLowerCase())) {
        commands.smokeBuild.push(cmdStr);
      } else if (/^(?:check|lint|typecheck|format|fmt)(?::|$|-)/.test(k.toLowerCase())) {
        commands.l0Static.push(cmdStr);
      } else if (/^test(?::|$|-)|bench|eval/.test(k.toLowerCase())) {
        commands.l1l2Unit.push(cmdStr);
      }
    }
  }

  for (const relCargo of cargoFiles) {
    stacks.add("Rust (Cargo)");
    const mf = relCargo === "Cargo.toml" ? "" : ` --manifest-path ${relCargo}`;
    commands.l0Static.push(`cargo fmt${mf} -- --check`);
    commands.l0Static.push(`cargo clippy${mf} --all-targets -- -D warnings`);
    commands.l1l2Unit.push(`cargo test${mf}`);
    commands.smokeBuild.push(`cargo build --release${mf}`);
  }

  if (
    pyMarkers.length > 0 ||
    files.some((f) => /^test_.*\.py$|_test\.py$/i.test(path.posix.basename(f)))
  ) {
    stacks.add("Python");
    commands.l1l2Unit.push("pytest");
  }

  if (goMods.length > 0) {
    stacks.add("Go");
    commands.l0Static.push("go vet ./...");
    commands.l1l2Unit.push("go test ./...");
  }

  if (javaMarkers.length > 0) {
    stacks.add("Java / Kotlin");
    if (javaMarkers.some((f) => f.endsWith("pom.xml"))) {
      commands.l1l2Unit.push("mvn test");
    } else {
      commands.l1l2Unit.push("./gradlew test");
    }
  }

  if (dotnetMarkers.length > 0) {
    stacks.add("C# / .NET");
    commands.l1l2Unit.push("dotnet test");
  }

  if (swiftMarkers.length > 0) {
    stacks.add("Swift");
    commands.l1l2Unit.push("swift test");
  }

  if (flutterMarkers.length > 0) {
    stacks.add("Flutter / Dart");
    commands.l1l2Unit.push("flutter test");
  }

  if (files.some((f) => path.posix.basename(f) === "Dockerfile")) {
    stacks.add("Docker");
  }

  const staticScripts = files.filter((f) => /^scripts\/check-.*\.(?:mjs|js|ts|sh|ps1)$/i.test(f));
  const { e2eSpecs, unitTests } = classifyTestFiles(absRepo, files);

  const hasGuiStack =
    stacks.has("Frontend Web UI") ||
    stacks.has("Electron Desktop") ||
    stacks.has("Playwright E2E") ||
    stacks.has("Cypress E2E") ||
    stacks.has("Flutter / Dart");

  return {
    projectName,
    repoDir: absRepo.replace(/\\/g, "/"),
    packageManager,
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
}
