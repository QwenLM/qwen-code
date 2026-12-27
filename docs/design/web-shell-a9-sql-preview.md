# A9: Read-only SQL preview

[English](web-shell-a9-sql-preview.md) | [简体中文](web-shell-a9-sql-preview.zh-CN.md)

## Gap and boundary

The [result card](web-shell-analysis-results.md) already wraps and copies SQL but cannot preserve long lines visually or request an editable explanation or change. `DataResultCard` uses `SqlResultPreview` in the SQL tab. The interactive ACP card alone opts into the existing Composer; no protocol changes, execution, independent storage or network requests.

## Input and decisions

Accept only a validated `DataResult` after existing ACP or managed access and completeness checks. Producers must redact for every reader before publication. Never derive SQL from arguments, rows or original output. Without `displaySql` render nothing. Display, copy and drafts start from the same `sanitizeControlChars` text. Drafts additionally escape `@` to prevent mention routing, along with remaining format characters and Unicode line and paragraph separators. Tabs, newlines, comments, masking, SQL operators and parameters such as `$1` survive. Toggle soft wrap without rewriting SQL. Show `rows.length`, `truncated`, optional `totalRows` and supplied `source`, `resultId`, `revision` as labels only. Unknown totals stay unknown. v1 supplies no duration, timestamp, engine or execution verdict.

## Wiring

The SQL tab has one summary and copy action. Only the validated interactive ACP path in `ToolGroup` opts in. Check the current table Composer scope, ownership, editor and shell or command prefixes before appending an explanation or change request. Preserve the original draft and focus the same editor without submitting. Revoked results unmount; session or payload replacement resets the card. History and Managed previews remain read-only for SQL: Managed has no shared authorized result list or exact navigation contract.

## Acceptance

Test missing SQL, withdrawal, session changes, literal copy, wrapping and opt-in drafts excluding row data. Check keyboard and touch with isolated Chromium and mock replay; no live server verification.
