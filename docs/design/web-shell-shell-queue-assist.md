# Web Shell Shell Queue and Path Assist

[English](web-shell-shell-queue-assist.md) | [简体中文](web-shell-shell-queue-assist.zh-CN.md)

## Problem and goals

When the Web Shell composer is in `!` shell mode, three efficiency gaps make command work harder than it needs to be:

1. Shell commands submitted while a turn is still streaming are stored in a hidden ref queue. The user gets one toast and then cannot see, cancel, or edit queued commands, even though normal queued prompts already have a visible queue with per-item actions.
2. `@` path completion is disabled outright in shell mode, so users must type workspace paths from memory even though the file provider already indexes files and directories.
3. After commands have been submitted, recalling an earlier command requires arrow-key history navigation (desktop) or the touch editing row, and the input must be empty with no visible shortcut.

This slice closes those three gaps without changing shell-mode entry/exit rules, the `!` queue drain order, the shell output rendering, or daemon capabilities beyond the additive `shell` field advertised by `GET /capabilities`. The goals are:

- Show queued `!` commands in the existing queued prompt panel with clear shell styling, individual delete, and click-to-edit behavior.
- Enable only the workspace files/directories provider for `@` while `shellModeRef.current` is true, and insert plain shell-safe relative paths on both CodeMirror and the touch textarea instead of AI attachment tags.
- Show up to five recent unique shell history commands as a compact strip when shell mode is active and the input is empty; clicking a command fills the input for editing and focuses it, without executing it.

## Current state

- `App.tsx` stores pending shell commands in `queuedShellCommandsRef` and drains them FIFO when streaming returns to idle. Runtime stop, session switch, cancel, and drain cancellation drop the queue with toasts, but the queue itself has no UI state.
- `QueuedPromptDisplay` renders only `QueuedPrompt` rows. `ComposerStatusStack` forwards its props, and `App.tsx` mounts it only when `prompts.length > 0` or a live goal is present.
- `useAtMentionMenu.ts` returns `false` from `refresh` whenever `shellModeRef.current` is true. `useComposerCore.ts` also rejects the touch at-menu editor in shell mode through `getTouchAtEditor`.
- `useComposerCore.ts` exposes `shellHistory` internally and `useRemoteInputHistory` syncs workspace-shared shell history when shell mode is entered, but no component reads recent shell history commands.

## Scope boundaries

- In scope: `App.tsx` queue state wiring, `QueuedPromptDisplay` unified shell rows, `useAtMentionMenu` shell-mode provider filtering and path insertion, `useComposerCore` shell-history exposure and touch at-menu gating, one thin mount of a history quick strip in `ChatEditor.tsx`, and the additive daemon-capabilities `shell` host-shell advertisement used for platform-correct quoting (existing `shellModeEnabled` capability wiring remains out of scope).
- Out of scope: `AddMenu.tsx`, `ChatEditor.tsx` mode chip/add-menu layout, shell-mode entry/exit/backspace/full-width `!`/paste/`oneShotShellMode` logic, daemon `shellModeEnabled` capability wiring, `packages/sdk-protocol/**`, `UserShellMessage.tsx`, `MessageItem.tsx`, and `managed-session-messages.ts`. Those belong to sibling slices S1 and S2.
- No new backend routes are added; all history data comes from existing local and workspace-shared `shellHistory`.

## Proposed solution

### Visible queued `!` commands

Add `packages/web-shell/client/hooks/use-queued-shell-commands.ts`:

- `useQueuedShellCommands` owns a ref-backed FIFO list of `{ id, command }` entries and publishes a reactive `queuedCommands` snapshot. It exposes stable `enqueue`, `takeAll`, `dropAll`, `remove`, and `getCount` callbacks so async drain code keeps synchronous ref semantics while the UI renders from state.
- `useEditQueuedShellCommand` checks that a mounted editor exists before removing anything from the queue, expands a collapsed mobile composer, saves the current composer draft to the active input history (prompt or shell), and fills the editor with either the bare command (when already in shell mode) or `!command` (otherwise), then focuses the editor. It never submits or executes the command; a missing editor leaves the queue untouched.

`App.tsx` replaces `queuedShellCommandsRef` with this hook while preserving every existing transition: runtime stop, logical session switch (with the lazy-creation exemption), cancel, drain generation cancellation, and FIFO draining after idle. `QueuedPromptDisplay` accepts optional `shellCommands`, `onShellCommandDelete`, and `onShellCommandEdit` props. Shell rows render inside the same container as normal queued prompts, marked by a visible `!` badge and the command text, with a localized edit action and delete action whose accessible names include the command. `App.tsx` includes `queuedShellCommands.length` in the panel mount condition and in `hasComposerDraft` for the collapsed mobile composer.

### Shell-mode `@` path completion

`useAtMentionMenu.ts` keeps the full provider list in its ref but computes active provider views per refresh: when `shellModeRef.current` is true, only the built-in `files` provider is active. The upload item is filtered out of file results in shell mode, and all provider lookup, fallback, and category logic uses the filtered list so sessions, extensions, MCP resources, and custom providers stay hidden.

On accept in shell mode, `useAtMentionMenu.ts` resolves a plain relative path from `targetPath` or from the item's `@` insertion text (covering glob results without `targetPath`), preserves leading and trailing path spaces by stripping only the single separator space that `@` insertion text appends, and calls `editor.replace` directly with no composer tag and no `prepareFileReference`. Directory items insert a trailing-slash path instead of descending into the directory; file insertions append a trailing space for command composition. `packages/web-shell/client/hooks/shell-path-escape.ts` keeps ordinary safe paths bare (`packages/web-shell/client/App.tsx`), prefixes `./` for paths starting with `-`, and quotes paths containing spaces or shell metacharacters with the daemon host's shell contract: POSIX `'\''` single-quote escaping for bash, doubled single quotes for PowerShell, and doubled double quotes for cmd.exe. For `cmd`, paths containing paired `%VAR%` references are refused rather than quoted (the menu closes without replacing the query), because `cmd.exe` expands `%...%` even inside double quotes and mirrors core `escapeShellArg`'s cmd contract. The daemon advertises the shell its command executor resolves (`bash`, `powershell`, or `cmd`) through the additive `GET /capabilities` `shell` field; when that field is absent (an older daemon), Web Shell keeps shell-mode `@` path completion closed, preserving the pre-existing behavior instead of guessing a quoting contract. `useComposerCore.ts` removes the shell-mode rejection from `getTouchAtEditor` and threads the advertised shell kind into the menu so desktop and mobile paths converge on the same accept branch.

### Shell history quick strip

`useComposerCore.ts` exposes `shellHistoryQuickItems` and `fillShellHistoryCommand`. Quick items are memoized with `selectShellHistoryQuickCommands` (newest-first, trimmed, deduplicated, capped at five) only while shell mode is enabled and active and the composer has no content. A revision counter bumped from `useRemoteInputHistory`'s `onHistoryChanged` is the memo invalidation token that refreshes remote-synced history, while local history updates are observed on the next composer render. `fillShellHistoryCommand` calls the existing `setText` and focuses the editor; shell-mode drafts saved through `saveCurrentDraftToHistory` go to shell history and remote input history with kind `shell`.

`packages/web-shell/client/components/composer/ShellHistoryQuickStrip.tsx` plus its CSS module renders the recent commands as compact horizontal scroll pills on desktop and 44px-min-height touch targets on mobile. `ChatEditor.tsx` mounts it once inside the composer content before the input row, gated by shell mode, empty content, and non-empty commands, passing the localized translator.

## Design decisions and rationale

- **Keep ref and state in one hook:** the drain loop, session switch, and cancel paths rely on synchronous queue snapshot semantics. Keeping the ref as the source of truth and publishing copies to state avoids races while making the queue visible and individually mutable.
- **Insert plain text, never tags:** shell commands are sent through the shell lane, not as AI file references. Bypassing composer tag creation also avoids triggering `prepareFileReference` or attachment chips in shell mode.
- **Filter at refresh, not at provider construction:** shell mode can toggle during a composer session. Filtering the provider view list at refresh keeps one provider cache and avoids duplicate provider instances.
- **Click fills and focuses instead of executing:** a queued command edit and a history recall are both text-editing actions. Requiring an explicit send prevents accidental execution of risky commands; edits save the existing draft to the active input history before replacing the composer text.
- **Match the host shell's quoting contract:** the daemon executes `!` commands with its resolved platform shell, so the daemon advertises that shell additively and the client mirrors the core escaping rules instead of assuming POSIX on Windows hosts.
- **Thin ChatEditor mount:** all data selection and mutation logic stays in the composer hook and small utility modules, keeping `ChatEditor.tsx` and `App.tsx` net growth within the repository size ratchet.

## Constraints and risks

- Shell-mode path completion only lists workspace-relative paths; absolute paths and `~` expansion are deliberately not generated.
- Quoting mirrors the daemon-advertised shell (`bash`, `powershell`, or `cmd`) through the additive `shell` capability field; when the field is absent, Web Shell leaves shell-mode `@` path completion closed rather than guessing a quoting contract. cmd paths containing paired `%VAR%` references are refused (menu closes without insertion) because cmd.exe expands them inside double quotes. Leading `-` paths are prefixed with `./`, directory insertions end with `/`, and file insertions end with one separator space.
- Shell commands queued while streaming still drain FIFO when idle; the visible queue clears each command batch as it starts executing, preserving existing ordering and cancellation semantics.
- When deleting the last queued shell command or editing it back into the input, the panel hides once the queue becomes empty; editing first saves the current draft to prompt or shell input history, then replaces the composer text with the queued command and focuses for edits.
- The history strip only shows in shell mode with empty content, so it does not compete with active typing or attachments; remote-synced changes invalidate its memoized snapshot through the revision bump.

## Validation plan

- Unit tests: `shell-path-escape.test.ts` (bare safe paths, spaces, metacharacters, bash/PowerShell/cmd quotes, paired-% cmd refusal, leading-dash guard, leading/trailing spaces, directory slash, trailing space), `use-queued-shell-commands.test.tsx` (FIFO, single remove, take/drop counts, draft save before edit fill, missing editor leaves queue intact, edit fill in and out of shell mode), `QueuedPromptDisplay.shell-queue.test.tsx` (unified rendering, badge, command-bearing accessible names, localized actions, empty state), `useAtMentionMenu.shell-mode.test.tsx` (files-only providers, upload hidden, bare/quoted/cmd/glob insertion, edge spaces, directory slash insertion, touch editor, missing-shell-capability close and stale-accept close), `ShellHistoryQuickStrip.test.tsx` (dedupe/order/cap, rendering, click, all locale catalogs), `useComposerCore.shell-at.dom.test.tsx` (touch shell `@` accept with an advertised shell, closed menu without one, and quick-history fill), and the input-history sync suite (remote shell-sync quick items, shell draft save, daemon-advertised shell quoting).
- Existing tests touched: `useAtMentionMenu.test.tsx` updated for files-only shell mode, the daemon capabilities test pins the advertised `shell`, and the App fixture/App shell-queue test covers the real queued row delete/edit wiring; `ChatEditor`, `useComposerCore`, `i18n`, and related DOM suites must remain green.
- Gates: `npm run build`, `npm run typecheck`, targeted Vitest, incremental ESLint, `scripts/ts-file-size-ratchet.mjs`, and the diff-scoped test file size guard.

## Acceptance criteria

- Queued `!` commands are visible alongside ordinary queued prompts, individually removable, and clickable to edit in the input; drain order, cancel, session-switch clearing, and runtime-stop clearing remain unchanged.
- In shell mode with an advertised host shell, typing `@` shows only workspace file/directory results, upload and non-path providers are hidden, and selecting a file or directory inserts a host-shell-quoted plain relative path (with directory slash or file separator space, edge spaces preserved, leading-dash guard) with no AI chip on both desktop and mobile; without an advertised shell, shell-mode `@` completion stays closed.
- In shell mode with an empty input and existing local or shared shell history, up to five deduplicated recent commands appear as clickable pills with 44px mobile targets; clicking fills and focuses the input without submitting.
- All new user-visible strings exist in EN, zh-CN, zh-TW, ru, and ar catalogs; both design documents are linked and aligned.

## Status and open questions

Implemented in this PR on branch `feat/web-shell-bang-queue-assist`. No open design questions; follow-up UX polish for shell mode entry, output rendering, and capability gating is owned by sibling slices S1 and S2.
