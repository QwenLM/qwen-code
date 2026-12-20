# 独立 Web Shell 提示词链接

[English](prompt-links.md) | [简体中文](prompt-links.zh-CN.md)

## 问题与范围

独立客户端能解析会话地址，但原先无法接收草稿，也无法追踪同一 daemon 内分享出去的提示词链接是否被对方打开、填入草稿或真实发送。链接文本始终视为不可信输入，不是用户回合。同一 daemon 同时支持无状态内联链接（`/#prompt=...` 与 `/session/<id>#prompt=...`）以及服务端可追踪短链（`/#promptLink=<id>` 与 `/session/<id>#promptLink=<id>`，均支持反向代理子路径与可选 `?workspace=<id>`），并忽略非聊天页面（`/settings`、`/pr-watches` 等）、`standalone`/`live` 上下文及相对路由残缺 `/session/` 路径；以 `/session` 结尾的子路径下的根聊天仍有效。子路径内部含 `/session/` 段时按保守安全取舍忽略，因为路径本身无法区分它与残缺会话路由。本阶段不含托管宿主（第二阶段对接 `managed-agent-server`）、访客权限、跨 daemon 中转、检出、模型或权限选择。片段避免 HTTP 导航或 `Referer` 泄露正文/短链 ID，但并不保密，勿分享密钥。

## 设计

`client/main.tsx` 在路由前以及后续同文档 `hashchange` 导航时统一消费 `#prompt=` 与 `#promptLink=` 片段；请求外部 `?daemon=` 目标时只清理片段而不应用；托管宿主忽略提示词链接。`client/utils/prompt-link.ts` 复用 `inferStandaloneBasePath` 与 `readNavigationUrl`，保留 token 等无关字段，拒绝混用、重复、空白、命令式内容、畸形短链 ID 与超长输入（8,000 个 UTF-16 单元），统一换行（`\r\n`、`\r`、`U+2028`、`U+2029`），删除隐藏控制符、双向控制符、畸形标签与孤立/偷渡的变体选择符，同时保留合法 emoji 基字符后的呈现选择符（`U+FE0F`/`U+FE0E`）、表情连接符（emoji 间的 `U+200D`）、校验通过的 RGI 标签序列旗帜（英格兰、苏格兰、威尔士），以及字母或组合标记间的正字法 ZWNJ/ZWJ（`U+200C`/`U+200D`）。内联文本与服务端拉取的短链正文均走同一清洗逻辑，仅将清洗后文本和删除计数交给预览。可见指令仍可能有害。

`packages/cli/src/serve` 在 `~/.qwen/serve/prompt-links.json` 持久化可追踪提示词短链（进程级、写操作通过 `proper-lockfile` 跨进程加锁执行读改写、读操作直读磁盘并将非 `ENOENT` I/O 错误显式上抛而非缓存为空、JSON 损坏或 `schemaVersion` 不受支持时请求失败并保留原文件字节、原子写入、单创建者 100 条与全局 500 条上限、单条保留最近 50 条事件展示记录并单独持久化上限 1,000 条的 `sentPromptIds` 去重表、响应全部带 `Cache-Control: no-store`）。创建链接绝不淘汰他人的有效链接，也绝不返回死链：若全局 500 条已被其他创建者的有效链接占满且无可淘汰的非活跃或本创建者旧条目，则直接返回 `400 prompt_link_capacity_reached` 且不修改存储。接口（`GET/POST /prompt-links`、`GET /prompt-links/:id`、`POST /prompt-links/:id/events`、`POST /prompt-links/:id/revoke`、`DELETE /prompt-links/:id`）完全在服务端解析调用者身份：开启 Remote OAuth 时从已验证会话取 `{ kind: 'oauth', providerId, subject, displayName }`，列表、撤回与删除严格限制为仅创建者可操作；单令牌/本机回环 daemon 共享 operator 桶并诚实标记 `local`/`bearer`（不伪造用户名）。接收方读取 `GET /prompt-links/:id` 不暴露历史使用事件，且在已撤回、已过期或达到发送次数上限（`sentCount >= maxUses`）时返回 `410` 且绝不下发正文。`POST /prompt-links/:id/events` 校验服务端保存的工作区/会话范围（不匹配返回 `409`）。`POST /session/:id/prompt` 接受可选的 `promptLinkId` 与 `promptLinkEdited`（在 `classifyPromptRequest` 中从 `forwardedBody` 剥离，不透传给 ACP 子进程），并仅在 prompt admission 成功且短链仍处于 `active` 并匹配工作区/会话范围时记录按 `promptId` 去重的 `sent` 事件（附 `sessionId`、`workspaceCwd`、操作者及 `edited` 标记）。`POST /session/:id/mid-turn-message` 接受同样的可选归因字段，并在 daemon 接纳回合内消息时按 `messageId` 去重记录 `sent` 事件；被 `session_idle` 拒绝时回退到普通 prompt 准入路径记录。

`client/App.tsx` 挂载 `PromptLinkFeature`（控制 `App.tsx` 增量极小，并保持 `managed-host` 零 daemon 运行时依赖）。`PromptLinkDialog` 在连接及输入框就绪后展示纯文本确认对话框（加载记录、只读预览或存在附件时阻止），限定当前工作区与精确会话或空白新聊天（短链同时在预览/应用前校验服务端权威范围元数据）。明确确认时先将原草稿存入输入历史、填入编辑器、上报 `applied`，并在内存中绑定按 `sourceVersion`、`cwd`、`sessionId` 作用域化的草稿归因（`usePromptLinkAttribution`）。归因仅在输入框发送（及失败消息重试 `FailedPrompt`、以及入队后回合内插入被拒 `session_idle` 回退普通提交的队列消息）路径解析，不绑定编辑重发历史消息等非输入框 `sendPrompt` 调用；历史搜索/召回替换草稿时解除归因（按 Esc 取消搜索时保留），命令式文本不归因，并在 admission 成功后（或输入框消息入队后）清除；取消时对短链上报 `dismissed` 且不改原稿。轻量的双页签弹层 `PromptLinksManagerDialog` 通过输入框 `+` 菜单（`AddMenu` 消费 `PromptLinkManagerContext`，不新增一级侧栏页）按需打开，支持「生成并复制链接」（仅在当前会话具备工作区 `cwd` 时提供“当前会话”目标，并在创建前复检）与「已分享列表（待打开/已打开/已填入草稿/已取消/已发送[已编辑]、使用者、时间、跳转会话、复制、撤回、删除）」。

## 验收

测试 Unicode 与 emoji 边界（合法 emoji 序列、RGI 标签序列旗帜与正字法脚本连接符保持 `removed: 0`；偷渡变体选择符/畸形标签/双向控制符/零宽字符均被移除并计数）、子路径（含以 `/session` 结尾的路径）与 `?workspace=` 路由、同文档 `hashchange` 链接、token 共存、目标切换、取消与替换。短链部分测试服务端持久化（含 JSON 损坏或 `schemaVersion` 不支持时拒绝写入并保留原文件字节、跨进程一致性以及只读/不可读恢复）与 OAuth 仅创建者可见/可撤回隔离（非创建者撤回/删除返回 `403`，失效链接返回 `410` 且不泄露正文）、`forwardedBody` 剥离、仅 admission 成功后记录 `sent`（原样/已编辑、`promptId`/回合内 `messageId` 幂等、回合内直接接纳与队列入队回退提交、历史召回清除归因而 Esc 保留），以及前端创建/监控/撤回/删除/跳转会话交互。在真实浏览器对照构建后的 `qwen serve` 验证清洗预览、告警计数、手动发送前无提示词请求、刷新不重复导入，以及完整短链闭环（`unused → opened → applied → sent`、会话跳转与撤回拦截）。
