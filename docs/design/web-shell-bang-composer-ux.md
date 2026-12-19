# Web Shell `!` shell-command composer UX

[English](web-shell-bang-composer-ux.md) | [简体中文](web-shell-bang-composer-ux.zh-CN.md)

## Problem and current behavior

The composer can enter shell mode by typing `!`, but the entry is not
discoverable on desktop, the mode has no clear visual state, and the mode chip
is a non-interactive `!` glyph. More importantly, the daemon host never passed
the `session_shell_command` capability into the composer, so the shell entry
appeared even when a daemon had not enabled session shell commands. The input
state machine also leaked shell mode across session/workspace switches, kept
`!` literal in mobile typing, allowed `!!cmd` while already in shell mode, and
only exited automatically after one command when the host explicitly enabled
`oneShotShellMode`.

## Proposed solution

Gate shell mode on the daemon capability `session_shell_command`. The daemon App
and ChatPane pass `shellModeEnabled` from the advertised features and set
`oneShotShellMode: true` to match the Managed host. When the capability is
absent (including older daemons that advertise no features), the composer hides
the shell entry and keeps `!` as ordinary text. The same capability boolean is
threaded into the existing queued-prompt command classifier and pending-welcome
prompt check so `!ls` stays insertable prose when shell commands are unsupported.

Add a “Run command” entry to the desktop Add menu and align the mobile Add menu
with the same terminal icon, action label, and one-line description, plus the
`!` shortcut hint on desktop. While shell mode is active, both menus show the
selected/exit state and hide incompatible items (attachments/upload, file
references, sessions, skills, extensions, MCP, BTW, Plan, Workflow, Live voice,
and the mobile slash-command palette), keeping the shell toggle and input
history available.

Replace the static `!` prefix with an interactive mode chip: `!` glyph, short
label, a clickable `×` exit button, a tooltip with the working directory when
available, a desktop `Esc / Backspace to exit` hint, focus handoff when the
chip unmounts, and a 44px touch target on mobile. Shell mode gives the composer
frame a warning-accent border/background and switches the input to the
monospace font.

Fix the input state machine:

- Empty-input `Backspace` exits shell mode in both CodeMirror and the mobile
  textarea only after staged attachments and removable tags have been cleared.
  `Escape` exits shell mode on both backends with a non-empty draft as well.
- Switching session or workspace resets shell mode to `false`; materializing a
  session id for an already-open draft does not reset it.
- Mobile typing and paste mirror desktop entry: empty `!` (half-width or
  full-width after IME composition) enters shell mode without inserting the
  bang; a single-line pasted command starting with `!` or `！` strips the bang
  and enters shell mode; leading bangs typed or pasted while already in shell
  mode are stripped instead of producing `!!cmd`; a select-all bang
  replacement is swallowed without losing the draft.
- A multi-line paste beginning with `!` stays ordinary prose in normal mode.
  In shell mode its leading bang is stripped while the newlines are preserved;
  the composer marks the submit as shell mode so the host dispatches the
  multi-line command, while unmarked multi-line `!` drafts stay on the prompt
  path. Shell submits with staged attachments are refused with a notice, and
  ChatPane refuses shell submits while a turn is active.
- The headless helper `shell-mode-input.ts` keeps the transitions pure and
  testable; `useComposerShellModeInput.ts` owns the DOM/CodeMirror wiring.

## Decisions and scope

The capability check follows the existing `features.includes(...) === true`
convention, so missing or older capability lists degrade to disabled rather
than showing a command entry that the daemon will reject. Mobile input changes
still use the controlled textarea contract and update the DOM value/caret in the
same transition.

This slice owns the composer entry, visual state, chip, menu alignment,
capability gating, input state machine, and the minimal capability-aware
command classification for existing queued/welcome prompt surfaces. Shell
message rendering (`UserShellMessage`, `MessageItem`,
`managed-session-messages`, and `packages/sdk-protocol`) belongs to slice S2;
queued shell command execution, new queue display features, `useAtMentionMenu`,
and history shortcuts belong to slice S3 and are not added here.

Affected files under `packages/web-shell/client` include `App.tsx`,
`components/ChatPane.tsx`, `components/ChatEditor.tsx`,
`components/ChatEditor.module.css`, `components/composer/AddMenu.tsx`,
`components/composer/ShellModeChip.tsx`,
`components/composer/ShellModeChip.module.css`,
`components/composer/shell-mode-input.ts`,
`hooks/useComposerCore.ts`, `hooks/useComposerShellModeInput.ts`, and the i18n
catalogs. Focused tests are added in separate files to keep existing oversized
suites within the file-size ratchet.

## Validation and acceptance criteria

- With a daemon advertising `session_shell_command`, shell mode is available;
  without it, no shell menu entry or chip is shown and `!` behaves as text.
- Daemon App and ChatPane pass `oneShotShellMode: true`; a submitted shell
  command exits shell mode, while an explicit `oneShotShellMode: false` keeps it.
- Desktop and mobile Add menus show the same Run command label/description/icon
  and hide incompatible entries in shell mode; the shell row reflects active
  exit state.
- The chip shows the cwd tooltip and desktop exit hint, exits on click, hands
  focus off when unmounted, and carries the mobile 44px target marker.
- Half-width and full-width `!`, leading-bang paste, shell-mode multi-line
  paste, select-all bang handling, double-bang prevention, empty Backspace
  (after attachment removal), Escape exit on both backends, session/workspace
  reset, attachment refusal, and one-shot submission are covered by focused
  unit and DOM tests.
- `npm run build && npm run typecheck`, focused vitest, lint, i18n catalog
  checks, and the file-size guards pass. Real before/after screenshots are
  captured on desktop and mobile and attached to the PR.

## Open questions

None for this slice. The message-card, queue, and history follow-ups are
tracked by slices S2 and S3.
