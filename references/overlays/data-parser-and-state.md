# Overlay · 数据解析、算法逻辑、状态机与持久化测试专项

当测试目标是不涉及浏览器 UI 的纯函数、词法/正则解析器、业务定价/风控算法、有限状态机或数据库迁移逻辑时，直接按本清单设计 **边界轰炸 + 性质不变量（PBT）+ 微变异闭环**，替代无效的“示例全绿测试”。

---

## 一、跨语言极端载荷直接复用

任意语言（Python / Go / Rust / Java / C# / PHP / Ruby / JS / TS）均可在单测中直接加载 [`resources/worst-case-payloads.json`](../../resources/worst-case-payloads.json) 注入以下反例：

1. **`falsePositiveEvidenceCounter`**：如 `"27 passed / 0 failed (0 errors)"` —— 专治看到 `failed` / `error` 子串就一刀切判错的正则陷阱；
2. **`markdownTableEscapes`**：`\\|`（转义反斜杠 + 真分列符）与未闭合反引号 `` `unclosed ``；
3. **`cjkMixedPunctuation` & `rtlOverride` & `zeroWidthChars`**：检验分词器、正则 `\b`（注意 JS 正则 `\b` 对中文无效！）与路径提取；
4. **`corruptedJsonlLines`**：检验流式或增量日志解析器能否跳过截断坏行恢复后续状态，而不是整文件崩溃丢数据；
5. **`boundaryNumbers`**：`-0` vs `+0`、浮点精度 `0.1 + 0.2`、`MAX_SAFE_INTEGER`、`INT32_MAX/MIN`。

---

## 二、用性质测试（Property-Based Testing）打破正向示例偏误

不要只写 3 条你心里想好的正常例子，改写 1 条必须永远成立的不变量交给性质引擎生成 100–500 组随机脏输入：

- **可逆性（Round-trip）**：`decode(encode(x)) === x`、`parse(stringify(ast)) === ast`
- **幂等性（Idempotence）**：`normalize(normalize(x)) === normalize(x)`、`applyMigrationTwice === applyOnce`
- **对齐与守恒（Invariant）**：掩码后字符串长度 `masked.length === src.length` 且换行数量严格不变；扣分后健康分严格处于 `[0, baseScore]`；订单拆分后各子项金额之和等于总金额
- **推荐库**（`test-catalog doctor` 自动探测）：
  - JS/TS：`fast-check`
  - Python：`Hypothesis`
  - Rust：`proptest`
  - Go：`pgregory.net/rapid`
  - JVM：`jqwik`

---

## 三、状态机与并发幂等必测闭环

1. **非法状态跃迁拒绝**：验证从终态（如 `CLOSED` / `CANCELLED` / `PAID`）反向迁移必须显式报错且不写脏状态；
2. **并发竞争与重入**：用并发栅栏同时拉起 N 个请求测试同一幂等键 / 扣减库存 / 临时文件加锁，禁止靠 `sleep` 碰运气；
3. **局部微变异自证**：运行 `test-catalog mutate --target <核心解析或算法文件> --cmd "<对应单测>" --run --min-score 80`，确认每个 `<`/`<=`/`===`/`&&`/`true` 翻转都能被测试准确击毙。
