# Session writers after Desktop message deletion

[English](legacy-deletion-writer.md) | [简体中文](legacy-deletion-writer.zh-CN.md)

## Failure and scope

A default legacy recorder writes under a short archive lock. Deleting a message
group promotes it to a session writer for the rest of that session. Closing a
window can leave this writer alive. On full shutdown the trusted ACP child used
to seal even a temporary lease. The next default recorder skipped acquisition.
A second deletion conflicted, while an ordinary append could invalidate the
seal and block archive or removal. This concerns local Qwen Code Desktop
sessions. Editing via rewind alone does not acquire this deletion lease.

## Lifecycle

- Drain accepted writes before closing. Release a temporary deletion lease
  on successful close, including parent disconnect. A failed handoff flush
  remains fenced. Required leases retain certified handoff. Managed logs
  retain their commit proof.
- On a trusted writable ACP resume, the presence of a fence selects normal
  lease acquisition before projection. Only the existing certified takeover
  path may accept a matching seal. Never infer ownership from presence.
  A resumed required writer participates in subsequent handoffs.
- Trusted ACP checks for known stale history before starting a turn.
  Under the archive lock, an older unleased recorder checks the primary
  and transition claim before appending. Deletion advances the archive
  generation before replacing the transcript. A previous recorder cannot
  append with a deleted parent even after the deleting writer exits.
  Unleased sessions without a fence keep their existing concurrency model.

## Older transcripts

An intact prefix does not authenticate subsequent records. The offline
[`recover-writer` procedure](../users/conversations-recovery.md#legacy-desktop-deletion)
requires an explicit review of both files and confirmation that all writers
are stopped. It accepts only a local, verifiably dead ACP owner, a schema 2
seal, a matching path and prefix containing a deletion anchor, and complete
same-session history with an appended user message. The 64 MiB transcript
limit bounds in-memory graph validation. Larger and ambiguous histories
require operator review.

The command reserves the transition claim before taking the archive lock,
backs up the transcript privately, rechecks identities and bytes, and moves
only the original seal into the backup. The transcript and session ID stay
in place. A crash leaving a claim requires operator inspection.

## Verification

Run the recorder, archive fence, recovery, writer lease and ACP tests. Drive
two deletions across full Tauri restarts, then continue and check per-session
archive and removal receipts. Generate each old state with a pre-fix runtime.
Verify exact takeover or byte-preserving offline recovery, and rejection of
live owners, changed prefixes, torn records and stale approvals.
