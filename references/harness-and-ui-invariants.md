# 测试基础设施、隔离脚手架与 UI 量化探针规范

把测试用例写出来只是第一步；如果缺隔离环境、极端测试数据和量化检查探针，自动化测试要么跑不起来，要么频繁假绿或误伤宿主机。开箱代码资源已内置在本技能中，可直接复制复用：[ui-invariants.ts](../resources/ui-invariants.ts) 与 [worst-case-fixtures.ts](../resources/worst-case-fixtures.ts)。

---

## 一、Test Readiness Checklist（开测前全部配套要素）

构建或完善一套测试目录时，必须把以下六类基础设施逐一落盘：

### 1. 运行环境与组合矩阵
明确写清并锁定版本：操作系统矩阵（Windows / macOS / Linux headless `xvfb`）、Runtime（Node / Python / Rust 版本）、浏览器/Electron 内核版本、标准与窄分屏视口尺寸（如 `1440×920` 主桌面 + `1024×700` 窄屏）、主题组合（深/浅主色 × 强调色）、语言（`zh` / `en` 等）。

### 2. 宿主机安全与零污染隔离铁律
测试绝不能动用户的日常数据，也不能伤到宿主机正在运行的服务或应用：
- **目录与配置隔离**：每次测试启动注入独立随机临时根目录（覆写 `HOME` / `USERPROFILE` / 应用配置 env / 工作区 `CWD`），用完自动清理。
- **端口与实例隔离**：服务监听或 Hub 端口显式指定 `PORT=0`（随机空闲端口），禁止硬编码生产端口；禁用系统托盘常驻、禁用开机自启与自动更新检查。
- **二进制与进程保护**：严禁在测试脚本中按镜像名全局强杀进程（如 `taskkill /IM` 或 `pkill -f`），只记录并精准清理测试自己 `spawn` 出来的子进程 PID 树；如果宿主机锁定了本地已编译的二进制，禁止在测试前覆盖编译目标路径，应在独立工作树或跳过重编。
- **重型 GUI E2E 串行执行**：Playwright Electron / 桌面浏览器多 worker 并发极易争夺剪贴板、窗口焦点和 GPU 资源引发假失败，本地默认 `workers: 1`、`retries: 0` 暴露真竞态。
- **Worktree 与符号链接清理边界**：在 Windows 使用 `node_modules` NTFS junction 加速隔离 worktree 时，销毁 worktree 前务必先用 `cmd /c rmdir` 卸载联接点再清理目录，防止递归删除误毁主仓库依赖。

### 3. 测试数据与极端夹具库（Worst-Case Fixtures）
普通“hello world / 张三 / foo.ts”永远测不出深层 Bug。每个项目标配一份集中夹具工厂：
- **边界文本**：空串、空白符、>160 字符超长命令行、>140 字符无空格 URL（检验折行防溢出）、50 次重复相同短消息（检验重发/编辑锚点唯一性）。
- **特殊字符与安全载荷**：中文/Emoji/零宽不可见字符/RTL 字符、Windows 反斜杠与盘符大小写混合路径、含 `..` 路径穿越、HTML 实体编码 XSS（如 `&#114;efresh` 与 `</script/x>`）、带空格/中文的路径。
- **文件系统边缘态**：指向工作区内受保护目录的未跟踪符号链接（Symlink/Junction）、大体积 Diff（>8 MiB 检验截断）、损坏的 JSON / 截断的 JSONL 行。
- **规模夹具**：0 条空态、200+ 条边界态（检验下拉搜索裁切/上限）、5,000–10,000 条基准态（检验 SQLite/FTS5/列表虚拟滚动 `p95` 延迟）。
- **隐私脱敏假凭据**：构造形如真实格式但不真实的密钥（`sk-test-fixture-not-real-0000`），专门验证日志、Telemetry 与导出 Markdown/JSON/HTML 是否 100% 脱敏掩码。

### 4. 双轨测试替身（Deterministic Mock vs Live Track）
- **确定性轨道（Track A）**：Mock 服务端/CLI/模型只做协议层稳定返回，**必须保留真实前端状态机、真实 Preload/IPC、真实数据库/文件存储**；同时给 Mock 加上指令钩子，支持注入慢响应（`SLOW_REPLY`）、故障退出码（`exit 17`）、晚到事件流（Abort 后延迟 `120ms` 注入事件）、多工具/AskUser/审批序列。
- **真实联动轨道（Track B · Live）**：以只读环境变量注入真实上游测试配置或本地模型网关（隔离用户历史与缓存），单独设 `project` 与合理超时预算，用于捕获 Mock 掩盖的协议握手、思考档位兼容、真实工具报错透传等真实问题。

### 5. 产物采集与事后审计证据
每条 E2E 用例失败（以及关键 Live 用例全过程）自动落盘四件套：
1. 失败时刻全窗口截图（`.png`）与关键节点主动截图；
2. 完整 Trace（Playwright `trace.zip`）与可见 DOM 快照（`error-context.md`）；
3. 浏览/渲染页 `pageerror` 与 `console.error`、网络 `>=400` 异常汇总（默认断言列表为空）；
4. 落盘文件真源快照（如生成的会话 `.jsonl`、配置文件、导出 ZIP 包、Hooks 执行日志）。

---

## 二、八大可落地 UI 几何与视觉不变量探针

仅靠 Playwright 默认 `toBeVisible()` 会放过大量 UI 事故（如被 `overflow-hidden` 裁切剩 1px 仍算 visible、按钮相互重叠、字体灰得看不清）。E2E Helper 应内置以下 8 项定量探针：

| 探针名 | 量化检测逻辑与红线 | 专治哪类隐藏 Bug |
|---|---|---|
| `assertNotClippedByOverflowAncestor` | 沿祖先链逐层计算与 `overflow: hidden/clip/auto/scroll` 及 `transform` 容器的交集面积，要求可视比例 **`>= 95%`** | 弹层/菜单/Portal Dialog 被卡片 `overflow-hidden` 或祖先 `.eq-pane-enter` `will-change: transform` 裁切隐藏 |
| `measureElementContrast` | 从元素向上遍历叠加半透明背景色合成真实背景 RGB，按 WCAG 2.1 计算相对亮度对比度：正文 **`>= 4.5:1`**、大字/UI 图形 **`>= 3.0:1`** | 浅色/高对比/深色多主题下按钮灰字白底看不清 |
| `assertNoOverlap` / `assertSiblingsNoOverlap` | 检测悬浮按钮（如回到底部）与下方容器/输入框，或同排兄弟控件的矩形交集，重叠加宽与加高严格 **`<= 1px`** | 悬浮回底按钮压住多行输入框、Swarm/Tool 标签页和计数角标互相打架 |
| `assertWithinViewport` | 断言浮层、右键菜单、Popover 四边全部处于视口内（偏差 `<= 2px`） | 右下角点击弹出菜单掉出屏幕底部或右侧截断 |
| `assertNoHorizontalOverflow` | 检查页面及指定容器 `scrollWidth - clientWidth <= 2px` | 超长不换行 URL、10 列表格或窄分屏把横向滚动条撑爆 |
| `assertNoHorizontalClipOrZeroWidth` | 检测目标容器内可见交互按钮宽 **`> 2px`** 且自身无文本水平截断冲突 | 侧栏标题在窄列被右侧徽章挤压至 `0px` 消失 |
| `assertBoundingBoxStable` | 对比同一交互组件在激活/切换状态前后的 `boundingBox`，位移 **`Δx/Δy <= 2px`** | 激活分屏或出现状态条时对话框上下左右乱跳 |
| `assertNoRawI18nKeys` | 全局扫描可见文本匹配 `\b[a-z]+\.[a-z0-9_]+\.[a-z0-9_]+\b` 裸翻译键、未替换 `{param}` 与多余对象串 `[object Object]` | 忘记配置多语言 key 或富文本拼接错误 |

---

## 三、防 Flaky 铁律

1. **选择器稳定性排序**：`getByRole` / `data-testid` > 显式 `aria-label` > 文案正则（兼容双语）> **禁止**基于 Tailwind 类名或深层 `div > div:nth-child(3)` 写定位。
2. **用可观测状态等待代替 `sleep`**：禁止硬编码 `waitForTimeout(2000)` 去赌响应时机；一律用 `expect(locator).toBeVisible()`、`expect.poll(...)`、`waitForResponse` 等条件等待（`waitForTimeout` 只在故意制造异步延迟或验证倒计时流逝时显式使用并注明原因）。
3. **单条用例完全自给自足**：不依赖上一条 `test` 创建的数据；每条 `test` 独立初始化隔离沙箱，失败不连锁拖垮整份文件。
4. **区分真实慢与真超时**：单条确定性用例应在 10–30s 内结束；出现间歇失败先排查竞态与未等待元素稳定（如 `row.hover()` 触发显隐按钮），不要靠加 `retries: 3` 掩盖并发 Bug。
