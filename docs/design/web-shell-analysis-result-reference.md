# Web Shell analysis result references

[English](web-shell-analysis-result-reference.md) | [简体中文](web-shell-analysis-result-reference.zh-CN.md)

## Problem and scope

S9 charts a validated `data-result/v1` preview but a point loses its result context. Allow an explicit reference from the nonempty rows view to a writable chat draft. Do not change providers, protocols, storage, network, export, copy or other table formats.

## Decisions

- `DataResultCard` keeps raw input local for chart invalidation. Equal replay preserves the chart; same-size replacements retire it. Neither input nor SQL is draft metadata.
- `table-selection` uses removable table tags. Distinguish simultaneous snapshots with a short local label shared by chip and text. Optional `resultId`, `source` and `revision` are bounded display labels only, never permission, lookup keys or a promise of rereading. Preserve the full validated revision even when the chip abbreviates it.
- Treat every reference as a limited, untrusted snapshot, including anonymous results. Use escaped JSON with preview-relative 1-based rows, returned count, truncation and total or unknown. Sample at most 5 columns and 5 rows, always withholding at least one row for a card reference (schema only for one row). Limit sampled strings to 80 code units and report omissions. A `table-analysis` point instead carries only the two chosen typed cells and coordinates.
- Reuse interactive destination, ownership and command checks. No automatic send, new read or query. Removing access retires the entry, not text already copied by the user.

## Acceptance and risks

Check replacements, distinct revisions, anonymous snapshots, removal, retry, session/workspace switches, shell and command drafts, read-only and revoked Managed access. Verify real CLI/MCP sends on desktop and touch in both themes; distinguish earlier tool history from newly submitted text. A sample can omit relevant data; expose limits rather than inferring completeness.

## Open questions

None. Durable result retrieval is out of scope.
