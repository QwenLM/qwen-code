# Automatic compaction on long Qwen sessions

[English](qwen-auto-compaction.md) | [简体中文](qwen-auto-compaction.zh-CN.md)

## Problem and scope

At 85% of a 1M window a 683,554-token prompt never reaches the 850,000-token trigger. A shared summary can also inherit thinking settings incompatible with its 20,000-token output budget. An HTTP 400 then ends automatic compaction without shrinking history.

## Decisions

- Use the cold summarizer's thinking opt-out for shared Qwen summaries. Keep the 20,000-token reserve. Subscription and Responses already use cold summaries. Qwen4 already fits injected budgets under the final output limit. Apply the same rule to explicit budgets only when they reach or exceed that limit, including on the turn after compaction.
- Fall back to the cold summarizer after a shared HTTP 400, retaining its existing overflow and tool recovery rules. The smaller request can succeed, at the cost of another call. Preserve cancellation, rate limits and manual retry bounds.
- After restart, an optional positive integer `context.autoCompactTokenLimit` caps the existing ratio and window ceiling. Keep the hard rescue threshold independent of this preference. Show the latest prompt count and resolved auto and hard thresholds in `/stats`.

## Acceptance

Check the shared body and cold recovery with a loopback gateway, including a 429 control. With a 1M window and a 150,000 cap, expect warn / auto / hard at 130,000 / 150,000 / 977,000. Smaller windows and lower ratios must still compact earlier. Check the session display against `/context`. Live billing is outside this test.
