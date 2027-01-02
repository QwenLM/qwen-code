# Managed 会话结果目录

[English](web-shell-managed-result-catalog.md) | [简体中文](web-shell-managed-result-catalog.zh-CN.md)

## 缺口与范围

Managed 的输出页签通过 `listArtifacts` 列出已保存产物，并且只有在显式打开条目后才进入 `getResult` 查看器。当前缺少基于已加载工具结果元数据的会话级目录，因此发现某个结果只能依赖聊天卡片或一次内容列表 API 调用。

本改动在 `ManagedRightPanel` 新增只读、仅元数据的会话结果目录贡献项。条目仅从已加载会话消息中已有的 `PublicToolResult` 元数据投影而来。不新增协议字段、服务端改动、依赖，也不在列表阶段调用任何内容读取 API。比较、固定、重命名、精确跳转和 SQL 草稿仍不在范围内。

## 契约与决策

- **数据来源**：`projectManagedToolResultCatalog(messages, sessionId)` 遍历 `tool_group` 消息（含嵌套 `subTools`），只保留 `session_id` 与当前会话一致的结果。重复的 `item_id` 投影保留最高的 `projection_revision`，并保持稳定输入顺序。
- **仅元数据条目**：每个条目展示 `item_id`、`turn_id`、工具名称、execution/capture/delivery 徽章、可选 `reason_code` 以及是否存在 `stdout` 产物；列表不渲染获准预览文本或产物字节。
- **列表阶段零读取**意味着渲染目录不调用 `getResult`、`listArtifacts`、`getArtifact`、`readRange` 或 `downloadArtifact`。恢复的输出列表和详情页签在首次选中时挂载读取器，之后切换页签时保持挂载。后台终端仍会注册释放回调，确保关闭终端页签时释放原 PTY。审批、预览逐字节校验、权限、撤权和能力门控保持不变。
- **详情复用**沿用现有 `tool_results:<itemId>` 查看器、无权限和不可用状态及内容校验。选择目录条目后，焦点移至详情页签，关闭按钮随页签一起滚入可见区域。关闭面板时焦点回到面板外的原入口。自动恢复面板时不主动聚焦页签。
- **生命周期**：目录贡献项仅在存在工具结果读取器且已加载消息时注册。目录接收面板 `active` 标志，在隐藏时跳过投影与行渲染；对话记录加载中抑制空态文案，就绪或失败后再展示。会话切换会重挂载面板并按会话 ID 过滤；消息刷新会重新投影并移除过期条目；能力被收回时贡献项及已打开的页签会被移除。
- **呈现**：目录复用 `ManagedToolResultBadges` 与 `shelfMessages` 的标题/空态文案。条目为原生按钮，保留键盘焦点环、粗指针最小高度和既有语义 token。

## 验证与验收

投影测试覆盖会话过滤、嵌套工具、最新版本去重与空输入。面板测试覆盖元数据标签、无权限和不可用结果、加载、刷新、会话切换和能力收回。恢复目录时应无内容请求。首次选择恢复的输出时加载一次，再次访问时复用已挂载的查看器。页面测试检查进入详情和关闭面板时的焦点。终端测试确认显式关闭恢复的后台终端时，针对原 ID 发送一次释放指令。
