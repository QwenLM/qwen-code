# Web Shell automatic recap

[English](web-shell-auto-recap.md) | [简体中文](web-shell-auto-recap.zh-CN.md)

## Current behavior

The daemon Web Shell exposes `general.showSessionRecap` in Settings. The
automatic trigger currently ignores it. It inserts a recap card in the
conversation, where it stays after the user sends a new message.

## Design

- Use the effective `general.showSessionRecap` value for the active workspace
  from the existing settings resources. Read and save the displayed workspace
  setting in the same workspace. Standalone sessions and sessions whose
  qualified settings are unavailable use the user setting or the schema default.
  In these cases, the workspace switch is disabled and the user switch remains
  editable.
  Only an explicit `true` enables the automatic request. Keep the existing
  daemon capability, idle, absence, and transcript-activity checks.
- Display the automatic recap as a single, truncated status line above the
  composer. Give it a keyboard-accessible close button. Close it when the user
  sends or queues a message, turns off automatic recap, switches conversations,
  or clears the screen. Ignore an in-flight result if its request or session is
  no longer current.
  The hint remains visible when the mobile composer is collapsed.
- Keep the manual `/recap` command available regardless of the setting. It
  closes the automatic hint and uses the existing inline transcript
  presentation. A later automatic recap leaves the manual result in place.

The change is scoped to the daemon Web Shell app. It reuses the existing
settings and recap endpoints. The browser absence threshold is
`general.sessionRecapAwayThresholdMinutes` (default 5 minutes); non-positive or
non-numeric values fall back to 5 minutes.

## Validation

Verify in the browser that the off setting prevents a recap request, enabling
it opens a dismissible hint after a qualifying return, and sending a message
closes the hint without adding a transcript card. Verify that manual `/recap`
still produces an inline result when the setting is off. Cover late results
after switching sessions, sending, and turning off the setting in focused
tests. Verify the user preference fallback when qualified settings are
unavailable and dismissal after an accepted mid-message agent mention.
