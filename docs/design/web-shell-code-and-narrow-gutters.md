# Web Shell conversation code and narrow gutters

[English](web-shell-code-and-narrow-gutters.md) | [简体中文](web-shell-code-and-narrow-gutters.zh-CN.md)

## Problem and scope

In light mode, a full border and a 32px header give ordinary assistant code extra visual weight. On phones, two 20px gutters cost a further 16px compared with 12px gutters. Keep reply actions, statistics, selection, code typography and copy controls unchanged.

## Design

- Limit the lighter border and reduced vertical header padding to ordinary assistant code in light chat. Keep a real border so the content does not shift. Exclude diagrams, documents, Care Mode and dark styling. Do not change the shared Markdown defaults.
- In `App.module.css` and `MessageList.module.css`, share the chat gutter between the list and footer. At viewport widths up to 600px use 12px in both themes, otherwise 20px. Override the `App.tsx` width cap locally in the narrow chat wrapper to include both gutters; otherwise the composer can exceed the capped text width. Keep outer safe-area and bottom insets independent.

## Verification

Compare production Chromium renders at 320, 375, 390, 430, 600, 601 and 1360px in both themes. Check aligned edges, no horizontal overflow, unchanged copy dimensions and font sizes, a shorter light header and unchanged dark styling. At 390px expect 366px instead of 350px for both columns. No open questions.
