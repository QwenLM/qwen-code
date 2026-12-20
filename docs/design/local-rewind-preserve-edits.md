# Preserving later edits during local file rewind

[English](local-rewind-preserve-edits.md) | [简体中文](local-rewind-preserve-edits.zh-CN.md)

## Problem and scope

When A changes the theme and B later changes the title in the same file, restoring A's whole checkpoint also undoes B's title. Deleting a file created by A can discard B's additions. This change covers the classic interactive CLI. ACP, SDK, managed hosts and the new Harness retain their existing restoration paths.

## Recording a write

In local mode, `FileHistoryService.trackEdit` returns a completion callback bound to the turn. Edit, WriteFile, NotebookEdit and the supported sed edit call it after a successful write with the input, output and encoding metadata. The original backup supplies the exact input bytes. `diffAfterBackups` stores references only for successful writes in this turn. Using the tool’s encoded output keeps a concurrent external save out of the edit. The next checkpoint reuses that backup if unchanged. The transcript stores backup references and SHA-256 digests in place of file text or patch ranges. Successive writes in one turn can share a backup only if the digests form a continuous chain.

## Preview and restore

Preview and execution each preflight the selected turns in reverse order. Only recorded writes count. An exact output match allows restoration from a verified backup or deletion of an unchanged creation. Combine continuous writes by comparing their input and output digests. A sequence that cancels out leaves the file alone, even if the current file matches an intermediate version. An external save breaks the chain. Only a mismatch requires computing a reverse patch. Each changed block and its three lines of surrounding context on either side, where available, must match uniquely at the recorded position. Partial restore supports UTF-8 text up to 1,000,000 bytes, with a limit of 64 hunks and a 100 ms diff budget. Other files require an exact match.

A conflict or missing write evidence in a legacy checkpoint blocks file restoration for the selection. Cancel is the default and conversation-only rewind remains available. Each file is checked again before replacement or deletion. Multiple files do not form an atomic transaction. A failure stops further writes and prevents conversation truncation. Files already at the selected state are skipped. For mixed line endings, the original backup supplies the exact bytes.

Before a turn’s first write, refresh a stale backup. Local `/diff` only shows tool edits. Code-only rewind keeps those entries intact and records each file’s target turn and actual result digest in `rewinds`. A session fork remaps these targets along with the snapshot IDs. To switch turns, follow the current and requested positions back to their common checkpoint. Undo writes on one side and replay the other side using the same backup pairs in reverse. A conversation cut carries forward only the active restores that cross the cut. If a required target has expired, block that file restore. A restore that truncates history clears the target’s records for tool replay.

## Verification

Rewind A with separate edits 12 lines apart. Expect only A's line in the preview and B's title on disk, including after resuming A. Repeat with an external save and with A writing again after B. A same-line edit or an addition to a new file must leave both the file and conversation intact on default confirmation. Also check unchanged creations, ordinary restore and conversation-only rewind.
