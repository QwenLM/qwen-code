# Web Shell manual recap

[English](web-shell-manual-recap.md) | [简体中文](web-shell-manual-recap.zh-CN.md)

## Problem and scope

`/recap` shows a short summary with no way to check the source or prepare the next step. A legacy null does not prove insufficient context. Manual and automatic requests share the same generator. Keep the prompt, `<recap>` tags, string response, cache, TUI, Managed and automatic behavior unchanged. No additional requests or history writes.

## Design

`App.tsx` snapshots evidence at submission. A Web Shell helper reads the latest user request and the latest finished main answer in that turn. Show the request as the goal excerpt and extract explicit labeled lines for completion, blockers and next step. Treat them as quotations, not verified task state. Avoid guessing from prose, tools, code examples or older turns. Start each live manual card collapsed. Keep a one-line summary, an explicit blocker and the next step visible, with inline drafting. Expand for full summary bullets, known fields and source links. Omit missing or placeholder values. Dismiss removes only the local card, not history or drafts. At default scale the short fixture should fit 88 px on desktop or 112 px on phones with 44 px touch targets. Truncate long lines only in the preview. Keep the recap as a single `RecapCard` with split items and highlighted next steps; pass local details as optional `data` and omit them in transcript or HTML export modes.

`SystemMessage` renders local details inside the existing card with localized labels and source navigation. Only local `ManualRecap` objects carry actions. Recheck scope and source before acting. Insert an explicit next step only into an empty normal editor; never submit, execute or replace a draft. A changed source or occupied editor can prevent the action. The daemon supplies no failure classification, so show a neutral message for an empty result. Scan the whole loaded turn, skipping command echoes and non-main replies. Only read explicit labels outside code fences in answers up to 32,000 characters. Compare the full source text before acting, including the undisplayed request suffix.

## Acceptance and open questions

Test all five catalogs, missing or stale evidence, empty results, merged card items and highlighting, transcript omission, and existing automatic recap behavior. Exercise desktop and phone in Chromium with a mock daemon: one recap, no prompt, source navigation and safe draft handling. Free prose may yield few details. Richer model output would require separate manual mode and cache isolation; that is outside this change.
