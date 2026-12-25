# Preserve Claude thinking across tool calls

[English](2026-09-24-anthropic-thinking-binding.md) | [简体中文](2026-09-24-anthropic-thinking-binding.zh-CN.md)

## Problem

A Claude Opus 5.5 tool continuation failed with a 400 `Invalid signature in thinking block`. The successful response contained signed thinking ending in two newlines. History consolidation removed those newlines while retaining the signature. Background MCP discovery also changed the tool declarations between requests, which changes the conversation prefix bound to the thinking block.

## Change

Keep thinking text byte-for-byte when consolidating history, including signed blocks with empty text. Use trimming only to discard unsigned empty text.

Within Claude 5.x, adaptive requests for Opus, Sonnet and Haiku 5.5+ and Fable 5.1+ send `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` with the `thinking-binding-controls-2026-08-01` beta header from the first request onward. Mythos is excluded because support for this control has not been confirmed. The service can discard blocks bound to a changed prefix while the request settings stay stable across turns. If an Anthropic-compatible proxy explicitly rejects `block_binding`, retry once without it and omit it on later requests from that generator.

Cold compression replaces the system prompt, omits tools and disables thinking, so it cannot send the binding control. For these models on the native Anthropic API, remove signed thinking blocks from the cold request copy. Keep the visible answer and the original history intact.

## Validation and limits

Unit tests cover trailing whitespace, empty signed blocks, unsigned whitespace-only blocks, changed tool declarations, the four supported families, the Mythos exclusion and proxy rejection in regular and streaming requests. Cold compression tests check that native requests omit bound thinking without enabling thinking, including when a separate compaction model is selected.

A fresh interactive Opus 5.5 session replayed signed thinking with its trailing newlines unchanged and completed a tool continuation. The request-construction test covers changes to tool declarations, which stayed fixed in the interactive run. A proxy that rejects the binding control still cannot recover from a genuine prefix mismatch. Start a fresh session if persisted thinking text has already changed.
