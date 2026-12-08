# Overlay · AI Agent / LLM 与桌面客户端专项测试域

> 按需加载模块：仅当目标项目包含 **LLM / AI Agent 网关、流式对话交互、沙箱工具执行** 或 **Electron / Tauri 等原生桌面客户端** 时读取本文件。普通后端 API、纯 CLI 或常规 Web 站点无需加载。

---

## 一、AI / LLM / Agent 核心检查域

1. **模型目录、能力映射与多协议适配**
   - 校验不同模型能力档位（例如思考深度/推理开关钳制）不会越界传递给不支持的后端；
   - 多协议路由切换（如 Completions / Responses / Anthropic Messages）时参数结构、工具声明与 Usage 字段对齐；
   - 测试“连接检测”功能：界面显示已脱敏掩码密钥时，提交测试能否用真实已保存凭据而非掩码字符串去请求。
2. **流式交互、排队与防僵尸复活（FSM 重点）**
   - 流式输出进行中触发排队发送（Queue）、打断转向（Steer）与强制中止（Abort）：使用模拟延迟事件钩子验证在点击 Stop 后晚到 `100ms+` 的残留 chunk 不会让气泡/状态机“死灰复燃”；
   - 超时看门狗触发后给出明确恢复路径，不损坏或丢失当前会话持久化历史；
   - 连续重复短文本（使用 `worst-case-fixtures.ts#makeRepeatedMessages`）重发、编辑或分叉时，定位锚点精确命中目标消息而不是误改第一条匹配文本。
3. **工具调用、沙箱边界与权限撤销**
   - 只读模式与审批模式策略前后端一致，高危命令定级不可被路径变形（`../`、符号链接、引号嵌套）绕过；
   - 同会话“始终允许”授权生效后，若用户在 UI 撤权，后端策略表必须即时同步失效，且残留审批卡片不得劫持正常输入；
   - 工具报错或沙箱拒绝时，向用户界面透传清晰报错，禁止泄露裸 ANSI 转义码、系统内部提示词 XML 标签或明文 API Key。
4. **上下文管理与观测统计**
   - 上下文压缩（如 `/compact`）或大附件裁剪后，会话核心约束与结构完整；
   - 多类型附件（图片/代码引用/大 Diff）达到上限与失败重试时载荷保留一致；
   - Token 用量、成本统计与实际 API Usage 吻合，导出 Markdown/JSON/HTML 经 `FAKE_SECRETS` 验证 100% 脱敏。

---

## 二、Electron / 原生桌面端专项检查域

1. **窗口生命周期、IPC 契约与多屏 DPI**
   - Preload / IPC 通道保持白名单暴露与参数 Schema 校验，不裸透传高危 Node 能力；
   - 跨 100% / 150% / 200% 缩放屏幕拖动窗口、最小化到系统托盘、全局快捷键冲突及原生系统菜单行为纳入 `L6` 人工手操必测项。
2. **分屏与局部滚动容器防假绿**
   - 使用 `ui-invariants.ts` 重点扫查侧栏、底部多行输入框与悬浮回底按钮之间的 `assertNoOverlap` 冲突，以及多栏分屏窄宽切换时的 `assertBoundingBoxStable` 与 `assertNotClippedByOverflowAncestor`。
3. **跨平台文件系统与 Worktree 清理边界**
   - Windows 路径反斜杠、盘符大小写混合、带空格中文路径（`EXTREME_STRINGS.cjkAndSpacesPath`）与保留文件名处理；
   - 若测试或产品在 Windows 使用 NTFS 目录联接点（Junction）或符号链接，卸载或清理必须使用 `removeJunctionOrSymlinkSafely()`，严禁递归删除穿透源目录；
   - 存在本地桌面进程或文件句柄短时占用时，测试隔离目录清理须使用 `cleanupTempDirWithRetry()`。
