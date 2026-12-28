# Incremental managed memory extraction

[English](incremental-memory-extraction.md) | [简体中文](incremental-memory-extraction.zh-CN.md)

## Goal and behavior

Repeatedly asking a model to review tool output, find topics and edit files can cost several model requests per answer. Reduce background requests and tokens while keeping corrections available quickly. Measure the time to the final answer independently because extraction already runs in the background.

Managed automatic memory now uses incremental extraction by default. No new setting is needed. The existing managed memory controls still apply. Manual memory operations, retrieval, skills and extensions keep their existing behavior. No new store or migration is required.

## Scheduling

The first successful extraction establishes a cursor. Within the existing history, memory pressure and compaction limits, park one subsequent ordinary turn per session. Run on the next turn or flush that snapshot after 30 seconds. The timer starts on scheduling, runs independently of the foreground loop and does not keep the process alive. Explicit memory and correction cues in English and Chinese bypass batching. An active extraction still serializes work in the project queue. The existing no-op cadence experiment can still defer up to its configured number of turns after an empty decision. It only changes scheduling.

Reuse the existing close flush and discard boundaries. A manual memory write skips its own extraction and preserves the earlier pending snapshot. Replaced snapshots and changed sessions, owners or projects cannot trigger a stale write. Process exit or a history reset can discard a pending turn before its timer fires. Other languages and implicit corrections may wait until the next batch.

A later failed or pressure-skipped turn leaves the original idle timer in place. Setting `memory.agentTimeoutMinutes` to zero removes the agent deadline for both regular and idle extraction. Caller cancellation and explicit close budgets still apply.

## Decision and commit

Read the unprocessed user statements and any uncovered parked prefix. Drop tool responses, model output, reminders, UserPromptSubmit and async hook context, and exact progress-only or retry prompts. Return a local no-op when no statements remain. For a normal batch, provide up to eight matching private topics and ask for up to six changes in a single structured side query. This uses the configured fast model when available and otherwise the session model.

Require a verbatim passage and check the document format, scope, duplicate bodies, secrets and candidate IDs. The model cannot name a file path. The runtime creates one fact per topic and limits incremental edits to its generated topics. It uses the scoped file tools, rechecks the selected version before an edit and preserves protected paths, permissions and index maintenance. A valid no-op advances the cursor. A failed or partial write leaves the batch retryable and uses existing index repair. The file operations are not an atomic transaction.

Both scheduling and extraction exclude recalled text and catalog snapshots by their metadata, even when the same message contains a correction. Earlier topics are supplied separately as edit candidates. A proposed fact also needs a short verbatim phrase within it that expresses a standing rule, preference, correction or stable relationship. A label or the subject of a request alone does not qualify. If the model splits off a leading qualifier, the runtime can restore it from a single contiguous user passage when the excerpts overlap or are separated only by a comma or colon and optional spaces. If the model adds a prefix to a quote, the runtime can recover a complete user sentence only when the evidence occurs once and the entire value and conditions after it match exactly, allowing a comma or colon after the evidence. The model judges the meaning. The runtime checks for a phrase with letters inside the same fact and independent text or a number outside it. For a numeric value alone, the fact must also contain more than one word with letters. If the model uses an ellipsis, both quoted parts must occur in order within the fact, without a sentence boundary in the gap. It drops unsupported proposals individually before selecting the legacy path. The evidence field is never stored. If a quote still differs from the original, but the proposed evidence is present in both, the runtime can request a fresh batch once under the same deadline, before any file operation. The same checks apply to the new batch. An empty decision or an unsupported label does not trigger another request. The check cannot prove the semantics of a phrase or detect every false positive. It does not clean up existing topics.

Inputs over 16,000 characters, detected references to previous results, an unavailable user scan and proposed edits to legacy topics use the existing extractor. These paths may take multiple requests. The structured path treats tool observations as session context. It can miss facts implied by earlier context or accept an incidental project identifier.

Before replacing a generated topic, compare its original file hash with the exact single-fact rendering. Delegate the whole batch before any writes if a target contains manual changes or uses a different format. A single explicit correction with only such or legacy candidates goes directly to the existing extractor. Other ambiguous edits may need a structured request to identify the target first.

## Acceptance and follow-up

Check scheduling races, correction priority, duplicate suppression, version conflicts, permission denial, cancellation and retry. Pair multi-turn sessions with identical tool data and isolated memory roots. Require fewer extraction requests and tokens, check durable rules and one-off instructions, then exercise each rule in a fresh session. Report foreground time, time until background work settles and complete answer accuracy separately. Continue to evaluate implicit corrections, long-term recall, provider support and foreground latency.
