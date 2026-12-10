# 测试基础设施、隔离脚手架与 UI 量化探针规范

开箱代码资源已内置在 `resources/` 目录并保持零第三方运行依赖，可直接拷贝复用：[ui-invariants.ts](../resources/ui-invariants.ts) 与 [worst-case-fixtures.ts](../resources/worst-case-fixtures.ts)。

---

## 一、Test Readiness Checklist（开测前基础设施清单）

### 1. 运行环境与组合矩阵
明确锁定运行矩阵：操作系统（Linux headless / Windows / macOS）、Runtime 版本（Node / Python / Rust / Go 等）、浏览器或桌面容器内核版本、主/窄视口尺寸（如 `1440×920` 与 `1024×700`）、主题组合（深/浅主色）及语言（`zh` / `en` 等）。

### 2. 宿主机安全与零污染隔离铁律
测试绝不能污染用户日常配置，也不得误伤宿主机正在运行的服务或应用：
- **目录与配置隔离**：每次测试启动注入独立随机临时根目录（覆写 `HOME` / `USERPROFILE` / 应用配置 env / 工作区 `CWD`），使用 `createIsolatedTempDir()` 与 `cleanupTempDirWithRetry()` 管理生命周期。
- **端口与实例隔离**：监听端口显式指定 `PORT=0`（随机空闲端口），禁止硬编码常用开发端口；禁用自动更新与常驻托盘行为。
- **二进制与进程保护**：严禁使用按镜像名全局强杀进程的命令（如 `taskkill /IM` 或 `pkill -f`），只记录并精准清理测试自己派生出来的子进程 PID 树。
- **重型 GUI E2E 串行执行**：本地浏览器/桌面客户端多 worker 并发极易争夺剪贴板、窗口焦点与 GPU 资源引发假失败，本地默认 `workers: 1`、`retries: 0` 暴露真实竞态。
- **符号链接与联接点安全清理**：在 Windows 使用 NTFS junction 或跨平台 symlink 测试越权防护时，清理前使用 `removeJunctionOrSymlinkSafely()` 卸载链接本身，严禁对未卸载的联接点直接递归删除，防止误毁源目标目录。

### 3. 极端测试夹具库（Worst-Case Fixtures）
直接复用 `worst-case-fixtures.ts`：
- **边界文本（`EXTREME_STRINGS`）**：空串、纯空白、>160 字符超长命令、>140 字符无空格 URL、CJK + Emoji + 零宽/RTL 控制符、`NUL` 字节、带空格中文路径、`makeRepeatedMessages()` 连续重复短消息。
- **安全与异常输入（`SECURITY_PAYLOADS`）**：HTML 实体编码 XSS、路径穿越、原型链污染（`__proto__`/`constructor.prototype`）、SQL/模板注入、Windows 保留文件名（`CON`/`NUL`/`LPT1`）、非法端口与 Cron 表达式。
- **损坏与深嵌套数据**：`CORRUPT_DATA`（半截 JSON、带 UTF-8 BOM JSON、截断 JSONL）、`generateDeepNestedJson(64)`、`generateLargeTextPayload()`（按 UTF-8 字节安全边界精确生成，不截断半个多字节字符）。
- **并发竞态与规模基准**：`createRaceBarrier(n)` 同步唤醒制造竞态；`generateScaleRecords(10_000)` 生成万级确定性中英文混合基准集；`FAKE_SECRETS` 提供防远端密钥扫描误报的脱敏测试凭据。

### 4. 双轨测试替身（Deterministic Mock vs Live Track）
- **确定性轨道（Track A）**：Mock 仅替代不可控上游协议返回，**必须保留真实前端状态机、真实进程通信层与真实磁盘存储**；支持注入慢响应、错误退出码与乱序晚到事件。
- **真实联动轨道（Track B · Live）**：以隔离测试凭据连接真实上游网关或测试沙箱，单独归档并控制超时预算，捕获协议握手与真实错误处理漏洞。

### 5. 产物采集四件套
每条 E2E 失败（及关键 Live 用例全过程）必落盘：
1. 全窗口取证截图（`.png`，由 `resolveAuditScreenshotDir()` 写到隔离临时目录）；
2. 完整 Trace（如 `trace.zip`）与 DOM 快照；
3. 页面异常、Console Error、HTTP `>= 400` 响应与 **`requestfailed` 网络断连/CORS 失败**汇总；
4. 落盘真源数据快照（数据库、导出文件或配置产物）。

---

## 二、新版 UI 量化不变量探针库（`ui-invariants.ts` v2）

新版探针已解除 `@playwright/test` 强绑定（通过结构化接口 `PageLike` / `LocatorLike` 兼容任意 Playwright 版本），除原有的逐项抛出断言外，还提供 **`auditPageUI(page, options)` 软收集审计模式**，一次扫描汇总所有问题而不中途终止。

| 探针函数 | 量化检测逻辑与 v2 增强点 | 专治哪类隐藏 Bug |
|---|---|---|
| `assertNotClippedByOverflowAncestor` | 沿祖先链穿透 Shadow DOM，严格遵守 CSS `fixed` 与 **`absolute`（跳过中间 `static` 祖先）** 包含块规则计算可见面积 `>= 95%`；支持 `contain: paint` 与 `checkViewport: false` 长页面模式 | 弹层/菜单被祖先 `overflow-hidden` 或 `transform`/`contain` 包含块裁切，且不误伤长页面折叠线下方正常控件 |
| `assertNotObscured` | 基于 `elementsFromPoint` 对元素中心及 4 个内缩角点采样（中心点被挡或遮挡比例 `>= 40%` 即阻断）；位于 Shadow DOM 时同时沿着 `shadowHost` 逐层向上核验外层根不被全局弹层/遮罩覆盖 | 元素在 DOM 里可见，但落入父背景之后（`z-index: -1`）或被外层/全局遮罩挡住 |
| `measureElementContrast` / `assertElementContrastAA` | 通过 1×1 Canvas 2D 原生解码 `oklch()`/`color-mix()`/`lab()` 等现代 CSS 颜色，**按真实 CSS stacking 离屏合成每层 `opacity`** 并计算 WCAG 2.1（正文 `>= 4.5:1` / 大字控件 `>= 3.0:1`），附带 `hasBackgroundImage` 检测，渐变/背景图下失败时提示人工复核 | 现代 Tailwind v4 主题或半透明禁用按钮（如 `disabled:opacity-50`）对比度失效、渐变背景或透明背景假绿 |
| `assertNoOverlap` / `assertSiblingsNoOverlap` | 检测悬浮控件与输入区、或兄弟节点矩形交集 `<= 1px` | 悬浮按钮压住输入框、角标与标题相互打架 |
| `assertWithinViewport` | 断言浮层四边全部处于当前视口内（偏差 `<= 2px`） | 右下角菜单、Tooltip 掉出屏幕边界 |
| `assertNoHorizontalOverflow` | 检查页面或指定容器 `scrollWidth - clientWidth <= 2px` | 超长不换行 URL 或窄分屏撑出横向滚动条 |
| `assertNoHorizontalClipOrZeroWidth` | 校验容器内交互控件宽度 `> 2px` 且不重叠、不被裁切 | 窄列下标题/按钮被挤压成 0px 消失 |
| `assertBoundingBoxStable` | 对比状态切换前后 `boundingBox` 跳变 `<= 2px` | 状态切换、加载条显隐时页面上下跳动 |
| `assertNoRawI18nKeys` | TreeWalker（含 `WeakMap` 可见性缓存）排除 `<code>`/`<pre>`/`<kbd>`/`<samp>` 与隐藏节点后扫描正文及可见控件 `placeholder`/`aria-label`/`title` 属性（可通过 `checkAttributes: false` 关闭） | 漏配置正文或表单占位/无障碍属性 i18n Key、对象直出，同时不误杀代码块与隐藏元素 |
| `attachErrorCollectors` | 统一收集 `pageerror`、`console.error`、`HTTP >= 400` 与 **`requestfailed`**（断网/CORS/拒绝连接），支持自定义忽略正则与 `dispose()` | 静默吞掉资源加载失败、接口 500 或断网白屏 |
| `auditPageUI` | 非阻塞软收集审计，一次返回 `{ ok, checked, violations }` | 全量巡检或单页体检时一次性暴露全部布局与对比度问题 |

---

## 三、防 Flaky 铁律

1. **选择器稳定性排序**：`getByRole` / `data-testid` > 显式 `aria-label` > 文案正则 > **禁止**基于样式工具类名或深层 `div > div:nth-child(3)` 写定位。
2. **用可观测状态等待代替 `sleep`**：禁止硬编码 `waitForTimeout(2000)` 去赌响应时机；一律用条件等待或 `expect.poll(...)`。
3. **单条用例完全自给自足**：每条 `test` 独立创建与销毁隔离临时环境，禁止依赖上一条用例的状态。
4. **先排真竞态再动配置**：出现间歇失败先连续单跑 10 次区分环境资源冲突与产品真竞态，严禁靠长期调大 `retries` 掩盖并发 Bug。
