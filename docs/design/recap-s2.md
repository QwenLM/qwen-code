# Web Shell recap S2: reuse by content

[English](recap-s2.md) | [简体中文](recap-s2.zh-CN.md)

## Problem and scope

Duplicate returns currently each cost a side query. Message count misses edits and does not bound large text. Change Core generation, ACP, daemon and SDK/Web Shell transport only. Leave UI triggers, default off, Managed, summary instructions and history unchanged.

## Design

- Core hashes the visible, filtered, budgeted dialog (SHA-256 `contentVersion`), not timestamps or tools. Keep up to 30 recent messages. Budget 8192 UTF-8 bytes of input text including instructions and language, a conservative token bound for byte-based tokenizers, not provider framing. Share space across messages, keeping recent text. Never truncate instructions; skip if they exhaust the budget.
- Weakly scope state to each live ACP session object inside its runtime. Keep one success and at most four distinct concurrent generations; shed excess as `generation_failed`. Include model, provider and actual language-adjusted prompt in the private key. Coalesce identical work; only `trigger: 'automatic'` reads completed results. Manual requests refresh. Never cache errors. Release on settlement and session collection; do not wake sleeping sessions. Each call uses a 55s deadline shorter than the bridge timeout while shared in-flight work is decoupled from the creator's per-call deadline (staying alive while any caller waits, up to a 110s shared cap or session disposal); HTTP disconnect does not cancel shared work.
- Advertise `session_recap_cached` alongside `session_recap`. Preserve `sessionId` and nullable `recap`; optional `contentVersion` and `outcome` (`success`, `insufficient_context`, `model_unavailable`, `generation_failed`, `cancelled`) allow mixed versions. Only expand automatic triggers with the new capability.

## Acceptance and limitations

Check request counts, isolation, long input, retry, cancellation, old payloads and capabilities in focused tests and isolated serve traffic. A restart intentionally loses reuse. No persistent cache or cross-process cancellation planned. No open decisions.
