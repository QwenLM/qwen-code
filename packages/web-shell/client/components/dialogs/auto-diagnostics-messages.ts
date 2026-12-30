/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const en = {
  title: 'Auto diagnostics',
  unavailable: 'Diagnostics unavailable for this session or version.',
  stage1: 'Fast review',
  stage2: 'Second review',
  mainFallback: 'Timeout fallback',
  hidden: 'Unavailable',
  disabled: 'Disabled',
  closed: 'Circuit closed',
  failure: 'Service failure recorded; circuit still closed',
  cooldown: 'Circuit open · Next attempt possible from',
  eligible: 'Cooldown elapsed; next review can try again',
  probing: 'Retry in progress',
  noHealth: 'Circuit status unavailable for this configuration',
  error: 'Error',
  warning: 'Warning',
  info: 'Note',
  blank_model_override: 'Remove the blank override or specify a model.',
  invalid_model_override: 'Correct the model ID or remove the override.',
  incompatible_model_override: 'Select a text model for classification.',
  unregistered_model_override:
    'Check the model ID and register it in modelProviders.',
  timeout_below_floor: 'Remove the invalid timeout to use the default.',
  timeout_too_high: 'Reduce the timeout to avoid long waits.',
  stage2_timeout_shorter_than_stage1:
    'Give stage 2 at least as much time as stage 1.',
  stage2_thinking_enabled_tight_timeout:
    'Allow at least 15 seconds for stage 2 thinking.',
  stage1_same_as_main_no_fallback:
    'Choose a different fast model to enable timeout fallback.',
  classify_all_shell_allow_conflict:
    'Review broad shell allowances alongside classifyAllShell.',
  conflicting_hints: 'Remove conflicting allow and deny hints.',
  deprecated_deny_hints: 'Move deny hints to softDeny or hardDeny.',
  hint_length_exceeded:
    'Shorten long hints or environment entries to prevent truncation.',
  hint_count_exceeded: 'Reduce the number of hints or environment entries.',
  mcp_arguments_not_forwarded:
    'MCP arguments are hidden. Check explicit tool rules.',
  cross_provider_data_flow:
    'A different endpoint receives review data. Check its privacy policy.',
};

const zh: typeof en = {
  title: 'Auto 健康与配置',
  unavailable: '当前会话或版本无法提供诊断。',
  stage1: '快速初审',
  stage2: '二次复审',
  mainFallback: '超时回退',
  hidden: '不可用',
  disabled: '未启用',
  closed: '未熔断',
  failure: '已记录服务失败，尚未熔断',
  cooldown: '已熔断 · 下次最早可尝试时间：',
  eligible: '冷却已结束，下次审查可重试',
  probing: '正在重试',
  noHealth: '当前配置暂无可用熔断状态',
  error: '错误',
  warning: '警告',
  info: '提示',
  blank_model_override: '删除空的模型覆盖项或指定模型。',
  invalid_model_override: '修正模型 ID 或删除覆盖项。',
  incompatible_model_override: '请选择支持文本分类的模型。',
  unregistered_model_override: '检查模型 ID 并在 modelProviders 中注册。',
  timeout_below_floor: '移除无效超时值以使用默认值。',
  timeout_too_high: '缩短超时时间，避免长时间等待。',
  stage2_timeout_shorter_than_stage1: '复审超时应不短于初审。',
  stage2_thinking_enabled_tight_timeout: '请为复审思考预留至少 15 秒。',
  stage1_same_as_main_no_fallback: '选择与主模型不同的快速模型以启用超时回退。',
  classify_all_shell_allow_conflict:
    '请核对宽泛的 Shell 放行规则与 classifyAllShell。',
  conflicting_hints: '删除互相冲突的允许和拒绝提示。',
  deprecated_deny_hints: '将 deny 提示迁移到 softDeny 或 hardDeny。',
  hint_length_exceeded: '缩短提示或环境条目，避免被截断。',
  hint_count_exceeded: '减少提示或环境条目数量。',
  mcp_arguments_not_forwarded: '未转发 MCP 参数，请核对显式工具规则。',
  cross_provider_data_flow: '审查数据将发往不同端点，请核对隐私政策。',
};

export const autoDiagnosticsMessages = (language: string) =>
  language === 'zh-CN' ? zh : en;
