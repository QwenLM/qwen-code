# Keep A2A task queries recoverable after transcript read errors

[English](a2a-transcript-read-recovery.md) | [简体中文](a2a-transcript-read-recovery.zh-CN.md)

## Problem and current behavior

When `GetTask` encounters a transient transcript read error, the completed session-agent run may already have written its reply. Before this fix, `jsonl.read` passed an empty result to `SessionService` on a read failure. The A2A session port checked `fs.access(R_OK)` on the active transcript. That check could succeed when the read failed and did not cover archived transcripts. As a result, `observeTask` could save `TASK_STATE_FAILED` for a completed run marked `recorded: true`. Later polls continued to return the saved failure. Upstream main at `02dc72342b` still had this behavior. Session-based A2A is controlled by `experimental.agentCollaboration`.

An earlier PR proposed propagating read errors on demand. Review identified missing JSON-RPC error mapping and missing regression coverage for the archived path. Other comments raised malformed JSONL and incorrect task results saved by older versions. [Issue #13738](https://github.com/QwenLM/qwen-code/issues/13738), [PR #13797](https://github.com/QwenLM/qwen-code/pull/13797).

## Design

1. Add the optional `throwOnNonEnoentError` flag to `SessionService.loadSession` and `loadArchivedSession` and pass it to the existing option in `jsonl.read`. Keep the read-completeness callback, history reconstruction, workspace checks, and archive size limit. Existing callers continue to use the default behavior.
2. Enable the flag on both read paths of the default A2A session port and remove `fs.access`. Try the archived transcript if the active loader returns no session data. On either path, A2A uses `isNodeError` to recognize an `Error` with a `code` property and maps it to `A2ASessionError('unavailable')` when `syscall` is a string. The transport preserves the original diagnostic in its server log. If the active transcript exists but cannot be read, stop the observation because the archived copy may be stale. Oversized archives and unexpected internal errors follow the existing error handling. Initial `ENOENT` on either lookup continues to mean missing data. A filesystem exception after the read succeeds, such as a failed `stat`, causes the observation to fail.
3. Map `A2ASessionError('unavailable')` to the existing `-32012` response at the A2A JSON-RPC boundary. Callers receive the existing generic message, and the server retains diagnostics. `SendMessage`, `GetTask`, `ListTasks`, and `CancelTask` share this boundary and can read recorded replies. If one such read fails during `ListTasks`, the request returns an error, and results for tasks observed earlier in that call may already have been saved. The existing list flow observes tasks before filtering and pagination. When `SendMessage` fails while observing the result, it may already have dispatched a run. Use the same `messageId` and payload on retry to query that run. A failed initial observation in `CancelTask` can occur before the cancellation request is sent. If the failure occurs while constructing the acknowledgement, the cancellation may already have been sent. Cancellation and acknowledgement recovery are handled independently. Only a successfully observed terminal state is saved.

| Observation                                                                                                                                                                  | Behavior                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| The recorded reply is readable                                                                                                                                               | Return the recorded state and reply, and save the terminal state under the existing rules.          |
| Neither lookup returns session data, including ordinary `ENOENT` when opening a file or during the first archive `stat`, or the loaded conversation has no matching reply    | Use the existing run-state fallback, which can mark a completed run with a missing reply as failed. |
| Either loader throws a Node error with `code` and a string `syscall`, such as `EIO` during a read, `EMFILE` on open, or `ENOENT` from a `stat` after reading the active file | JSON-RPC returns `-32012`. This failed observation saves no task result.                            |
| The archived transcript exceeds 64 MiB, or a loader throws another internal error                                                                                            | JSON-RPC returns generic internal error `-32603`. This failed observation saves no task result.     |

## Compatibility and scope

A2A requests remain bound to the selected trusted workspace runtime. Authorization continues to use grants and caller-to-task mappings. The session port uses that runtime's `workspaceCwd` and `sessionRuntimeBaseDir`, with no fallback to another workspace. Task states, data structures, storage, and retry rules remain the same. Previously saved incorrect failures are indistinguishable from genuine missing-reply failures, so this change does not migrate them. JSONL parsing remains tolerant after a successful read. The parser may still skip a malformed reply line. Archive and restore are outside this change. For example, if a restore moves the file between the archive `stat` and the open, both lookups can see `ENOENT` and follow the existing missing-data path. A permission check or a second read cannot establish what happened during the original read.

The session service has two state loaders, one for active transcripts and one for archives. Production callers of the active loader include core configuration, branching and recent-session code, `ChatRecordingService`, `SessionReferenceService`, CLI startup resume and branching, ACP `acpAgent` loading, Ink resume, branching and preview, OpenTUI switching, branching and picker preview, CLI slash-command export, daemon session export, prompt terminal-state recording, realtime task service and startup context, session-agent history fallback, and A2A. Daemon export and A2A use the archive loader. A2A is the only caller that enables filesystem error propagation.

## Verification and acceptance

- Call `GetTask` using real Express JSON-RPC transport, the default A2A session loader, and on-disk task mappings. Inject an asynchronous Node stream `EIO` with `syscall: 'read'` separately into readable active and archived transcripts. During the fault, assert `-32012` and that no result has been saved for the previously unobserved task. Clear the fault and poll the same task. Assert `TASK_STATE_COMPLETED` with the original reply and confirm that the result is saved.
- Cover a readable transcript with no matching reply and a missing file as controls. For the active path, confirm that the permission check still succeeds during the injected read error. Confirm that a coded argument error without `syscall` still returns the generic internal error, and that the archive size limit still applies. Check that the other A2A methods using the same observation path return the same generic unavailable response.
- Run the focused CLI A2A tests and the core SessionService, JSONL, and A2A tests, followed by the build and type check. Record the environments used and any verification gaps.

## Design audit

1. The forward audit traced the service callers and the selected runtime boundary. The reverse audit identified stale archive fallback, the restore race, and partial side effects in list and cancel. The design accounts for these cases and distinguishes filesystem errors from internal errors.
2. The forward audit confirmed end-to-end coverage. The reverse audit distinguished ordinary lookup `ENOENT` from errors in `stat` after a read, and limited the no-write guarantee to the failed observation. A Node probe also confirmed that an asynchronous `EIO` rejects the read after partial data has been read.
3. The forward audit confirmed that both loader paths and all four task methods use the intended error handling. The reverse audit checked classification with `EMFILE`, ordinary `ENOENT`, and the oversized-archive error. The design audit found no remaining blockers.

## Verification results

On macOS 27.0 ARM64, the local daemon probe used real on-disk transcripts, the default session port, and JSON-RPC. Both the active and archived cases injected an asynchronous `EIO` while `access(R_OK)` still succeeded.

| Observation                   | Installed Qwen Code 0.27.3            | CLI build with the fix                                           |
| ----------------------------- | ------------------------------------- | ---------------------------------------------------------------- |
| First `GetTask` during `EIO`  | Returns and saves `TASK_STATE_FAILED` | Returns JSON-RPC `-32012` and saves no result                    |
| `GetTask` after reads recover | Returns the saved `TASK_STATE_FAILED` | Returns and saves `TASK_STATE_COMPLETED` with the original reply |

The valid transcript returned a reply in both runs. A missing transcript and a readable transcript with a reply for another run produced the expected missing-reply failure in both versions. The fixed bundle used Node 22.18.0. The focused CLI and core tests passed 22 and 391 cases respectively. `npm run build`, `npm run bundle`, `npm run typecheck`, focused ESLint, and Prettier passed. The local daemon probe ran on macOS.
