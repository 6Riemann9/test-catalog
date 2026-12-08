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
const HELPER_FILE_RE =
  /(?:^|\/)(?:helpers?|fixtures?|utils?|setup|teardown|global[-_]setup|global[-_]teardown|page[-_]objects?)\.[^/.]+$/i;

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
 * 安全读取 JSON 文件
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
  const action = scriptName === "test" ? "test" : `run ${scriptName}`;
  if (isRoot) {
    return `${pm} ${action}`;
  }
  if (pm === "pnpm") return `pnpm --dir ${prefixDir} ${action}`;
  if (pm === "yarn") return `yarn --cwd ${prefixDir} ${action}`;
  if (pm === "bun") return `bun --cwd ${prefixDir} ${action}`;
  return `npm --prefix ${prefixDir} ${action}`;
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
      const files = rawBuf
        .toString("utf8")
        .split("\0")
        .filter((rel) => Boolean(rel) && fs.existsSync(path.join(repoDir, rel)))
        .map((rel) => rel.replace(/\\/g, "/"))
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

/**
 * 精确将测试文件分类为 E2E Spec 与单元/集成测试：
 * - 绝不把 e2e/helpers.ts、e2e/global-setup.ts、page-objects 或 .d.ts 误判为可运行 Spec
 * - 支持自定义 Playwright testDir 下的 *.spec.* 与任意 *.cy.*
 */
export function classifyTestFiles(repoDir, files) {
  const e2eSpecs = [];
  const unitTests = [];
  const customE2eDirs = extractPlaywrightTestDirs(repoDir, files);

  const isInCustomE2eDir = (rel) =>
    customE2eDirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`));

  for (const rel of files) {
    const base = path.posix.basename(rel);
    if (/\.d\.ts$/i.test(base)) continue;

    // 1. 明确处于 E2E 测试命名且在 E2E 目录或带 .e2e./.cy. 标记
    const isJsTestName = JS_TEST_NAME_RE.test(base);
    const isPyE2eName = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_e2e\.py)$/i.test(rel);
    const isExplicitTestName =
      isJsTestName ||
      PY_TEST_NAME_RE.test(rel) ||
      GO_DART_TEST_NAME_RE.test(base) ||
      /(?:Tests?|Spec)\.(?:java|kt|cs|swift)$/.test(base);

    // 仅对非标准测试后缀的辅助文件执行过滤，绝不误吞 tests/utils.test.ts、tests/helpers.spec.ts 等真实测试
    if (!isExplicitTestName && (HELPER_FILE_RE.test(rel) || /(?:^|\/)page[-_]?objects?\//i.test(rel))) {
      continue;
    }

    if (
      E2E_EXT_RE.test(base) ||
      /_e2e\.py$/i.test(base) ||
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
    }
    if (allDeps.cypress) {
      stacks.add("Cypress E2E");
      jsRunners.add("cypress");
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
    const pyDirs = [
      ...new Set(
        pyMarkers.map((p) => path.posix.dirname(p)).filter((d) => d !== ".")
      )
    ];
    if (pyMarkers.some((p) => path.posix.dirname(p) === ".") || pyDirs.length === 0) {
      commands.l1l2Unit.push("pytest");
    } else {
      for (const dir of pyDirs) commands.l1l2Unit.push(`pytest ${dir}`);
    }
  }

  for (const relGo of goMods) {
    stacks.add("Go");
    const goDir = path.posix.dirname(relGo);
    if (goDir === ".") {
      commands.l0Static.push("go vet ./...");
      commands.l1l2Unit.push("go test ./...");
    } else {
      commands.l0Static.push(`go -C ${goDir} vet ./...`);
      commands.l1l2Unit.push(`go -C ${goDir} test ./...`);
    }
  }

  for (const relJava of javaMarkers) {
    stacks.add("Java / Kotlin");
    const jDir = path.posix.dirname(relJava);
    if (relJava.endsWith("pom.xml")) {
      commands.l1l2Unit.push(jDir === "." ? "mvn test" : `mvn -f ${relJava} test`);
    } else {
      const hasBat = files.some((f) => f === (jDir === "." ? "gradlew.bat" : `${jDir}/gradlew.bat`));
      const hasSh = files.some((f) => f === (jDir === "." ? "gradlew" : `${jDir}/gradlew`));
      const gradleBin =
        process.platform === "win32" && hasBat
          ? "gradlew.bat"
          : hasSh
            ? "./gradlew"
            : "gradle";
      commands.l1l2Unit.push(jDir === "." ? `${gradleBin} test` : `${gradleBin} -p ${jDir} test`);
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
    stacks.has("Desktop UI") ||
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
