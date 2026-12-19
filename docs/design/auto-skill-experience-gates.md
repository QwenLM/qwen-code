# AutoSkill experience gates

[English](auto-skill-experience-gates.md) | [简体中文](auto-skill-experience-gates.zh-CN.md)

## Goal and thresholds

Counting calls alone misses short debugging sessions and spends reviews on
read-only exploration (#9062). This replaces the trigger in the
[AutoSkill proposal](skill-nudge/skill-nudge.md) and the completion contract in
[ACP managed auto-memory §7](auto-memory/acp-managed-auto-memory.md).
When AutoSkill is enabled, check at turn completion, including Retry:

- **5 accepted calls** plus a user correction or a failed tool followed by a
  successful batch for the same tool. A mixed parallel batch cannot prove
  recovery. Shell recovery requires a structured completed result with exit 0.
- **20 accepted calls** plus substantive work: writes, edits, shell, code mode,
  agent delegation, registered mutators or MCP tools of unknown effect.

## Accounting

`LlmClient` records outcomes by call ID. A result counts once when added to
history. `LlmChat` publishes the submitted parts that survive setup and inline
repair, including relocated results. Rollback publishes nothing; a subsequent
provider failure keeps the receipt. Cancelled, denied and unstarted calls do
not count. A started skill write still protects manual changes.

The shared ACP loop sends standalone corrections as `Steer` and marks user
input delivered with tool results. Legacy ACP forwards accepted parts and the
same signal directly; it keeps its existing background task policy. Ink and
OpenTUI report the final Mod result separately from local native attempts.
Local attempts, nested ACP calls, MCP App calls and discarded results contribute
no experience or recall hints. Client-initiated calls stay excluded.

Dispatch consumes the count and signals. An in-flight review keeps its own
snapshot, so `already_running` preserves new work. Pending outcomes and reserved
IDs survive dispatch and compaction; session changes and `/clear` reset them.
Confirmation, write restrictions and Auto Memory extraction stay unchanged.

## Verification and limits

Check 4/5 and 19/20 boundaries, 21 read-only calls, cross-tool and parallel
failures, user corrections with and without acceptance, Mods with both event
loop settings, replay, rollback, compression, resets and skill-write protection.
Count extractor requests when testing the bundled CLI with a scripted provider.

Shell and delegated reads can qualify as work. Pending outcomes use memory until
accepted or reset. Each fresh qualifying window can trigger a full transcript
review and another confirmation after only 5 calls. Incremental history and
rate limits remain deferred.
