# Web Shell: pasting tables and choosing a file destination

[English](web-shell-analysis-paste.md) | [简体中文](web-shell-analysis-paste.zh-CN.md)

## Problem and scope

The composer inserts clipboard `text/plain` or, from 200 lines or 8,000 characters, folds eligible text into a `.txt` attachment. Spreadsheet ranges lose their visible structure. Attaching an Excel workbook is not equivalent to providing its cells, especially for Managed messages, which only support nonempty UTF-8 text files. S3 changes the Web Shell composer only: no workbook reader, file preview changes, new settings, protocol or import page.

## Design

- In `useComposerCore.ts`, share the existing editor, command, shell, selection and attachment gates. Only offer the choice to `ChatEditor.tsx` for a single caret and text without a file payload. A mixed or image clipboard keeps its old handling. Do not read clipboard HTML.
- Require a rectangular TSV range with at least two populated rows and columns. Reject malformed quoting, NULs, likely code and ambiguous or excessive input. Use the existing delimited preview parser read-only, with its row, column and cell ceilings and a 1 MiB input budget for synchronous detection. Fall back to ordinary paste (including `.txt` folding and the 8 MiB attachment ceiling) rather than claim truncated dimensions. This deliberately prefers missing a table over interrupting an edit.
- A scoped composer dialog shows logical dimensions and a bounded sample (at most 4 × 4 cells, clipped text). Render strings only. Explicitly choose TSV, ordinary paste or cancel; Escape dismisses. The pending decision is local, not a saved draft. Block composer submission during the decision; discard it on scope/session, disabled state or shell mode changes. Never overwrite an intervening edit. Restore focus and the original insertion point, including in the expanded touch editor.
- TSV uses a normal deduplicated `PromptFile` with a `.tsv` name, `text/tab-separated-values`, UTF-8 byte size and the exact clipboard string, not reserialized cells. The daemon re-derives MIME from the stored name. Ordinary paste uses editor newline conventions or the original folded text in `largePaste.ts`. Neither choice submits, executes a cell or writes to the workspace. Accepted attachments use existing draft storage and submission.
- Use local six-language messages in the existing add menu and file flow. Explain that an attachment goes with the message; a workspace upload writes the original file and inserts a reference. Show upload guidance only for an available target, using its actual limit. Recommend copying cells or exporting UTF-8 CSV/TSV for Excel. Managed's 8 MiB limit covers the encoded input together, not each file. The editor has no universal backend discriminator; state this condition explicitly rather than infer it from workspace availability. Preserve host drop defaults and existing validation.

## Acceptance and validation

Exercise desktop and touch paste, plain and folded fallback, cancellation, duplicates, scope switches, selection, images, commands, code, malformed and oversized input. Verify spaces, empty cells, leading zeros, CRLF, escaped quotes, embedded line breaks and formula-like strings against the actual attachment body and Managed encoder. Check upload permissions and limits, light/dark and narrow layouts, focus and keyboard use. Compare the installed CLI to an isolated local bundle in Chromium using synthetic data and a loopback provider; no external model or evidence upload.

## Host boundaries

External ACP hosts pass embedded text support separately. Image-only hosts keep the photo picker without offering a table attachment or folding large text into a file. If a drop or file paste includes unsupported files, warn and skip those files while retaining any supported images. App-level Ctrl+Y cannot retry a previous failure while the paste dialog is open; closing it restores normal retry behavior. A staged table disables direct send from history: recall the text to review the combination before sending. Attaching a table to recalled text makes that text the current draft.
