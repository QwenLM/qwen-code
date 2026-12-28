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

A second version, `data-result/v2 `, keeps every v1 field and rule and adds only an optional `execution` object. `data-result/v1 ` stays strict: unknown keys, including `execution`, are still rejected so existing v1 semantics do not change. A producer that supplies execution metadata must use the `data-result/v2 ` prefix; older strict parsers reject that prefix and fall back to the original text instead of misreading a card. The parser accepts both prefixes under the same 24,000 UTF-16 code unit ceiling, key allowlists, shallow validation and canonical encoding comparison.

- `execution`: optional nonempty object with keys limited to the allowlist below. All fields are optional; omission leaves the existing UI unchanged.
  - `status`: `success`, `error` or `cancelled` (execution verdict label only; never overrides actual tool success, cancellation or authorization checks).
  - `durationMs`: nonnegative safe integer milliseconds.
  - `timestamp`: UTC ISO-8601 `YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss.sssZ` with a real calendar date; a supplied label, not ordering, freshness or trust.
  - `engine`: nonblank string ≤128; an untrusted display label, not a driver or capability claim.
- Reject unknown keys at either level, empty `execution`, malformed values, duplicate keys, changed literals or non-canonical JSON. Metadata grants no access and triggers no read.

## Wiring and safeguards

- Ordinary MCP `content: [{type: 'text', text: T}]` goes through `mcp-tool.ts`, the ACP result emitter, SDK transcript and `transcriptToMessages.ts`. `ToolGroup.tsx` accepts an unambiguous single text result in interactive, completed, non-cancelled generic details. Keep arguments, MCP App precedence, special tools, hosted detail projections, errors, readonly/document and `transcript` builds on their existing paths.
- `ManagedToolResultPanel.tsx`: Java `ManagedToolResultProjector` takes the first nonempty stream, sanitizes it and clips at 8,192 bytes / 200 lines. `ManagedArtifactService.result` aggregates access across streams. Require matching reader/session/client/item, success, complete process pipes, committed delivery, no upstream or preview clipping, published stdout covering the entire available matching artifact, positive result **and** selected artifact access, matching revision and already-read page. Interpret only `preview.text`, never arbitrary bytes or managed chat `rawOutput`. Keep the existing approved text and original stream controls available. No extra fetch. Changing owner or losing proof must not retain a card.
- Local contract, card and six-language messages under `client/components`. Use a bounded native table rather than preview-wide statistics or a second data engine. Provide keyboard-scrollable cells, field types, optional SQL, guarded TSV copy of the shown rows with headings, and a plain original view. Treat values as untrusted text; escape controls, isolate direction, flatten clipboard separators and neutralize spreadsheet formulas. Keep state local to this result, with no persistent cache.
- `SqlResultPreview` (shared by the result card SQL tab and the read-only analysis-history preview) renders supplied `execution` fields as localized labels after existing labels; `DataResultCard` also renders those labels in its card label row when the SQL preview is not shown, and missing fields leave the layout unchanged. Map `status` to localized text, format `durationMs` and `timestamp` with the active locale, render `timestamp` in `<time dateTime>` and sanitize `engine` with `sanitizeControlChars` and `<bdi>`. Never render metadata as HTML, links or derived SQL; never use it for trust, freshness, permission or additional reads.
- Managed keeps using `approvedDataPreview` and the byte-exact page check; an approved `data-result/v2` preview may show its execution metadata read-only in the SQL view with no draft controls, extra fetch or permission change. `resultValue` keeps the v1 encoding unchanged and appends optional v2 metadata in fixed field order; see the [result shelf design](web-shell-result-shelf.md) for preference identity.

## Verification and handoff

Replay a successful tool event through the real SDK and expand it, then test malformed, oversized, ambiguous, failed, cancelled, app, projection, clipboard and permission cases, including stale owners and empty rows. Cover v1 strict compatibility and v2 metadata parsing boundaries, unknown keys, canonical encoding, localized status/duration/time/engine display without HTML or control-character leakage, and Managed read-only previews with approved v2 bytes and no extra reads. Compare desktop and narrow Chromium, light and dark, before and after with an isolated loopback provider stub and a real stdio MCP tool. Check static export size and line budgets. Acceptance requires real transport to a usable card and unchanged fallback without additional reads. Managed fixtures are not a live Java run.

Existing unmarked tools remain text. Product-specific producers, richer authorization or larger result transport would need separate integration; no provider is assumed here.
