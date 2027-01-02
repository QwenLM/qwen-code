# 嵌入式 Managed Agent 宿主直接指定模型

[English](2026-12-29-managed-direct-model-selection.md) | [简体中文](2026-12-29-managed-direct-model-selection.zh-CN.md)

状态：已在新增本文档的同一次改动中实现。Issue：[#23212](https://github.com/QwenLM/qwen-code/issues/23212)。本设计建立在[动态模型目录](2026-12-28-managed-dynamic-model-catalog.zh-CN.md)和[目录模型关闭思考](2026-12-28-managed-model-thinking-off.zh-CN.md)（#22945）之上。第 8 节列出了本次改动实现了后者的哪些部分。

## 问题与现状

嵌入 Managed Agent 的 Java 应用，可能早已知道每个用户在每个项目里能用哪些模型，但 Managed Agent 无法直接采用这个结论。会话只能选择目录里的模型，而且会查三次目录：创建时、更换模型时，以及每个新 Turn 或手动压缩之前。两个目录都为空时，根本无法选择模型。

这类宿主目前只有一个办法：把所有模型的并集发布到租户目录，不设置 `allowedActorIds`，并在调用 Java API 之前自己检查用户权限。这样可行，但宿主要一直维护模型的第二份副本，而且该租户的浏览器和 ACP 用户能看到其中的所有模型。

其余环节已经具备。Harness 可以用部署网关运行自身设置里没有的模型，服务端也已经在每个 Turn 中冻结模型、上下文窗口和思考强度。

## 目标与范围

- 受信任的 Java 宿主可以在创建工作区会话时、以及更换已有会话的模型时，直接传入模型选择。目录为空时两者都可用。
- 模型选择在上下文准备之前到达 Harness，因此何时压缩由所选模型的窗口决定。
- 直接指定的模型只能由被授权的那个操作者使用。
- 浏览器和 ACP 调用方保留现有的目录检查。
- 没有直接指定模型的会话，行为与今天完全一致，请求摘要也不变。

不在范围内：

- 为直接指定模型提供 HTTP 路由或公开请求字段。
- 每次选择单独携带服务商 URL 或 API key。这种情况由不可变的 `model_config` 覆盖。
- Managed Agent 在每个 Turn 回调宿主重新检查权限。见设计决策。
- 由 Harness 自己启动的 Turn。[后续设计](2026-12-31-managed-wake-model-selection.zh-CN.md)（#23483）涵盖了这部分。

## 方案

### 1. Java API

在 `contracts` 中新增一个 record 来承载模型选择：

```java
public record DirectModelSelection(String modelId, Long contextWindowSize,
        String reasoningEffort, ReasoningDeclaration reasoning) { }
```

只有 `modelId` 必填。`ReasoningDeclaration` 保存关闭思考设计所定义的声明：`profile`、`efforts`、`defaultEffort` 和 `canDisable`。两个 record 在创建时就检查自己的值，因此无效的选择不会到达服务。

`ManagedAgentService` 在两处接受该 record：

- **创建：** `createWorkspaceSession` 新增一个重载，以该 record 作为最后一个参数。它不能与 `modelId`、`reasoningEffort` 或 `modelConfig` 同时使用。
- **更换：** `changeSessionModel(tenantId, actorId, sessionId, idempotencyKey, selection, expectedRevision)`。返回结果与目录更换相同，检查顺序也相同：重放、OPERATOR 权限、`model_config_immutable`、Harness 能力、版本。

HTTP 请求类型都不增加对应字段。服务端信任调用方已经为 `actorId` 授权了该模型，因此宿主必须传入真实用户的身份，不能传共用的服务账号。

### 2. 校验

直接指定的模型遵循动态目录中单个条目的规则。`ManagedModelCatalogStore` 把它转换成目录查询所返回的 `ResolvedSelection`，此后的流程全部共用。

| 输入                                                            | 结果                               |
| --------------------------------------------------------------- | ---------------------------------- |
| `modelId`、`contextWindowSize` 或 `reasoning` 格式错误          | `400 invalid_model_selection`      |
| 创建时与 `modelId`、`reasoningEffort` 或 `modelConfig` 同时使用 | `400 invalid_model_selection`      |
| `reasoningEffort` 的值无法识别                                  | `400 invalid_reasoning_effort`     |
| 有强度但没有 `reasoning`，或强度不在 `reasoning.efforts` 中     | `400 unsupported_reasoning_effort` |
| `"none"` 但没有 `reasoning`，或声明了 `canDisable: false`       | `400 unsupported_reasoning_effort` |
| Harness 缺少所需能力                                            | `409 unsupported_feature`          |
| 会话带有显式 `model_config`                                     | `409 model_config_immutable`       |

强度始终需要 `reasoning`，即使该模型写在 Harness 设置里也一样。服务端看不到这些设置，无法区分有效和无效的强度。

所需能力为 `model-selection/1` 和 `host-model-catalog/1`；指定强度时还需要 `reasoning-effort/1`，带声明时还需要 `model-reasoning/1`。

### 3. 持久化

`ma_session` 增加可空列 `model_grant_actor_key VARCHAR(36)`，与 `creator_actor_key` 一样保存原始操作者 ID。有值表示当前选择是为该操作者直接传入的；`NULL` 表示它来自目录。已有的模型选择列照常使用，`is_host_catalog_model = 1`。

- 直接指定模型时写入该列，目录更换时清空该列，都在写入模型的同一条 `UPDATE` 中完成。
- `ma_turn` 不需要该列，因为已受理的 Turn 不会再次检查。

声明也需要一列。`ma_session` 和 `ma_turn` 各增加可空列 `model_reasoning VARCHAR(512)`，保存声明的 JSON；两张表对 `reasoning_effort` 的 `CHECK` 约束在该列有值时接受 `none`。

以上内容都在迁移 V26 中。其他未合并的 PR（#22383、#23353、#23397）也会新增迁移，后合并的一方改用下一个可用编号。V26 不标记 `compat_`：旧版服务端更换模型时不会清空授权，新版服务端随后就会对那个模型跳过目录检查；旧版服务端受理 Turn 时还会丢掉声明。

在 MySQL 8.4.2 上，新列和两条 `DROP CONSTRAINT` 语句都可以用 `ALGORITHM=INSTANT` 执行。重新添加两个约束时，每张表会被拷贝一次，期间阻塞写入，与 V10 相同。迁移中每个动作单独写一条语句，因为 H2 2.4.240 不接受包含多个动作的 `ALTER TABLE`。

### 4. 新工作

`refreshSessionSelectionForNewWork` 在每个后续 Turn 和每次手动压缩之前运行，增加一个分支：

| `model_grant_actor_key` | 新工作的操作者 | 结果                         |
| ----------------------- | -------------- | ---------------------------- |
| `NULL`                  | 任意           | 检查目录，与今天相同         |
| 有值                    | 同一操作者     | 使用已保存的选择，不检查目录 |
| 有值                    | 其他操作者     | `409 model_unavailable`      |

因此，共享会话中的另一个 OPERATOR 不能使用第一个用户的模型权限。要继续使用，需要由宿主为该操作者传入模型选择；如果有目录，该操作者也可以自己从目录中选择模型。

公开子会话照旧复制启动它的那个 Turn 的模型选择，现在连同声明一起复制，但不复制授权。它唯一的 Turn 与会话一起受理，不需要检查。但对子会话的手动压缩属于新工作：由于没有授权，它会走目录检查，除非目录里有该模型且允许继承来的强度，否则返回 `409 model_unavailable`。此时请求携带的是目录条目的声明，而不是继承来的声明。如果子会话的智能体指定了目录之外的模型，目前也是这样。自动压缩不受影响。

### 5. 排队消息

调度器稍后才为排队消息启动 Turn，使用的是消息入队时的操作者，宿主不参与。如果受理失败，消息会留在队列中反复重试，并挡住后面的所有消息。

为了避免其他操作者堵住队列，`submit` 和 `edit` 两个动作在已经持有的会话锁内检查该列。如果模型选择是授予其他操作者的，就返回 `409 model_unavailable`。`edit` 也需要检查，因为消息被编辑后仍然保留原来的入队操作者。

还剩一种情况：宿主为某个操作者传入模型选择时，队列里已经有其他操作者的消息，这些消息会等待，并挡住后面的消息。它们按现有方式离开队列：有人撤回、模型选择换成其操作者可用的模型，或者被正在运行的 Turn 取走并用该 Turn 自己的模型处理。目前目录模型被移除后，排队消息的行为也是这样。

### 6. 幂等

创建和更换的请求摘要用单独的键包含直接指定的模型，而且只在传入时才包含，因此现有摘要不变。对同一个模型，目录更换和直接指定若使用同一个幂等键，会返回 `idempotency_conflict`。

回执、读回接口和 `session.model.changed` 事件的格式不变，也不说明模型是否为直接指定。唯一的新增是 `modelSelection.reasoningEffort` 可以为 `"none"`，公开契约和 Web Shell 都是如此。请求仍然只接受具体强度。

### 7. Harness

无需改动。自 [#23224](https://github.com/QwenLM/qwen-code/pull/23224) 起，Harness 已支持声明。服务端以带 `hostCatalog: true` 的 `modelSelection` 发送直接指定的模型，Harness 按动态目录模型处理：使用匹配的本地设置或部署网关，并取所选窗口与运维上限中较小的一个。

### 8. 与 #22945 的关系

带强度的直接指定模型，依赖关闭思考设计的服务端部分。本次改动实现了其中共用的部分：声明的类型和校验、存储、`model-reasoning/1` 检查、Java SDK 中的字段、复制到子会话，以及读回 `"none"`。

其余部分随后由 #22945 完成：发布目录条目时可以带声明，Web Shell 调用方可以选择 `"none"`，并能看到默认强度和能否关闭思考。

## 设计决策与理由

- **作为内联的目录条目，而不是第二条选择路径。** 校验、存储、传输格式和 Harness 都保持一致，两种选择方式不会逐渐产生差异。
- **只提供 Java API。** 用户权限由调用方担保。如果提供 HTTP 字段，任何能访问会话的客户端都可以声称自己有权限。
- **保存授权给了谁。** 另一种做法是让直接指定的模型对整个会话有效，但这样共享会话的每个 OPERATOR 都能使用宿主只允许某个用户使用的模型。
- **不回调宿主。** 如果由宿主实现一个接口、每次受理都调用，就能立即撤销权限，但每个新 Turn（包括排队的）都会依赖宿主可用。
- **拒绝，绝不回退。** 模型选择不可用时，新工作直接失败。改用部署默认模型会掩盖问题，还可能用到该用户无权使用的模型。

## 约束与风险

- **撤权不会立即生效。** 授权在宿主传入另一个选择之前一直有效。同一操作者的排队消息启动时不经过宿主，因此宿主撤权时必须更换模型选择或关闭会话。
- **错误的模型名较晚才会失败。** 服务端无法检查网关是否提供该模型，名称错误会在第一个 Turn 失败。
- **强度需要 Chat Completions 网关。** 在其他协议上，Harness 会拒绝所有 `reasoning` 声明。这些网关上只能用 `modelId` 和 `contextWindowSize` 直接指定模型。
- **Harness 自己启动的 Turn 使用已保存的选择。** 后台 Shell、监视器、循环、自动化和渠道通知的 Turn 没有可供检查授权的操作者，因此直接指定的模型会一直用于这些 Turn，直到宿主再次选择。这需要服务端和 Harness 都支持[唤醒 Turn 的查询](2026-12-31-managed-wake-model-selection.zh-CN.md)（#23483）。在此之前，它们使用智能体定义中的模型或部署默认模型。
- **浏览器用户可以替换直接指定的模型**，前提是该租户有目录且该用户是 OPERATOR。此后宿主的下一次直接更换会返回 `model_selection_conflict`，直到宿主读取新版本号。
- **上线顺序。** 先升级所有 Harness，再升级服务端。Harness 具备所需能力之前，服务端会拒绝直接指定模型。
- **迁移会阻塞写入。** MySQL 拷贝 `ma_session` 和 `ma_turn` 期间，这两张表不能写入。大型部署的运维人员需要安排维护窗口，发布说明必须写明这一点。

## 验证计划与验收标准

第 3 节的加锁行为是在本地 MySQL 8.4.2 上用空表逐条语句测得的。

满足以下条件时实现完成：

1. **切换。** 目录为空时，只用 `modelId` 创建会话，并按 A → B → A 切换。每个 Turn 实际发出的模型正确，由另一个 Harness 接管后也正确。
2. **窗口。** 历史长度介于两个模型的阈值之间时，切换到较小的模型会在发送请求前压缩。之后 `modelContext` 和上下文用量与该 Turn 的模型及有效窗口一致。
3. **思考。** 对 Harness 设置里没有的模型，声明过的强度、省略强度和 `"none"` 都会发送所声明 `profile` 对应的字段。
4. **拒绝。** 第 2 节表格的每一行都有覆盖，同时适用于创建和更换的在两处都要覆盖。拒绝后不保存任何内容。
5. **操作者。** 同一租户的两个操作者在两个会话中使用不同的直接指定模型，互不影响。在共享会话中，其他操作者提交 Turn、手动压缩、消息入队和编辑排队消息都会返回 `409 model_unavailable`；为该操作者传入模型选择后全部通过。
6. **目录。** 目录更换会清空授权，此后从目录移除该模型会重新拒绝新工作。发布不包含该模型的目录后，直接指定的模型仍然可用。
7. **稳定性。** 已受理的 Turn 在后续更换、重试和恢复中保持自己的模型选择。子会话使用父会话对应 Turn 的模型选择。
8. **边界。** 公开 API、Web Shell 和 ACP 请求中的 `modelSelection` 字段不会产生直接指定的模型。未直接指定模型的请求，摘要与今天逐字节一致。
9. **数据库。** 创建、更换、重放、冲突，以及更换与新 Turn 并发的情况，在 H2 和 MySQL 上都通过。迁移对每张表只拷贝一次。

## 未决问题

- **提出需求的宿主，其网关使用什么协议？** 本设计假设是 Chat Completions。如果是其他协议，在 core 为该协议提供明确的“关闭”字段之前，宿主可以选择模型和窗口，但不能选择强度。
