# 在 Qwen 会话内调用 Codex：S1 协议基线

[English](codex-session-protocol-baseline.md) | [简体中文](codex-session-protocol-baseline.zh-CN.md)

## 范围与证据（2026-12-24）

Qwen 仍是主 Agent。本次验证委派任务的两种子进程通信方式，不新增 Web Shell 会话类型。两条链路均通过，使用真实 Codex 0.180.0，ACP 侧使用 `@agentclientprotocol/codex-acp` 2.17.0（已弃用的 Zed 包的后继）。适配器会启动 app-server；通过 `CODEX_PATH` 选择与直连相同的原生程序，而非随包依赖。

只有 Responses SSE 服务是合成的。未验证真实账号、密钥、付费推理、工作区内容、工具调用、权限询问、Web Shell 渲染或 Qwen 端到端执行。结果仅针对所测版本，不承诺跨版本兼容。

## 复现

要求 Linux x86-64、Node 22+（实测 26.12.1）、`/usr/bin/bwrap`、`/lib64` 及用户与网络命名空间。从仓库根目录把测试依赖安装到新目录，或向[探针](../../scripts/codex-session-protocol-baseline.mjs)提供等价的预装目录。仅安装需要访问 npm 仓库。没有自动安装或 CI 钩子。

```bash
d=$(mktemp -d) && (
  cd "$d" && env -i HOME="$d" PATH="$PATH" npm install --prefix "$d" \
    --ignore-scripts --no-audit --no-fund --no-save \
    @openai/codex@0.180.0 @agentclientprotocol/codex-acp@2.17.0
) && node scripts/codex-session-protocol-baseline.mjs "$d/node_modules"
```

探针强制隔离，命名空间失败时不要绕过。只读挂载依赖、系统库与程序、Node 和脚本，不挂载仓库或用户主目录。每个场景独享空 cwd、临时 `HOME` 和 `CODEX_HOME`，仅传白名单环境变量，网络只有回环。重启只复用该场景的状态。测试后移除临时安装目录。退出码 0 要求通过下述检查；单进程限时 15 秒，总限时 90 秒。

## 实测协议

两侧均为每行一个 JSON 对象。直连省略 `jsonrpc`，ACP 使用 `"2.0"`。下表的 ID 是字段名，不可相互替换。

| 检查                 | `codex app-server --stdio`                                                                                                                  | `codex-acp`                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 握手                 | `initialize` 带 `clientInfo` 和 `capabilities` 下的 `experimentalApi:false`，再发 `initialized` 通知                                        | `initialize` 带 `protocolVersion:1`、`clientCapabilities:{}`；返回 `agentCapabilities.loadSession:true` 和 `agentCapabilities` 下的 `sessionCapabilities.resume:{}` |
| 空主目录、默认提供方 | `account/read` 带 `refreshToken:false` → `account:null`、`requiresOpenaiAuth:true`                                                          | `session/new` → `error.code:-32000`、`Authentication required`                                                                                                      |
| 本地提供方           | `thread/start` 带 `cwd`、`ephemeral:false`、`sandbox:read-only`、`approvalPolicy:never` → `result.thread.id`                                | `session/new` 带 `cwd`、`mcpServers:[]` → `result.sessionId`                                                                                                        |
| 提问                 | `turn/start` 带 `threadId,input:[{type:'text',text}]` → `result.turn.id`                                                                    | `session/prompt` 带 `sessionId,prompt:[{type:'text',text}]`，请求保持待响应                                                                                         |
| 文本                 | `item/agentMessage/delta` → `params.{threadId,turnId,itemId,delta}`                                                                         | `session/update` → `params.sessionId`、`params.update.{sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text}}`                                   |
| 成功                 | `item/completed` 携带 `params.item.{type:'agentMessage',id,phase:'final_answer',text}`；`turn/completed` → `params.turn.status:'completed'` | 原提问响应 → `result.stopReason:'end_turn'`                                                                                                                         |
| 取消                 | `turn/interrupt` 请求带 `threadId,turnId`；`{}` 确认不是终态，等待 `turn/completed` 的 `interrupted`                                        | `session/cancel` 通知带 `sessionId`，无请求 ID；原提问返回 `cancelled`                                                                                              |
| 新进程               | `thread/resume` 带 `threadId`，返回同一 ID，`result.thread.turns[].items[]` 含答案                                                          | `session/load` 响应前回放 `probe-ok`；`session/resume` 响应前不回放。两者均传 `sessionId,cwd,mcpServers:[]`；用 `session/close` 关闭                                |

第一轮依次收到 `probe`、`-ok`。第二轮停在 `probe`，此时客户端才取消。ACP 恢复后再提问正常结束，夹具检查请求体中包含 `probe-ok`。恢复后立即关闭 stdin 偶尔导致后台发布命令时向 stderr 报错，退出码仍为 0；探针改为先请求关闭。

## 接线建议（未实施）

- **S2 — 启动与就绪。** 分开判断程序可用、初始化成功和提供方就绪。自定义网关没有 OpenAI 账号也能工作。区分缺程序、未登录和协议失败，不传递 Qwen 凭证，也不自动切换提供方重试。
- **S3 — 事件与取消。** 把子进程和各级 ID 绑定到所属 Qwen 任务。用终稿校正增量，不重复追加。[通用 ACP 执行器](../../packages/serve/src/support/external-agents/acp-subagent-executor.ts)会拼接消息文本。本次模型元数据警告也是 `agent_message_chunk`，没有 `messageId`，先于带 ID 的答案到达。直接拼接导致基线失败。不能一律丢弃无 ID 文本，也不能按英文前缀通用分类；探针已知夹具 ID。诊断与正文分开，取消不能算成功。
- **S4 — 连续性。** [现有 Codex 执行器](../../packages/serve/src/support/external-agents/codex-subagent-executor.ts)请求 `ephemeral:true`，持久会话恢复结论不适用于它。不要静默开启留存。若获批准，按工作区、父会话、任务及传输方式隔离保存的 ID，区分回放和实时输出。恢复前检查能力。全量历史加载触发弃用提示；依赖分页前应评估 `excludeTurns:true` 与 `thread/turns/list`、`thread/items/list`。分页与临时会话恢复尚未验证。
