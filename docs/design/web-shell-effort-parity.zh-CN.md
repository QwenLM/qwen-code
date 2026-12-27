# Web Shell 会话中的思考档位

[English](web-shell-effort-parity.md) | [简体中文](web-shell-effort-parity.zh-CN.md)

## 问题

用户在切换模型时经常需要调整推理级别。此前 Web Shell 聊天选择器和 `/effort` 仅在全局未配置时写一次 `model.reasoningEffort`，后续调整都只在当前会话内存生效；且同一会话或欢迎页切模型时会把上一个模型的推理覆盖带到新模型上，导致每次选模型或新开会话都要反复调档。

## 行为

思考选择器、`/effort <tier>` 以及欢迎页首条消息建会话，统一按当前模型路由记住最后一次选择的推理偏好，写入 `model.preferences[routeKey].reasoning`，与终端 CLI 和「设置 → 模型」完全对齐：

- **选择推理档位**（`low`、`medium`、`high`、`xhigh`、`max`）：写入当前模型路由的 `model.preferences[routeKey].reasoning.effort`；若该模型此前在可写作用域存有 `enabled: false` 则一并清除（若模型自身或系统默认关闭思考，则写入 `enabled: true`），保证所选档位立即生效。
- **关闭思考（`none`）**：写入 `model.preferences[routeKey].reasoning.enabled = false`，同时保留已保存的 `effort`，下次重新开启思考时回到该模型上次档位。
- **恢复默认 / 开关型模型开启（`default`）**：开关型模型清除 `enabled: false`（若基线或全局回退关闭思考则写 `enabled: true`）；多档位模型移除 `model.preferences[routeKey].reasoning`，同时保留 `contextWindow` 等同级字段。
- **切换模型不串味**：活动工作区会话与欢迎页在切换到另一模型时，都丢弃上一模型的临时推理选择，直接恢复目标模型自己记住的 `model.preferences[targetRouteKey].reasoning`（仅当目标模型无记录时才回退到旧全局 `model.reasoningEffort` 或模型内置默认）。
- **多会话与实时同步**：写入模型偏好后（包括经 ACP `config_option_update` 回传的已持久化 `/effort` 更新以及旧版 seed/回退写入），按实际写入的 key（通常为 `model.preferences`，旧版回退/seed 为 `model.reasoningEffort`）与 scope 广播 `settings_changed`。发起持久化的客户端会根据写入确认更新当前模型的档位预览；同工作区其他空闲会话（包括位于其他 ACP shard 的会话）会重新加载模型偏好，同时保留已做独立会话选择的会话当前档位。持有活动工作区事件流的客户端会在收到该信号后刷新会话配置与模型预览；没有活动工作区事件流的客户端（例如尚未建会话的欢迎页）继续显示缓存的模型预览，直到开始会话或刷新页面。
- **CLI 跨端一致**：终端 `/effort <tier>` 写 `reasoning.effort` 时同样清除 Web Shell 可能写下的可写 `reasoning.enabled: false`，两端共用同一份 `model.preferences`。

系统策略仅锁定档位、独立（standalone）会话、托管执行引擎会话、SSH 工作区与未信任工作区保持原有隔离边界：实时档位选择仅在内存中生效，不改写共享设置；但策略明确禁用思考（`enabled: false`）时思考保持关闭，并拒绝会重新开启思考的选择。设置文件繁忙或只读时也不影响当前会话继续使用。

## 兼容性

- 工作区聊天客户端在 `POST /session/:id/config-option` 传入 `persistModelPreference: true`（映射为 ACP `_meta['qwenCode/persistModelReasoningPreference'] = true`），并在欢迎页通过 `startupConfig` 建工作区会话时附带顶层 `persistReasoningPreference: true`。
- `persistModelPreference` 与 `persist`、`persistIfUnset` 互斥，且在 `workflow_mode` 上被拒绝。
- `SessionStartupConfig` 结构本身保持只用于创建的契约不变；独立会话、显式非持久化草稿 `startupConfig` 以及未传 `persistReasoningPreference` 的调用方均保持不落盘。
- 显式 `persist: true` 保持严格持久化语义（失败时回滚并报错），在可解析模型路由键时写入 `model.preferences[routeKey].reasoning`，否则回退旧 `model.reasoningEffort`。既有 `persistIfUnset: true` 保留兼容。未受信任工作区与 SSH 工作区会忽略全部持久化标志（`persist`、`persistIfUnset`、`persistModelPreference`）。

工作区 daemon 会话还会把会话级显式选择记录在最新 `session_model` 记录的 `reasoningEffort` 字段中：保存档位或 `none`，重置为 `default` 时移除字段；单独切换档位也会更新该记录。冷加载和恢复在发布控件前按恢复后的模型校验并应用记录的选择，同时保持禁用思考的限制，并在 `/clear` 时恢复模型请求级字段。没有该字段的旧记录沿用已有默认值。与模型记录一致，记录不可用时变更仅在内存生效。

## 验证

1. 在模型 A 上开启两个工作区会话：会话 1 通过选择器或 `/effort high` 选 `high`，确认写入 `model.preferences[routeA].reasoning.effort = 'high'`；会话 2 选 `low`，确认会话 1 仍保持 `high`、会话 2 为 `low`，新开会话 3 默认启动为 `low`。
2. 分别将模型 A 设为 `high`、模型 B 设为 `low`（或 `none`），在同一会话内执行 A → B → A 切换，确认每个模型都恢复自己记住的推理状态，无跨模型串味。
3. 将模型 A 设为关闭思考（`none`），确认 `enabled: false` 落盘且原 `effort` 保留；随后通过 Web Shell 或终端 `/effort` 重新选档位，确认思考恢复启用并生效。
4. 在欢迎页选模型 A、调整推理级别并发送首条消息，确认后续新建会话选模型 A 时直接带出该档位；在欢迎页给模型 A 临时改档位但未发送即切到模型 B，确认模型 B 显示其自身记住的预览档位。
5. 确认独立会话、托管执行引擎会话、SSH 工作区、未信任工作区及系统策略锁定场景仅在内存生效，不改写共享设置文件；仅锁定档位的策略仍会应用实时档位，而 `enabled: false` 策略会使思考保持关闭并拒绝开启选择。
