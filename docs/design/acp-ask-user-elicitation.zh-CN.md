# 为 `ask_user_question` 支持标准 ACP 表单诱导（`elicitation.form`）

[English](acp-ask-user-elicitation.md) | [简体中文](acp-ask-user-elicitation.zh-CN.md)

## 范围

在 `packages/cli/src/acp-integration/` 中为 `ask_user_question` 增加标准 ACP
表单诱导（`elicitation/create`，`mode: 'form'`）支持，覆盖主链路 `Session`
工具执行、共享循环 `acp-tool-batch` 以及嵌套子代理 `SubAgentTracker` 审批路径。
[权限选项设计](2026-12-17-acp-question-choices.zh-CN.md) 定义了富客户端识别规则和
`session/request_permission` 回退行为（#11361）。

## 能力分层与回退

1. **Qwen 富客户端**必须声明
   `clientCapabilities._meta['qwen.structuredQuestions'] === true` 才能使用
   携带 `_meta.qwenQuestions` 和 `answers` 的 `session/request_permission` 流程。
   此流程优先于原生表单。
2. **标准 ACP 客户端**：声明表单诱导能力（`clientCapabilities.elicitation.form`，
   或未设置 `form: null` 且未仅声明 `url` 的 `clientCapabilities.elicitation`）时，
   通过 `unstable_createElicitation` 发送单次 `elicitation/create` 表单请求：
   - 单选题映射为带 `oneOf` 的 `type: 'string'`。
   - `multiSelect: true` 多选题映射为带 `items.anyOf` 的 `type: 'array'`。
   - 多问题提示合并为同一个 `requestedSchema` 对象下的 `q0`、`q1` 等属性。
   - 表单诱导通过 `SessionPermissionQueue` 串行化，避免交互提示重叠，并使空闲休眠
     感知正在等待用户输入的状态。
   - `action: 'decline'` 与 `action: 'cancel'` 直接取消工具调用而不回退；中断信号
     直接向上传播而不回退。
   - 非中断运行时失败（或客户端未实现 `unstable_createElicitation`）时，平滑回退到
     `session/request_permission`。
3. **未声明任一能力的客户端**直接使用与表单请求失败时相同的权限回退流程。
   请求中省略 `rawInput` 和 `_meta.qwenQuestions`。只有一道单选题时，每个选项
   对应一个按钮，另有 **Cancel (reply in chat)** 按钮。多道题或一道多选题
   仅提供取消按钮。

## 答案映射与可信答案记录

客户端在 `action: 'accept'` 中返回的 `q0`、`q1` 等字段按索引键（`"0"`、`"1"`……）
映射为字符串（多选数组以 `', '` 拼接），与
`packages/core/src/permissions/trusted-user-answers.ts` 中的
`parseAnswerQuestionIndex` 保持一致。`confirmationDetails.onConfirm` 与
`recordTrustedUserAnswers` 接收同一份解析后的答案映射。

## 验收

- 构建并对 `packages/cli` 进行类型检查，并补充单元测试覆盖：
  - 能力分层（`qwen.structuredQuestions`、`elicitation.form`、`elicitation: {}`、
    `elicitation: { url: {} }`、`elicitation: { form: null }` 及缺省能力）；
  - 单选、多选、多问题与 `recommended` 选项的 schema 构建及索引键答案解析；
  - `accept`、`decline`、`cancel`、中断以及非中断运行时失败回退到
    `session/request_permission`；
  - `acpAgent` → `Session`（含 `recordTrustedUserAnswers`）、`acp-tool-batch` 与
    `SubAgentTracker` 的完整接线。
