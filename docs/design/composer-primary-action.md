# Web Shell composer primary action

[English](composer-primary-action.md) | [简体中文](composer-primary-action.zh-CN.md)

## Problem and scope

A disabled Send competes with Live and takes scarce toolbar space. Recoverable daemon sessions offer Continue only in a banner. Change desktop and touch composers without changing protocols, shortcuts or settings.

## Design

`ChatEditor` uses `core.hasContent` (trimmed text or attachments). Show Send for drafts, Stop during an empty running turn, Play for an empty recoverable turn, otherwise the available inline Live trigger. Keep loading, dictation, active calls, compact layouts and mid-turn stop controls functional. Size the inactive Live trigger like Send and respect reduced motion.

`App` and `ChatPane` share the banner's recovery action with their own editor. Keep confirmation, ownership checks, the pending lock, error feedback and model switching together. Do not infer recoverability from a stop or submit synthetic text.

## Acceptance

On desktop and touch, typing and clearing restore the correct action without shifting adjacent buttons. Verify attachments, no Live support, blocked recovery, confirmation, duplicate clicks and narrow layouts. No open questions.
