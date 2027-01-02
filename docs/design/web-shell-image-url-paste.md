# Web Shell image URL paste

[English](web-shell-image-url-paste.md) | [简体中文](web-shell-image-url-paste.zh-CN.md)

## Problem

Issue [#16088](https://github.com/QwenLM/qwen-code/issues/16088) describes two
silent image-paste paths: nonempty plain text bypasses image ingestion, and a
clipboard advertising `Files` without exposing file objects is not claimed.
Text priority was introduced for editable PowerPoint content in
[#11334](https://github.com/QwenLM/qwen-code/pull/11334), so reversing priority
for every mixed clipboard would regress that behavior.

## Decision

Apply these rules to desktop, collapsed touch and expanded touch editors when
the composer and attachments are enabled, shell mode is off, and the trimmed
draft does not start with `/` or `!`. Other text controls keep their paste behavior.

- If the entire trimmed text is an HTTP(S) URL or a Base64 image data URL
  and the clipboard contains exactly one image file with no other files or
  rejected items, use that file once.
- With no file, a standalone `data:image/...;base64,...` paste enters the
  existing image queue before the large-text check. This keeps Base64 out of
  both the draft and text attachments. A replacement selection still accepts
  the data URL as text.
- Keep text priority for mixed prose and images, including multiline PPT text.

Use the existing file-payload predicate for both paste and drop ownership. When
a paste without plain text advertises files but exposes no candidates or rejected
items, record one unavailable item so the existing ingestion notice explains the
skipped payload.
Ordinary text and HTML-only pastes do not gain a warning. Drop notices are
unchanged.

## Constraints and risks

The clipboard cannot distinguish a literal image URL copied from a document
from an image intended as an attachment. Keep multiple files and captions on
the existing text path. For a standalone data URL, limit the decoded size to
8 MiB before decoding. Require a supported raster type (PNG, JPEG, GIF, BMP
or WebP), a matching file signature and successful browser decoding. Show the
existing size or read error on failure. No new clipboard permission, daemon
change or dependency is needed.

## Validation and acceptance

- URL plus one image attaches the image without inserting its URL.
- A short or long standalone image data URL sends the original bytes as one
  image. Invalid and oversized images produce a notice and leave the draft intact.
- PPT text plus a bitmap remains editable text without an image attachment.
- Image-only paste works; a plain URL without an image remains text.
- Disabled attachments, shell mode, command drafts, and other text controls retain
  text behavior, including URL arguments accompanied by a bitmap.
- Advertised but unavailable file paste emits the existing warning once.
- Utility and desktop/touch DOM regressions cover the decisions above. Browser
  E2E uses synthetic clipboard events and a mock daemon; it does not establish
  actual Linux, browser, or office-system clipboard formats.
- Run the full build, bundle, repository typecheck, and focused tests.
