# PR links in Web Shell

[English](pr-link-view.md) | [简体中文](pr-link-view.zh-CN.md)

## Problem and scope

`AutofixPrWatchesDialog` starts from Autofix state files. It misses bindings without watches and Verify tasks without Autofix. A binding is not proof of delivery or execution. P0 changes the view only. It does not change Channel routing, settings, scheduling, or lifecycle controls.

## Design

- Add selected-runtime `GET /workspaces/:workspace/pr-links` in `session-pr-bindings.ts`. Reuse the active binding scan, not the process-wide endpoint. Require a trusted runtime and check its generation before returning. Project only session identifiers, safe PR identity, role and snapshot fields. Parse enabled recurring Verify gates with the existing parser. Use the gate host override, workspace `GH_HOST`, recorded cursor or watch, then the gate default `github.com`. Never return commands, credentials or configuration.
- The Web Shell workspace SDK reads the summary and existing Channel journal by workspace. Match recent GitHub events by web origin, repository and number. History is not a guarantee of future delivery. Do not open sessions from journal records.
- Group by host, repository and PR number. Keep distinct clone controls and workspace-specific session targets. Show the latest available observation, including truncated thread counts. Missing or partial evidence stays unknown. Only an active fix is evidence of execution; a scheduled Verify task is a watch.
- Link session PR details to the group and link the group back to the session in its workspace. Keep existing Autofix actions on each original row.

## Risks and acceptance

Test locked and untrusted workspaces, duplicate numbers across hosts, separate clones, failed reads, binding-only and Verify-only groups. Verify navigation and existing controls with an isolated daemon and browser. The journal is bounded. Never follow a task-supplied path outside the selected clone. No new GitHub requests or persistent state. No open questions for P0.
