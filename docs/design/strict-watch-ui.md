# Strict Watch and Fix

[English](strict-watch-ui.md) | [简体中文](strict-watch-ui.zh-CN.md)

## Problem and scope

Ask/Auto controls autonomy, not quality. Ordinary starts can fall back to a prompt and ordinary clean audits do not prove real verification. This slice changes Web Shell and SDK types, not daemon enforcement or GitHub status outside Watch and Fix.

## Contract and decisions

- In `components/autofixPr`, persist Strict separately (off by default). Only `GET /autofix-pr/fleet` advertising `strictSupported: true` enables strict starts. Pin the choice across a batch. Send `strict: true` only when enabled on the workspace session start POST. Missing session, unsupported transport or rejection must never dispatch a legacy prompt. Keep a saved choice reversible on old servers.
- `daemon/workspace/types.ts` consumes `watches[].strict` and `headSha` from the watches list (including batch clone lists), not the nested schedule or local preference. `autofix-fleet-types.ts` describes `auditStates` entries with `strict`, `realEnv` and `real_verification`. The server must project watch state even before an audit exists.
- Keep approval, passing CI, resolved threads, non-draft and mergeability gates. Strict additionally requires strict clean with a matching `auditedHeadSha` and nonblank evidence for `passed` or a justified `not_applicable`. Unknown HEAD, stale results and other statuses block readiness. Render phase, blocker and evidence as text. This check cannot authenticate the evidence or detect a push not yet observed by the daemon.

## Acceptance

Exercise single and batch requests, persisted choices and unsupported servers. Test missing, stale and failed results against a positive control; check localized labels and browser rendering with simulated daemon responses. Live verification awaits daemon integration.
