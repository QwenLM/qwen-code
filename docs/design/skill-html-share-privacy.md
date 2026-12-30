# S13: Skill privacy in shared HTML

[English](skill-html-share-privacy.md) | [简体中文](skill-html-share-privacy.zh-CN.md)

## Problem and boundary

The read-only daemon HTML download embeds a transcript document. A collapsed or filtered Skill card does not remove arguments, paths or instruction text from that document. It is not the directory consumed by `qwen backup restore`. Keep recordings, backups, non-HTML exports and interactive replay unchanged. This does not redact arbitrary conversation text or unrelated tools.

## Decision

In `packages/serve/src/support/ui/utils/export/`, minimize Skill blocks in `export-transcript-document.ts` before measuring and escaping the envelope. Keep structural links, status and a fixed Skill label instead of trusting titles, previews, results or permission copy. Apply the same policy to already constructed documents in `formatters/html.ts`. This intentionally loses detail, avoids a second raw copy and needs no schema, component or renderer budget change.

`skill-share.ts` matches the exact case-insensitive `skill` tool name after trimming and links tool and permission blocks by call ID, regardless of order. A block without either signal is not identified by guessing from text. The document reports `Partial export` because the details are deliberately omitted.

## Acceptance

Supply matching JS and CSS locally in offline Chromium without changing the HTML or integrity checks. Compare the recording with the result of local `backup create --include-sessions` and `backup restore`.

Exercise sync, async and streamed exports and direct rendering with synthetic repeated markers. Inspect the entire file, decoded document, offline Chromium text and attributes. Verify ordinary messages and status survive and the original JSONL remains byte-identical. Revisit the default before applying this policy to any restorable format; none is proposed here.
