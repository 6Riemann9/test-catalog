#!/usr/bin/env node
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");
const templatesDir = path.join(skillRoot, "templates");

const IGNORED_DIRS = new Set([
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

function parseArgs(argv) {
  const args = { repo: process.cwd(), out: null, name: null, force: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--force") args.force = true;
    else if (token === "--json") args.json = true;
    else if (token === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (token.startsWith("--repo=")) args.repo = token.slice("--repo=".length);
    else if (token === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (token.startsWith("--out=")) args.out = token.slice("--out=".length);
    else if (token === "--name" && argv[i + 1]) args.name = argv[++i];
    else if (token.startsWith("--name=")) args.name = token.slice("--name=".length);
    else if (token === "-h" || token === "--help") {
      console.log(
        "Usage: node scaffold-catalog.mjs --repo <repoDir> [--out <outDir>] [--name <projectName>] [--force] [--json]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${token}`);
      process.exit(1);
    }
  }
  args.repo = path.resolve(args.repo);
  args.out = path.resolve(args.out || path.join(args.repo, "docs", "testing"));
  return args;
}

function tryExec(cmd, cwd) {
  try {
    return execSync(cmd, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function walkFiles(rootDir, maxFiles = 3000) {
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
      if (IGNORED_DIRS.has(entry.name)) continue;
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

function detectRepoAssets(repoDir, customName) {
  if (!fs.existsSync(repoDir)) {
    throw new Error(`Target repo directory does not exist: ${repoDir}`);
  }
  const files = walkFiles(repoDir);
  const pkgFiles = files.filter((f) => path.posix.basename(f) === "package.json");
  const cargoFiles = files.filter((f) => path.posix.basename(f) === "Cargo.toml");
  const pyProjects = files.filter((f) => path.posix.basename(f) === "pyproject.toml");
  const goMods = files.filter((f) => path.posix.basename(f) === "go.mod");
  const workflows = files.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/i.test(f));

  const rootPkg = fs.existsSync(path.join(repoDir, "package.json"))
    ? readJsonSafe(path.join(repoDir, "package.json"))
    : null;

  const projectName = customName || rootPkg?.name || path.basename(repoDir);
  const gitBranch = tryExec("git rev-parse --abbrev-ref HEAD", repoDir) || "unknown";
  const gitSha = tryExec("git rev-parse --short HEAD", repoDir) || "unknown";
  const pkgVersion = rootPkg?.version ? `v${rootPkg.version}` : "unversioned";

  const stacks = new Set();
  const commands = { l0Static: [], l1l2Unit: [], l3E2e: [], smokeBuild: [] };

  for (const relPkg of pkgFiles) {
    const pkg = readJsonSafe(path.join(repoDir, relPkg));
    if (!pkg) continue;
    const prefixDir = path.posix.dirname(relPkg);
    const prefixCmd = prefixDir === "." ? "npm" : `npm --prefix ${prefixDir}`;
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (allDeps.electron) stacks.add("Electron Desktop");
    if (allDeps["@playwright/test"] || allDeps.playwright) stacks.add("Playwright E2E");
    if (allDeps.react || allDeps.next || allDeps.vue || allDeps.vite) stacks.add("Frontend Web UI");
    if (allDeps.typescript) stacks.add("TypeScript");
    if (allDeps.vitest) stacks.add("Vitest");
    if (allDeps.jest) stacks.add("Jest");
    if (prefixDir === "." && Object.keys(allDeps).length > 0) stacks.add("Node.js");

    const scripts = pkg.scripts || {};
    for (const [k, v] of Object.entries(scripts)) {
      const cmdStr = `${prefixCmd} ${k === "test" ? "test" : `run ${k}`}`;
      const lower = `${k} ${v}`.toLowerCase();
      if (/e2e|playwright|cypress/.test(lower)) {
        commands.l3E2e.push(cmdStr);
      } else if (/smoke|build|pack/.test(k.toLowerCase())) {
        commands.smokeBuild.push(cmdStr);
      } else if (/check|lint|typecheck|format|fmt/.test(k.toLowerCase())) {
        commands.l0Static.push(cmdStr);
      } else if (/^test(:|$|-)|bench|eval/.test(k.toLowerCase())) {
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

  if (pyProjects.length > 0 || files.some((f) => /^test_.*\.py$|_test\.py$/i.test(path.posix.basename(f)))) {
    stacks.add("Python");
    commands.l1l2Unit.push("pytest");
  }
  if (goMods.length > 0) {
    stacks.add("Go");
    commands.l1l2Unit.push("go test ./...");
  }
  if (files.some((f) => path.posix.basename(f) === "Dockerfile")) {
    stacks.add("Docker");
  }

  const staticScripts = files.filter((f) => /^scripts\/check-.*\.(mjs|js|ts|sh|ps1)$/i.test(f));
  const e2eSpecs = files.filter(
    (f) => /\.spec\.(ts|tsx|js|jsx|mjs)$/i.test(f) || (/(^|\/)e2e\//i.test(f) && /\.(ts|js|mjs|py)$/i.test(f))
  );
  const unitTests = files.filter(
    (f) =>
      !e2eSpecs.includes(f) &&
      (/\.(test)\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(f) ||
        /(^|\/)(test_[^/]+\.py|[^/]+_test\.(py|go))$/i.test(f))
  );

  return {
    projectName,
    repoDir: repoDir.replace(/\\/g, "/"),
    version: `${pkgVersion} (${gitBranch} @ ${gitSha})`,
    date: new Date().toISOString().slice(0, 10),
    stacks: [...stacks],
    workflows,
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

function buildCommandSummaries(commands) {
  const t0 =
    [commands.l0Static[0], commands.l1l2Unit[0], commands.l3E2e[0]].filter(Boolean).join(" && ") ||
    "npm run lint && npm test";
  const t1 =
    [...commands.l0Static.slice(0, 2), ...commands.l1l2Unit.slice(0, 2), ...commands.smokeBuild.slice(0, 2)]
      .filter(Boolean)
      .join(" && ") || "npm test && npm run build";
  const t2 =
    [...commands.l3E2e, ...commands.l1l2Unit].filter(Boolean).join(" && ") || "运行全量 E2E、Live 轨道与白盒审计";
  return { t0, t1, t2 };
}

function formatAssetInventorySection(recon) {
  const capList = (items, limit = 40) => {
    if (items.length === 0) return "_未检测到现有文件（待按目录补齐）_";
    const head = items.slice(0, limit).map((f) => `- \`${f}\``);
    if (items.length > limit) {
      head.push(`- _其余 ${items.length - limit} 个文件已省略（共 ${items.length} 个）_`);
    }
    return head.join("\n");
  };

  return [
    "",
    "---",
    "",
    "## 6. 存量测试资产自动盘点（由 scaffold-catalog 自动扫描）",
    "",
    `- **扫描技术栈**：${recon.stacks.join(" · ") || "通用工程"}`,
    `- **CI 工作流**：${recon.workflows.map((w) => `\`${w}\``).join("、") || "无"}`,
    `- **静态检查脚本（${recon.assets.staticScripts.length} 个）**：`,
    capList(recon.assets.staticScripts, 20),
    `- **单元与集成测试文件（${recon.assets.unitTests.length} 个）**：`,
    capList(recon.assets.unitTests, 40),
    `- **E2E Spec 文件（${recon.assets.e2eSpecs.length} 个）**：`,
    capList(recon.assets.e2eSpecs, 40),
    ""
  ].join("\n");
}

function renderCatalog(template, recon) {
  const cmds = buildCommandSummaries(recon.commands);
  const scopeText = recon.stacks.join(" + ") || "应用全栈";
  const rendered = template
    .replaceAll("`<项目名称>`", `\`${recon.projectName}\``)
    .replaceAll("`<vX.Y.Z / commit-sha>`", `\`${recon.version}\``)
    .replaceAll("`<YYYY-MM-DD>`", `\`${recon.date}\``)
    .replaceAll("`<前端 / 桌面端 / 后端 API / Native / CLI / AI Agent / 外部集成>`", scopeText)
    .replaceAll("`<静态检查命令> && <模块单测> && <定向 1-2 个 E2E Spec>`", `\`${cmds.t0}\``)
    .replaceAll("`<全套静态棘轮> && <全量单元/集成> && <Smoke> && <变动域 E2E>`", `\`${cmds.t1}\``)
    .replaceAll("`<全量确定性 E2E> && <Live 真实轨道> && <性能基准> && <目视审图>`", `\`${cmds.t2}\``);
  return `${rendered.trimEnd()}\n${formatAssetInventorySection(recon)}`;
}

function renderSignoff(template, recon) {
  return template
    .replaceAll("`<项目名称>`", `\`${recon.projectName}\``)
    .replaceAll("`<vX.Y.Z>`", "")
    .replaceAll("`<YYYY-MM-DD>`", `\`${recon.date}\``)
    .replaceAll("`<Artifact / SHA>`", `\`${recon.version}\``);
}

function renderLedger(template, recon) {
  return template
    .replaceAll("`<项目名称>`", `\`${recon.projectName}\``)
    .replaceAll("`<分支 / Commit SHA>`", `\`${recon.version}\``);
}

function writeWithGuard(targetPath, content, force) {
  if (fs.existsSync(targetPath) && !force) {
    return "skipped";
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");
  return "written";
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const recon = detectRepoAssets(args.repo, args.name);
  if (args.json) {
    console.log(JSON.stringify(recon, null, 2));
    return;
  }

  const catalogTpl = fs.readFileSync(path.join(templatesDir, "master-test-catalog.template.md"), "utf8");
  const signoffTpl = fs.readFileSync(path.join(templatesDir, "manual-qa-signoff.template.md"), "utf8");
  const ledgerTpl = fs.readFileSync(path.join(templatesDir, "bug-audit-ledger.template.md"), "utf8");

  const targets = [
    ["TEST-CATALOG.md", renderCatalog(catalogTpl, recon)],
    ["MANUAL-QA-SIGNOFF.md", renderSignoff(signoffTpl, recon)],
    ["BUG-AUDIT-LEDGER.md", renderLedger(ledgerTpl, recon)]
  ];

  const report = { outDir: args.out.replace(/\\/g, "/"), files: {} };
  for (const [fileName, content] of targets) {
    const status = writeWithGuard(path.join(args.out, fileName), content, args.force);
    report.files[fileName] = status;
  }

  console.log(
    `[scaffold-catalog] project=${recon.projectName} (${recon.version}), stacks=[${recon.stacks.join(", ")}]`
  );
  console.log(
    `[scaffold-catalog] discovered static=${recon.assets.staticScripts.length}, unit=${recon.assets.unitTests.length}, e2e=${recon.assets.e2eSpecs.length}`
  );
  for (const [name, st] of Object.entries(report.files)) {
    console.log(`  - ${path.join(args.out, name)} -> ${st.toUpperCase()}`);
  }
}

main();
