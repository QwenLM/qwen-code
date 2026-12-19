# Carry the truncation output budget into every harness

[English](2026-11-23-truncation-budget-harness-wiring.md) | [简体中文](2026-11-23-truncation-budget-harness-wiring.zh-CN.md)

## Problem

When the output limit cuts a response in the middle of a tool call, the main loop's rejection tells the model what the cut spent of the limit, so it can size the parts of a split write (#16417, #16632). One harness surface settles for the truncation boolean alone: the subagent runtime, which builds its own tool requests in place of the `Turn`'s. A truncated `write_file` from a subagent is rejected without the numbers (#17306). The ACP session needs no wiring: its tool batches run on the shared loop's batch, where the scheduler names the budget from the requests the core loop already stamped. The session's legacy own executor is no longer reachable (#19853) and is left as it is.

## Design

- Extract the two pieces every caller needs, unchanged, from where they already live: the budget derived from the response's usage and the send layer's limit (`outputBudgetAtTruncation` in `core/turn.ts`), and the sentence a rejection adds for a known budget (`truncationBudgetNote`, beside it in `core/turn.ts` so neither file the size ratchet pins has to grow). The `Turn`, the scheduler and the agent loop call them, so every surface derives and phrases the same thing.
- Subagent runtime. The shared loop records the budget beside its truncation mark when a round's response finishes with `MAX_TOKENS`, clears both when an attempt is retried or replaced, and `settle` stamps it on the agent's requests next to the mark.
- No new derivation. The budget stays absent whenever either number was not measured (zeroed or missing usage, no limit), and a retried attempt never inherits the cut attempt's budget.

## Validation

Unit, on both agent loops (the shared loop, and the shared loop on the event-bus kernel): a cut-off round's scheduled request carries `{ usedTokens: 4096, limitTokens: 8192 }` for a usage of 12288 total and 8192 prompt against an 8192 limit, and the scheduler's real refusal of a cut-off edit contains `used 4096 of the 8192-token output limit`; a cut that reports zeroed counts, an uncut response, and a retried attempt carry no budget. ACP's shared tool batch names the budget without wiring of its own, because it schedules the client's own requests; its case pins what this design relies on and passes without this change. The scheduler's and the `Turn`'s existing budget tests pass unchanged.

Manual: with a small output limit, have a subagent attempt a `write_file` larger than the limit. The refusal should state the tokens used and the limit.
