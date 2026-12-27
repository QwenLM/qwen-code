# 委派任务的远端会话访问

[English](2026-12-03-remote-session-access.md) | [简体中文](2026-12-03-remote-session-access.zh-CN.md)

## 状态与问题

设计草稿，2026-12-03。本文不包含运行时代码变更或运行时验证。它定义 [#18776](https://github.com/QwenLM/qwen-code/issues/18776) 的剩余工作，以及与 [#18964](https://github.com/QwenLM/qwen-code/pull/18964) 共用的访问边界。

用户应当能够保留源对话，在侧边面板查看委派任务，回答它的待处理交互，并在之后回到同一个目标；其中跨重启的持久重开属于后续阶段，首阶段只解析当前 generation，在持久归属落地前重启后引用不可用。运行卡片已经有用，但显示卡片并不证明可以打开或恢复其原生会话。原生会话 ID、workspace 路径、daemon URL 和 Host ID 分别描述不同的事物。

本方案让跨 daemon 子会话和托管 Host 运行共用目标解析及面板基础设施。执行账本、凭据、调度和审批路径仍由各自现有的生产方负责。

## 当前证据

以下源码观察固定在 main 的 [d6a7128438d7](https://github.com/QwenLM/qwen-code/tree/d6a7128438d7ab959c251e48837f1d09c105265a)。这是静态观察，不是 E2E 结果。

- [已合并的指示器设计](managed-host-composer-chip.zh-CN.md) 使用 session-agent 快照和事件。选择 Host 条目会聚焦源对话中的运行卡片，不会打开原生会话。
- [Host 执行逻辑](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/cli/src/serve/agent-host-client.ts) 将 Qwen 轮次绑定到 Host bridge 上的隐藏 agent 会话。其他程序通过 adapter 执行。
- [协议定义](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/core/src/agents/session-agents/contract.ts) 中，原生 ID 可以是 Qwen session ID、Claude session ID 或 Codex thread ID。Host assignment 和事件携带运行 attempt 和 lease。仅凭 ID 不能构造 Qwen 会话 API 地址。
- [会话路由](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/cli/src/serve/routes/session.ts) 拒绝客户端指定保留的 agent 会话来源。打开视图不能把隐藏会话重新标记或恢复为普通聊天。
- [协调器](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/cli/src/serve/session-agents/orchestrator.ts) 只在 runtime/program 匹配时恢复绑定。执行迁移可能新建会话，adapter 也能报告 `resumeRejected`。普通调度行为不等于“继续指定原生会话”的承诺。
- [当前 daemon 控制器](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/web-shell/client/config/daemon-target.tsx) 会切换交互 provider。[当前面板打开逻辑](https://github.com/QwenLM/qwen-code/blob/d6a7128438d7ab959c251e48837f1d09c105265a/packages/web-shell/client/App.tsx) 用 session ID 标识会话页签，并使用当前页面上下文。二者都没有提供源对话中两个 daemon 独立交互的能力。
- [跨 daemon 子会话设计](2026-12-02-cross-instance-sub-sessions.zh-CN.md) 已要求匹配 workspace ID 和 generation、使用浏览器自己的凭据、禁止本地回退。它仍然是提案；文档合并不代表其中路由已经实现。

## 决策与范围

1. 复用现有指示器和运行卡片。有经过验证的目标时，增加明确的“打开会话”操作；原生查看尚不可用时，保留可用的卡片定位。
2. 首先实现浏览器直连普通 Qwen 子会话，以及对受支持的隐藏 Qwen 会话的只读查看。Host 修改操作仍由协调端负责。不支持的 adapter 保留运行卡片。
3. 保留源对话及其连接。远端面板拥有独立的 API client、订阅、workspace 上下文和允许执行的操作。
4. 区分持久会话身份和当前运行时绑定。过期 generation 不能授权请求。
5. 区分严格续聊和普通委派。不能静默迁移、分叉或新建原生会话。
6. 中继是后续需要明确授权的传输。现有审批和 `session_send` 中继不代表已经存在通用会话视图代理。

非目标：合并两套执行账本、全局改变 Agent Host 调度、实现非 Qwen 的 transcript adapter、通用 URL 代理、会话迁移，或恢复丢失的跨 daemon 启动流。#13785 的公共 API 归属能力和 #15682 的用户级定义不是本访问契约的前置条件。

## 目标身份与归属

### 共用引用

以下是拟议的语义结构，不是已发布的 SDK 接口。生产方在各自快照和持久结果记录中提供它，共用解析器消费它。

```ts
interface RemoteSessionTarget {
  version: 1;
  kind: 'qwen-session' | 'qwen-agent-session' | 'adapter-session';
  ownerId: string;
  workspaceId: string;
  program: string;
  nativeSessionId: string;
  workspaceGeneration: string;
}
```

持久身份是 `(ownerId, workspaceId, program, nativeSessionId)`。generation 标识当前注册的运行时，不是对话的永久身份。`kind` 选择受支持的访问路径；adapter 会话不会因为 ID 长得像 UUID 就变成 Qwen 会话。

`ownerId` 是拟议的 daemon 安装实例的持久随机身份，保存在 daemon 自己管理的存储中，不放在共享 workspace transcript 里。它是新增状态：现有 daemon 存储中还没有可复用的安装级身份。`workspaceGeneration` 是随该 workspace 运行时重新注册而变化的每 workspace 值，`packages/harness/cli` 中的安装来源身份记录的是 CLI 的安装方式（npm/binary/homebrew）而非运行时身份；二者都不是稳定的每安装实例 ID。它是公开路由元信息，不是凭据。并行运行的 daemon 不得克隆该身份或其归属登记。替换或恢复安装实例需要单独明确设计所有权转移，不在本文范围内；在此之前，旧引用保持不可用。公开 ID 匹配不能代替对操作者批准的连接进行认证。

生产方还保留自己的绑定：

- Host 运行：源 workspace/session、agent、run、attempt、Host ID，以及报告的目标。仅通过已认证的当前 Host lease 接受目标。
- 跨 daemon 启动：源 workspace/session、launch ID、配置的 daemon link 及配置修订号，以及已认证的启动响应返回的目标。

名字和 URL 用于展示或提示连接。修改 link 指向或替换 Host 不能改写历史目标。尚无原生会话的排队运行保留卡片，不虚构目标。

### 渐进兼容

在持久归属能力可用之前，直连阶段可以使用 #18964 的 `workspaceId + workspaceGeneration + nativeSessionId` 绑定。#18964 并未把它定义成具名绑定类型：`workspaceId` 与 `workspaceGeneration` 是其 resolve 路由返回的字段（generation 是目标注册该 workspace 启动器时分配的随机 UUID），`nativeSessionId` 则是其 `accepted` 启动事件中的子会话 ID。本文把这个三字段元组视为绑定。此模式下，打开要求与当前 generation 完全匹配；重启后引用变为不可用。UI 不能宣称该模式支持跨重启连续访问。

只有同时具备目标端归属记录和源端持久化时，才增加包含 `ownerId` 的持久解析。不能根据路径、会话目录或当前 agent 绑定猜测并升级旧记录。生产方声明支持能力；客户端显式请求新的远端投影。旧客户端保留现有运行帧和本地条目，不会在被解释为本地会话的字段里收到远端 ID。

## 直连访问与侧边面板

本节是首阶段契约（交付阶段 1）：当前 generation 解析、普通子会话面板与只读隐藏 Qwen 投影。依赖持久归属或严格续聊的条款在阶段 2 生效；在此之前，不支持的 adapter 保留运行卡片。

1. 点击“打开会话”时，只通过浏览器中操作者已保存并授权的连接解析。绝不请求模型提供的 URL，也不把源 daemon token 发给其他 origin。
2. 匹配已认证目标声明的 workspace generation，再让目标校验完整引用。启用持久归属后，通过同一安装实例的归属记录解析。仅在会话目录中命中不够，即使只有一个已连接 daemon 报告这个会话。
3. 多个 origin 指向同一 owner 和 generation 时，使用已明确保存的首选连接；否则请用户选择连接。不能按响应速度选：回环和远程访问可能具有不同的审批权限。同 session ID 的其他 owner 不是候选。
4. 目标返回经过校验的绑定，以及当前浏览器主体可执行的操作。能力字段只指导 UI；每次操作在派发时仍重新检查权限和归属。
5. 创建隔离的面板连接。其 key 包含 owner、workspace、program、native session 和 generation。源 provider 不切换。刷新后恢复目标引用并重新鉴权，不从聊天历史恢复凭据或访问授权。
6. transcript 加载、事件重放、问题、文件预览、附件、产物链接和销毁都绑定到面板目标上下文。任何辅助逻辑都不得静默使用页面 daemon。尚未实现目标上下文的辅助功能应明确显示不可用。
7. 遵守文档 CSP 和目标 CORS。超出当前 CSP 的连接不能靠原地切换焦点打开；提供现有的显式连接/刷新流程并保留草稿。不能自动离开源对话。
8. 凭据撤销、owner/generation 变化、workspace 移除或变为不受信任时，停止实时订阅并禁用修改操作。已经显示的内容可以保留，但必须明显标记为过期，不能看起来仍在实时更新。关闭面板只取消订阅，不取消任务。

宿主页面的限制仍然有效：被锁定到某个 workspace 或 daemon 的嵌入式 Web Shell，不能借此功能打开其他目标。实际访问范围是嵌入策略与目标自身权限的交集。

同一目标的多个面板在可行时共用已有目标 client，不需要全局重写多 daemon UI。

## 操作权限归属

| 操作                   | 普通远端 Qwen 子会话             | 隐藏 Qwen Host 会话                          |
| ---------------------- | -------------------------------- | -------------------------------------------- |
| 读取 transcript / 订阅 | 校验绑定后的目标浏览器 API       | 专用只读目标投影，基于已保存的 Host 归属授权 |
| 回答问题               | 目标的原始待处理请求             | 协调端中继运行交互，仅在端到端支持时开放     |
| 批准工具               | 目标现有审批策略                 | 现有协调端运行权限路由                       |
| 停止任务               | 携带轮次身份，停止目标活跃轮次   | 协调端运行取消路径                           |
| 发送下一条 prompt      | 仅在追问能力实现后发送给目标会话 | 带明确续聊约束的协调端调度                   |
| 不支持的 adapter 视图  | 不适用                           | 保留运行卡片，不调用通用会话 API             |

隐藏会话投影只查看已有状态。它不能创建 ACP child、启动轮次、取得执行所有权、接受客户端传入保留来源字段，或把会话恢复为普通聊天。可以从所属持久 workspace 读取已完成的 transcript，不需要复活运行时。目标验证已认证浏览器的权限及已保存的隐藏会话映射；持有源 run ID 不足以授权。

Host 面板控制按钮可以显示在 transcript 旁边，但使用协调端 client 和源运行身份。run attempt、绑定修订号和原始 request ID 防止交互错误应用到重新分配后的任务。过期回答失败，不应用到当前请求。若 Host 问题无法通过现有协议传递，显示不支持并保留卡片入口，不能把回答当成新 prompt。增加问题支持属于明确的协议变更，需要单独验收。

目标审批策略始终是上限。代理通过回环发送不能让远程请求变成“本地”请求。`local-only` 限制和 `consensus` 投票资格仍由待处理请求的权威方执行。本方案不为 #18964 的首版增加 consensus 支持。

## 持久化、重启与续聊

### 先持久化，再发布

目标在暴露持久引用之前持久化原生会话归属。源端将引用及产生它的 attempt 随启动/运行结果持久化。保存引用失败时可以保留可用的运行卡片，但不能宣称可以持久重开。

Host 运行按 attempt/result 保存目标，不能只读取最新的可变 agent 绑定。agent 转移到另一台 Host 后，旧卡片仍必须指向产生该结果的会话。子会话在源端持久启动/结果记录里保存最小链接；这不等于持久化整个内存启动器，也不意味着恢复执行监控。

活跃指示器仍由所属执行账本派生。完成后的历史记录保留链接，不把已完成任务重新放回指示器。断线且最终状态未知的子会话保持“未知”，不能显示“已完成”。

### 重启后解析

安装实例的归属记录将稳定目标映射到已注册 workspace 及其来源。重启后，只有当该 owner 仍持有同一会话、相关 workspace 受信任且已就绪时，已授权的解析器才可以返回新 generation。它不会扫描其他机器以“找到”同一个 UUID。存在并发所有权声明时拒绝解析。归属元信息丢失或安装实例被替换时，需要本流程之外的显式恢复。

重新校验可以更新当前 generation，同时保留原引用的历史；这不会授予恢复执行的权限。没有活跃轮次时可以允许读取历史 transcript；实时控制要求当前 owner 和待处理请求状态均有效。

### 严格续聊

只有完整执行路径支持严格的既有会话模式时，才提供“继续此会话”。

对于 Host 运行，协调端检查所选历史目标仍匹配当前 agent 绑定、program 和 runtime，并且没有冲突运行。新运行将预期目标及绑定修订号一直带到 pickup。Host 在派发前再次检查。绑定已迁移、Host 不可用或程序不能保证恢复既有会话时，拒绝续聊并说明原因，不回退到普通调度。

此模式下，adapter 必须在新建会话之前拒绝不存在的原生会话。在新任务已经启动后才观察到 `resumeRejected` 为时已晚。没有严格恢复原语的 adapter 不声明此能力。

历史结果可能指向后来已经继续推进的会话。界面应说明续聊会追加到当前状态，不会回到旧结果时的快照。不支持继续已经不再是当前绑定的旧目标。用户需要普通调度的新委派时，另提供“发送给 Agent”。

远端子会话追问同样校验相同 owner 和既有会话，不能创建替代会话。这属于后续阶段，不在 #18964 的首版启动契约中。修改请求携带持久 operation ID，目标按自身范围去重；响应丢失不能导致第二条 prompt 或第二次运行。确认状态不明且无法安全核实时，显示“发送状态未知”，不自动重放。

## 中继边界

浏览器连不上目标时，后续中继可以实现相同的面板访问接口。它需要两个独立事实：源端允许当前用户访问这次委派，目标明确授予源端对该目标执行指定操作的权限。仅凭 enrollment 凭据或 link 的启动授权，不能获得读取 transcript、任意文件、审批或追问的权限。

对于只能向外连接的 Host，需要在已认证 Host 连接上增加有界的操作通道。现有 pickup/heartbeat/events/result 流量不是通用反向隧道。对于源端可直连的子会话目标，源端可以使用独立的查看/交互授权，通过已认证目标连接中继。

授权绑定 owner、workspace、目标、允许操作、有效期和原始访问上下文。目标必须保留远程来源并执行自身审批策略，不能接受调用方控制的“本地”标记。撤销会关闭订阅并阻止后续派发。源端逐请求检查自身的用户/workspace 权限，绝不暴露上游密钥。

中继接受有类型的会话操作，不接受任意路径、origin、HTTP 方法或浏览器 Cookie。订阅具有有界缓冲、按客户端/目标准入、取消和过期机制。事件游标支持可用的重放；出现缺口时请求新快照。修改操作需要去重，不能在响应不确定后自动从直连改走中继。关闭面板只移除订阅者。

实现之前还需要单独的中继设计，明确线协议、具体限额及目标授权签发方式。在此之前，不可达目标保留运行卡片并显示视图不可用的原因。中继属于完整需求的后续工作，不是直连阶段的隐藏前置条件。

## 路由归属与失败语义

下表名称描述拟议的操作类别；最终 URL 应遵循现有路由惯例。

| 操作类别            | 范围与权威方                                                    | 失败行为                                            |
| ------------------- | --------------------------------------------------------------- | --------------------------------------------------- |
| 已鉴权 capabilities | process-global 能力声明，只列出有权访问的 workspace 元信息      | 不包含目标凭据或会话内容                            |
| 目标解析            | 实时访问属于 selected-runtime；历史读取属于 persisted-workspace | owner 未知/不唯一或记录缺失：不可用；不回退 primary |
| 会话读取/订阅       | 已校验的 live-session-owner，或显式 persisted-workspace 读取    | generation 变化终止实时访问；不隐式恢复             |
| 隐藏会话读取        | 同上，另要求已保存的 agent/Host 来源                            | 客户端声称保留来源不能授权                          |
| Host 交互/续聊      | 选定的协调端运行时和源 session/run/attempt                      | attempt、绑定或请求过期：冲突，不派发               |
| 后续中继            | 已授权的源委派，加上目标操作授权                                | 授权过期/撤销：拒绝；上游故障：不可用，不在本地重试 |

启动中和排空中阻止新建实时访问。workspace 已移除或不受信任时拒绝访问。认证失败提供重新连接，不支持的 adapter/能力说明限制，归属不明确时要求显式解决。任何路径都不回退到 primary 运行时。只返回请求主体有权查看的元信息。

## 交付与验收

1. **直连查看及受限交互。** 扩展生产方元信息和能力协商，实现当前 generation 解析、普通会话面板和隐藏 Qwen 只读投影。Host 审批/取消继续走现有协调端路径。衔接 #18964 的目标端/调用端工作，不重复其传输。无需等待跨重启连续访问和追问即可交付价值。
2. **持久重开及严格续聊。** 增加安装实例归属、源结果引用、鉴权后的 generation 刷新，以及受支持路径的严格恢复。adapter 能兑现之前不开放续聊。持久重开本身不恢复丢失的启动流。
3. **受限中继。** 确定授权、通道、限额和恢复协议后，实现不可直连目标的访问。不支持的程序在获得 adapter 之前始终明确受限。

每个实现阶段完成后进行一次集中验证。设计文档 PR 不运行运行时测试。实现验收必须包括：

- 两个真实 daemon，同时存在本地发送和远端任务：打开远端侧边面板后，源对话、草稿和源连接保持不变。
- 浏览器通过与调用端不同的 URL 访问目标，第二个 daemon 包含相同的 session UUID。只有经过校验的运行时收到读取及修改请求。
- 文件/附件预览在面板 daemon 上解析；CSP 阻止的 origin 不会导致源页面自动跳转。
- 查看隐藏 Qwen 会话不启动新轮次或 child。审批恰好送到原协调端 run/request；重新分配后的 attempt 拒绝旧回答。
- 不支持的程序和旧 daemon 保留卡片行为，不构造本地会话链接。
- 撤销、断线、排空、查询与派发之间的 generation 变化，以及重启，产生明确的不可用/过期状态，不回退 primary。
- 后续运行改变 agent 绑定后，持久历史仍打开原目标。归属记录丢失不能靠会话目录命中修复。
- 严格续聊留在相同原生会话。会话缺失、Host/program/绑定变化或不支持严格恢复时，均不派发。确认响应丢失不会重复 prompt。
- 中继还须验收仅支持向外连接的 Host、流传输期间撤销授权、远端审批策略、有界订阅者，以及修改响应不确定的情况。

受控 fixture 与真实 daemon/model 证据分开报告。设计 PR 和部分实现合并后，#18776 仍保持打开；关闭前必须明确交代剩余的视图、提问、续聊和不可达目标场景。

## 备选方案与评审问题

把 `subSessions` 当成通用账本会复制 Host 生命周期状态，仍不能让原生 ID 变成本地会话。按 UUID 搜索目录无法证明实时归属。切换当前 daemon 会失去源对话加侧边面板的体验。直接向隐藏会话发送 prompt 会绕过调度。通用代理会把权限扩大到请求范围之外。

建议默认采用直连优先、协调端负责 Host 修改操作、安装实例拥有持久身份，以及不自动转移所有权。仍需评审确定：哪些 adapter 支持严格恢复，以及独立的中继授权/通道设计。这些是设计问题，不是对已有功能的声明。
