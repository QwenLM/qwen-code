# Web Shell: why a live shell command is waiting

[English](web-shell-live-wait-reason.md) | [简体中文](web-shell-live-wait-reason.zh-CN.md)

## Problem

A countdown tells users how long a `sleep` lasts, not why it was requested. `getShellToolSemanticDescription` reads explicit prose but also accepts a copy of the command, potentially repeating a private comment in the label.

## Decision and limits

After identifying a wait, the caller can use `getWaitReason(tool)` from `toolFormatting.ts` instead of the generic waiting label, with no second description or new data field. Keep the status available to screen readers and show it visually when the reason is `undefined`. For these fixed-duration waits only, use `定时等待` (zh-CN) and `定時等待` (zh-TW) instead of `等待中` to distinguish a timer from an indefinite wait. Other locales keep their existing labels.

Read only the same shell call's `args.description`. Normalize whitespace and compare against the command without its comment before truncation. Reject a full command echo even with a tool prefix, inline backticks, shell directory, background or timeout markers, or a trailing comment. Match the supplied directory literally, or recognize a path-like directory marker. Keep bracketed prose such as `sleep 30 [let CI finish]`. A reason consisting only of whitespace or default-ignorable Unicode characters uses the fallback. Keep prose that mentions the command, such as “Briefly sleep 30s for DNS propagation” for `sleep 30`. Apply the live label's 120-character truncation and control-character escaping. This check only handles duplicate commands.

The description expresses intent, not verified progress. Never infer it from a command comment, title, output or nearby activity. Neither the call ID nor its parent identifies a wait target. Without an explicit target ID, do not attach background task, subagent or CI status. No new protocol, polling or wait recognition rules.

## Acceptance

`toolFormatting.test.ts` checks formatted prose, shell aliases, command echoes, absent or invalid descriptions and non-shell calls. Rendering and browser verification belong to the integration step.
