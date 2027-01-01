# S5.5d · Local Hosted Harness context measurement

[English](managed-s55d.md) | [简体中文](managed-s55d.zh-CN.md)

2026-12-29, `607147cd423e32f588bad388e8bdaeb0f8d552b7`, Linux, Node v26.12.1. Local verification only; no product or limit changes.

**128 KiB of history arrived intact; a single 128 KiB input was rejected.** The final history request body was 138.601 KiB. The single `/prompt` returned HTTP 413 with zero model calls, not truncation. No verifiable matching tokenizer was found. Measurements use UTF-8 bytes (1 KiB = 1024 B), not tokens or prices.

## Delivered payload

One fresh process and one session per cell, one run each. Four equal ASCII blocks with distinct start and end markers (the first column gives their total size) were concatenated or sent over four turns, followed in history cases by a 4 B `ping` on turn five. The synthetic model returned `OK` without usage. Columns show the reserialized final `messages` array at the model child, raw HTTP request body excluding headers, and sum across chat bodies excluding auxiliary GETs.

| Shape / total payload KiB | messages B | Final B | Final KiB | Total B |
| ------------------------- | ---------: | ------: | --------: | ------: |
| Single 8                  |      18477 |   18592 |    18.156 |   18592 |
| Single 32                 |      43053 |   43168 |    42.156 |   43168 |
| Single 128                |          — |       — |         — |       0 |
| History 8                 |      18932 |   19047 |    18.601 |   81940 |
| History 32                |      43508 |   43623 |    42.601 |  167956 |
| History 128               |     141812 |  141927 |   138.601 |  512020 |

17 completed turns matched 17 chat POSTs. Counting complete occurrences of each original block in received user messages gave `[1,0,0,0] → [1,1,0,0] → [1,1,1,0] → [1,1,1,1] → [1,1,1,1]` at every history size, where the four elements correspond to the four blocks in order. The 128 KiB final request contained four 32795 B user contents (32768 B original each), four 2 B replies, 862 B current user content and 9381 B system content. No observable loss or summary substitution of the payload and no additional model calls. This cannot exclude internal transformations or establish real model compression thresholds.

## Why the single input was rejected

At the measured commit, the [private Harness route](https://github.com/QwenLM/qwen-code/blob/607147cd423e32f588bad388e8bdaeb0f8d552b7/packages/serve/src/hosted-harness-session/turn.ts#L1756-L1770) checks the UTF-8 sizes of the JSON-serialized `prompt` and durable `userRecord` separately for inputs without attachments. If either exceeds the [fixed 64 KiB inline limit](https://github.com/QwenLM/qwen-code/blob/607147cd423e32f588bad388e8bdaeb0f8d552b7/packages/core/src/managed-runtime/http-managed-session-store.ts#L165), the Harness returns HTTP 413 (`hosted_prompt_too_large`) before calling the model. Metadata and escaping count toward the limit. Four separate 32 KiB inputs passed because this check applies per turn, not to accumulated history. The experiment did not locate the exact plain-text cutoff or establish any public API or model context limit.

## Harness memory

RSS/PSS in MiB. Independent medians from Linux `smaps_rollup`, 5 readings per window about 100 ms apart. Idle means routes ready before opening. In flight means the final request arrived and the synthetic model was still withholding its response for 1200 ms. After DELETE, drained was checked and windows started at +5/+30 seconds. No forced GC.

| Shape / KiB | Idle          | Open          | In flight     | +5 s          | +30 s         |
| ----------- | ------------- | ------------- | ------------- | ------------- | ------------- |
| Single 8    | 264.75/193.29 | 266.67/194.91 | 286.54/210.74 | 287.34/211.53 | 206.43/130.64 |
| Single 32   | 264.86/193.38 | 266.65/194.86 | 288.48/212.74 | 288.95/213.13 | 208.64/132.81 |
| Single 128  | 264.52/192.94 | 266.51/194.62 | —             | 270.04/198.10 | 270.04/198.09 |
| History 8   | 257.04/185.44 | 268.54/196.64 | 290.55/214.68 | 290.87/214.97 | 211.75/135.87 |
| History 32  | 263.44/191.95 | 265.92/194.13 | 287.35/211.46 | 287.67/211.76 | 208.39/132.49 |
| History 128 | 263.63/192.06 | 266.02/194.15 | 290.95/215.09 | 291.06/215.25 | 209.21/133.36 |

From 8 to 128 KiB of history the final body grew by 120 KiB, but in-flight PSS differed by only +0.41 MiB with a lower middle cell. Idle variation exceeded that difference. The single-turn and five-turn cases differ in warm-up. These observations cannot establish memory per KiB, peaks, leaks, steady state or capacity.

## Method and verification

Derived from [S5.5a](managed-s55.md), retaining real session routes, model turns and adapter. Only the HTTP Store factory was replaced (temporary JSONL, resource store and synthetic lease). Each case used full Bubblewrap isolation, a cleared environment, temporary HOME, synthetic identity and loopback only. All six cases ran serially on the same build. Memory includes the Harness, driver, client and local Store in one process, excluding the separate synthetic model process. It does not represent a full daemon, Java control plane or inference service. All sessions drained and all model processes exited normally.
