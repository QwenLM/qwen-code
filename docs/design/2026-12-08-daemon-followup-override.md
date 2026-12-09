# Per-prompt follow-up suggestions in the daemon

[English](2026-12-08-daemon-followup-override.md) | [简体中文](2026-12-08-daemon-followup-override.zh-CN.md)

## Problem

Hosted clients may choose different follow-up preferences for sessions that share
a workspace. The daemon reads workspace UI settings, so changing those settings
affects the other sessions.

## Design

`POST /session/:id/prompt` accepts the optional
`_meta["qwen.daemon.followupSuggestionCount"]` override. The live-session
HTTP route and ACP bridge already forward this metadata. The ACP session only
uses the override when the bridge supplied a trusted invocation context.

The value `0` skips follow-up generation. The value `1` requests a single
hint in `suggestion`. The values `2` and `3` request up to that many entries in
`suggestions`. Omitted and unrecognized values keep the workspace behavior.
The override applies only to the admitted prompt, including when an idempotent
retry reuses its admission. It never writes workspace settings.

The existing asynchronous SSE event retains the same payload, correlation,
and suppression rules. PLAN, cancelled, failed, and channel turns remain
ineligible. An eligible turn may still produce no suggestions after filtering.

## Verification

Check that HTTP preserves the override and that idempotent retries reuse the
first prompt. At the ACP session boundary, verify that `1` produces a single
hint, `2` and `3` produce lists with the requested limits, and `0` completes
with no generation. Verify that the next prompt without an override uses the
workspace preference. A live-model check also verifies SSE correlation
with the admitted prompt ID.
