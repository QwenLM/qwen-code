# Generated UI setting in running sessions

[English](generated-ui-setting-live.md) | [简体中文](generated-ui-setting-live.zh-CN.md)

Status: implemented by the PR that adds this document.

## Problem

#14019 requires that disabling the feature "stop generated UI execution and
future UI capability injection, not merely hide a visual element".
`experimental.generatedUi` is `requiresRestart: true`: a session reads it once
when its config is built, and the user must recreate the owning CLI or daemon
session. Until then, a card on screen keeps running, and the model keeps
receiving `generated_ui_show` and the `generated-ui` skill.

## Decisions

- The name stays `experimental.generatedUi`. The issue's
  `experimental.intelligentUi` would add a settings migration for no change in
  behavior, and every user-facing surface already says Generated UI.
- Turning the setting off applies to running sessions at once.
- Turning it back on applies at once to sessions that started with the feature
  on. A session that started with it off has no prepared server or skill, so
  it picks the feature up only when recreated, and Web Shell says so.

## What already follows the live status

For a session that started with the feature active, core recomputes the status
on every read, and three consumers ask that status rather than the startup
value:

- the MCP server list omits the bundled server while the status is disabled;
- the bundled tool refuses to execute while the status is disabled;
- the bundled skill is not enabled while the status is disabled.

Web Shell already tears cards down when a session's status turns disabled: on
a policy-related `settings_changed` it reads the session context, which asks
the agent for its current status, and releases live and parked activations.
What is missing is the setting itself, frozen into the config at startup, and
the push that reaches running sessions.

## Design

### Core

The bundled Generated UI config keeps its prepared server and skills
directory; the setting becomes a live flag. Applying a new value:

- changes nothing when the effective status does not change;
- in a session that started with the feature active, makes the status
  `setting-disabled` (off) or `enabled` (on), then reconciles MCP servers so
  the bundled server disconnects or reconnects;
- in a compatible session that started with the setting disabled, keeps the
  feature off and reports that turning it on needs a new session.

### ACP agent

The workspace settings reload applies the setting to every live session, the
way it already applies `tools.workflowsEnabled`, using the settings of each
session's own workspace. Busy sessions are included: a running turn keeps its
tool declarations, but a `generated_ui_show` call it makes afterwards fails as
a tool error through the existing execution check. When a session's status
changes, the agent refreshes the model's tool declarations, sends the updated
skills and commands, and notifies `mcp-changed`, as the MCP reload does.

A reload flag, `generatedUiOnly`, limits the reload to this setting, following
the `modelPreferencesOnly` precedent. A full reload also applies it and
reports when any compatible session needs to be recreated. The live reader
uses a read-only settings snapshot. If parsing fails, the session keeps its
last applied value and the settings file stays intact. A full reload lists
that session as skipped and reports the partial failure. Disabling updates
the live policy and signals the owning client to re-read it before waiting for
MCP reconciliation or tool and skill refreshes. A full reload disables the
feature while other settings are still refreshing. Enabling waits for the
reloaded tool policy and re-reads the workspace setting before connecting.
Failed refreshes are retried on the next reload.

While the setting is off, a session can configure a manual MCP server named
`generated-ui`. The manual server keeps the name if the setting is turned
back on. Removing it lets an already prepared bundled server resume.

### Daemon

Writing `experimental.generatedUi` through the workspace settings route
persists it, then sends the `generatedUiOnly` reload to the workspace runtime,
and for a user-scope write to each sibling workspace runtime as well, then
broadcasts `settings_changed`. A failed push to a sibling is logged and does
not fail the write. A failed push to the targeted runtime reports that the
setting was saved but failed to apply to running sessions. The route answers
`requiresRestart: true` only when a live session reports that it needs to be
recreated to turn the feature on.

### Web Shell

`experimental.generatedUi` joins the keys whose `settings_changed` makes Web
Shell read the session context again. While a detached workspace has parked
cards, Web Shell checks its effective setting through a read-only endpoint
without holding a session open. The endpoint resolves relative settings paths
from the selected runtime's startup directory. Each workspace changes its
revocation ID when its effective setting turns off. Parked cards compare their
original ID on each poll and on reattachment, so a disable followed by an
enable between polls still releases the old Worker. History keeps its summary
and saved state. The Settings panel and its model dialogs use the selected
workspace's settings and model catalog, including in a draft. Fast Model and
Vision Model changes reach live sessions and the workspace runtime used for
sessionless generation. Both the panel and the full
reload action show a notice when a session needs to be recreated.

## Non-goals

- Renaming the setting.
- Preparing the bundled server and skill inside a session that started with
  the feature off.
- Support for rendering cards in TUI and headless clients. These clients can
  keep running when the setting is turned on.

## Risks

- A busy session keeps the tool declarations of its current turn until the
  turn ends. Its calls are refused, so no card appears, but the model may try
  once.
- Reconnecting the bundled server when turning the feature back on can fail,
  for example when the connection pool is full. The reload reports the
  feature as unavailable and tries the connection again on the next reload.

## Acceptance criteria

- With a live card and a parked card in a running Web Shell session, turning
  the setting off releases both (no Worker left), history shows the summary,
  the next turn offers neither the tool nor the skill, and no restart notice
  is shown.
- A `generated_ui_show` call after the switch fails as a tool error.
- Turning it back on in the same session: the next card renders and runs.
- A session started with it off stays without the feature after turning it
  on, and the settings page says that the session must be recreated.
- Saved view state survives turning the feature off and on.
- A user-scope write reaches sibling workspace runtimes; a failed push to one
  does not fail the write.
- A workspace-scope toggle from a secondary workspace draft leaves the primary
  workspace setting untouched. A disable from another client releases a parked
  card in the draft.
