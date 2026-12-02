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

- changes nothing when the effective status does not change;
- in a session that started with the feature active, makes the status
  `setting-disabled` (off) or `enabled` (on), then reconciles MCP servers, so
  the bundled server leaves or rejoins the session's servers and its tool
  leaves or rejoins the tool registry. The server process can keep running;
  a late call fails because the tool is gone;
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
commands, and notifies `mcp-changed`, as the MCP reload does.

A reload flag, `generatedUiOnly`, limits the reload to this setting, following
the `modelPreferencesOnly` precedent, and answers whether a session must be
recreated. In a paired runtime it runs on the Legacy engine, which owns
Generated UI. A full reload also applies the setting, so an edited settings
file reaches running sessions through `/reload`; it does not report the
restart answer, which only the settings route shows.

### Daemon

Writing `experimental.generatedUi` through a workspace settings route persists
it, then sends the `generatedUiOnly` reload before broadcasting
`settings_changed`. The bound route sends it to its workspace runtime, and for
a user-scope write to each sibling workspace runtime as well. The
workspace-qualified route accepts workspace scope only, so it sends it to the
runtime it resolved. SSH workspaces never run Generated UI, so neither route
sends it there.

Once pushed, the runtimes' answer replaces the schema's restart flag: the
route answers `requiresRestart: true` when a live session reported that it
needs to be recreated, or when a runtime could not apply the value. A failed
push is logged and does not fail the write; a runtime with no live sessions has
nothing to apply.

### Web Shell

When Generated UI becomes enabled or disabled in a session, the agent's MCP
change notice makes Web Shell release live and parked cards and read the
session context again. When disabled, history shows the summary fallback, and
saved view state is kept. A user-scope write that the workspace overrides
leaves its cards running. The settings page shows its restart notice only
when the route asks for it.

## Non-goals

- Renaming the setting.
- Preparing the bundled server and skill inside a session that started with
  the feature off.
- Applying changes written outside the daemon's settings routes at once.
- TUI and headless clients: they do not render cards, so their status is
  `setting-disabled` when the setting is off and `unsupported-client` otherwise.

## Risks

- A busy session keeps the tool declarations of its current turn until the
  turn ends. Calls started after the switch are refused. A request already
  sent to the MCP server can finish.
- Re-adding the bundled server when turning the feature back on can fail like
  any MCP server start. The feature status reflects configuration and session
  eligibility. It can still report `enabled: true` while the tool is unavailable.
- Web Shell observes the change through the open session. When the setting is
  turned off while no session is open, such as from New task, a card parked
  from an earlier session is not released by this change. Parked cards cannot
  call tools or send messages.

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
