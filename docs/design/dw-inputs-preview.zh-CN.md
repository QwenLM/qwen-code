# 已保存工作流的输入与预览

[English](dw-inputs-preview.md) | [简体中文](dw-inputs-preview.zh-CN.md)

## 问题与范围

run-saved 已支持 JSON，但 WorkflowRunsPage 只传名称。增加 Web Shell 启动表单，不增加脚本语言或执行路径。不改变权限、审批、重试、重放和运行中详情。

## 设计

- CLI 读取保存详情时显式选择从 core 字面量解析器读取 `meta.inputs`。ACP 和 SDK 将它作为不可信的可选元数据返回，同时提供静态 agent 调用点数、参数深度及配置的告警阈值。不执行脚本。调用点数不是代理总数，告警不是硬上限。实际展开规模与成本未知。预览只是快照，启动仍按名称解析。
- 同步扫描可能重复遍历嵌套调用。去除元数据后的脚本正文按 UTF-8 编码超过 8 KiB 时，跳过扫描。跳过扫描或预览计算失败时，省略可选统计，保留元数据与输入声明；正文超过 8 KiB 且正文与完整源码均未超过 64 KiB 硬上界、已知预检或确定性拒绝时，返回不带统计的拒绝型 `preview.error`，仍然阻止启动表单；正文或完整源码超过硬上界的脚本则完全省略 `preview`。只有元数据解析或校验失败才设置 `metaError`。
- 弹窗打开期间重新读取定义时，如果各字段的顺序、名称、类型、必填状态和默认值均未改变，保留草稿。否则按新声明重新初始化表单。
- 示例：`inputs: [{name: 'topic', type: 'string', required: true}, {name: 'limit', type: 'number', default: 3}, {name: 'dry', type: 'boolean', default: false}]`。名称唯一、默认值类型和必填值是 Web Shell 表单规则，不是运行时策略。拒绝畸形声明。字符串使用多行文本框。拒绝非有限数字和不安全整数，大整数 ID 请以字符串传入。无字段时接受任意 JSON 类型；空白省略 args，null 则显式传递。不保存草稿，不应输入秘密：运行记录可能保留参数。
- 通过 `workflowToolFeatures.runSavedArgs` 控制弹窗，否则保留旧版仅名称按钮。只有确认才通过现有会话动作传 SDK 参数。绝不将草稿降级成无参请求。切换会话时重置。

## 验收

定向测试字面量提取、详情传输、无效表单、假值、取消与旧调用。通过独立 daemon 和 Chromium 验证确认前无写入、JSON 精确传输。无待定设计问题。
