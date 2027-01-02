# Host-selected execution launcher for Linux

[English](execution-launcher.md) | [简体中文](execution-launcher.zh-CN.md)

## Purpose and scope

An operator may need a service to manage installed extensions while model
commands and local file edits run with different OS credentials. Tool approval
rules alone cannot govern writes made by an interpreter. This opt-in integration
lets the host apply its own process policy without changing extension paths or
installation semantics. It does not provide a general sandbox.

## Contract

Set `QWEN_CODE_EXECUTION_LAUNCHER=/opt/example/launcher` in the service's
startup environment. Restart the service after changes. The launcher receives
the original executable followed by its original arguments. For example,
`/bin/sh -c 'echo ok'` becomes `/opt/example/launcher /bin/sh -c 'echo ok'`.
The executable may be a bare name. No extra shell is involved. The launcher
must preserve argument boundaries, standard streams, signals and exit status.
A missing setting preserves existing behavior. An empty, relative or non-Linux
configuration fails at execution. Failed launches cannot retry unwrapped.
Settings, extension settings and dotenv files cannot select the launcher.

The host must control the launcher, all parent directories and the interpreter
installation. Use a static executable that treats inherited environment and
working directories as untrusted, clears unsafe loader variables and secrets,
sets a trusted executable search path, drops privileges and supplementary groups
and prevents privilege gains before executing the command. Clear the launcher
setting in child environments to avoid nested wrappers. Ensure protected files
**and their containing directories** cannot be changed by that identity. Allow
the child to traverse the installation, read its dependencies and write its own
output, temporary and cache directories.

## Coverage and limits

The launcher covers the 0.x CLI and core execution paths listed here. These
include local shell launches with PTY fallback and
background commands, web terminals, monitors, command hooks, discovered tools,
stdio MCP clients in core and generated UI, Code Mode hosts and Serve external
ACP and Codex subagents. With a launcher, approved in-place sed edits run as
shell commands. Local `edit`, `write_file` and `notebook_edit` send a versioned binary
request over stdin to the existing file worker through the launcher. The worker
runs from `/` with a minimal environment. A simultaneous shell sandbox policy
and launcher configuration is unsupported for file writes and fails closed.

With no launcher, local notebook edits now honor an existing file sandbox,
including its read-only policy. Without either setting, they retain the
original local write behavior. Managed terminals using the shared web terminal
registry also use the launcher when configured.

The Harness-backed ACP child (`packages/qwen`), Serve managed-runtime
supervisors and extension processes, and language servers launch independently.
Do not rely on this setting to constrain them. Image generation uses the
service identity and writes private files (mode 0600). A command running under
a different identity may be unable to read those images.

Reads retain existing behavior. The service itself, installation and management
operations, remote file providers, internal persistence and other integrations
retain their existing authority. Operators must separately protect management
access, control-plane credentials and network services. Requests sharing an OS
identity also share its filesystem permissions. This mechanism alone cannot
isolate tenants or protect prompt confidentiality.

## Verification

Exercise both enabled and unset configurations. Check child identity, literal
argv, PTY fallback, denied edits, normal file creation and subsequent command
access, failed launcher behavior, settings reload and extension upgrades in a
disposable installation. Compare protected file hashes and test Linux service
startup on the intended host. Existing tests on other platforms cover the
unconfigured path. No production compatibility guarantee follows from unit
tests alone.
