# Web Shell manual recap

[English](web-shell-manual-recap.md) | [简体中文](web-shell-manual-recap.zh-CN.md)

## Problem and scope

`/recap` shows a short summary with no way to check the source or prepare the next step. A legacy null does not prove insufficient context. Manual and automatic requests share the same generator. Keep the prompt, `<recap>` tags, string response, cache, TUI, Managed and automatic behavior unchanged. No additional requests or history writes.

## Design

`App.tsx` snapshots evidence at submission. A Web Shell helper reads the latest user request and the latest finished main answer in that turn. Show the request as the goal excerpt and extract explicit labeled lines for completion, blockers and next step. Treat them as quotations, not verified task state. Avoid guessing from prose, tools, code examples or older turns. Missing fields are unknown. Keep the recap as a single `RecapCard` with split items and highlighted next steps; pass local details as optional `data` and omit them in transcript or HTML export modes.

`SystemMessage` renders local details inside the existing card with localized labels and source navigation. Only local `ManualRecap` objects carry actions. Recheck scope and source before acting. Insert an explicit next step only into an empty normal editor; never submit, execute or replace a draft. A changed source or occupied editor can prevent the action. Use optional `outcome` for classified failures; otherwise show a neutral unavailable message compatible with older daemons.

## Acceptance and open questions

Test all five catalogs, missing or stale evidence, legacy and classified results, merged card items and highlighting, transcript omission, and existing automatic recap behavior. Exercise desktop and phone in Chromium with a mock daemon: one recap, no prompt, source navigation and safe draft handling. Free prose may yield few details. Richer model output would require separate manual mode and cache isolation; that is outside this change.
