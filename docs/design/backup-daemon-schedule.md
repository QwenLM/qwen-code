# Scheduled directory backups for the local daemon

[English](backup-daemon-schedule.md) | [简体中文](backup-daemon-schedule.zh-CN.md)

## Problem and scope

The #22560 engine can publish encrypted snapshots, but serving does not schedule them. Use the collector and restore path rules merged in #22594 (`db318759ee`). No repository initialization, OSS, HTTP, UI, host-supplied jobs or Managed database collection.

## Private startup configuration

Only an explicit `qwen serve --backup-config /private/schedule.json` enables scheduling on an unsandboxed local loopback daemon. Local `--managed` dual mode forwards the option but protects its data directory. Do not forward the path on automatic update; restart manually with the option. Example:

```json
{
  "targets": [
    {
      "type": "directory",
      "id": "disk",
      "name": "Disk",
      "intervalMinutes": 60,
      "directory": "/mnt/backup",
      "repositoryId": "0123456789abcdef0123456789abcdef",
      "keyFile": "/private/key",
      "includeSessions": false
    }
  ]
}
```

Use canonical absolute paths. Configuration and raw 32-byte key must be owner-only regular files without links outside startup workspaces, data roots and repositories. Requires POSIX `geteuid`. Read strict JSON once (64 KiB maximum); reject invalid structure at startup. Skip duplicate IDs and invalid schedule metadata with a warning. IDs appear in logs; use non-sensitive labels.

## Lifecycle and limits

After runtime readiness, wait one interval before the first run. Each target skips overlapping ticks and retries independently. Authenticate an initialized directory with a freshly read key before streaming ordinary sources and optional sessions with loss protection. Log only validated IDs and fixed failure categories. On shutdown stop timers, request cancellation after 1 s and stop waiting after 2 s. Blocking I/O may outlive that deadline.

## Acceptance and follow-up

Verify default-off and loopback restrictions, private file rejection, wrong-key replacement rejection (recovery keys cannot be rotated after repository initialization), snapshot restoration, loss warnings and bounded shutdown using isolated fixtures. Read global `context.fileName` at startup, ignoring non-strings and blanks. Default to `QWEN.md` and `AGENTS.md` if none remain. Accept bare Markdown names (case-insensitive `.md`, no 16-name cap). Reject even one unsupported name before scheduling rather than publishing a partial snapshot. Confirm no snapshot before the first minute and restore the configured names after the first tick.

## Source and path checks

Resolve runtime and session roots at startup from the primary session runtime base directory (matching `QWEN_RUNTIME_DIR` of daemon sessions) and resolve relative memory paths against the primary workspace. Active source roots (`qwenHome`, `memoryRoot`, and `sessionRoot` when sessions are included) must exist as canonical directories at startup; optional roots are canonicalized through their nearest existing ancestor. Exclude every startup workspace, the Conversations root, and the OpenAI logging directory from private file placement. Also protect the physical target of `memories` from private files and repository overlap, rechecking the link on each run. Test a second workspace and a linked memory directory: restore hidden Markdown but not internal links or the top-level archive. Sessions remain opt-in and the PR4 collector filters Managed sessions.
