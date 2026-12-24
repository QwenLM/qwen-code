# Calling Codex inside a Qwen session: S1 protocol baseline

[English](codex-session-protocol-baseline.md) | [简体中文](codex-session-protocol-baseline.zh-CN.md)

## Scope and evidence (2026-12-24)

Qwen remains the primary agent. This checks two subprocess transports for a delegated task, not a new Web Shell session type. Both passed with real Codex 0.180.0 and, for ACP, `@agentclientprotocol/codex-acp` 2.17.0 (the successor to the deprecated Zed package). The adapter launches app-server; `CODEX_PATH` selects the same native executable as the direct test rather than its bundled dependency.

Only the Responses SSE service is synthetic. No account, key, paid inference, workspace content, tool calls, permission prompts, Web Shell rendering or end-to-end Qwen execution was tested. These observations are version-specific, not a compatibility promise.

## Reproduce

Use Linux x86-64, Node 22+ (tested 26.12.1), `/usr/bin/bwrap`, `/lib64` and user/network namespaces. From the repository root, fetch only test dependencies into a fresh directory or supply an equivalent preinstalled directory to the [probe](../../scripts/codex-session-protocol-baseline.mjs). Only installation needs registry access. There is no automatic install or CI hook.

```bash
d=$(mktemp -d) && (
  cd "$d" && env -i HOME="$d" PATH="$PATH" npm install --prefix "$d" \
    --ignore-scripts --no-audit --no-fund --no-save \
    @openai/codex@0.180.0 @agentclientprotocol/codex-acp@2.17.0
) && node scripts/codex-session-protocol-baseline.mjs "$d/node_modules"
```

The probe requires isolation; do not bypass a namespace failure. It exposes read-only dependencies, system libraries and binaries, Node and the script, not the checkout or user home. Each case gets an empty cwd, temporary `HOME` and `CODEX_HOME`, an allowlisted environment and loopback only. A restart reuses only that case's state. Remove the temporary installation after testing. Exit 0 requires the following checks; budgets are 15 s per child and 90 s overall.

## Observed wire contract

Both streams use one JSON object per line. The direct leg omits `jsonrpc`; ACP uses `"2.0"`. IDs below are field names, not interchangeable identifiers.

| Check                        | `codex app-server --stdio`                                                                                                                     | `codex-acp`                                                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Handshake                    | `initialize` with `clientInfo` and `experimentalApi:false` under `capabilities`, then `initialized` notification                               | `initialize` with `protocolVersion:1`, `clientCapabilities:{}`; `agentCapabilities.loadSession:true`, `sessionCapabilities.resume:{}` under `agentCapabilities`    |
| Empty home, default provider | `account/read` with `refreshToken:false` → `account:null`, `requiresOpenaiAuth:true`                                                           | `session/new` → `error.code:-32000`, `Authentication required`                                                                                                     |
| Local provider               | `thread/start` with `cwd`, `ephemeral:false`, `sandbox:read-only`, `approvalPolicy:never` → `result.thread.id`                                 | `session/new` with `cwd`, `mcpServers:[]` → `result.sessionId`                                                                                                     |
| Prompt                       | `turn/start` with `threadId,input:[{type:'text',text}]` → `result.turn.id`                                                                     | `session/prompt` with `sessionId,prompt:[{type:'text',text}]` stays pending                                                                                        |
| Text                         | `item/agentMessage/delta` → `params.{threadId,turnId,itemId,delta}`                                                                            | `session/update` → `params.sessionId`, `params.update.{sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text}}`                                  |
| Success                      | `item/completed` carries `params.item.{type:'agentMessage',id,phase:'final_answer',text}`; `turn/completed` → `params.turn.status:'completed'` | Original prompt reply → `result.stopReason:'end_turn'`                                                                                                             |
| Cancel                       | `turn/interrupt` request with `threadId,turnId`; `{}` acknowledgement is not terminal. Wait for `turn/completed` with `interrupted`            | `session/cancel` notification with `sessionId`, no request ID; original prompt returns `cancelled`                                                                 |
| New process                  | `thread/resume` with `threadId` returns same ID and answer in `result.thread.turns[].items[]`                                                  | `session/load` replays `probe-ok` before reply; `session/resume` does not replay before reply. Both take `sessionId,cwd,mcpServers:[]`; close with `session/close` |

The first stream yields `probe` then `-ok`. The second stalls after `probe`; only then does the client cancel. After ACP resume a further prompt ends normally and the fixture checks the outgoing body for `probe-ok`. Immediate EOF after restoration sometimes produced a background command-publication error on stderr despite exit 0; the probe requests close first.

## Integration notes (recommendations, not implemented)

- **S2 — launch and readiness.** Check executable availability separately from initialization and provider readiness. A custom gateway worked without an OpenAI account. Distinguish missing binary, missing login and protocol failure. Do not transfer Qwen credentials or automatically retry via another provider.
- **S3 — events and cancellation.** Bind the child and its IDs to the owning Qwen task. Reconcile the final snapshot rather than appending it to deltas. The [generic ACP executor](../../packages/serve/src/support/external-agents/acp-subagent-executor.ts) concatenates message text. Here a model metadata warning also arrived as an `agent_message_chunk` without `messageId`, before keyed answer chunks. Blind concatenation failed the baseline. Do not universally discard unkeyed text or classify by English prefix; the probe knows its fixture IDs. Keep diagnostics separate and treat cancellation as distinct from success.
- **S4 — continuity.** The [current Codex executor](../../packages/serve/src/support/external-agents/codex-subagent-executor.ts) requests `ephemeral:true`; the persistent recovery result does not apply to it. Do not silently enable retention. If approved, scope saved IDs by workspace, parent session, task and transport; distinguish replay from live output. Capability-gate resume. Full history hydration emitted a deprecation notice; evaluate `excludeTurns:true` with `thread/turns/list` and `thread/items/list` before relying on pagination. Pagination and ephemeral recovery remain unverified.
