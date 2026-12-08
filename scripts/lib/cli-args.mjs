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
