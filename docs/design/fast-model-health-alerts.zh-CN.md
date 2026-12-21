# 快速模型健康告警

[English](fast-model-health-alerts.md) | [简体中文](fast-model-health-alerts.zh-CN.md)

## 问题

Web Shell 用户可能选中一个不可用的快速模型，却看不到持续且可操作的提示。
会话标题生成失败时接口返回 HTTP 200 与 `reason: "model_error"`，界面只显示通用
的“生成标题失败”；底层模型错误只写入调试日志。当配置的快速模型无法解析
（模型不存在、角色不支持或缺少凭据）时，多数消费方静默降级，侧栏没有任何
提示。

侧栏左上角已经展示 daemon 资源告警（Load、内存、磁盘），但快速模型配置问题属于
工作区作用域，而不是 daemon 宿主资源采样，因此需要单独的、按工作区作用域的告警。

## 现状

- `packages/core/src/services/sessionTitle.ts` 把所有模型调用异常都折叠为
  `model_error`；`packages/cli/src/acp-integration/session-title-suggestion.ts`
  原样保留该 reason，并把子进程超时映射为 `model_error`。
- `packages/web-shell/client/components/sidebar/sessionTitleSuggestion.ts`
  只区分 `empty_history` 和 `transcript_too_large`，其余 reason 全部回退到
  `sidebar.renameAiSuggestFailed`。
- `packages/cli/src/serve/routes/workspace-settings.ts` 只返回快速模型选择器值，
  不提供有效性诊断。
- `packages/web-shell/client/components/sidebar/SidebarHealthStrips.tsx` 从
  `/daemon/status` 渲染宿主资源条；没有工作区模型告警。

## 目标

1. 为 Web Shell 的 AI 标题生成提供可操作、不泄露敏感信息的失败分类
   （限流、鉴权、网络、超时、无效响应、未配置模型）。
2. 在工作区设置响应中计算静态、无凭据的快速模型诊断，不发起任何网络探测。
3. 仅当当前工作区配置的快速模型无效时，在侧栏左上角显示紧凑告警条；点击打开
   快速模型选择器。配置正常或未设置时不增加任何占位宽度。

## 非目标

- 不做后台端点健康探测。
- 不为瞬时端点失败或未设置快速模型常驻告警。
- 用户触发的标题生成运行失败时，不自动静默回退主模型。
- 不修改 daemon 全局资源监控或 `/daemon/status` issues。

## 方案

### S1：标题生成失败原因可操作化

扩展标题生成失败 reason 联合类型：

- `rate_limited`（HTTP 429、提供方配额耗尽、容量过载）
- `auth_error`（HTTP 401/403 或鉴权分类）
- `network_error`（传输/网络失败）
- `timeout`（请求超时，包含子进程生成超时）
- `invalid_response`（不符合 schema 或空 JSON 响应）

`tryGenerateSessionTitleFromHistory` 使用 `classifyRetryError` 对抛出的异常分类，
当 SDK 包装底层异常时沿 `Error.cause` 继续判定。现有 reason 保持不变。桥接白名单、
SDK 类型、Web Shell 失败文案和 `/rename --auto` 文案补齐对应分支。Web Shell 为每个
reason 映射本地化、可操作提示（包含 `no_model`）。daemon 标题路由对失败原因记录
脱敏告警日志（`sessionId`、`reason`），对空历史等预期无标题结果记录 info 日志。

### S2：静态快速模型体检

新增 `packages/cli/src/serve/fast-model-diagnostic.ts`，并在工作区设置状态响应中发布
可选的 `fastModelDiagnostic` 字段：

```ts
interface DaemonFastModelDiagnostic {
  state: 'ok' | 'unset' | 'invalid';
  model?: string; // 匹配到的模型 id 展示值；无法识别的选择器不回显
  issue?:
    | 'malformed_selector'
    | 'no_active_auth'
    | 'model_not_found'
    | 'unsupported_role'
    | 'missing_credential';
}
```

诊断复用 `ModelsConfig` 与工作区设置快照，镜像 `Config.getFastModel` 的解析规则：

- 空值/未设置 → `unset`
- 选择器解析失败 → `malformed_selector`
- 裸选择器没有可用的当前认证类型 → `no_active_auth`
- 没有配置的模型 id 匹配 → `model_not_found`
- 只匹配到 voiceOnly/imageOnly/visionOnly 模型 → `unsupported_role`
- 固定端点（`\0<baseUrl>`）匹配到可用条目时选择该声明条目；匹配不到时丢弃 pin
  并回退到默认首个同 id 条目（与 `Config.getFastModel` 一致），因此不判为 invalid
- 匹配条目声明了 `envKey`，且运行时环境快照（非空时）中缺失该变量，并且该模型
  与主模型不同认证类型（或主模型没有已解析凭据）→ `missing_credential`；默认
  side-query 路由对同认证类型目标会继承主模型的已解析凭据（无论 `envKey` 是否
  相同），跨认证类型目标则需要自身密钥
- 其他情况 → `ok`

不发起网络请求；诊断评估出现意外错误时省略该字段，不让设置请求失败。

### S3：侧栏告警条

`SidebarHealthStrips` 接受 `fastModelDiagnostic` 与 `onOpenFastModelSettings`。当诊断
状态为 `invalid` 时，使用既有警告条样式和模型图标渲染紧凑告警条
（`data-web-shell-fast-model-strip`）。悬停/无障碍文案包含本地化问题详情；选择器
仅在匹配到已配置模型时附带其脱敏展示值。点击触发 `onOpenFastModelSettings`，在
`App.tsx` 中打开快速模型选择器。
正常或未设置时不渲染、不加宽度。折叠 rail 的告警条计数支持新增告警条。

## 约束

- 诊断发布的模型选择器必须经过 `publicAuxModelSelectorValue` 处理、去掉
  `\0endpoint` 后缀，并拒绝 URL 形态或含凭据的展示值（内嵌 `://`、
  query/fragment、userinfo、空白/控制字符、路径分隔符开头或超长字符串）；只有
  匹配到已配置模型 id 的选择器才显示——无法识别的选择器（无论裸字符串还是带
  authType 前缀）都可能是粘贴的凭据，仅保留问题码、不回显选择器；匹配到的 id
  仍须通过上述形状检查。不能通过诊断载荷或侧栏无障碍文案泄露凭据或 URL userinfo。
- 诊断计算不能把设置 GET 变成 500。
- 告警条文案放在与现有资源/磁盘条类似的小型多语言 copy 模块中，避免牵动庞大的
  i18n 目录；标题失败文案沿用既有分语言 i18n 目录。

## 验证计划

- core 标题失败分类、CLI outcome 映射、桥接白名单归一化与 Web Shell 失败文案单测。
- `diagnoseFastModelSetting` 覆盖各状态与脱敏的单测。
- 设置路由测试断言 GET 返回 `fastModelDiagnostic` 且不泄露凭据。
- `SidebarHealthStrips` 组件测试覆盖显示/隐藏告警条及点击回调。
- 按仓库规范执行 `npm run build --workspace=@qwen-code/sdk`、
  `npm run build --workspace=@qwen-code/acp-bridge`、定向 vitest 以及
  `npm run build && npm run typecheck`。

## 验收标准

- 429/限流、鉴权、网络、超时、无效响应或未配置模型失败时，标题生成给出具体的
  本地化提示，而不是通用失败文案。
- 配置的快速模型无效时，侧栏显示包含问题类型的告警条；选择器匹配到已配置模型时
  附带其脱敏 id；点击打开快速模型选择器。
- 快速模型未设置或正常时不显示告警条；诊断无法评估时设置 GET 仍返回 200。
- 诊断载荷与 UI 文案中不出现原始提供方错误、API Key 或含凭据 URL。

## 待决问题

- 带迟滞阈值的运行时失败追踪（连续 side-query 失败）留待后续跟进；本次只做静态
  配置诊断与动作级失败原因。
- 保存快速模型后立即传播到活跃会话也留待后续；设置快照刷新后告警即消失。
