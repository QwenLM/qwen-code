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
- Display the automatic recap as a two-line expandable card above the
  composer (see [web-shell-recap-s1.md](web-shell-recap-s1.md)) with
  keyboard-accessible expand, copy, regenerate and close controls. Close it
  when the user sends or queues a message, turns off automatic recap, switches
  conversations, or clears the screen. Ignore an in-flight result if its
  request or session is no longer current.
  The hint remains visible when the mobile composer is collapsed.
- Keep the manual `/recap` command available regardless of the setting. It
  closes the automatic hint and shows the result in the transcript. A later
  automatic recap leaves the manual result in place.
- Show the manual result in a rounded card with a history icon and a localized
  heading. Break the plain text into bullets at sentence boundaries, line
  breaks and Chinese semicolons. Emphasize a leading “Next:” or “下一步：”
  and let long lines wrap.

The change is scoped to the daemon Web Shell app. It reuses the existing
settings and recap endpoints and keeps the three-minute browser absence
threshold.

## Validation

Verify in the browser that the off setting prevents a recap request, enabling
it opens a dismissible hint after a qualifying return, and sending a message
closes the hint without adding a transcript card. Verify that manual `/recap`
still produces an inline result when the setting is off. Cover late results
after switching sessions, sending, and turning off the setting in focused
tests. Verify the user preference fallback when qualified settings are
unavailable and dismissal after an accepted mid-message agent mention. Check
the list layout in light and dark themes and on narrow screens. Also verify
expand/collapse with Enter, Space and touch, copying, the optional regenerate
action, and the two-line minimum floor under a shrunken visual viewport (see
[web-shell-recap-s1.md](web-shell-recap-s1.md)).
