# Confirmed preferences in Inbox case planning (#22553)

[English](inbox-confirmed-preference.md) | [简体中文](inbox-confirmed-preference.zh-CN.md)

## Gap and scope

Management saves and revokes confirmed preferences, but case planning only reads project knowledge and experience. Serve should advise on authorized, actionable `pr_attention` maintenance only. No new storage, API, routing, permissions, choices or budget.

## Design and limits

`daemon-agent-learning` shares the management store's workspace reader through `daemon-agent` and `case-execution`. `case-plan` reads synchronously after project loading and trust checks, without caching. Both planning and live store access require learning. Only creator facts still covered by the inspected snapshot qualify. Ignore development, other workspaces and other events. Matching signal-specific rows override the generic maintenance row; disagreement among matching rows at that specificity means no advice, not generic fallback.

Add only an untrusted, non-authorizing model preference enum and fixed metadata to the fitted prompt. Do not forward source text, tokens or evidence IDs. On read failure, invalid scope or insufficient remaining bytes keep the original prompt. Revocation affects subsequent reads, not requests already sent.

## Acceptance

From `packages/serve`, run `npx vitest run src/inbox/case-plan.experience-budget.test.ts` with temporary storage and mocked transport. Compare actual model messages before confirmation, after save and after revoke. Verify workspace and routine isolation, signal precedence, conflicts, disabled learning, access loss, invalid snapshots and budget fallback.
