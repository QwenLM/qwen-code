# Managed 会话结果目录

[English](web-shell-managed-result-catalog.md) | [简体中文](web-shell-managed-result-catalog.zh-CN.md)

## 缺口与范围

Managed 的输出页签通过 `listArtifacts` 列出已保存产物，并且只有在显式打开条目后才进入 `getResult` 查看器。当前缺少基于已加载工具结果元数据的会话级目录，因此发现某个结果只能依赖聊天卡片或一次内容列表 API 调用。

本改动在 `ManagedRightPanel` 新增只读、仅元数据的会话结果目录贡献项。条目仅从已加载会话消息中已有的 `PublicToolResult` 元数据投影而来。不新增协议字段、服务端改动、依赖，也不在列表阶段调用任何内容读取 API。比较、固定、重命名、精确跳转和 SQL 草稿仍不在范围内。

## 契约与决策

- **数据来源**：`projectManagedToolResultCatalog(messages, sessionId)` 遍历 `tool_group` 消息（含嵌套 `subTools`），只保留 `session_id` 与当前会话一致的结果。重复的 `item_id` 投影保留最高的 `projection_revision`，并保持稳定输入顺序。
- **仅元数据条目**：每个条目展示 `item_id`、`turn_id`、工具名称、execution/capture/delivery 徽章、可选 `reason_code` 以及是否存在 `stdout` 产物；列表不渲染获准预览文本或产物字节。
- **列表阶段零读取**：渲染目录不调用 `getResult`、`listArtifacts`、`getArtifact`、`readRange` 或 `downloadArtifact`；恢复的非激活页签主体在首次选中前保持未挂载。现有权限、撤权、能力关闭、获准预览逐字节校验等语义全部保持不变。
- **详情复用**：点击条目会打开现有的 `tool_results:<itemId>` 查看器页签，底层仍为 `ManagedToolResultContent`，继续沿用现有 forbidden/unavailable 展示，并仅在详情路径读取字节。Managed 会话在有宿主打开结果路径时会经由它路由；程序化打开会把焦点移到新的激活页签并滚入页签条可见区域。
- **生命周期**：目录贡献项仅在存在工具结果读取器且已加载消息时注册。目录接收面板 `active` 标志，在隐藏时跳过投影与行渲染；对话记录加载中抑制空态文案，就绪或失败后再展示。会话切换会重挂载面板并按会话 ID 过滤；消息刷新会重新投影并移除过期条目；能力被收回时贡献项及已打开的页签会被移除。
- **呈现**：目录复用 `ManagedToolResultBadges` 与 `shelfMessages` 的标题/空态文案。条目为原生按钮，保留键盘焦点环、粗指针最小高度和既有语义 token。

## 验证与验收

`managed-tool-result-catalog.test.ts` 覆盖会话过滤、嵌套工具递归、最新版本去重与空输入。`ManagedRightPanel.catalog.test.tsx` 覆盖零内容读取的元数据渲染、添加菜单可发现性、点击传递正确 itemId 到查看器、无权限/不可用条目仅显示元数据且不读取字节、会话切换与刷新清理、能力撤权清理、非激活投影跳过、对话加载空态抑制、无 stdout 与无标题工具分支、页签焦点/滚动、宿主打开结果路由以及延迟挂载恢复详情页签。`ManagedSessionsPage.right-panel.test.tsx` 覆盖从真实适配对话记录打开目录并路由到 Outputs 详情页签。既有 Managed 右侧栏、工具结果面板、获准数据预览与 i18n 测试套件保持通过。
