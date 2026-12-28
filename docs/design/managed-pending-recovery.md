# Managed pending prompt recovery

[English](managed-pending-recovery.md) | [简体中文](managed-pending-recovery.zh-CN.md)

## Problem and decision

The editor body omits top tags. An asset makes restoring the entire prompt unsafe, while treating its prefix as provenance blocks retry of ordinary text. Record the composer’s asset flag, including false. Use the conservative prefix check only when provenance is unavailable (old pending records and transcript errors). Retry reuses the unchanged request and key.

## Pending boundary

Keep the current client and session scope, sessionStorage and IndexedDB fallback. For `table-selection` store only chip identity and positions in the already submitted text. Reuse the escaped, bounded [selection](web-shell-analysis-result-reference.md) without querying the source or persisting another copy, raw rows, SQL, arbitrary tag metadata or assets in draft storage. Keep the body separate. After explicit discard succeeds, restore removable top tags by ID in the writable owner only; a live chip is replaced, not appended. Do not infer tags from old text, reconstruct assets or send automatically. No protocol or shared composer changes.

## Acceptance

Fail admission and discard with and without remount. Verify a manual send contains each same-name revision and the body once, including the snapshot-only case with no body. Check navigation, lost access, actual assets, literal prefix text and legacy retry behavior.
