# A separate scratch root for qwen serve

[English](serve-scratch-root.md) | [简体中文](serve-scratch-root.zh-CN.md)

## Problem and scope

By default, the daemon stores managed scratch workspaces under
`$QWEN_HOME/scratch-workspaces`. Registering an ancestor of that root, such as a
home directory containing `.qwen`, conflicts with the scratch boundary.
[Issue #12618](https://github.com/QwenLM/qwen-code/issues/12618) asks to keep
the configuration and runtime locations while placing scratch files elsewhere.

## Startup and validation

The operator can pass `--scratch-root <absolute-path>` once to `qwen serve`
or `qwen daemon start`.
Only the launcher selects this path. Project settings, project `.env` files
and HTTP requests cannot choose it. Changing `QWEN_RUNTIME_DIR` alone has no
effect. Both CLI parsers pass the same value to the daemon. A combined local
deployment forwards it to the local daemon. Modes without that daemon reject
the flag.

Validate an explicit root after resolving startup and restored workspaces and
before listening. Normalize an absolute path, reject reserved Conversations
locations and use the existing private directory, ownership, canonical path,
identity and nesting checks. An invalid override stops startup with a
`--scratch-root` error. Without the flag, keep the current default and the
existing behavior of disabling scratch creation if that default is unavailable.

## Lifetime and history

Record the canonical path only for an explicit override. Before stopping a
local daemon, `qwen daemon restart` checks the directory and looks for conflicts
with Conversations, explicit workspaces and registrations eligible for restore.
When persistence is enabled, restart reads the current registration file. If
the file is absent, it checks the additional workspaces in the daemon record.
Both checks use the startup rules for skipping unavailable, reserved, redirected
history-bound or nested registrations. Only explicit startup workspaces are
replayed as `--workspace` arguments, so restored workspaces remain removable.

Automatic updates check the original `--scratch-root` against the current
startup workspaces and restorable registrations before closing the listener.
Both restart paths reject an explicit workspace that now points into Conversations.

The preflight is read-only. The replacement process repeats validation and
creates a missing directory. This applies to ordinary and combined local
deployments.
A record without the optional field keeps the original default behavior.

Check the accepted root's identity again before creating a scratch directory.
Only the daemon can create a trusted scratch workspace. Its registration lasts
for the process. Changing the root moves or deletes no files and rewrites no
sessions. A retained directory can be registered as an ordinary workspace at
its original canonical path, subject to normal trust and nesting checks.
With the same runtime storage, existing history stays associated with that
path. Moving the files to another path does not transfer their history.

## Verification

Start with the configuration directory inside a test home. Confirm the
default scratch root blocks registering that home. Restart with an independent
root and check that registration succeeds and new scratch directories are
direct children of the selected root. Test both parsers, duplicate and
relative flags, an unsafe directory, startup conflicts and a replaced root.
Check that a restart preserves the selected path and retains files.
Redirect a restored workspace without a history binding to an ancestor of
the root and verify that restart refuses while the current daemon stays up.
A registration that startup would skip must not block restart.
Ordinary registration should find history at the original path. Moving a
directory must not reassign the session.
