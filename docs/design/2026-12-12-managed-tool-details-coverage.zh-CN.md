# 为所有已记录工具提供 Managed 工具详情

[English](2026-12-12-managed-tool-details-coverage.md) | [简体中文](2026-12-12-managed-tool-details-coverage.zh-CN.md)

状态：已实现（QwenLM/qwen-code#20045 的第 3 个 PR），2026-12-12。

## 问题与现状

`POST /api/agent/web-shell/v1/tool-details/get`（[原始设计](2026-10-19-managed-inline-tool-details.zh-CN.md)）为已授权的 Session/Workspace 读者按需读取已结束工具调用保存在私有已提交历史中的参数和结果。它只支持 `read_file` 和 `run_shell_command`，其他已记录的调用一律返回 `404 tool_details_not_found`，包括 Hosted MCP 调用（记录名为 `mcp_<32 位十六进制>`）、文件写入与编辑、网页抓取、Skill 和子 Agent。因此，即使失败或被拒绝的 MCP 调用的参数和错误文本已经持久保存，诊断消费方也读不到。

响应中还有几种情况没有明确表达：

- `input: null` 既可能表示没有找到调用，也可能表示参数超出 4 KiB 展示预算，或参数不是对象。
- `output` 把已记录的输出与错误文本拼接在一起，消费方无法区分错误和输出。
- Harness 以省略输出方式记录的结果（`outputOmitted`，因超出持久 Session 上限），或上游已截断的结果（`outputTruncated`），看起来与普通结果相同。
- 结果中的媒体部分被直接丢弃，没有任何提示。
- 调用没有已记录结果时（例如 Turn 在调用中途被中断），读取方在已经找到调用之后仍继续向更早的历史扫描，直到 512 个事务或 8 MiB 预算耗尽。在较长的 Session 中，即使调用本身已经找到，也可能因此返回 `413 tool_details_limit`。

## 目标与范围

### 目标

- 为所有已记录的工具调用返回有界详情，匹配规则与现在完全相同：Session、Workspace、Turn prompt、调用 ID 和已记录的工具名。
- 在现有拼接 `output` 之外，另外返回有界的错误预览。
- 用封闭取值的状态字段明确表达不可用、被省略和被截断的数据。
- 找到调用后立即给出结果，不再继续向前扫描。
- 授权、缓存头、各项上限以及 ReadFile/Shell 的行为保持不变。

### 不在范围内

- Web Shell 渲染。本改动合入时，Managed 卡片只为 ReadFile 和 Shell 加载详情。让通用卡片和 MCP 卡片使用这一读取接口属于另一项客户端改动，后来已在[Managed Web Shell 中所有已记录工具的卡片](2026-12-13-managed-web-shell-tool-details.zh-CN.md)中完成。
- 媒体、原始捕获遍历、输出 Artifact，以及现有第 1 版 Shell 展示结构之外的 `resultDisplay` 结构。
- 可读的 MCP server 名或工具名。#20045 的第 1 项已经在工具 span 上导出它们；本接口按存储原样返回已记录的调用名。
- 新索引、schema 变更、公开事件回填，以及重建已被裁剪的历史。

## 设计

### 工具覆盖范围

移除 `read_file` / `run_shell_command` 白名单。任何属性中带有非空工具名和调用 ID 的 `tool_call` Item 都可以读取。匹配规则不变：已提交的 assistant `functionCall` 与 `tool_result` `functionResponse` 必须有相同的调用 ID 和名称，且记录的 `daemonPromptId` 必须等于该 Item 所属 Turn 的 prompt。Hosted MCP 调用按已记录的 `mcp_<hash>` 名称匹配，因为 Harness 生命周期事件中的 Item 名称和调用 ID 取自同一批已提交记录。

### 输入

- ReadFile 和 Shell 保持现有的标量字段白名单（`file_path`、`path`；`command`、`directory`、`timeout`）。
- 其他工具在参数对象的紧凑 JSON 不超过 4 KiB 时原样返回该对象。已提交的 `functionCall.args` 只包含模型或客户端发送的参数；Harness 路由数据（MCP server ID、授权、operation ID）存放在别处，不会出现在其中。
- `inputStatus` 说明结果：`available`（已返回输入）、`too_large`（找到了调用，但展示参数超过 4 KiB；`input` 为 `null`）或 `unavailable`（有界历史中没有参数为对象的匹配调用；`input` 为 `null`）。

### 结果

- `output` 对旧客户端保持原有含义：拼接后的已记录输出与错误文本，上限为 8 KiB 和 200 行；没有记录文本时为 `null`。
- 新增 `error` 单独返回已记录的 `response.error` 文本，另行限制为 8 KiB 和 200 行，没有时为 `null`。
- `resultStatus` 说明结果：`available`（找到了匹配结果）、`omitted`（找到了匹配结果，但 Harness 记录了 `outputOmitted: true`；`output` 和 `error` 只包含已记录的内容，例如省略说明）或 `unavailable`（有界历史中没有匹配结果）。
- 当本接口缩短了 `output` 或 `error`，或已记录结果报告了上游缩短（`previewTruncated`、`capture.previewTruncated` 或 `outputTruncated`）时，`truncated` 为 true。
- 新增 `mediaOmitted`：匹配结果带有 `inlineData` 或 `fileData` 部分时为 true，本接口从不返回这些内容。
- 只从 `response` 读取上述字符串和布尔字段。其他已记录字段，例如 `runtimeError`、`capture` 引用和 `manifestRef`，不会离开本接口。
- `shellResult` 保持不变。

### 扫描

读取方从最新的相关日志事务开始向前遍历已提交事务，而调用总是先于其结果提交。一旦看到匹配的调用，读取方处理完当前事务（其后续行仍可能包含结果）后即停止。Harness 对每个调用的结果只提交一次，因此扫描遇到的第一个匹配结果就是返回的结果。没有结果的调用现在返回 `resultStatus: unavailable`，而不会耗尽预算。512 个事务和 8 MiB 的上限、摘要校验、分块与打包消息读取以及起点规则都保持不变。调用和结果都找不到时，接口仍返回 `404 tool_details_not_found`；在到达调用之前预算耗尽时，仍返回 `413 tool_details_limit`。因此，调用已不在保留历史中的 Item 仍会用满有界预算，这与 ReadFile 和 Shell Item 此前的情况相同；Hosted 中每个 Item 的名称和调用 ID 都取自已提交记录本身，因此仍在保留历史中的调用总能匹配。

### 授权

授权没有任何变化。服务要求可信 actor、当前 Session 可见性以及 Workspace 读权限，读取后再次校验两者；拒绝没有 Workspace 或处于 `DELETING` 状态的 Session；响应使用 `Cache-Control: private, no-store`。SQL 查找限定在请求的租户、Session 和 Item 范围内，因此来自其他 Session 的 Item 查不到。读取方只使用已提交的 SQL 历史和资源，从不依赖运行中的 Harness，因此已归档的 Session 以及 Harness 重启后恢复或重新挂接的 Session 遵循同样的规则。

把读取范围扩大到所有工具，是将原始设计中的既有策略应用到更多数据上：任何已授权的 Session/Workspace 读者都可以读取有界的已保存工具文本，无需功能开关，且这些文本不会被自动脱敏。批准前必须由维护者确认这一点。

### 契约

契约版本 `1.142.0` 为 `WebShellToolDetails` 新增四个字段，每个响应都包含它们：

| 字段           | 类型                                        | 含义                         |
| -------------- | ------------------------------------------- | ---------------------------- |
| `inputStatus`  | `available` \| `too_large` \| `unavailable` | `input` 是否包含已记录的输入 |
| `resultStatus` | `available` \| `omitted` \| `unavailable`   | 是否记录了匹配的结果         |
| `error`        | 字符串或 `null`                             | 有界的已记录错误文本         |
| `mediaOmitted` | 布尔值                                      | 结果中的媒体部分未被返回     |

现有字段的名称、类型和含义保持不变；`input` 和 `truncated` 的说明按上文扩展。Web Shell 类型根据契约重新生成。Web Shell 客户端读取 `inputStatus`、`resultStatus` 和 `mediaOmitted`，并把它们显示为说明（[Managed Web Shell 中所有已记录工具的卡片](2026-12-13-managed-web-shell-tool-details.zh-CN.md)）；它不读取 `error`。

## 受影响的文件

- `JdbcManagedToolDetailsStore`（persistence）：覆盖范围、状态字段、错误预览、提前停止。
- `ApiModels.WebShellToolDetails`（contracts）：新增字段。
- OpenAPI 契约，以及重新生成的 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`。
- `packages/web-shell/client/e2e/web-shell.managed-progress.spec.ts`：其带类型的工具详情测试数据补充新增字段。
- `ManagedArtifactApiIntegrationTest`（H2，同时由 `ManagedToolDetailsMySqlIT` 在 MySQL 上运行）：新增和更新的用例。
- `packages/managed-agent-server/README.md`：“On-demand tool details”一节。

## 验证与验收

- 记录名为 `mcp_<hash>` 的 Hosted MCP 调用返回其参数、输出、`inputStatus: available` 和 `resultStatus: available`。
- 以 `executionStatus: not_started` 记录的被拒调用，在 `error` 和 `output` 中都返回其错误文本。
- 没有已记录结果的调用返回 `resultStatus: unavailable` 及其输入，且不扫描更早的历史：过去会导致 `413` 的更早的超大日志行不再触发 `413`。
- 超过 4 KiB 的参数返回 `inputStatus: too_large`；`outputOmitted` 结果返回 `resultStatus: omitted`；`outputTruncated` 结果使 `truncated` 为 true；媒体部分使 `mediaOmitted` 为 true；私有响应字段不出现。
- 在同一 Workspace 中以另一个可读 Session 请求该 Item 时返回 `404`。缺少 actor、其他租户、已撤销的授权以及 `DELETING` Session 保持现有的拒绝行为。
- 除新增字段外，现有 ReadFile/Shell 用例保持不变并全部通过。
- `ManagedAgentApiContractTest` 和 `SurfaceRegistryGateTest` 通过，响应符合契约，重新生成类型后 Web Shell 类型检查通过。

## 待定问题

- Managed Web Shell 的通用卡片和 MCP 卡片是否应在展开时加载这些详情？已答复：是，所有缺少详情的卡片都会加载；见 [Managed Web Shell 中所有已记录工具的卡片](2026-12-13-managed-web-shell-tool-details.zh-CN.md)。
