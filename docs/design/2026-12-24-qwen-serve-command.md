# `qwen serve` and `qwen daemon` in the new CLI

[English](2026-12-24-qwen-serve-command.md) | [简体中文](2026-12-24-qwen-serve-command.zh-CN.md)

Status: implemented by the pull request that adds this document. It builds on [the ACP child](2026-12-24-qwen-acp-server.md) (#22271).

## Problem

The daemon lives in `packages/serve` and no longer depends on the 0.x CLI, and the new CLI in `packages/qwen` can act as its ACP child. But the new CLI answers `qwen serve` with "not supported yet", so using the two together still takes the 0.x CLI and `QWEN_CLI_ENTRY`.

## Goals

- `qwen serve` and `qwen daemon` work in the new CLI and start its own `qwen --acp` as the child.
- REST, SSE, Web Shell and the wire protocol do not change.
- `qwen`, `qwen -p` and `qwen --acp` behave as before and do not load the daemon.

## Non-goals

- Changes to `packages/serve` or `packages/harness`.
- Private ACP methods other than the approval mode, self-update, extensions, and restricted Inbox sessions, whose worker lives in the 0.x CLI.
- Message channels. `qwen channel` stays a placeholder.

## Design

### Routing

`main.ts` looks at the first argument before it translates 0.x flags or loads the kernel:

1. A worker command the daemon starts, as named by `resolveWorkerRole`. A role with `skipsStartup` runs at once. The others run after the inherited credentials below are removed.
2. `serve` tries `tryRunServeFastPath`, then parses the full options with yargs and `serveCommand`.
3. `daemon` parses with yargs and `daemonCommand`.
4. Anything else goes to the kernel as before.

Before yargs parses `serve` or `daemon`, `QWEN_HOME` and `QWEN_RUNTIME_DIR` are read from the user's `.env`, as the daemon itself does, so both use the same directory for daemon records.

The daemon is imported only in the first three cases. The bridge starts its child from `process.argv[1]`, which is this CLI, so no setting is needed.

An inherited peer-messaging address and token are removed for `serve`, `daemon` and the later workers. So is the external tool guard token, except that `serve` reads and deletes it itself. As in 0.x, a role with `skipsStartup` runs before any of this.

The kernel's command list also declares `serve` and `daemon`, so `qwen --help` shows them. That declaration runs only when an option precedes the name, as in `qwen --debug serve`. It asks for the name first and exits with status 1.

### Host

`ServeHost` provides only `getVersion`. Without `selfUpdate` the update routes report that updating is unavailable.

The version is the one in `packages/qwen/package.json`, not the kernel version that `qwen --version` prints. Managed mode uses it to choose the runtime to download, and an SSH runtime is refused unless it reports the same version. Both need the release version.

### Options that are not supported

`--experimental-lsp`, `--restore-ask-user-question` and `--openai-logging-dir` are forwarded to a child that does not know them, `--experimental-paired-engines` starts a child with `--acp-execution-engine`, which it does not know either, and `--channel` needs a channel worker. `qwen serve` names the option and exits with status 1.

The check reads parsed options, not raw arguments: the result of `parseServeFastPathArgs` for the fast path, and the yargs arguments in a wrapper around the handler of `serveCommand`. Turning an option off, as in `--no-experimental-lsp`, is accepted.

### Channels in settings

A workspace can list channels under `serve.channels`. The daemon starts `qwen channel daemon-worker` for them, which reaches the placeholder and exits with status 1. The daemon then logs that `qwen channel` is not supported, prints "Continuing without channels", and serves everything else. `/daemon/status` shows a `channel_restore_failed` warning. This needs no code of its own.

### Child processes

The daemon can keep a pre-warmed child waiting on a private standby handshake. The new CLI does not implement it, so `serve` turns pre-warming off by setting `QWEN_SERVE_ACP_STANDBY` to `0`.

### Approval mode

Web Shell sends an approval mode with every new session, and the daemon applies it through `qwen/control/session/approval_mode`. A child that does not know the method fails the whole request, so the new CLI implements it.

- The names are translated both ways: `auto-edit` is the kernel's `acceptEdits`; `default`, `auto` and `yolo` are the same.
- `plan` is not a permission mode in the kernel but a separate state. The response reports `plan` as the mode and the permission mode as `planExecutionMode`.
- A refused request changes nothing. Whether plan is enabled is checked first, then the permission mode is set, which the kernel may refuse, and plan is entered or left last, in the same tick. This order also lets a session that starts in `dont_ask`, which blocks plan, move to `default` with plan.
- When the session changes its mode by itself, for example by leaving plan once the user approves it, the child sends `qwen/notify/session/mode-update`. Without it Web Shell would keep showing plan while the agent already edits files. Only a child the daemon started sends it.
- A mode refused because the folder is not trusted answers `-32003` with `errorKind: 'trust_gate'`, as in 0.x. Any other refusal answers `-32602` with the kernel's message.

### Folder trust

The kernel trusts every folder in a headless run, and a child started over pipes is one. It also keeps its decisions in `permissions.trustDirectories`, while the daemon and Web Shell use the 0.x `trustedFolders.json`. Left alone, a folder the user marked `DO_NOT_TRUST` could switch to `yolo` and run the hooks in its project settings.

A child the daemon started therefore decides trust by the 0.x rules: every folder is trusted unless `security.folderTrust.enabled` is on, and then the most specific entry in `trustedFolders.json` decides. The switch comes from the 0.x system settings, else the user settings, else the system defaults. No entry means not trusted, and so does an invalid value or a file the daemon could not parse. The user settings and `trustedFolders.json` are read from the daemon's home, `QWEN_HOME` or `~/.qwen`, even when `QWEN_CONFIG_DIR` moves the kernel's own settings. The settings service supplies the decision, so approval modes, project settings, hooks and MCP servers all follow it. `qwen -p` and a `qwen --acp` that an editor starts keep the kernel's rule.

In an untrusted folder the kernel refuses to run every hook of an interactive session, and the daemon's tool guard is a hook. The child installs its own hook runner, through the factory the kernel offers products, that still runs the kernel's and the product's own hooks, such as the goal loop and the guard, and the hooks of the user and their plugins, as 0.x does. The origin comes from the hook registry, not from the hook, whose author could claim another. `agent` hooks stay off, since the exemption would reach the tools they run. Unlike in 0.x, hooks that agents and skills define stay off too, including the user's: the kernel does not record whether they come from the project.

### Sessions recorded by 0.x

The daemon lists 0.x sessions and shows their history, but the kernel reads only its own transcripts, so restoring one answered 404. The child now converts the session on `session/load` or `session/resume`, with the converter that `qwen --resume` uses. A direct ACP connection to `qwen --acp` can also convert the source of `session/fork`.

- Only the requested session is converted, once. The 0.x file is not changed, and from then on the daemon reads the converted one. When direct ACP deletes that converted transcript, the original file stays available to 0.x and ACP stops converting it again.
- **Model.** A 0.x `session_model` record can specify an endpoint alongside the model ID and auth type. The kernel names a model `<provider>/<model>`. Conversion uses the session's effective settings. For `session_model`, it tries the recorded endpoint, then the entry without an explicit endpoint, then the first match of the recorded type. When the protocol comes from a user message and there are several matches, the kernel keeps its startup model if it is available and matches the recorded model ID and protocol. The startup model comes from `QWEN_MODEL` or the model name in settings, in that order. If that selection is unavailable or differs from the recorded model, conversion uses the first loadable match in 0.x settings, or the first loadable match in the effective settings. The model the session was set to wins over the one that served its last reply. A model that no provider has leaves the session on the default model.
- **Approval mode.** The kernel's transcript has no place for it. The child applies the recorded mode after the restore that converted the session, and only then: with no record of later changes, applying it again could bring back `yolo` after the user had chosen `default`. When there is no separate approval-mode record and the last recorded user mode on the active branch was Plan, the session enters Plan with default execution permissions. The same applies if Plan's recorded execution mode is refused. A refused mode outside Plan is logged and the session keeps its default mode. If bulk replay exceeds its size limit during the restore that applies the recorded mode, the daemon keeps the restored session and marks the replay as partial. A client other than the daemon keeps the mode it starts with.
- The daemon requires a trusted workspace for the first conversion of a 0.x session. It rejects a restore from an untrusted workspace before writing a converted copy.
- When the daemon's runtime directory and the CLI configuration directory differ, the daemon refuses a first conversion before writing the converted transcript. The REST response includes `LEGACY_SESSION_SEPARATE_STORAGE` in its error data. HTTP ACP reports an internal error. The daemon reads history and deletes sessions from its runtime directory.
- A session of the 0.x managed engine cannot be converted. Restoring it fails with `MANAGED_SESSION_NOT_SUPPORTED` instead of 404.
- `foo-bar` and `foo_bar` share a transcript directory. A session that belongs to the other project is not converted.

### Uncaught errors

`node-pty` reports a terminal that closed during a read or resize as an uncaught exception. As in the 0.x entry, `serve` ignores those, so closing a Web Shell terminal does not end the daemon. Any other uncaught exception prints and exits with status 1.

## Known limits

- `qwen --version` and the daemon show different versions until the kernel version follows the release.
- Daemon features built on private methods the child does not implement answer `-32601`. This includes `session/fork` over the daemon's HTTP ACP endpoint.
- `--managed` recognizes a source checkout only under `packages/cli`, so its development mode does not apply when running the new CLI from source.
- A session loses its approval mode when the daemon restarts, including one converted earlier.
- 0.x can still continue a session that the new CLI has converted, but the two copies then differ, and the daemon shows only the converted one.
- The kernel does not read the 0.x system settings files. The child takes only the folder trust switch from them.
- The new CLI's CI runs for changes in `packages/serve` and `packages/settings`, but not for changes only in the other packages `packages/serve` builds on.

## Validation

Unit tests cover routing inside the entry, removed credentials, the host and every refusal. End-to-end tests start the built CLI with a fake model and a separate home.

Acceptance:

- Without `QWEN_CLI_ENTRY`, Web Shell opens, and a session is created with an approval mode, answers a prompt and closes, on both startup paths.
- `qwen daemon` starts, lists, logs and stops the server.
- The four options and `--channel` are refused by name with a non-zero status.
- Leaving plan inside a session reaches the daemon.
- A switched approval mode takes effect: `default` asks before a shell command and `yolo` does not.
- With folder trust on, a folder without a decision or marked `DO_NOT_TRUST` refuses `yolo` with `trust_gate` and does not run project hooks, while the daemon's tool guard and the user's hooks still run; a trusted one allows both.
- Channels in settings are reported and everything else works.
- `qwen -p` and `qwen --acp` load no daemon code beyond the worker role table and the command names.
- A session recorded by 0.x continues with its earlier messages, model and approval mode. After a restart it still has its messages and model, and deleting it removes both copies.
- No process is left after the server stops.
