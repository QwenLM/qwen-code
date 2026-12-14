# Web Shell `!` Command Result Card Overhaul

[English](2026-12-14-web-shell-user-shell-card.md) | [简体中文](2026-12-14-web-shell-user-shell-card.zh-CN.md)

Status: implemented on the `feat/web-shell-user-shell-card` branch (slice S2 of
the Web Shell `!` command UX series).

## Problem and baseline behavior

One user shell execution (`!cmd`) was projected as three disconnected pieces:

1. The normalizer synthesized a plain user text block with `$ cmd` on
   `user_shell_command`.
2. A `user_shell` block was created only when `shell_output` arrived, so
   no-output commands (`git add .`, `touch foo`) had no command/result card at
   all.
3. `user_shell_result` was normalized into an isolated English `status` row
   (`Shell command exited with code X`), and the card itself hard-coded a green
   `✓`, ignored `cwd`, clamped output in a fixed `max-height: 200px` scroll box,
   and offered no copy/rerun/edit/terminal actions.

Managed sessions appended `Timed out` / `Exit code: N` / truncated labels into
the output text instead of carrying structured fields, so Daemon and Managed
cards could not render the same status presentation.

## Goals and scope boundaries

### In scope

- **Protocol projection (`packages/sdk-protocol`)**: create one running
  `user_shell` block on `user.shell.command` with `command`, `cwd`, and
  `startedAt`; append streamed `user.shell.output` chunks in place; settle the
  same block on the new `user.shell.result` event with `status`
  (`completed` / `failed` / `aborted` / `timed_out`), `exitCode`, `signal`,
  `aborted`, `timedOut`, `completedAt`, and `durationMs`. No synthetic `$ cmd`
  user bubble and no isolated status row.
- **Bridge metadata (`packages/acp-bridge`)**: include `timedOut` on published
  `user_shell_result` data so daemon timeouts are distinguishable from manual
  aborts.
- **Structured adapter fields (`packages/web-shell`)**: extend
  `DaemonUserShellMessage` with optional `status`, `exitCode`, `aborted`,
  `timedOut`, `truncated`, `durationMs`, and pass them through from transcript
  blocks and from Managed `user_shell` events instead of concatenating labels
  into `output`.
- **Card UI and actions (`UserShellMessage`)**: real status glyphs/badges
  (spinner + Stop while running, green `✓` for exit 0 or legacy history,
  red `✗` + exit-code badge for failures, amber badges for aborted/timed out),
  compact `cwd` with full path in `title`, line-threshold folding with an
  expand/collapse toggle while preserving the
  `data-transcript-render-mode='document'` full-expansion contract, and quick
  actions for copying command/output, rerunning, editing the command back into
  the composer, opening the web terminal when available, and cancelling a
  running command.
- **Compatibility and downstream consumers**: legacy `user_shell` blocks without
  `status`/`exitCode` remain renderable; standalone `user.shell.output` events
  still create compatible blocks. Verify turn splitting, message deletion,
  trajectory filtering, transcript export, and assistant feedback attribution.

### Out of scope

- Composer `/` and `!` menu entries, shell mode toggling, and capability gating
  (sibling slice S1: `AddMenu.tsx`, `ChatEditor.tsx`, `useComposerCore.ts`).
- Queued `!` command display and at-mention shell handling (sibling slice S3:
  `QueuedPromptDisplay.tsx`, `queuedShellCommandsRef`, `useAtMentionMenu.ts`).

## Design decisions, constraints, and risks

- **Single block, in-place settlement**: creating the block on command arrival
  means zero-output commands are still first-class cards, and later result
  fields do not reorder transcript rows. The reducer searches backwards for the
  latest running (or status-less legacy) `user_shell` block to settle, which
  also supports replayed logs that only carry output events.
- **Backward compatibility**: `status` is optional on the block and message;
  the card treats missing status/exit code as legacy success (`✓`). Normalized
  result events preserve explicit `false` booleans and `null` exit codes/signals
  when supplied.
- **Cancellation path**: `sendShellCommand` registers its AbortController under
  `getShellPromptKey(sessionId)`; `cancelShellCommand()` aborts that controller
  and turns the resulting abort into `{ exitCode: null, output: '', aborted: true }`
  instead of surfacing a failure notice. The bridge observes the closed response
  signal and aborts the underlying execution, publishing an `aborted` result.
- **Action wiring**: MessageList/MessageItem take one optional
  `userShellActions` object (`onRerunCommand`, `onEditCommand`,
  `onCancelCommand`, `onOpenTerminal`); App and ManagedSessionsPage build stable
  callbacks that fill or submit the composer. Frozen historical transcript views
  clear `userShellActions`.
- **File-size discipline**: helper logic stays inside existing modules without
  growing oversized files past the repository ratchets (`App.tsx` net growth is
  bounded, `transcript.ts` reuses its existing block helpers), and new tests live
  in focused sibling test files.
- **Risks**: collapsing long output could hide failures; the toggle shows an
  explicit expand affordance and document export mode always renders the full
  output. Clipboard failures on non-secure HTTP contexts surface the existing
  copy-failed fallback.

## Validation plan and acceptance criteria

1. **Protocol and reducer tests** (`packages/sdk-typescript/test/unit/transcript.user-shell.test.ts`):
   command creates a running block; streamed output appends to it; result
   settles `completed` / `failed` / `aborted` / `timed_out` with exit code and
   duration; zero-output commands settle normally; legacy output-only blocks
   still work.
2. **Adapter and Managed tests**
   (`packages/web-shell/client/adapters/transcriptToMessages.user-shell.test.ts`,
   `packages/web-shell/client/components/managed/managed-session-messages.test.ts`):
   structured fields pass through; Managed results carry status/exitCode/
   timedOut/truncated without rewriting output text; label changes still
   re-project cached projections.
3. **Component tests**
   (`UserShellMessage.test.tsx`, `MessageItem.user-shell.test.tsx`): status
   glyphs/badges in all five locales, cwd compact/full title, folding and
   document-mode full expansion, copy/rerun/edit/stop/terminal callbacks, and
   memo comparator refresh when structured fields change.
4. **Cancellation test** (`actions.shell-cancel.test.ts`): cancelling the active
   shell request aborts its signal and resolves as an intentional abort.
5. **Verification gates**: full `npm run build && npm run typecheck`, targeted
   SDK/Web Shell/CLI tests (including i18n parity, RTL CSS, MessageList DOM,
   export transcript, trajectory/deletion/feedback), and file-size gate checks.
