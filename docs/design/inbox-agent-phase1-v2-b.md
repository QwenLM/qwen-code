# Inbox Agent phase 1 V2-B: native turn identity

[English](inbox-agent-phase1-v2-b.md) | [简体中文](inbox-agent-phase1-v2-b.zh-CN.md)

## Scope

[V2-A](inbox-agent-phase1-v2-a.md) limits tools but does not bind a native turn to an intent. `serve/inbox/restricted-turn.ts` accepts only an internal caller with an already authenticated, dedicated local Qwen ACP connection to the live owner and a final authorization check. No public route, queue, ordinary prompt change, session creation, resume or automatic dispatch. Channel provisioning and lifecycle isolation remain separate work.

## Identity and ordering

Reserve the workspace and intent UUID exclusively in private daemon storage (0700/0600, flush file and directory) before the in-flight ledger entry and handoff. Bind storage, Case, decision, action, session, generated receipt and prompt UUIDs. Do not store text here. Duplicate calls reject; query by workspace and key instead. Only the private parent can request `qwen/control/session/restrictedTurn`; `acpAgent.ts` gates access and `session/tool-ceiling.ts` constructs the fixed V2-A prompt and captures the actual history turn ID supplied by `Session.ts` for that invocation. Require successful tool-free generation and normal settlement, not request metadata, idle status or ID inference.

## Failure and verification

Suppress follow-up suggestions on this path. For success, flush the transcript and match the latest `turn_result` in the last 16 records against session, directory, actual turn, prompt and normal stop; missing or mismatched records block publication. Append and sync the session ledger terminal before atomic publication. Cancellation and error never prove completion. Transport loss, crash or I/O failure can leave only a claim; never replay or reconstruct from the ledger. A rename visible despite directory sync failure may already have published the complete pair; re-read both. Keep claims indefinitely; no independent rollback or modification of trusted local state. `daemon-agent.ts` supplies only the completed reader to `pr-evidence.ts`. Recheck identity and independently require a unique matching completed ledger terminal before remote verification. Test concurrent and restarted duplicates, damaged files, mismatches, cancellation, error and isolated bundled ACP with a loopback model, including process death during generation.
