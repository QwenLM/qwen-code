# Context breakdown for the last measured request

[English](context-request-counts.md) | [简体中文](context-request-counts.zh-CN.md)

## Problem

After a directory change, the live instructions can change before another model call. Combining them with the previous prompt total charges files the model has never seen. The fixed character ratio also overestimates many Chinese instructions.

## Request boundary

The main chat captures the prepared input at dispatch and publishes it alongside the response's usable count. A later dispatch alone cannot replace it. One in-memory snapshot per chat keeps the request contents, system instruction, working directory, tool declarations and attribution metadata. It shares the prepared content and excludes transport credentials and runtime clients. No new transcript or telemetry fields are written.

The CLI command and its ACP and control consumers use this input for both summary and detail. A directory or startup reminder refresh preserves the measured input. History replacement, truncation and reseeding discard it. On another route or without a matching snapshot, including a resumed session before its next measured request, the collector retains the live estimate. Memory catalog visibility is still checked when reading.

If a later response omits usage, new permission or memory context still increases the compaction budget. The panel keeps the provider total and details from the last measured request together.

The request merges adjacent user messages. The snapshot records how many leading parts came from the original startup entry. First-turn permission and plan reminders count as messages even when they precede the question.

## Counting

For Qwen models, the collector loads the packaged Qwen3 vocabulary on demand. It counts text without added special tokens, limits intermediate allocations by splitting long inputs at Unicode code point boundaries and caches up to 1,024 chunk digests and counts. Other models retain the existing heuristic. Media sizing and the provider total are unchanged. Model versions, chunk boundaries and provider serialization can all affect the estimate. Category values are never scaled to force a match. Compaction and billing do not use this counter. Telemetry still uses the existing heuristic, so its category counts can differ from `/context` for the same Qwen request.

The offline vocabulary ships within the unpacked npm size limit. The shared esbuild configuration minifies the CLI and workers while preserving function and class names.

## Acceptance

Follow the [local mock test](../../.qwen/e2e-tests/context-request-counts.md). A directory change must leave measured instructions unchanged until the next measured request. Compare the same Chinese file with an independent Qwen3 tokenizer and check that an unmetered response cannot replace the snapshot.
