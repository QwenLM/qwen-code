# Managed session user shell commands

[English](2026-12-08-managed-user-shell.md) | [简体中文](2026-12-08-managed-user-shell.zh-CN.md)

Status: composer-first implementation for [#19549](https://github.com/QwenLM/qwen-code/issues/19549); runtime acceptance pending.

## Goal and scope

In an eligible idle Managed session, `!cmd` in the WebShell composer runs one foreground command without invoking a model. The command, a bounded text preview and the exit status appear inline and in reloaded conversation history. A nonzero exit is a command result, not an HTTP transport failure. No new interactive terminal behavior is needed.

This feature is WebShell-only. It covers eligible local workers and the explicitly opted-in external workers described below. Public REST, full output artifacts, and Hosted model-context projection are follow-ups. ACP alignment remains under [#19386](https://github.com/QwenLM/qwen-code/issues/19386).

Do not change model tool approval, open another PTY surface, route unsupported `!cmd` input to the model, or grant shell access to a new account, workspace, or worker implicitly.

## Current boundaries

- The [Managed Web Terminal](2026-11-10-managed-web-terminal.md) requires Workspace OPERATOR or OWNER, explicit deployment opt-in, and a READY, undrained binding with the exact terminal capability. Its PTY hold is durable; its I/O is intentionally absent from history.
- The [external foreground Shell](2026-10-25-external-hosted-workspace.md#15-slice-c-external-foreground-shell-hosted-workspace-external-shell1) has a separate capability, approval and publication contract backed by Broker-owned execution and capture. Enabling that profile is not currently consent to expose a human command endpoint. It cannot satisfy the Web Terminal's exact binding check.
- The daemon's `POST /session/:id/shell` is real user execution. Managed's current `session_shell_command` evidence points to the model tool, which is not equivalent.

## Admission and execution

1. The authenticated WebShell command takes the existing user-terminal admission path, including its opt-in, OPERATOR or OWNER role and exact READY binding capability. It never falls back to the control-plane host or another runtime. The composer enables the existing shell mode only when the server advertises `userShell`; a refusal leaves the draft intact.
2. Create a Broker terminal hold with a server-issued command identity before taking the same SQL Session lock as Turn admission. The command sees earlier Turns, and later Turns see the hold. Refuse active turns, pending recovery, conflicting operations and concurrent commands. Recheck the bound generation before dispatch. Settle ambiguous replies through the original worker's terminal control, not by assuming the HTTP failure killed it.
3. The worker serves the route only on the allowed local terminal and external Shell bindings and uses the same lease authentication and PTY registry as existing user terminals. Resolve the Session's persisted relative directory under its pinned mount. Start one foreground shell with the environment described below, no interactive socket and no raw-process fallback. The worker terminates it after 45 seconds, on relay disconnect, or through Broker drain; the command identity fences duplicate or late starts.
4. Commit one session event with at most 8192 characters of output preview. Both the live event and materialized history render a `user_shell` row without a synthetic Turn. Do not log command output. Keep full capture and model-context injection out of this slice.
5. Register only the composer endpoint in WebShell's contract and surface registry. Parity evidence denotes that surface, not the model shell tool or the interactive terminal.

## External authorization decision

External Shell workers (`hosted-workspace-external-shell/1` and developer-capability `hosted-workspace-shell/1`) admit `!cmd` only behind the explicit, default-off deployment opt-in `qwen.managed-agent.runtime-broker.external-user-shell`. The `admitUserShell` path accepts a READY, undrained binding whose capability is the exact terminal digest (under `web-terminal`) or one of the two external digests (under `external-user-shell`). The two opt-ins stay independent: enabling one never grants the other, and interactive WebSocket terminal admission is unchanged. Broker dispatch, worker identity, capture and original-worker drain proof are preserved; the separate external model Shell is unchanged.

The Session response advertises `userShell` separately from `terminal`: an eligible external binding can enable the composer without enabling the interactive terminal. The hint is based on the recorded binding; dispatch still rechecks admission and generation.

### Managed-local: external user commands remain blocked

`qwen serve --managed` and `qwen daemon start --managed` pin `external-user-shell` and `external-web-terminal` to `false` in the Java launch configuration and strip inherited Spring aliases for both properties. This does not change the local `web-terminal`. The [external model Shell](managed-local-external-workspace-shell.md) opt-in `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true` permits eligible model tools with approval (`default` or `auto-edit`), not direct commands. The daemon's `--enable-session-shell` is not supported with `--managed`.

A new session can advertise `foregroundShell: true` before its first runtime binding. Without a recorded, undrained `READY` binding with a lease, `!cmd` cannot bootstrap one. Even after binding, managed-local keeps `userShell: false` for EXTERNAL. In deployments that support the separate opt-in, human commands require an active, eligible session, workspace OPERATOR or OWNER access, an idle check and a binding recheck, not per-command model approval.

### Personal Worker command environment

The Personal Worker launcher supplies an in-process environment factory for every runtime it starts, with or without an external storage descriptor. Neither a request nor a boot field selects it. After admission, each command gets a fresh private temporary directory outside the authorized roots for `HOME`, `USERPROFILE`, `TMPDIR`, `TMP` and `TEMP`. Only `PATH`, locale and time zone from the base managed extension allowlist and Windows `SystemRoot` can carry over. No extension overrides, pass-through keys or Session/Turn variables are applied. An unsafe temporary parent, missing environment or setup failure prevents spawn. The worker ignores unrelated allowed roots that no longer exist. Both the workspace and the temporary parent must resolve, and a remaining allowed root must still cover the workspace. This limits accidental inheritance, **not** access to files, processes or credentials available to the same OS user. It is not a sandbox.

The original registry owns cancellation, quotas, duplicate detection and exit evidence. After setup the worker resolves the pinned cwd and refuses late starts after termination, cancellation, expiry or disposal. Each command cleans up its own directory on completion or failure; shutdown waits for that runtime's pending commands. Cleanup does not follow a moved directory or recursively remove a replacement. Cleanup failure is reported to stderr and the debug log with its error code and temporary HOME path without replacing the command's exit code and output; a permission failure re-checks directory identity, restores owner write access on the original directory tree, and retries once. Idle runtimes allocate nothing. Interactive terminals, model tools and non-Personal launchers retain their existing environments.

**Regression check.** On `19ddce694157b`, a loopback Personal Worker with synthetic `OPENAI_API_KEY`, `DASHSCOPE_API_KEY` and an unrelated variable returned presence bits `111`. The same command must return `000` with or without those markers, directly and through the TypeScript gateway. Expect files-only 404, `--no-shell` 403, mismatched lease epoch 409 and `403 personal_worker_inactive` after node revocation on the same lease. This checks the private worker path, not Java or WebShell admission.

**Still blocked.** The deployment switch accepts both external digests. Before adding a default-off launcher opt-in, require positive support from the current worker, not `fg-shell/1` or `terminal/1` alone. Scope both the hint and dispatch to the current registered `hosted-workspace-external-shell/1` session, exact external provider, session isolation and matching digest. Verify both launch paths reject old workers, revoked access or capabilities, mismatched profiles, missing or draining bindings and stale leases. Only then test `!pwd` without model traffic, inherited markers or interactive terminal access.

## Acceptance evidence

| Instrument                                                  | Observable result                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebShell against a real eligible worker                     | Run a harmless command with a unique marker in a session-relative directory. The marker appears once in live and reloaded history, and the command produces no model request. Large output stays bounded; a nonzero exit is displayed as such.                                                                                                       |
| Concurrent admissions against the real SQL store and Broker | While a command is deliberately held open, a competing turn or command cannot enter; close/release cannot discard a live owner. On timeout, client disconnect, or an ambiguous worker reply, verify settlement or verified owner loss before admitting another write. Neither a stale generation nor a duplicate delivery may start another command. |
| Negative authorization cases                                | Wrong tenant, insufficient role, disabled opt-in, external profiles and mismatched bindings all fail before worker dispatch.                                                                                                                                                                                                                         |

Runtime, SQL concurrency and browser acceptance are required before claiming the feature verified.
