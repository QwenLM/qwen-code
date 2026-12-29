# A5: session results and keyed comparison

[English](web-shell-a5-results.md) | [简体中文](web-shell-a5-results.zh-CN.md)

## Gap and scope

Individual cards display bounded `data-result/v1` tables but cannot compare two runs. Phase one adds isolated `ResultShelf`, `ResultComparison`, `result-comparison.ts`, local messages and tests under `packages/web-shell/client/components/messages/`. No production entry point, query, persistence, shared cache or Composer changes.

## Contract and decisions

The host supplies only currently authorized `DataResult` entries with session ID and unique, stable occurrence ID (not optional provider `resultId`; change identity on replacement). Filter to the active session, reset on session switch and derive rows from live props. Pinning changes order only; renaming changes a local label. Jump emits the occurrence ID. Removal must hide data immediately.

Select two different entries, one key column per side and explicit one-to-one value mappings by column index, with names and types visible. Unmapped fields are ignored. Never infer from row order or names. Compare typed scalar values exactly. Skip null and whitespace-only keys, preserve zero and false. Exclude every occurrence on both sides of any repeated key, reporting excluded rows per side separately from empty keys. Index displayed rows only; show equal/changed counts, changed fields with both values and keys seen only on either side. Show displayed counts, truncation and missing totals independently: absence is not proof of deletion or insertion.

## Integration and acceptance

[Analysis history](web-shell-a10-trail.md) mounts the shelf for live, loaded ACP results only. Reset on workspace or session changes. Managed has no shared list or exact jump contract. Parser-backed tests cover reordered rows, duplicate names, ambiguous keys, typed differences, session changes and withdrawal. Verify explicit field mapping and jumps with desktop and touch replay fixtures. No live server validation.
