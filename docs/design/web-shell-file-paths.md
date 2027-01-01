# Web Shell file paths

[English](web-shell-file-paths.md) | [简体中文](web-shell-file-paths.zh-CN.md)

## Problem and scope

The daemon composer asks users to choose between attaching, uploading and
referencing. Stored resources can inject entire files into a prompt. During a
turn even a workspace mention can be copied into a new attachment. The change
covers desktop and mobile Web Shell. Managed keeps its separate file policies.

## Design

- In Web Shell, AddMenu opens the picker directly. ChatEditor defaults drops to
  session attachments and honors explicit host preferences. Keep workspace
  search and explicit directory uploads under `@`.
- Allow ordinary files up to 50 MiB in session storage. Above 8 MiB, require
  chunked upload and resolve by path even when replayed without the flag.
  Images, folded pastes and single-request uploads keep their 8 MiB limits.
  Both prompt and mid-turn submissions mark ordinary stored resources
  with `pathOnly: true`. The serve parser forwards only that opt-in. The ACP
  bridge validates the session reference, supplies its own absolute path in
  attachment context and leaves the resource body empty. This keeps transcript
  identity, download and cleanup without creating project files.
- Keep ordinary workspace mentions in the prompt, including mid-turn. Retain
  the existing image handling and the context budget policy for folded pastes.
  Unmarked SDK requests up to 8 MiB keep their original semantics.

## Constraints and acceptance

The daemon and tools need access to the same storage. A path grants no extra
permission. Older daemons can ignore the flag, so deploy the matching daemon.
Check that a picker opens in one action, default drops skip the choice, and
`@` still works. Verify text and binary sentinels stay out of model input, that
tools can read the stored bytes, and that an unavailable file cannot resolve
to another session. Check 50 MiB acceptance and rejection one byte above it,
history downloads, images, pastes and Managed.
