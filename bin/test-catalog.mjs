#!/usr/bin/env node
/**
 * test-catalog 统一 CLI 入口（bin/test-catalog.mjs）。
 * 支持跨粒度与全生命周期子命令：
 *   verify | recon | doctor | select | audit-tests | mutate | blind-audit | scaffold | sync | validate
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCliEntry } from "../scripts/lib/text-lines.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const scriptsDir = path.join(rootDir, "scripts");

const COMMAND_MAP = {
  verify: { script: "verify.mjs", fixedArgs: [], desc: "一键复合门禁：单次侦察串联选测执行、假绿审计与可选微变异" },
  recon: { script: "scaffold-catalog.mjs", fixedArgs: ["--json"], desc: "只读盘点目标仓库技术栈与测试资产 (JSON)" },
  doctor: { script: "doctor.mjs", fixedArgs: [], desc: "诊断目标仓库环境、高质量工具与最短闭环命令" },
  select: { script: "select-tests.mjs", fixedArgs: [], desc: "按 Git 变更或 --target 单功能点定向选测并支持 --run 执行" },
  "audit-tests": { script: "audit-tests.mjs", fixedArgs: [], desc: "跨语言反假绿静态测试审计 (FG01-FG07 / SARIF)" },
  mutate: { script: "mutate-probe.mjs", fixedArgs: [], desc: "跨语言零依赖增量微变异探针（含字节级安全还原）" },
  "blind-audit": { script: "blind-audit.mjs", fixedArgs: [], desc: "生成零记忆盲审数据包或校验盲审报告 (--verify)" },
  scaffold: { script: "scaffold-catalog.mjs", fixedArgs: [], desc: "初始化测试目录与签核门禁模板" },
  sync: { script: "sync-catalog.mjs", fixedArgs: [], desc: "从测试代码注解反向同步 AUTO-CATALOG 索引" },
  validate: { script: "validate-catalog.mjs", fixedArgs: [], desc: "执行目录、缺陷台账与签核单放行门禁校验" }
};

function getVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    return pkg.version || "3.1.0";
  } catch {
    return "3.1.0";
  }
}

function printHelp() {
  console.log(`test-catalog v${getVersion()} — 跨语言、多粒度、反假绿测试验证与零记忆盲审 CLI\n`);
  console.log("Usage: test-catalog <command> [options]\n");
  console.log("Commands:");
  for (const [name, meta] of Object.entries(COMMAND_MAP)) {
    console.log(`  ${name.padEnd(13)} ${meta.desc}`);
  }
  console.log("\nGlobal options:");
  console.log("  -v, --version   显示版本号");
  console.log("  -h, --help      显示帮助信息（或对子命令传 --help 查看详细参数）");
}

export async function runCli(argv = []) {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    printHelp();
    return 0;
  }
  if (argv[0] === "-v" || argv[0] === "--version") {
    console.log(getVersion());
    return 0;
  }

  const sub = argv[0];
  const target = COMMAND_MAP[sub];
  if (!target) {
    console.error(`Unknown subcommand "${sub}". Run "test-catalog --help" to list commands.`);
    return 1;
  }

  const scriptPath = path.join(scriptsDir, target.script);
  const restArgs = argv.slice(1);
  const skipFixedForRecon =
    sub === "recon" && (restArgs.includes("--json") || restArgs.includes("--help") || restArgs.includes("-h"));
  const forwardArgs = skipFixedForRecon ? [...restArgs] : [...target.fixedArgs, ...restArgs];

  const mod = await import(pathToFileURL(scriptPath).href);
  if (typeof mod.runCli !== "function") {
    console.error(`Subcommand module "${target.script}" does not export runCli.`);
    return 1;
  }
  return await mod.runCli(forwardArgs);
}

if (isCliEntry(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (err) => {
      console.error(`Failed to launch subcommand: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
