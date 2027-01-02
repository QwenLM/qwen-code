# A9: Read-only SQL preview

[English](web-shell-a9-sql-preview.md) | [简体中文](web-shell-a9-sql-preview.zh-CN.md)

## Gap and boundary

The [result card](web-shell-analysis-results.md) already wraps and copies SQL but cannot preserve long lines visually or request an editable explanation or change. `DataResultCard` uses `SqlResultPreview` in the SQL tab. The interactive ACP card alone opts into the existing Composer; no server or transport changes, execution, independent storage or network requests. The client parser also accepts the result contract's optional `data-result/v2` execution metadata.

## Input and decisions

Accept only a validated `DataResult` after existing ACP or managed access and completeness checks. Producers must redact for every reader before publication. Never derive SQL from arguments, rows or original output. The SQL preview renders nothing without `displaySql`; the result card still shows supplied execution metadata in its card label row. Display, copy and drafts start from the same `sanitizeControlChars` text. Drafts additionally escape `@` to prevent mention routing, along with remaining format characters and Unicode line and paragraph separators. Tabs, newlines, comments, masking, SQL operators and parameters such as `$1` survive. Toggle soft wrap without rewriting SQL. Show `rows.length`, `truncated`, optional `totalRows` and supplied `source`, `resultId`, `revision` as labels only. Unknown totals stay unknown. `data-result/v1` supplies no execution metadata; `data-result/v2` may add the optional bounded `execution` fields defined in the [result contract](web-shell-analysis-results.md). Render supplied `status`, `durationMs`, `timestamp` and `engine` in the shared SQL preview and in the result card label row when the SQL preview is not shown: map the status allowlist to localized text, parse the UTC timestamp and format it and the duration with the active locale, render the timestamp in `<time dateTime>`, and sanitize the engine label as untrusted text with direction isolation. Missing fields leave the layout unchanged. Never render metadata as HTML or links, derive SQL from it, or use it for trust, freshness, permission, ordering or extra reads.

## Wiring

The SQL tab has one summary and copy action. Only the validated interactive ACP path in `ToolGroup` opts in. Check the current table Composer scope, ownership, editor and shell or command prefixes before appending an explanation or change request. Preserve the original draft and focus the same editor without submitting. Revoked results unmount; session or payload replacement resets the card. `SqlResultPreview` is shared by the result card SQL tab and the read-only analysis-history preview, so both show the same metadata. History and Managed previews remain read-only for SQL: Managed has no shared authorized result list or exact navigation contract, shows approved v2 metadata read-only without draft controls or extra reads, and keeps its existing `approvedDataPreview` byte checks.

## Acceptance

Test missing SQL, withdrawal, session changes, literal copy, wrapping, opt-in drafts excluding row data, v1 compatibility and v2 metadata localization and sanitization. Check keyboard and touch with isolated Chromium and mock replay; no live server verification.
