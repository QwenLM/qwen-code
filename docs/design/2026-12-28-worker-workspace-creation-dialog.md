# Personal Worker workspace creation dialog improvements

[English](2026-12-28-worker-workspace-creation-dialog.md) | [简体中文](2026-12-28-worker-workspace-creation-dialog.zh-CN.md)

## Status

Implemented and verified on macOS (unit tests, headless Chromium component checks, and an isolated Local Managed Agent stack with Docker MySQL 8.4 and CLI workers).

## Problem and current state

Creating a workspace on a personal worker involves two different forms in Web Shell: the inline creation form in the creator screen and the standalone worker bind dialog. Both presented execution target cards, node cards, allowed roots, path input, and isolation buttons without explaining their relationship. In a real Local Managed Agent run:

1. Both local and remote option cards, or multiple node cards, looked similarly selected, and the execution target stack was tall.
2. Allowed roots and the remote directory input sat in separate blocks with no scope explanation.
3. Isolation options showed no description of Shell capability or approval requirements.
4. A failed manual probe still showed a positive creation preview and left the create button enabled, even though the server would refuse creation.
5. On a 390×650 viewport the focused workspace-name input's bottom edge was clipped inside the scrolling form body.
6. Selecting a personal worker workspace triggered `POST /workspaces/files/query`, which answered 409 `workspace_files_unsupported` because personal worker storage is `EXTERNAL` and file references only support `LOCAL` and `SSH_LOCAL`.

## Goals

- Make single-selection state and target hierarchy unmistakable on both the creator form and the standalone bind dialog.
- Group path input and root shortcuts so their scope relationship is clear.
- Explain isolation in terms of capabilities actually provided by the server and worker.
- Keep previews consistent with submitability and suppress predictable 409 file-reference probes.

## Non-goals and constraints

- Do not change backend APIs, gateway allowed-root policy, probe endpoints, or workspace creation semantics. The server still re-probes before materialization.
- Do not promise foreground Shell availability in session isolation: Shell requires worker support, server enablement, and per-command approval.
- Preserve `LOCAL` workspace file references and the mount-probe fallback for workspaces that do not advertise `filesSupported`.

## Design decisions

1. **Execution target and node selection**: show check icons on the chosen target card and filled radio-style markers on the chosen node card. Lay out the two target cards with wrapping flex bases so they sit side by side on wide containers and stack on narrow ones without truncating titles.
2. **Directory group**: keep the path input and probe button together, place root shortcuts directly below them as scope and fill helpers, and render a relative breadcrumb (`Work / child`, with full path in `title`). When the worker has a single allowed root and the breadcrumb root can navigate back, omit the redundant shortcut row; keep it for manual paths outside the root, multi-root workers, and when the initial or a child listing fails so the row remains a retry entry point. Compare drive-letter roots case-insensitively and treat `/` as containing every absolute path.
3. **Isolation descriptions**: display a live hint tied with `aria-describedby` for the selected isolation class. Session isolation describes file support and conditional foreground Shell with approval; workspace isolation describes file-only behavior.
4. **Preview and submitability**: lift manual probe errors from the directory browser to the creator form. A failed manual, network-error, or submit-time probe sets a shared probe error that hides the creation summary, disables submission, and blocks form submission until the path changes or a new probe succeeds. The standalone bind dialog applies the same rule to its own probe result, keeps the failure explanation when isolation changes, and is refused in the submit handler. Localized reasons cover the real worker codes `outside_allowed_roots`, `not_found`, `path_not_found`, `not_a_directory`, `invalid_path`, `path_unreadable`, `directory_unreadable`, `no_allowed_roots_configured`, `path_unsupported`, `local_policy_denied`, and `path_too_long`. A path whose trimmed value exceeds 1024 characters shows the localized length alert and disables probe and create on both forms. Retried operations with a saved pending workspace keep their original frozen payload and confirmation banner.
5. **Scrolling and focus**: separate scrollable form bodies from fixed footers in both dialogs. Keep a height-capped summary above the footer only for valid, non-retry remote selections; the bind dialog previews the canonical path returned by a successful probe. Scroll focused name inputs into view within the scrolling body so short viewports show the whole input.
6. **File references**: `useManagedFileReferences` accepts `filesSupported` and skips probing and returns no actions when it is `false`. Session pages already pass `workspace.filesSupported`; the creator passes `false` for personal worker workspaces (`pw_` IDs, always `EXTERNAL` storage) and `undefined` for other workspaces so unknown deployments keep the mount probe.

## Risks

- Changes to shared hook parameters touch session page behavior; covered by unit tests asserting both `filesSupported: false` suppression and positive probing when omitted.
- Lifting probe errors changes which component renders the probe error banner; existing tests were updated and cover manual probe, path edit recovery, and create-time probe rejection.

## Validation and acceptance criteria

- Given a manual probe returning `allowed: false`, when the user views the dialog, then the localized error appears, the summary is absent, and create is disabled until path edit or a successful probe.
- Given one allowed root and directory browsing, when the dialog opens, then the breadcrumb replaces the redundant root shortcut and navigation still works; when the initial or a child listing fails, the root shortcut row remains available for retry.
- Given a path whose trimmed value exceeds 1024 characters, when either form shows it, then a localized length alert appears and probe and create are disabled.
- Given a probe request that fails with a network error, when the user switches isolation, then the failure explanation remains visible and create stays disabled.
- Given a 390×650 viewport, when the name field is focused, then its bottom edge is inside the scrolling body with zero clipping.
- Given a personal worker workspace with `inputAttachments` enabled, when it is selected on the creator page or in session metadata, then no `/workspaces/files/query` request is sent; given `filesSupported` omitted or `true`, probing still runs.
- Isolated real-environment stack check: create a personal worker workspace, create a session on it, open the session, and observe zero `/workspaces/files/query` 409s.
