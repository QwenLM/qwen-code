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
  `user_shell` block on `user.shell.command` with `command`, `cwd`, `startedAt`,
  and the execution identity; append streamed `user.shell.output` chunks in
  place; settle the same block on the new `user.shell.result` event with `status`
  (`completed` / `failed` / `aborted` / `timed_out`), `exitCode`, `signal`,
  `aborted`, `timedOut`, `error`, `completedAt`, and `durationMs`. No synthetic
  `$ cmd` user bubble and no isolated status row.
- **Bridge metadata (`packages/acp-bridge`)**: include `timedOut` and a stable
  `executionId` across `user_shell_command`, shell output updates, and
  `user_shell_result`, so daemon timeouts and concurrent commands stay
  distinguishable. The timeout duration is exported as
  `SHELL_COMMAND_TIMEOUT_MS`, and the command result body carries `timedOut` so
  daemon timeouts survive the REST boundary. The SDK can send a validated
  caller-minted execution id on the shell request; the route forwards it to the
  bridge context and the bridge reuses it across command, output, and result
  events, falling back to a generated UUID for callers that omit it.
- **Structured adapter fields (`packages/web-shell`)**: extend
  `DaemonUserShellMessage` with optional `status`, `exitCode`, `signal`,
  `aborted`, `timedOut`, `truncated`, `durationMs`, `originatorClientId`,
  `executionId`, and `error`, and pass them through from transcript blocks and from Managed
  `user_shell` events (status/exitCode/aborted/timedOut/truncated; no duration
  claim for Managed) instead of concatenating labels into `output`.
- **Card UI and actions (`UserShellMessage`)**: real status glyphs/badges
  (spinner + Stop while running, green `✓` for exit 0 or legacy history with an
  accessible Completed label, red `✗` + exit-code badge for failures, amber
  badges for aborted/timed out), compact `cwd` with full path in `title`,
  line- or character-bounded folding with an expand/collapse toggle while
  preserving the `data-transcript-render-mode='document'` full-expansion
  contract, placeholders that follow document direction, and quick actions for
  copying command/output, rerunning without touching the composer draft,
  editing the command back into the composer after saving the draft history,
  opening the web terminal for failed or timed-out runs when available, and
  cancelling only a running command owned by this client and matching its
  command identity. Split panes omit these actions because they have no shell
  dispatch of their own; a pane submit would route the literal `!cmd` to the
  model.
- **Compatibility and downstream consumers**: legacy `user_shell` blocks without
  `status`/`exitCode` remain renderable; standalone `user.shell.output` events
  without an execution id still create compatible blocks. Trajectory search
  indexes status (including the displayed `timed out` label) and exit code,
  settled and truncated shell block mutations keep `retainedBytes` aligned with
  the block estimate, trajectory labels/detail render them, terminal
  event projection prints the command and result outcome, copied transcripts
  append the same outcome line, and turn splitting, message deletion,
  transcript export, and assistant feedback attribution stay intact.

### Out of scope

- Composer `/` and `!` menu entries, shell mode toggling, and capability gating
  (sibling slice S1: `AddMenu.tsx`, `ChatEditor.tsx`, plus the existing
  `useComposerCore.ts`; this slice only adds the small `editShellCommand`
  handle method required by the card's Edit action).
- Queued `!` command display and at-mention shell handling (sibling slice S3:
  `QueuedPromptDisplay.tsx`, `queuedShellCommandsRef`, `useAtMentionMenu.ts`).

## Design decisions, constraints, and risks

- **Single block, in-place settlement**: creating the block on command arrival
  means zero-output commands are still first-class cards, and later result
  fields do not reorder transcript rows. Output and result events match their
  command by execution identity; output carrying an unknown execution id is
  dropped rather than attributed to another command, legacy events without
  identity fall back to the latest running (or status-less legacy) output
  block, and result settlement scans past already-settled blocks so
  out-of-order concurrent results do not drop an earlier running card.
  Truncating output at the text cap marks the block `truncated: true`, which
  the adapter projects to the card.
- **Backward compatibility**: `status` is optional on the block and message;
  the card treats missing status/exit code as legacy success (`✓`). Normalized
  result events preserve explicit `false` booleans and `null` exit codes/signals
  when supplied.
- **Cancellation path**: `sendShellCommand` registers each concurrent shell
  command under its own slot key derived from `getShellPromptKey(sessionId)`
  with its AbortController, command identity, and client-minted execution id;
  active-prompt checks scan all shell slots for the session.
  `cancelShellCommand(command, executionId)` aborts the exact execution when an
  id is supplied, falls back to aborting only the first matching trimmed
  command slot for legacy cards, and turns the intentional abort into
  `{ exitCode: null, output: '', aborted: true, timedOut: false }`. The card
  offers Stop only when the block is running and its `originatorClientId`
  matches the acting client, and passes `block.executionId` through
  `onCancelCommand` when present. The bridge observes the closed response
  signal and aborts the underlying execution, publishing an `aborted` result
  with `timedOut: false`.
- **Action wiring**: MessageList/MessageItem take one optional
  `userShellActions` object (`clientId`, `onRerunCommand`, `onEditCommand`,
  `onCancelCommand`, `onOpenTerminal`). App rerun invokes the existing direct
  shell submission path instead of consuming the composer, so drafts and
  staged attachments survive. Edit calls the composer handle's
  `editShellCommand`: it saves the current draft to the prompt or shell history
  bucket, clears staged top tags plus staged images/files, exits history-browse
  state, enters shell mode when available (falling back to a `!command` prefix
  when shell mode is disabled), and replaces the text with the command, so
  shell intent is carried by state and the `!` never falls behind a tag block. ManagedSessionsPage runs shell
  commands directly for rerun, edits through the same handle, exposes
  `onOpenTerminal` only when both the terminal capability and provider exist,
  and gates shell card actions on `composerVisible`. ChatPane panes
  deliberately omit actions because they have no shell dispatch, and frozen
  historical views clear `userShellActions`.
- **Accessibility and presentation**: completed cards expose a visually hidden
  localized Completed label (not only an `aria-hidden` glyph); localized
  placeholders do not force LTR; the signal detail row uses the localized
  `shell.result.signal` key; action labels use foreground text while hovering
  Stop preserves the danger color; the running spinner respects
  `prefers-reduced-motion`; and long single lines are bounded by a character
  cap in addition to the 12-line threshold.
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
   settles `completed` / `failed` / `aborted` / `timed_out` with exit code,
   signal, error, and duration; zero-output commands settle normally; legacy
   output-only blocks still work; concurrent commands keep separate blocks,
   both result orders settle correctly by execution id, unknown execution-id
   output is dropped, over-cap output marks the block truncated, and terminal
   event/block text includes command, outcome, and precedence; `retainedBytes`
   stays equal to the block estimate after settle, truncation, and a late first
   `eventId` on both execution-id and legacy output paths.
2. **Bridge test** (`packages/acp-bridge/src/executeShellCommand-timeout.test.ts`):
   fake-timer timeout publishes `timedOut: true` and an execution identity on
   command/output/result events, normal completion publishes `timedOut: false`,
   and caller abort publishes `timedOut: false` with `aborted: true`.
3. **Adapter and Managed tests**
   (`packages/web-shell/client/adapters/transcriptToMessages.user-shell.test.ts`,
   `packages/web-shell/client/components/managed/managed-session-messages.test.ts`,
   `packages/web-shell/client/components/managed/ManagedSessionsPage.user-shell.test.tsx`):
   structured fields pass through (including signal/error/originator/truncated);
   Managed results carry status/exitCode/timedOut/truncated without rewriting
   output text or carrying duration; label changes still re-project cached
   projections; actions are omitted when the managed composer is not visible,
   rerun does not consume the composer, edit calls `editShellCommand`, and
   Open in terminal appears only with terminal capability plus provider.
4. **Component and App tests**
   (`UserShellMessage.test.tsx`, `MessageItem.user-shell.test.tsx`,
   `AppUserShellActions.test.tsx`, `actions.shell-cancel.test.ts`,
   `useComposerCore.input-history-sync.dom.test.tsx`,
   `UserShellMessage.css.test.ts`): status glyphs/badges and derived states in
   all five locales, accessible Completed status, localized signal detail,
   cwd compact/full title, line- and character-bounded folding, document-mode
   full expansion, copy/rerun/edit/stop/terminal callbacks with owner and
   command-identity checks, concurrent shell cancellation isolation, preserved
   drafts/attachments on rerun, prompt-mode and shell-mode draft history on
   edit with staged tags cleared, same-text cancellation identity tests at the
   action/card/route/SDK layers, all-matching-rule hover/reduced-motion CSS
   contracts, and ChatPane omitting actions.
5. **Trajectory and copy tests** (`filterTrajectory.test.ts`,
   `TrajectoryDetail.test.tsx`, `TrajectoryPanel.test.tsx`,
   `copyTranscript.test.ts`): user_shell status/exit code searchable and
   rendered in the inspector/row label and copied transcript output.
6. **Verification gates**: full `npm run build && npm run typecheck`, targeted
   SDK/Web Shell/CLI tests (including i18n parity, RTL CSS, MessageList DOM,
   export transcript, trajectory/deletion/feedback), and file-size gate checks.
