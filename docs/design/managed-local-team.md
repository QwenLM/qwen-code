# Local Managed Team Mode — S1

[English](managed-local-team.md) | [简体中文](managed-local-team.zh-CN.md)

## Problem and scope

The local gateway signs every request as `local-user`. S1 gives an installation a stable initial administrator, not multiple logins. The existing browser token represents that administrator. Never share it or proxy this preview to other users. Passwords, user management, role enforcement, workspace grants and execution isolation are outside S1.

## Design

`qwen serve --managed --team` selects Managed only and trusted-local startup restrictions. No Channels, Worker Gateway or remote bind. The default directory is `managed-local-team` under Qwen home. The launcher rejects mode changes in either direction, including before reset. Use a fresh directory rather than migrating personal data.

`packages/serve/src/managed-local-state.ts` creates schema 2 under the existing private state lock and atomic write. Older launchers reject it. Personal state remains schema 1. A team directory contains unique UUID actors, unique lowercase usernames, ADMIN/MEMBER roles and enabled flags. The first user is the active bootstrap administrator. `managed-local-serve.ts` signs for that actor in the installation tenant, never for a browser-supplied identity. S2 must replace this single principal with authenticated per-request selection before onboarding members.

`qwen daemon restart` replays `--team` and the original data directory from discovery. Before stopping, it checks the team marker against private state. If an older record lacks the marker for a team directory, restart manually with the original `qwen serve --managed --team` arguments. Explicitly disabling Managed-only mode conflicts with `--team`.

## Acceptance

Verify CLI help and invalid combinations, stable restart identity, rejection of malformed directories and mode mismatches without reset, loopback enforcement, signed gateway identity and unchanged personal startup.
