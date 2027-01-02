# Stable request prefixes during runtime changes

[English](runtime-prefix-stability.md) | [简体中文](runtime-prefix-stability.zh-CN.md)

## Problem and scope

Changing native declarations or system instructions before an existing conversation can shorten the reusable prefix. Compare dispatched requests, not setter calls. This proposal excludes memory, workspace policy, provider changes and persistence formats.

## Decisions

- ACP: separate host-supported question and goal declarations from per-turn execution rights. A session reference must still authorize only explicitly referenced IDs for its own prompt. Prefer the existing deferred bridge where reachable.
- Agent and image tools: keep changing rosters out of native declarations, announce availability through reminders, and retain live validation. Preserve direct access where no bridge exists.
- Live: keep trusted voice tools stable after initial registration. Convey start and end transitions at the next safe message boundary instead of rewriting system instructions. Never treat a reminder as authority to speak.

## Verification

Compare serialized declarations and system text across transitions. Exercise missing capabilities, revoked references, retry, compression and inactive speech. A stable prefix does not prove a provider cache hit.
