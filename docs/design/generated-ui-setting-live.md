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
- Turning the setting off in Web Shell applies to running sessions at once.
- Turning it back on applies at once to sessions that started with the feature
  on. A session that started with it off has no prepared server or skill, so
  it picks the feature up only when recreated, and Web Shell says so.
- Only the daemon's settings routes push the value to running sessions. The
  schema keeps `requiresRestart: true`, so the terminal settings dialog, the
  editor schema and the settings reference still tell users who change it
  another way that a restart applies it.

## What already follows the live status

For a session that started with the feature active, core recomputes the status
on every read, and three consumers ask that status rather than the startup
value:

- the MCP server list omits the bundled server while the status is disabled;
- the bundled tool refuses to execute while the status is disabled;
- the bundled skill is not enabled while the status is disabled.

Web Shell already tears cards down when a session's status turns disabled: on
a policy-related `settings_changed` it reads the session context, which asks
the agent for its current status, and releases the live and parked activations
of that workspace in the page. What is missing is the setting itself, frozen
into the config at startup, and the push that reaches running sessions.

## Design

### Core

The bundled Generated UI config keeps its prepared server and skills
directory; the setting becomes a live flag. Applying a new value:

- leaves an already-applied setting alone;
- in a session that started with the feature active, removes or restores the
  bundled server in the session's MCP configuration. Disabling refuses calls
  immediately. Re-enabling reports success once the server is connected and
  its tool is registered.
  Reconciliation waits for any startup discovery to finish before applying the
  current server list. The prepared skill stays in the discovery cache and
  the session status controls whether the skill is visible.
- in a session that started with the status `setting-disabled`, changes
  nothing. It reports that turning the feature on needs a new session only
  when a new session would have it: the session renders cards and runs where
  the bundled server can. An IM channel or headless session never asks for a
  restart.

### ACP agent

The workspace settings reload applies the setting to every live session, the
way it already applies `tools.workflowsEnabled`. Each session reads the
setting from its own workspace right before applying it, so the value a
session ends with is the one the last reload read. Busy sessions are included:
a running turn keeps its tool declarations, but a `generated_ui_show` call it
makes afterwards fails as a tool error. When a session's status changes, the
agent refreshes the model's tool declarations, sends the updated skills and
commands. Concurrent writes of the same value share this work and its result.
A successful transition notifies `mcp-changed`. A failed enable is reported
through the setting change so other sessions keep their cards.

If a reload overlaps session creation or restore, the agent checks the
session's setting again before publishing it. If the new value requires
assets that were never prepared, opening the session returns a retry message.

A reload flag, `generatedUiOnly`, limits the reload to this setting, following
the `modelPreferencesOnly` precedent, and answers whether a session must be
recreated. A full reload also applies the setting, so an edited settings file
reaches running sessions through `/reload`; it does not report the restart
answer, which only the settings route shows.

### Daemon

Writing `experimental.generatedUi` through a workspace settings route persists
it, then sends the `generatedUiOnly` reload before broadcasting
`settings_changed`. The bound route sends it to its workspace runtime, and for
a user-scope write to each sibling workspace runtime as well. The
workspace-qualified route accepts workspace scope only, so it sends it to the
runtime it resolved. SSH workspaces never run Generated UI, so neither route
sends it there. With paired engines, only Legacy receives this reload.
Managed turns continue running.

Once pushed, the runtimes' answer replaces the schema's restart flag: the
route answers `requiresRestart: true` when a live session reported that it
needs to be recreated, or when a runtime or one of its sessions could not
apply the value. The daemon logs failed pushes. A runtime with no live
sessions has nothing to apply. If the originating workspace runtime is
replaced during the reload, the route returns HTTP 503 before broadcasting.

### Web Shell

Web Shell checks the card's owning session after a Generated UI setting
change. A workspace override can keep a card enabled after a user-level
opt-out. In that case its frame and unsaved input survive. When the owning
session reports a disable, Web Shell releases its cards, including cards
parked on New task. If an opt-out response is lost, checks of those parked
owners continue with backoff until the worker is released, the card is
reattached, or its parking period ends.
History shows the summary and saved view state is kept.
The settings page shows its restart notice when the route requests it.

## Non-goals

- Renaming the setting.
- Preparing the bundled server and skill inside a session that started with
  the feature off.
- Applying changes written outside the daemon's settings routes at once.
- TUI and headless clients: they do not render cards, so their status is
  `unsupported-client` either way.

## Risks

- A busy session keeps the tool declarations of its current turn until the
  turn ends. Its calls are refused, so no card appears, but the model may try
  once.
- If the bundled tool fails to register when re-enabled, the session reports
  `server-unavailable` and the write requests a restart. Writing the enabled
  value again retries discovery in the same session.
- A New task page learns about Web Shell writes in its own tab and through
  same-origin browser storage events for the same daemon. A parked card on a
  different device without an active session stream can run until its parking
  timeout. Parked cards have no authority to call tools or send messages.

## Acceptance criteria

- With a live card and a parked card in a running Web Shell session, turning
  the setting off releases both (no Worker left), history shows the summary,
  the next turn offers neither the tool nor the skill, and no restart notice
  is shown.
- A `generated_ui_show` call after the switch fails as a tool error.
- Turning it back on in the same session: the next card renders and runs.
- A session started with it off stays without the feature after turning it
  on, and the settings page says that the session must be recreated. A
  session that cannot render cards does not cause that notice.
- Saved view state survives turning the feature off and on.
- A user-scope write reaches sibling workspace runtimes; a failed push to one
  asks for a restart instead of failing the write.
- The terminal settings dialog still says the setting requires a restart.
