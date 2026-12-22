# Inbox Agent phase 1 V2-A: per-prompt tool ceiling

[English](inbox-agent-phase1-v2-a.md) | [简体中文](inbox-agent-phase1-v2-a.zh-CN.md)

## Problem and scope

Native CLI ACP can dispatch tools before a stream finishes, in a final batch or during recovery. Hiding declarations or changing approval mode is insufficient. V2-A provides a restrictive primitive only; no Inbox trigger, daemon forwarding, permissions grant or automatic execution.

## Contract

On `session/prompt`, omit the key for existing behavior. Opt in with `_meta: { "qwen.toolCeiling": "deny-all-tools" }` and one nonempty plain text block. Reject other values, extra request metadata, retry, commands, goal turns and non-native execution rather than dropping the restriction. Do not route through queues that reconstruct requests. Older peers may ignore metadata; use only with a known supporting CLI.

## Design and limits

Keep normal session admission, cancellation, turn identity, timing and ACP output. After admission, use a single non-streaming generation with curated history and no tools instead of entering command parsing, recovery or the agent loop. Reject tool output before emitting or persisting anything from it. Commit only a validated text pair so failure cannot leave a pending call or orphan request. Never change session permissions. Later ordinary prompts can see the text and use tools under their own policy.

This is not a sandbox. It skips normal prompt and stop processing (including their hooks) and cannot run PreToolUse. Session lifecycle hooks, model requests, context, recording, telemetry, independent background work and provider-side effects remain outside the guarantee.

## Acceptance

With isolated HOME and a loopback provider, compare an ordinary tool request to the same restricted request. Only the ordinary turn may dispatch or ask permission. Check text success and history, provider tool output, invalid metadata, unsupported entries, cancellation and an unrestricted successor. Run targeted CLI tests, build, typecheck and bundle.
