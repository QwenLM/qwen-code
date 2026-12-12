# Desktop Conversations directory setting

[English](2026-12-08-desktop-conversations-directory.md) | [简体中文](2026-12-08-desktop-conversations-directory.zh-CN.md)

## Status and problem

Implementation design for [#19428](https://github.com/QwenLM/qwen-code/issues/19428),
based on main `ffdf1f5ef4903`. Accepted for exploration by triage; the
daemon-side root selection contract comes from
[#15298](https://github.com/QwenLM/qwen-code/issues/15298)
([Conversations working-directory root](conversations-working-directory-root.md)).

Qwen Code Desktop launches its bundled `qwen serve` without
`--conversations-dir` or `QWEN_CONVERSATIONS_DIR`, so standalone conversations
always use the daemon default `~/Documents/Qwen Code/Conversations`. On macOS
with Desktop & Documents sync enabled, that location consumes iCloud storage
and syncs generated working files. A Finder/Dock launch gives users no way to
set the environment variable, and the daemon option is otherwise only
reachable from a shell.

## Design

The shell owns a persisted Conversations-root choice and maps it onto the
existing daemon option; no new storage policy is added to core.

- `DesktopSettings` gains an optional `conversations_dir` next to `workspace`
  in `desktop-state.json`. Missing or corrupt settings keep the previous
  behavior (daemon default root).
- The Web Shell Settings panel shows a **Desktop → Conversations folder**
  section only inside the packaged desktop shell (`isDesktopShell()`), under
  both scope tabs because the choice is shell-level, not a daemon
  workspace/user setting. It displays the persisted choice (or a neutral
  "Daemon default" label when none is chosen), a native folder picker, and a
  "Use default" reset. The section is a
  published presentation item, `builtin:desktop-conversations`.
- Three Tauri commands back the section: `conversations_dir_state` (read),
  `choose_conversations_dir` (native picker + persist + restart), and
  `reset_conversations_dir` (clear + restart). They are granted to both the
  bootstrap page and the daemon-served loopback Web Shell origin, and each
  command additionally verifies the calling webview is one of those two
  origins. Workspace, updater, and log commands stay bootstrap-only.
- The runtime launch argument builder appends `--conversations-dir <path>`
  only when a choice is persisted. Each runtime start reads the persisted
  value inside the start task, so a restart always uses the latest choice.
- Changing or resetting the folder restarts the runtime, because #15298 pins
  the root for the daemon's lifetime. The choice is persisted before the
  restart so a failed start cannot lose it.

## Data safety and defaults

- Nothing is moved or deleted. Existing conversations stay under the previous
  root; only new sessions use the new root. The UI states this explicitly, and
  the daemon's no-migration contract (#15298) is unchanged.
- The macOS default stays `~/Documents/Qwen Code/Conversations` for existing
  and fresh installs; this change adds a choice, not a silent relocation.
- The shell does not pre-create the chosen folder; the daemon keeps its lazy
  creation and identity/permission acceptance on first use. A folder that
  cannot be accepted surfaces the daemon's existing first-use error.
- `QWEN_CONVERSATIONS_DIR` from the launch environment still applies when no
  desktop choice is persisted; a persisted desktop choice is an explicit CLI
  option and takes precedence, matching the #15298 selection order.

## Validation

- Rust unit tests: settings round-trip/backward compatibility for
  `conversations_dir`; launch arguments with and without the flag.
- Web Shell unit tests: the section renders only in the desktop shell, shows
  the "Daemon default" label and the no-migration warning, persists a pick,
  keeps the
  current folder on picker dismissal and on failure, resets to default, and
  honors the presentation exclusion; App passes the section only when
  `isDesktopShell()`.
- `packages/desktop` release tests pin the command/capability lists so a
  registered-but-ungranted command cannot ship.
- Manual: launch Desktop, open Settings → Desktop, pick a non-iCloud folder,
  confirm the runtime restarts and a new standalone conversation writes under
  the new root while old conversations remain in the old one.

## Scope boundaries

No migration of existing sessions, no per-session selection, no change to the
daemon root contract, and no new default location. Transcripts, deletion
recovery journals, and Live discovery keep their existing home-based locations
as documented in #15298.
