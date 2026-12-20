# Recovering from successful tool calls that make no progress

[English](stalled-tool-recovery.md) | [简体中文](stalled-tool-recovery.zh-CN.md)

## Problem and scope

In [#21214](https://github.com/QwenLM/qwen-code/issues/21214), overlapping file reads, growing search limits and rapid background waits continued while the provider accepted each request. Provider rejection recovery cannot see these successful rounds. A generic call limit also interrupts productive work.

## Evidence and decisions

The shared chat checks a completed batch before automatic compaction. It pairs calls and results by ID and name, ignoring call IDs when comparing evidence. Only a whole batch of redundant results advances the count once. A fresh user message, visible assistant text, errors, unmatched results or unsupported operations clear the sequence. The evidence stays in memory and survives the targeted compaction within a live turn.

- Reads must match the file, position and text of every line previously returned. New positions and changed lines break the streak. Changing a line or proving that the file grew or shrank invalidates earlier coverage. Streaming reads report a lower bound (“at least N”) that can vary with the window. Keep coverage unless the counts contradict each other, such as an exact total below an earlier lower bound. The cache resets at a weighted size of 2,000,000 characters, charging 64 per line in addition to text and path. Individual outputs over 256,000 characters are skipped.
- Searches require a larger limit, identical remaining arguments and the same complete match report. Truncation or an incomplete search gives no evidence.
- A background sleep or explicit background wait must alternate with an unchanged status check. A gap of 10 seconds between the check and the next launch, or between launch and check, breaks the streak. Time spent summarizing inside the forced compaction does not count toward that gap. Starting a wait ends a read or search streak. Polling a single running task does not qualify. When the assistant speaks while starting or checking the task, clear the streak but keep the job identity so later polls still receive this exemption.
- Alongside explicit status tools, a single `read_file` can report the status of the background sleep just launched. The path must match the status file announced by that launch. The complete JSON must identify the same job and command and report `running`. Compare successive reports without the per-launch IDs, PID, timestamps and a description matching the launch label. A change in progress, a terminal state or a gap of at least 10 seconds between file checks breaks the streak. Other file reads and shell commands do not count as wait checks.
- A complete `completed` report for that same sleep starts a separate comparison. For partial reads, the live registry must confirm completion for the same ID, command and status path. Only rapid rereads of unchanged, previously seen lines count, including cache hits after a verified report. A new launch, a changed result or a gap of at least 10 seconds breaks the streak.

## Recovery and acceptance

After six redundant rounds, send a reason with the results. After two more, force one automatic compaction even below threshold. Fold completed calls into the summary input, request the original goal and latest evidence, and replace the pending batch with a separate user reminder. The saved checkpoint and model request must contain no orphaned responses. Report this as `stalled_tool_calls`. If compaction fails or two more redundant rounds follow it, stop before another model request and explain the blocker. No completed tool is replayed by recovery.

A scripted provider must see the warning, one summary and a clean continuation, then stop if it ignores both reminders. Verify productive pagination, changed data and paced polling separately. This deliberately leaves unsupported tools, mixed batches, restarted processes and exact-route sends outside the detector. The thresholds trade earlier intervention for fewer false positives.
