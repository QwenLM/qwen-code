# D1 / P4a：同实例 Managed 委派

[English](managed-send-binding.md) | [简体中文](managed-send-binding.zh-CN.md)

## 问题与范围

DW1 已在 `POST /session/:id/sub-sessions` 接受 `managed:<workspaceId>`。普通和 linked 发送能力均不能证明 daemon 配有 Managed bridge。浏览器切换 daemon 后仍可能持有原 provider。本切片仅处理协商与既有人工发送，不涉及目标选择、导航、Java 或 ACP 变更。

## 契约

- Serve：`run-qwen-serve.ts` 仅在各 launcher 共享的 coordinator 可用时生成每次启动唯一的公开 `managedSubSessionBinding`。`server.ts` 将它用于条件能力判定，并通过 `/managed/boot` 与 `/capabilities` 发布同一标识。bridge 未就绪的启动阶段、普通、team、managed-only 部署均省略。标识只关联实例，不授权。
- SDK：`DaemonClient.ts` 在每次 Managed 发送（含续发）前实时检查 `session_sub_session_send_managed`。混用 linked、能力缺失或预期绑定不匹配时不发 POST。直接调用者可省略绑定。会话实际所属运行时的路由拒绝过期的显式绑定，仍执行原有信任、目标和审批检查。
- Web Shell：只有校验通过的双模式 boot 按对象身份绑定 provider。现有 `/send` 路径要求能力、SDK 和绑定匹配，在本地解析前保留专用选择符，跳过本地目录更新。URL 和 provider 名称均不证明身份。嵌入式 `ChatPane` 输入框与主输入框不共享 caller 会话或绑定上下文，因此对 Managed `/send` 选择符统一拒绝并保留草稿，避免记到错误的会话名下或回退到模型。锁定工作区的 daemon 像拒绝 linked 一样拒绝 Managed 发送。带 top tag 前缀或被宿主隐藏命令接管的 Managed `/send` 草稿会在拼接前缀或隐藏命令转发前被拒绝并保留草稿；本地参数补全也不会替换显式输入的 `managed:` 目标。

## 验收与风险

验证真实 HTTP 两端、旧快照、实例切换、复制的 provider、凭据缺失和禁用模式。非法 Managed 选择符在派发前拒绝（直接请求返回 HTTP 400），过期绑定返回 409。旧端保留含专用目标的草稿（包括参数格式错误），不拦截普通消息正文。保持 Local 与 linked 行为。重启后旧绑定失效，需刷新。无待决协议问题。
