# Agent Team Restart Restore

[English](2026-12-17-agent-team-restart-restore.md) | [简体中文](2026-12-17-agent-team-restart-restore.zh-CN.md)

## Problem statement

An ACP child process is short-lived: when the host reloads or resumes a
session, the child restarts and every teammate that ran inside it is gone.
The team file survives on disk, but nothing re-binds it to the new process,
so the session observes three failures at once.

- `task_list` answers "No active team" even though the leader still owns one.
- Unread teammate reports sit in the leader inbox with no consumer.
- `team_create <name>` refuses with `unread-mail`, wedging the name until the
  directory is deleted by hand.

## Current state

`team_create` persists `leadSessionId`, `leadAgentId`, `leadPid`, `members`
and `createdAt` in `~/.qwen/teams/<name>/config.json`. Only the ACP entry
points have a path that could re-bind that file, and before this design they
did not take it. Ownership was decided from `leadPid` alone, so a recycled PID
made an unrelated process look like the previous leader.

## Goals

- Restore leader ownership of a persisted team after an ACP child restart.
- Keep unread teammate reports deliverable to the new manager.
- Release in-progress tasks owned by teammates that died with the old process.
- Refuse to take over a team another live process still leads.
- Leave a legacy team file usable without requiring a migration step.

## Scope boundaries

- Leader-side recovery only. Teammates are not resurrected: they ran inside
  the dead process and have no state to resume.
- The TUI and headless lifecycles keep their existing behaviour.
- No cross-machine or cross-user recovery; ownership is per global Qwen dir.
- Teammate tool approval bridging is covered by the delivery path, not here.

## Proposed solution

`reattachTeamForSession(config)` runs from the ACP load/resume entry points and
returns `null` whenever it must not act.

1. **Candidate scan** — read every team file and keep the one whose
   `leadSessionId` equals the current session id, whose `name` matches its
   directory, whose `leadAgentId` is a string, whose `members` is an array and
   whose `leadPid` is a positive number. Among several matches, take the
   largest `createdAt`; a missing or non-finite `createdAt` counts as `0`.
2. **Name lock** — `tryAcquireTeamOwnershipLock(teamName)` takes
   `~/.qwen/team-locks/<teamName>` with `proper-lockfile`: `retries: 0`,
   `stale: 5000`, and an `onCompromised` handler that aborts the controller.
   A locked name yields `null` instead of waiting.
3. **Byte-identity re-read** — re-read `config.json` under the lock and compare
   it with the bytes inspected during the scan. Any difference means another
   writer won; return `null`.
4. **Ownership decision** — `owned_elsewhere` when `leadPid` differs from the
   current pid and `isSameProcess(leadPid, leadProcStart)` still holds.
5. **Cleanup** — for each member, release its tasks with
   `unassignTeammateTasks(teamName, agentId ?? name)` and clear its inbox with
   `clearInbox`, skipping names that are not already sanitized. Each step
   checks the abort signal, and the member list stays on disk until every step
   succeeds so a later attempt can retry.
6. **Second byte-identity re-read** — cleanup awaits several times, so compare
   the file bytes once more before writing.
7. **Atomic rewrite** — write `leadPid: process.pid`,
   `leadProcStart: readProcStartToken(process.pid)` and `members: []` through
   `atomicWriteJSON`. The leader inbox is untouched, so unread reports survive.
8. **Manager start** — construct the `TeamManager`, call
   `startRecoveredLeaderInboxPolling()` and publish it on the config.

## Design decisions and rationale

- **Byte-identity re-reads instead of a version field.** Two re-reads bracket
  the multi-await cleanup without adding a schema field that every writer would
  have to maintain. Any external rewrite is detected, including one that
  restores the same logical content.
- **Persist `leadProcStart` next to `leadPid`.** `readProcStartToken` reads
  `/proc/<pid>/stat` field 22 together with the boot id, so a recycled PID
  cannot impersonate the previous leader.
- **Degrade conservatively for legacy files.** `isSameProcess(pid, null)`
  falls back to a liveness check, so a file without `leadProcStart` can still
  be refused as `owned_elsewhere`. Refusing is recoverable; stealing a live
  team's ownership is not.
- **Keep the roster until cleanup succeeds.** Releasing tasks and clearing
  inboxes can fail midway. Writing `members: []` first would destroy the only
  record of what still needs releasing.
- **Release by `agentId ?? name`.** A roster written by an older build may
  lack `agentId`; falling back to the name keeps later reattaches working.
- **Clear only sanitized inbox names.** `sanitizeName(member.name) === member.name`
  is required before touching the filesystem, so a crafted roster cannot reach
  outside the team directory.
- **Never retry the lock.** `retries: 0` keeps session load fast; a team that
  another process holds is reported, not waited on.

## Constraints

- `proper-lockfile` semantics: the lock is advisory and expires after the 5s
  stale window.
- `readProcStartToken` returns `null` off Linux and when `/proc` is
  unavailable, which turns the PID-reuse guard off on those platforms.
- `packages/core/src/**` is a maintainer-gated area.

## Risks

- **Non-Linux platforms lose the PID-reuse guard.** A recycled PID on macOS or
  Windows is treated as the previous leader, so the team is reported
  `owned_elsewhere` rather than reattached.
- **Cleanup longer than the stale window.** A slow filesystem can outlive the
  5s lock; the second byte-identity re-read and the abort signal are the
  remaining protection.
- **Expired-report notices for a recovered team.** `onExpired` calls
  `sendMessage`, which resolves the recipient through `teamFile.members`, and a
  recovered team writes `members: []`. The notice throws, `fireAndForget` only
  logs it, and the sender is never told. This is a known gap, not fixed here.

## Validation plan

- Unit tests in `reattach-team.test.ts`: byte-identity abort, lock refusal,
  PID reuse, cleanup failure keeping the roster, legacy files without
  `leadProcStart`, members without `agentId`, unsanitized names.
- Integration: ACP load and resume entry points reach the reattach path.
- Mutation probes: restore each guard in turn and confirm the matching test
  turns red, then revert and confirm it turns green again.

## Acceptance criteria

- After an ACP child restart, `task_list` reports the recovered team.
- Unread teammate reports reach the leader through the new manager.
- A team led by another live process is never taken over.
- A legacy team file without `leadProcStart` is handled without throwing.
- Concurrent `team_create` reclaim cannot produce two leaders.

## Open questions

- Should the expired-report notice for a recovered team write straight to the
  mailbox with `writeMessage` instead of `sendMessage`?
- Should `/clear` persist the rotated `leadSessionId` before switching the id,
  so a crash cannot leave the team bound to an abandoned session?
