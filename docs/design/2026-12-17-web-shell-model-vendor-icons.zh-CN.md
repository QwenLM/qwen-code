# Web Shell 模型厂商图标

[English](2026-12-17-web-shell-model-vendor-icons.md) | [简体中文](2026-12-17-web-shell-model-vendor-icons.zh-CN.md)

状态：已实现

## 问题

Web Shell 输入框模型选择器里，每个模型行都显示同一个通用指示图标。用户在配置了
多个厂商的模型后无法一眼分辨模型归属，且未选中行的前置图标除了「未选中」之外
不携带信息。

## 目标

- 当能判断模型厂商时，在输入框模型选择器的模型行上显示可识别的厂商标识。
- 保持现有行布局、宽度与可访问名不变；图标替换未选中行的通用指示图标，不新增
  一列。
- 优先按模型家族而非协议归属识别，使 OpenAI/Anthropic 兼容网关下的模型仍显示
  真实厂商。
- 无法识别厂商时保留现有通用 `ModelIcon` 兜底。

## 非目标

- 不修改模型选择器宿主 API（`WebShellModelPickerOptions`）与浮层内容。
- 不在设置页模型管理、对话框或输入框工具栏模型按钮上加入厂商图标。
- 不向 daemon 协议新增结构化厂商字段。

## 现状

`DaemonModelInfo` 已携带 `authType`、`baseUrl`、`envKey`，但 `App.tsx` 与
`ChatPane.tsx` 构造 `availableModels` 时只保留了 `{ id, label }`。
`ToolbarDropdownRow` 已有 16px 的 `.modelIndicator` 槽位：选中行显示勾选图标，
其余显示通用 `ModelIcon`，无需改行布局。

## 方案

### 数据流

- `App.tsx` 与 `ChatPane.tsx` 在每条 `availableModels` 上透传 `authType`、
  `baseUrl`、`envKey`。
- `composerModels.ts` 的 `ComposerModelOption` / `ComposerModelHint` 携带这些
  可选字段；`appendUnavailableComposerModels` 在可用模型条目上保留它们。
- `useModelShortcuts` 已把原始目录条目展开进列表项，归属提示无需额外管道即可
  到达 `DropdownItem`。

### 归属判定顺序

`client/utils/modelVendor.ts` 中的 `resolveModelVendor` 按以下顺序判定：

1. 从规范化后的 `id` 与 `label` 识别模型家族（去掉尾部 `(authType)`、前导
   `[...]` 中转标签，并检查 `/` 分隔的各段）：Qwen、DeepSeek、
   Claude/Anthropic、GPT/OpenAI/o 系列、Gemini/Gemma/Google、GLM/Z.ai、
   Kimi/Moonshot、MiniMax、Grok/xAI、Mistral 家族、Llama/Meta、豆包、混元。
2. `baseUrl` 主机名（DashScope、DeepSeek、Anthropic、OpenAI、Google、
   Moonshot、MiniMax、Z.ai、xAI、Mistral、火山引擎、腾讯云）。
3. `envKey`（例如 `DASHSCOPE_API_KEY`、`DEEPSEEK_API_KEY`），仅在未配置
   显式 `baseUrl` 时生效——端点覆盖可能是复用同一环境变量名的代理，服务不透明
   模型。
4. 仅限单一厂商的认证类型：`qwen-oauth`、`qwen-subscription`、`gemini`、
   `vertex-ai`。

仅代表协议的认证类型（`openai`、`anthropic`）与混合网关（`openrouter`、
`modelscope`）本身不归属任何厂商。

### 渲染

`ModelVendorIcon` 渲染内联 `currentColor` SVG（24 单位 viewBox、16px 盒、
`aria-hidden="true"`、`data-model-vendor="<vendor>"`）。路径数据来自
`@lobehub/icons-static-svg`（MIT）。`ToolbarDropdownRow` 在识别到厂商时用厂商
图标替换未选中行的通用 `ModelIcon`；选中行保留勾选图标，未知厂商保留
`ModelIcon`。

## 决策与理由

- **家族优先于协议**：本机配置用 `authType: anthropic` 指向代理，实际模型是
  `DeepSeek/deepseek-v4.1-flash`；按协议归属会显示错误厂商。
- **复用现有指示槽位**：不压缩标签列宽度，保留长模型名刻意的换行行为。
- **单色 `currentColor` 图标**：跟随现有主题与禁用态，无需维护每厂商颜色表。
- **暂不加结构化协议字段**：保持 daemon 与扩展 API 不变；现有主机、环境变量
  与模型 id 足以覆盖当前模型目录。

## 风险与约束

- 命名不透明的自部署/微调模型与自定义代理会回退到通用图标。
- 品牌图形路径数据为 MIT 许可，但厂商标识仍属厂商商标；维护者后续可改为字母
  徽标。
- 图标为装饰性且 `aria-hidden`，模型行的可访问名仍等于模型标签。

## 验证

- 单测覆盖模型家族识别、中转优先、host/env/auth 回退以及拒绝按纯协议认证类型
  归属。
- 组件测试验证每个厂商图标带装饰属性和路径数据。
- `ChatEditor` 测试验证模型行带有解析后的 `data-model-vendor`，且标签不变。

## 验收标准

- 可识别厂商的未选中模型行显示厂商图标，且行宽、换行与可访问名不变。
- 未知厂商继续显示通用模型图标。
- 选中行继续显示勾选指示图标。
