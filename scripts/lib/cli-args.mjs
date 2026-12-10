/**
 * CLI 命令行选项值安全读取公共模块（统一阻止选项误吞及 `--flag=` 空值降级）。
 */

/**
 * 读取空格分隔选项的参数值（禁止缺失或把相邻 --flag 误吞为值）
 * @param {string[]} argv 参数数组
 * @param {number} index 当前下标
 * @param {string} flagName 选项名称
 * @returns {string} 合法参数值
 */
export function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (!next || next.startsWith("-")) {
    console.error(`Missing or invalid value for ${flagName} (got "${next || ""}")`);
    process.exit(1);
  }
  return next;
}

/**
 * 读取 `--flag=value` 形式的内联参数值（禁止等号后为空串静默降级）
 * @param {string} token 当前 CLI 参数 token
 * @param {string} flagPrefix 带等号的前缀（如 "--verify="）
 * @returns {string} 非空参数值
 */
export function readInlineFlagValue(token, flagPrefix) {
  const val = token.slice(flagPrefix.length);
  if (!val) {
    console.error(`Missing or empty value for ${flagPrefix.slice(0, -1)}`);
    process.exit(1);
  }
  return val;
}

/** CLI 参数校验与帮助异常（供进程内 CLI 路由捕获转为退出码） */
export class CliUsageError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CliUsageError";
    this.exitCode = exitCode;
  }
}

/**
 * 构造干净的子测试环境变量（清除 NODE_TEST_CONTEXT 防止嵌套 node --test 退出码失真）
 * @param {Record<string, string>} extraEnv 额外注入变量
 * @returns {NodeJS.ProcessEnv} 新环境变量对象
 */
export function createCleanTestEnv(extraEnv = {}) {
  const cleanEnv = { ...process.env, ...extraEnv };
  delete cleanEnv.NODE_TEST_CONTEXT;
  return cleanEnv;
}

/**
 * 声明式 CLI 参数解析器：统一拦截选项误吞、`--flag=` 空值、非法数值与未知选项
 * @param {string[]} argv 参数数组
 * @param {{
 *   usage?: string,
 *   flags?: Record<string, { type: "boolean" | "string" | "number", default?: any, key?: string, transform?: (v: any) => any, negativeFlag?: string }>
 * }} schema 选项定义
 * @returns {{ help: boolean, values: Record<string, any> }} 解析结果
 */
export function parseCliFlags(argv, schema = {}) {
  const flagDefs = schema.flags || {};
  const values = {};
  const byLongFlag = new Map();
  const byNegativeFlag = new Map();

  for (const [optName, def] of Object.entries(flagDefs)) {
    const targetKey = def.key || optName;
    values[targetKey] = def.default;
    const cliFlag = optName.startsWith("--") ? optName : `--${optName}`;
    byLongFlag.set(cliFlag, { targetKey, def });
    if (def.negativeFlag) {
      byNegativeFlag.set(def.negativeFlag, { targetKey, def });
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      return { help: true, values };
    }

    if (byNegativeFlag.has(token)) {
      const { targetKey } = byNegativeFlag.get(token);
      values[targetKey] = false;
      continue;
    }

    if (byLongFlag.has(token)) {
      const { targetKey, def } = byLongFlag.get(token);
      if (def.type === "boolean") {
        values[targetKey] = true;
        continue;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new CliUsageError(`Missing or invalid value for ${token} (got "${next || ""}")`);
      }
      i += 1;
      const raw = def.type === "number" ? Number(next) : next;
      if (def.type === "number" && !Number.isFinite(raw)) {
        throw new CliUsageError(`Invalid numeric value for ${token}: "${next}"`);
      }
      values[targetKey] = def.transform ? def.transform(raw) : raw;
      continue;
    }

    const eqIdx = token.indexOf("=");
    if (token.startsWith("--") && eqIdx > 2) {
      const flagName = token.slice(0, eqIdx);
      if (byLongFlag.has(flagName)) {
        const { targetKey, def } = byLongFlag.get(flagName);
        if (def.type === "boolean") {
          throw new CliUsageError(`Boolean option ${flagName} does not accept a value.`);
        }
        const valStr = token.slice(eqIdx + 1);
        if (!valStr) {
          throw new CliUsageError(`Missing or empty value for ${flagName}`);
        }
        const raw = def.type === "number" ? Number(valStr) : valStr;
        if (def.type === "number" && !Number.isFinite(raw)) {
          throw new CliUsageError(`Invalid numeric value for ${flagName}: "${valStr}"`);
        }
        values[targetKey] = def.transform ? def.transform(raw) : raw;
        continue;
      }
    }

    throw new CliUsageError(`Unknown or incomplete argument: ${token}`);
  }

  return { help: false, values };
}
