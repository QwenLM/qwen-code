# Web Shell 手动上下文压缩的反馈与就地取消

[English](2026-12-14-web-shell-manual-compress-feedback-cancel.md) | [简体中文](2026-12-14-web-shell-manual-compress-feedback-cancel.zh-CN.md)

## 问题与范围

Web Shell 的手动上下文压缩是一次可能持续数秒的同步模型调用。运行期间，
浮层和右侧面板只会重复显示两次「正在压缩…」，没有经过时间或取消操作，
压缩不可用的具体原因也藏在原生 `title` 中。压缩结束后结果没有展示前后
用量对比；失败时底层错误被丢弃，反馈行也没有就地重试。

本切片升级压缩控件状态、反馈组件、浮层与右侧面板的反馈区域，以及上下文
用量条过渡。接手圆环点击/悬停触发模型、在浮层增加 `/compress-fast` 或说明
输入、添加一次性压缩模型选择器，以及修改并行切片负责的输入框接线均不在
本次范围内。

## 设计

### 控件状态

`ContextCompressionControls` 为 daemon 控件增加可选的 `disabledReason`，取值
按优先级为 `disconnected`、`loading`、`catching_up`、`busy`、`write_blocked`、
`commands_loading`、`unsupported`、`goal_loading` 和 `goal_blocked`。第一个
命中的条件生效；命令列表或 Goal 状态尚未加载时报告加载中而不是确定的
后端/Goal 原因，且「后端不支持」先于 Goal 门判定。压缩进行中会清空该原因，
因为操作本身已经说明了禁用状态。daemon hook 在压缩开始时快照
`connection.tokenCount` 与 `connection.contextWindow`，记录 `startedAt`，
并仅对 daemon 提示词路径暴露 `canCancel`、`cancelling` 与 `cancel`。取消会
调用 `actions.cancel()`，并保持取消中状态直到提示词落定或取消请求失败；
daemon 提示词的 AbortSignal 也会传入内置 `/compress` 命令，使进行中的压缩
真正停止。自定义 `backendCompressContext` 与 Managed 压缩保持
`canCancel: false` 且不提供取消回调；Managed 意图会持久化真实的 `startedAt`
以便恢复后展示耗时，未知远端操作保持不计时。Managed 控件仅在支持压缩或压缩
进行中存在，因此精确 `disabledReason` 文案仅覆盖 daemon 路径，Managed 保留
原有不可用 tooltip。

完成结果会保留已知的 `beforeTokens`、`beforeContextWindow`、`afterTokens`
与 `contextWindow`。命令失败会把错误净化为单行、去除控制字符并截断到 160
字的文本，保存到 `failed.message`；错误消息为空时仍回退到默认失败文案。

### 反馈与交互

压缩进行中，共享反馈行显示 spinner 与单行状态。状态 live region 在秒数跳动
时保持固定文案（实时秒数放在相邻的 `aria-hidden` span 中），落定结果复用同一
live 节点；一秒定时器仅在压缩时运行，并在结束或卸载时清理。经过时间只根据
真实 `startedAt` 计算；缺失时不伪造挂载时钟，而是展示不计时状态。`canCancel`
为真时，浮层与面板将压缩按钮切换为「取消压缩」；取消请求进行中按钮禁用并
显示「正在取消…」。不可取消后端保留紧凑的禁用 spinner 按钮，其无障碍名称
仍为「正在压缩…」，避免可见状态文字重复。

完成反馈在压缩前快照有效且 token 下降时展示对比：同一上下文窗口下显示前后
百分比与释放 token 数，其余情况退化为 token 前后读数或现有刷新完成文案，
不显示负数释放。token 读数复用共享上下文用量格式化器（一位小数的 k/M，且
999.9k 向上进位为 1.0M）。失败且带原因时在 `role="alert"` 中展示简要原因，
并在可再次压缩时附上就地「重试」按钮；点击重试会先聚焦反馈根节点再发起新
操作，避免焦点掉回 document body。空闲且因已知原因被禁用时，浮层与面板显示
带独立 id 的单行原因，禁用按钮的 `aria-describedby` 即使同时有未关闭结果也
只指向该原因段落，同时保留 title 文案。

浮层进度条内层增加 250ms 宽度过渡，并在
`prefers-reduced-motion: reduce` 下关闭。所有新拼文案进入独立的
`context-compression-ux-messages` 模块，覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、
`ar` 五种语言并接入各自 catalog，同时在 transcript 构建中替换为空 stub。

## 文件与验证

修改上下文用量控件 hook、Managed 压缩兼容、反馈组件、浮层、上下文用量面板、
相关样式、五个 i18n catalog、transcript stub 映射、内置压缩命令的提示词取消
信号接线及对应测试，并为控件状态、反馈渲染、浮层、面板、消息一致性以及
取消/中止行为新增独立兄弟测试套件。浏览器验证覆盖既有压缩场景，以及亮暗
主题下运行耗时与取消、禁用原因、前后对比和失败重试的前后证据。运行包类型
检查、定向 ESLint、i18n 与 build-artifact 测试、受影响的 web-shell 与 CLI
单测、构建，以及 Playwright 压缩场景。

## 验收、风险与边界

daemon 路径的压缩在空闲且不可用时会暴露精确禁用原因；仅在存在取消 API 时
支持就地取消并让提示词真正中止 `/compress`；前后对比不显示负数释放；失败
原因净化后可展示并提供重试。由于新控件字段均为可选，既有 mock 控件与 Managed
调用方保持向后兼容。圆环触发行为、`/compress-fast`、说明输入与输入框状态布局
留给并行切片；压缩继续使用配置级 `compactionModel`，维持主模型 KV Cache 共享。
不改变 daemon 路由或 wire 契约，无待决问题。
