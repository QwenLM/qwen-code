# Web Shell: native data results (S2)

[English](web-shell-analysis-results.md) | [简体中文](web-shell-analysis-results.zh-CN.md)

## Problem and scope

A tool can return typed rows, but the expanded `GenericToolDetails` shows text or JSON. Managed `PublicToolResult` has an approved text excerpt, not a dataset. Guessing from a tool name, Markdown, stdout or arbitrary JSON risks promoting logs, partial records or errors. Add a read-only interpretation inside the existing result gates. No SQL execution, new requests, database, paging, download, charts, workbench or changes to public APIs or static exports.

## Wire contract

A cooperating producer sends **one text result**: literal `data-result/v1 ` (including the space), then a compact JSON object in `JSON.stringify` form, optionally followed by one LF. Example:

```text
data-result/v1 {"columns":[{"name":"region","type":"text"},{"name":"units","type":"integer"}],"rows":[["North",12],["South",null]],"truncated":true,"totalRows":80,"resultId":"sales-7","source":"quarterly report","revision":"3","displaySql":"SELECT region, units FROM report"}
```

- Check the prefix and a 24,000 UTF-16 code unit ceiling before parsing. Reject unknown keys, duplicate keys, changed literals and malformed shapes; compare canonical encoding only after validating the shallow schema. Do not search inside wrappers, files or text fragments.
- `columns`: 1–40 named, typed columns (nonblank name ≤128, type ≤64). `rows`: 0–200 positional rows of exactly that width, ≤2,000 cells. Cells are null, booleans, strings ≤2,048 or finite JSON numbers (integers must be safe). Send identifiers and exact decimals as strings. These are display types, not conversions.
- `truncated` is required and refers to dataset rows, not transport. Optional `totalRows` must be a nonnegative safe integer, greater than the row count if truncated, otherwise equal. Only a matching known count without truncation means all returned rows are shown. Missing totals stay unknown, never inferred. Counts describe this result, not a database or an aggregation over unseen rows.
- Optional nonblank `resultId`, `source`, `revision` (strings ≤256) are labels, not URLs or authority. `displaySql` (nonblank string ≤4,096) is only for text already authorized for **every** reader of the raw result. Omit it otherwise. The producer must redact before publication: raw output may reach the model, transcript and exports. The UI never reconstructs SQL from arguments or attempts to hide secrets after delivery.

## Wiring and safeguards

- Ordinary MCP `content: [{type: 'text', text: T}]` goes through `mcp-tool.ts`, the ACP result emitter, SDK transcript and `transcriptToMessages.ts`. `ToolGroup.tsx` accepts an unambiguous single text result in interactive, completed, non-cancelled generic details. Keep arguments, MCP App precedence, special tools, hosted detail projections, errors, readonly/document and `transcript` builds on their existing paths.
- `ManagedToolResultPanel.tsx`: Java `ManagedToolResultProjector` takes the first nonempty stream, sanitizes it and clips at 8,192 bytes / 200 lines. `ManagedArtifactService.result` aggregates access across streams. Require matching reader/session/client/item, success, complete process pipes, committed delivery, no upstream or preview clipping, published stdout covering the entire available matching artifact, positive result **and** selected artifact access, matching revision and already-read page. Interpret only `preview.text`, never arbitrary bytes or managed chat `rawOutput`. Keep the existing approved text and original stream controls available. No extra fetch. Changing owner or losing proof must not retain a card.
- Local contract, card and six-language messages under `client/components`. Use a bounded native table rather than preview-wide statistics or a second data engine. Provide keyboard-scrollable cells, field types, optional SQL, guarded TSV copy of the shown rows with headings, and a plain original view. Treat values as untrusted text; escape controls, isolate direction, flatten clipboard separators and neutralize spreadsheet formulas. Keep state local to this result, with no persistent cache.

## Verification and handoff

Replay a successful tool event through the real SDK and expand it, then test malformed, oversized, ambiguous, failed, cancelled, app, projection, clipboard and permission cases, including stale owners and empty rows. Compare desktop and narrow Chromium, light and dark, before and after with an isolated loopback provider stub and a real stdio MCP tool. Check static export size and line budgets. Acceptance requires real transport to a usable card and unchanged fallback without additional reads. Managed fixtures are not a live Java run.

Existing unmarked tools remain text. Product-specific producers, richer authorization or larger result transport would need separate integration; no provider is assumed here.
