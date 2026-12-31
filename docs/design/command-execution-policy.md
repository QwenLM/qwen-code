# Read-only command execution policy

[English](command-execution-policy.md) | [简体中文](command-execution-policy.zh-CN.md)

## Purpose and scope

A host may need to let a command generate reports while keeping managed inputs,
instructions and extensions read-only. A file tool's edit rules cannot mediate a
child process's filesystem calls. This opt-in policy uses Linux Bubblewrap
(`bwrap`) for local command launches and leaves the existing execution path in
place by default. It preserves the runtime UID, GID and home directory.

The existing `packages/core/src/sandbox/` implementation owns the broader tool
sandbox, including file operations and its own launcher. Choose one launcher.
The sandbox rejects a simultaneous command policy. Container execution workers
that mount a writable workspace also reject this combination. Keep independent permissions
for file tools, host APIs, plugins, remote execution and database access.

## Binding and launch

A trusted host supplies an enabled `ShellExecutionConfig.executionPolicy` or
sets operator environment variables before starting the worker. Project
environment files cannot supply those variables. An explicit disabled policy
does not turn off operator enforcement. The child environment is never the
source of policy.

An explicit policy root wins over the top-level `sessionRoot`. Otherwise Config
anchors at the initial target directory. An explicit top-level update rebinds
only a derived root. A resize or ordinary directory change leaves grants fixed.
For direct ACP shell commands the anchor is the initial directory acknowledged
on creation, load or resume, falling back to the workspace. Attaching preserves
the existing entry. Managed workers use their assigned directory. Workspace
terminals remain workspace-scoped.

**A shared workspace alone gives no session separation.** Supply a different
trusted initial root for every session, including cold restores. A later
`/cd` cannot assign write access. Ordinary Serve HTTP load and resume do not
accept a new root through this change. Use separate workspaces if the caller
cannot establish distinct roots. A process-wide fixed root or static writable
path is shared by design.

For a worker dedicated to one session, the following process environment
allows output and temporary files in sibling directories. Omit the fixed root
in a shared worker that supplies each session's own root.

```sh
export QWEN_CODE_EXECUTION_POLICY_ENABLED=1
export QWEN_CODE_EXECUTION_POLICY_SESSION_ROOT=/srv/sessions/a
export QWEN_CODE_EXECUTION_POLICY_WRITABLE_ROOTS=/srv/sessions
export QWEN_CODE_EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS=artifacts
export QWEN_CODE_EXECUTION_POLICY_TEMP_CWD_SUBDIR=scratch
```

- `FILESYSTEM` defaults to `read-only`. `BWRAP_PATH` defaults to `/usr/bin/bwrap`.
  All keys use the `QWEN_CODE_EXECUTION_POLICY_` prefix.
- `MASKED_PATHS` takes a JSON array of existing, canonical absolute paths, for example `["/srv/app/private.txt","/srv/app/internal"]`. Use `maskedPaths` in an explicit enabled policy. Linux commands see an empty read-only directory or a file backed by `/dev/null` that returns EOF or denies access. Missing paths, symlinks, multiply linked files and overlapping mounts stop launch. Keep sources and their parents stable. Enabling masks requires Linux even when the explicit policy permits fallback.
  Masks apply only at the specified paths inside wrapped commands. They do not change model context, file tools, inherited descriptors, alternate mounts or access through other processes. Keep secrets outside the command environment and enforce process isolation separately.
- `WRITABLE_PATHS` grants existing absolute files or directories.
  `TEMP_DIR` specifies absolute temporary storage. The relative temporary
  setting takes precedence. Lists use the platform delimiter or a comma.
- The launcher checks prefixes, rejects symbolic links in grant paths,
  disallows overlapping mounts and validates static inputs before creating
  relative output and temporary directories. A configured temporary bind
  sets `TMPDIR`, `TEMP` and `TMP` to `/tmp`. A workspace or output mount under
  `/tmp` would be hidden and is rejected.
- Local shell, PTY, monitor, hook and managed command launchers wrap the
  executable before spawning. With the policy active the shell skips in-process
  edits and host Git attribution. Command status lines and their PR probes are
  disabled. Some commands may need confirmation. Wrapped commands end when their
  immediate parent exits. A detached hook supervisor can outlive the CLI.

## Operating requirements and acceptance

Use a trusted executable, stable mount parents outside all untrusted write
scopes, and disjoint session directories. Host processes must not replace
mount sources during launch. Run in a container with restricted devices and
permission to create a user namespace. The environment policy refuses an
unsupported OS or missing helper. A kernel denial prevents the command from
running. Verify a real launch with the deployment identity before rollout.

The root mount is read-only except for granted binds and the device mounts
needed for PTYs. This does not provide confidentiality, PID, network or
credential isolation. Same-UID processes may still interact through the host
process namespace. Removing control variables from the child environment is
defense in depth. Protect credentials separately.

Verify two sessions across create, restore and directory changes. Check the
disabled path on all supported systems and invalid grants before launch. Run
`node --test scripts/tests/shell-execution-policy-bwrap-linux.test.mjs` after
building on a supported non-root Linux runner. Python must read the fixture,
write output and temporary data, and receive `EROFS` when editing the input.
Roll back by removing the operator configuration and restarting affected
workers. Stop existing tasks before reassigning directories.
