# Hooks CLI and TUI Management

[English](hooks-cli-tui-management.md) | [简体中文](hooks-cli-tui-management.zh-CN.md)

Status: landed in main via #19965 (squash `f6aeb5b4db6e`, 2026-12-13); PR 3 of the hooks management split.
Date: 2026-12-11.

## Problem statement

A hooks block copied from another machine keeps failing long after it stopped
being useful. The reported case is a Linux daemon whose user `settings.json`
carries macOS-only command hooks: the interpreter path does not exist, the hook
has no `name`, an external client re-injects the block after it is deleted, and
an `async` hook degrades into an `Unknown error` line on every shell call.

Three surfaces exist today and none of them lets the user act on that:

- `qwen hooks` is a stub. It writes one debug line and exits with status 0, so
  a terminal user gets no listing, no diagnosis and no way to switch a hook off.
- The in-conversation `/hooks` command opens a dialog in interactive mode and
  prints a grouped listing otherwise. It has no `doctor`, `disable` or `enable`
  subcommand.
- Both hook dialogs (Ink and OpenTUI) are read-only browsers. They say so in
  their own footer text and tell the user to edit `settings.json` by hand.

The gap is therefore not visibility but agency: the user can see a broken hook
and still has to hand-edit JSON, guess which of several identical-looking
entries is the failing one, and avoid disturbing the rest of the block.

## Current state

- `packages/cli/src/commands/hooks.tsx` registers `commandMetadata.hooks` and
  exits immediately from its handler.
- `packages/cli/src/ui/commands/hooksCommand.ts` owns the interactive dialog
  return, the non-interactive listing, and `reloadHooksFromSettings`, which
  re-reads the user and workspace scopes atomically, re-resolves the hook fields
  exactly as startup does, and reloads the hook system.
- `packages/cli/src/ui/components/hooks/HooksManagementDialog.tsx` builds its
  rows from the user and workspace settings blocks, extension hooks and session
  hooks. `HandlerListBody.tsx` renders one row per hook; `HookConfigDetailStep.tsx`
  renders one hook's fields.
- `packages/cli/src/ui/opentui/dialogs-hooks.tsx` builds its rows from core
  `buildHooksListing`, so it already carries the registry's real enabled state.
- Core exposes `isLegacyMillisecondHookTimeout` for the timeout unit warning and
  `describeHookConfig` for a one-line hook identity.

### Enforcement boundary after PR 1 (#19955) landed

PR 1 (`packages/core/src/hooks/**`) is now merged into `main`. Core consumes
`hooks.disabled` (with scope isolation: workspace `hooks.disabled` applies only
to project hooks, never across scopes to user, system, extension or ordinary
session hooks), honors per-entry `"enabled": false`, exposes `computeHookKey`
and `inspectHookHealth`, and supports hot-toggling `disableAllHooks` via
`Config.setDisableAllHooks` (fail-closed in bare, safe, and policy-locked
sessions).

Accordingly, this PR re-exports `inspectHookHealth` and delegates
`computeHookKey` directly to core rather than maintaining divergent local
copies. Standalone `qwen hooks` edits `settings.json` on disk (without claiming
live mutation of another already-running process), while `/hooks` and both
dialogs reload the active session in place and hot-apply `disableAllHooks` when
permitted. Per-entry `"enabled": false` is surfaced honestly as disabled across
CLI and TUI and is never falsely reported as re-enabled by clearing
`hooks.disabled`.

## Goals

- A terminal user can list, diagnose, disable, re-enable and precisely delete
  hooks without opening an editor.
- A conversational user can do the same through `/hooks` subcommands, with the
  hook system reloaded in place.
- Both dialogs mark unhealthy hooks and let the user toggle one hook without
  leaving the dialog.
- Every write preserves the rest of a current-schema settings file: sibling
  hooks, unrelated keys, comments and formatting outside the modified event
  block, and entries an external tool injected. A hand-written file that still
  needs schema migration is rewritten by the settings loader before the hook
  write runs, so its comments are not preserved.

## Scope boundaries

In scope: the standalone `qwen hooks` command and its subcommands, the `/hooks`
slash command, the Ink and OpenTUI hook dialogs, the shared CLI-side contract
module, locales, and tests.

Out of scope, owned by the sibling changes:

- `packages/core/src/hooks/**` (PR 1): runtime enforcement of `hooks.disabled`,
  the per-entry `enabled: false` form, async hook error resilience.
- `packages/cli/src/serve/**` and `packages/web-shell/**` (PR 2): daemon
  management routes and the Web Shell dialog.

Also out of scope for the standalone CLI: extension hooks and session hooks.
Neither lives in `settings.json`, so there is no file for the CLI to write.
The dialogs still show their health, because they already enumerate them.

## Shared contract

Now that PR 1 is in `main`, `packages/cli/src/config/hook-health.ts` re-exports
core's `inspectHookHealth` directly and `packages/cli/src/config/hook-key.ts`
delegates `computeHookKey` to core's implementation so CLI, TUI and core share a
single source of truth.

### Stable hook key

```
v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>
```

`canonicalJson` depends on the hook type only, never on display fields:

| Type       | Canonical JSON                                                           |
| ---------- | ------------------------------------------------------------------------ |
| `command`  | `{"type":"command","command":…}` plus `"args":…` when `args` is an array |
| `http`     | `{"type":"http","url":…}`                                                |
| `prompt`   | `{"type":"prompt","prompt":…}`                                           |
| `function` | `{"type":"function","id": id ?? name ?? "unknown"}`                      |

For a settings-backed command, the digest uses the original command spelling
and raw arguments at that definition's recorded position. Explicit raw argument
and `commandForDisplay` fields supplied by the settings/core boundary remain
compatible; resolved values are only fallbacks. Consequently an environment
change or a write/reload cycle preserves the persistent key while health
inspection and registry identity still see the resolved invocation. No v1 key
is migrated to a different digest. Conditional fields such as `if`, `onFailure`,
`env`, `shell` and `timeout` are excluded by the existing v1 alias contract;
a key does not assert physical-definition equality. Registry identity folds
duplicate runtime entries and associates a display row with the same source
entry, but it can omit fields such as `timeout`. For deletion and shared-alias
checks, keep every valid raw definition separately from the registry-collapsed
display rows and compare a canonical JSON representation of the complete raw
hook plus its definition metadata, so a timeout-only sibling inside the same
group or across scopes cannot be hidden or silently selected. Both dialogs and
the CLI obtain settings-backed keys through the same raw-aware association;
when a runtime row no longer matches any current settings entry, association
returns no match rather than borrowing another surviving hook's key.

### Persisted switches

- `hooks.disabled?: string[]` holds disabled hook keys or non-empty hook names.
  Entries are deduplicated with first-seen order preserved. Effective scopes are
  unioned with core's scope isolation: `System`/`SystemDefaults`/`User` entries
  govern all hooks, whereas `Workspace` entries govern only `Project` hooks and
  `trustGated` project skill hooks.
- Per-entry `enabled?: false` disables a single definition directly in its block.
- `disableAllHooks?: boolean` is the top-level switch (hot-toggleable via
  `Config.setDisableAllHooks` when not bare, safe, or policy-locked).

### Read-only health status

```ts
interface HookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}
```

The probe is static and local: it checks path existence and text, never spawns
a process, never requires execute permission and never issues a request.

## Proposed changes

### CLI-side contract module

Three new modules under `packages/cli/src/config/`:

- `hook-key.ts` owns the stable identity, target resolution and alias policy.
- `hook-health.ts` owns `HookHealthStatus` and `inspectHookHealth`.
- `hook-management.ts` owns the settings enumeration, duplicate collapse, target
  disambiguation, and the settings mutations.

All are new files; the small `hook-key.ts` split keeps identity separate from
I/O and deletion behavior.

#### Health probe

`packages/cli/src/config/hook-health.ts` directly re-exports core's
`inspectHookHealth` and its result types from
`@qwen-code/qwen-code-core/hooks/hook-health.js`, so CLI `list`/`doctor`,
`/hooks doctor`, Ink and OpenTUI share one exact read-only diagnosis without
drifting from core.

For a command hook core inspects the command text and, in exec form, its
arguments:

1. A macOS-style `/Users/…` or `*.app/Contents/…` path in a **probed position**
   — the command head, an `env`-unwrapped executable, or a recognized
   interpreter's script argument — on a non-darwin platform: `broken` /
   `platform_path_mismatch`, whether or not the path exists. The match is
   anchored at command/argument boundaries; a Windows `C:/Users/...` or WSL
   `/mnt/c/Users/...` path is not mistaken for a macOS path. A macOS path
   carried only as a non-interpreter argument (e.g. `cat /Users/alice/notes.txt`)
   is not probed and stays `ok`. This check comes first because a later
   existence probe would only see the symptom.
2. Exec form (`args` is an array): an absolute `command` that does not exist is
   `broken` / `missing_executable`. For an interpreter, its first non-option
   argument after recognized flags and their values, when absolute and missing,
   is `broken` / `missing_script`. Inline-code forms do not probe later tokens.
3. Shell form: the first token, when absolute and missing, is
   `broken` / `missing_executable`. It also scans interpreter tokens (`bash`,
   `sh`, `zsh`, `node`, `python`, `python3`), including those after shell
   command boundaries, while respecting options and inline-code arguments.
4. A command `timeout` for which core's `describeHookTimeout` reports the
   legacy-milliseconds source: `warning` / `legacy_ms_timeout`. This includes
   numeric strings, so the diagnose and run paths cannot disagree on the form.
5. Otherwise `ok`.

Tokenisation honors single and double quotes, backslash escapes and shell
operator boundaries, so a quoted absolute script path with spaces is one path
rather than falsely constructed fragments. Only absolute paths are probed: a
bare name is resolved through PATH at run time, which a static read cannot
decide. The probe checks existence, not the executable bit.

The timeout check applies to command hooks only, matching the helper's own
documented scope; for `http` and `prompt` a large value is seconds, not a legacy
millisecond reading.

#### Enumeration

`collectManagedHooks(settings)` walks three settings scopes and returns one row
per hook plus the merged `disableAllHooks` value:

| Scope       | Source block                    | Removable |
| ----------- | ------------------------------- | --------- |
| `System`    | `settings.getSystemHooks()`     | no        |
| `User`      | `settings.getUserHooks()`       | yes       |
| `Workspace` | workspace scope's `hooks` block | yes       |

Each row carries its key, event, matcher, source, scope, resolved config,
display text, health, disabled state, and its position within that scope's event
list (definition index, hook index).

For commands, the key prefers the raw spelling, while health inspection and
registry identity use the resolved view. The recorded position links both views
to the same definition and lets a write splice the corresponding raw block at
that position rather than trying to match an expanded key against the file's
unexpanded text.

Malformed definitions are skipped for display, mirroring the registry: a
non-event key, a non-array definition list, a definition without a `hooks`
array, and a hook without its type's required literal field.

#### Target resolution

`resolveHookTarget` accepts, in order:

1. an exact hook key;
2. a unique hook-key prefix;
3. a unique hook `name`.

An exact key identifies the persisted alias shared by the matching definitions.
A prefix or name requires exactly one candidate; otherwise resolution reports
ambiguity and lists the candidates. No candidate is a not-found error. Exact key
wins over prefix, so a name that happens to be a prefix of another hook's key
cannot shadow the key the user pasted.

For deletion, an exact key must also identify one addressable definition among
the writable scopes. Different definitions in different scopes that share this
key require an explicit scope or a unique name; bucketed toggle/enable semantics
do not license silently deleting one of them. System/SystemDefaults definitions
are never edited, and an identical writable copy can be selected when one exists.

#### Mutations

- Disabled-list edits read the scope's raw `hooks.disabled`, add or remove
  entries, and write the list back through `settings.setValue`, which merges
  only that path into a current-schema file and preserves comments and
  formatting outside the modified event subtree. The edited event array may be
  re-serialized normally. An empty
  result removes the key rather than writing `[]`. A file that still needs
  schema migration is rewritten by the loader first, which drops its comments.
- A row's persisted state is read exactly as core's `isHookDisabledByList` reads
  it: the row's own key or its own non-empty name. A same-key sibling's name
  never makes this row read disabled and is never cleared on its behalf.
- Enabling removes the target's own key and name aliases that can safely target
  it. A name also used by a different key remains, since deleting it would
  silently re-enable that other definition. Runtime extension/session candidates
  also participate in shared-name protection; they never become settings
  definitions to delete. The standalone `qwen hooks enable` and `qwen hooks
remove` cannot enumerate those runtime hooks, so they prune only key-form
  entries and report a surviving name entry instead of deleting it. Any
  surviving scope is reported rather than claiming a completed enable.
- `remove` splices one hook out of the raw definition at the recorded location,
  drops the definition when its `hooks` array becomes empty, and drops the event
  key when its definition list becomes empty. Sibling hooks, sibling definitions,
  unrelated event keys and every other settings key are untouched. System-scope
  hooks are refused with an explanation, because that file belongs to the
  administrator.
- `disableAllHooks` is written as an explicit `true` or `false` at the chosen
  scope.
- An untrusted workspace's `hooks.disabled` is excluded from the effective union
  and never edited by automatic toggles or orphan cleanup.
- Because `hook-approvals` excludes non-executable `hooks.disabled` metadata
  from the project-hook approval hash, editing `hooks.disabled` in a trusted
  workspace preserves an existing `approved` state without rewriting
  `hookApprovals.json`. External on-disk edits to hooks or `env`, as well as
  `pending` and `rejected` blocks, remain gated and are never auto-approved.
- Removal suggestions only fall back to a hook `name` when it is non-empty, does
  not start with `-`, and resolves via `resolveHookTarget` to that exact
  definition rather than being shadowed by an exact key or prefix match.

All writes go through the raw `originalSettings` block, never the resolved one,
so an expanded secret is never written back to disk. State matching still uses
resolved entries. To enable a hook, each raw placeholder is paired with its
resolved counterpart, so a placeholder that currently resolves to its key or
name is removed while unrelated placeholders retain their literal text. Every
scope write is followed by an atomic reread that restores this resolved view
before another toggle or remaining-scope check. A readback failure keeps the
fact that settings were saved and does not silently reverse the write. Interactive
mutations still invoke their reload callback after such a failure; a saved write,
a readback failure and a later reload failure are distinct outcomes.

### `qwen hooks` subcommands

`packages/cli/src/commands/hooks.tsx` becomes a yargs parent that requires a
subcommand, following the `sessions` and `mcp` parents. The subcommands live in
`packages/cli/src/commands/hooks/`:

| Command                                                         | Behaviour                                                                                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `list [--broken] [--json]`                                      | Every settings-scope hook with key, source, event, matcher, enabled state and health. `--broken` keeps only broken/warning. |
| `doctor [--json]`                                               | Health summary across scopes, one line per finding, and a copy-pasteable disable command for each broken hook.              |
| `disable <target> [--scope user\|workspace] [--broken] [--all]` | Add the stable v1 key, every broken key, or set `disableAllHooks: true`.                                                    |
| `enable <target> [--scope user\|workspace] [--all]`             | Remove the key and name entries, or set `disableAllHooks: false`.                                                           |
| `remove <target> [--scope user\|workspace]`                     | Delete one hook from the settings file that defines it.                                                                     |

`--scope` defaults to `user` for the switch commands, because the user file is
writable regardless of folder trust and the disabled lists are unioned. For
`remove` the scope is optional when it identifies one writable definition
unambiguously. An explicit scope restricts both the search and the deletion.
Distinct same-key definitions in different scopes must first be narrowed by
`--scope` or a unique name.

`--json` writes one JSON object per line to stdout, and notes go to stderr, so a
pipeline never receives prose. Human output sanitizes hook-derived text before
it reaches the terminal, following the `sessions list` precedent.

The JSON text escapes DEL, C1, the U+2028/U+2029 line separators and bidi controls. Its
decoded keys, matchers and other strings remain unchanged while raw controls
never reach the terminal or split JSONL records. Each row also carries
`trusted`. An untrusted workspace hook is listed for management with
`enabled: false`, `disabledReason: "untrusted-workspace"` and `trusted: false`;
its health remains a read-only diagnosis. The standalone `enabled` value is a
settings projection, not a promise that a pending-approval project hook executes;
workspace rows explicitly carry `approvalState: "not-evaluated"`. The interactive
listing and registry provide the finer runtime approval state for an active
session. Persisting an individual `hooks.disabled` key is not a new CLI-side
execution filter; PR 1 owns invocation filtering.

Disable suggestions use `escapeShellArg` for ordinary shell syntax. When a Bash
key contains C0, DEL or C1 terminal controls, an ANSI-C `$'…'` form uses byte or
Unicode escapes so evaluating the suggestion recovers the exact key without
emitting controls. PowerShell combines backtick escapes for backticks, double
quotes and interpolation with fixed `[char]` expressions for controls, avoiding
both raw controls and pwsh-only syntax. There is no safe way to paste
controls as a cmd argument, and NUL cannot appear in native process argv on any
shell, so `doctor` reports those as requiring manual settings editing instead of
printing an invalid command; their JSON `disableCommand` is `null`. Ambiguous-
target candidate hints use the same command-argument helper and mark an
unrepresentable key as not pasteable instead of suggesting its display projection. Keys containing `%` or `!` are also refused for cmd, because cmd can expand variables even inside double quotes and would pass a different key.

Exit codes: 0 on success, 1 on a not-found, ambiguous or refused target and on a
write failure. `doctor` exits 0 even when it reports broken hooks; the report is
the product, and a non-zero status would break `doctor --json | jq`.

### `/hooks` subcommands

`hooksCommand.ts` keeps its current behaviour for a bare `/hooks`: dialog in
interactive mode, listing otherwise. It gains `doctor`, `disable`, `enable` and
`remove`, with the same target syntax as the CLI. `remove` accepts
`--scope=user|workspace` in either `--scope value` or `--scope=value` form and
refuses ambiguous full-key deletion. Each mutation writes the settings, then
calls the existing `reloadHooksFromSettings` and reports the outcome as a
message. A scope readback failure is still followed by this reload callback.
When the running `Config` allows hot `disableAllHooks` transitions,
`reloadHooksFromSettings` applies `setDisableAllHooks` in place (including
lazily initializing a `HookSystem` when transitioning from `true` to `false`).
In bare mode, safe mode, policy-locked sessions, or sessions that remain without
an active `HookSystem`, mutations never alter project-hook approval state or
emit approval prompts, and report a restart-required error instead of claiming
a completed reload. A higher-precedence `disableAllHooks: false` is reported
separately, as is a reload failure after a successful write.

`/hooks doctor` suggests the complete target as a JSON string, and the command
parser decodes that quoted argument rather than splitting it on whitespace.
Repeated spaces, embedded quotes and escaped controls therefore survive the
round trip. This preserves identity inside slash commands instead of introducing
a new shell-quoting convention. When a suggestion is rendered through Inline
Markdown, its code fence is chosen so it does not occur in the key, preventing
backtick runs or emphasis markers from changing the copyable target. A missing
Config reports that the write was saved but no reload could run, rather than
claiming the definitions reloaded.

An unknown subcommand returns the usage line instead of falling through to the
dialog, so a typo is visible.

The reload routine moves out of the command into a shared config module, so the
command and both dialogs reload through exactly one implementation.

### Dialog upgrades

Both dialogs gain, for every hook they already list:

- a health marker (`[broken]` / `[warning]`) with the reason on the detail view;
- the persisted enabled/disabled state, labelled with its cause;
- a toggle on the selected hook, bound to `d` and to Space, with the footer hint
  naming the key and the file it writes.

The Ink dialog toggles from the handler list and the hook detail view. The
OpenTUI dialog toggles from its handlers step and its detail step. Navigation,
Enter and Escape behaviour are unchanged.

Disabling from a TUI writes the user scope: that file is writable in an
untrusted folder, and user `hooks.disabled` governs project, user, system and
extension hooks alike (whereas workspace `hooks.disabled` applies only to
project hooks, matching core's scope isolation). Enabling removes every safe key
and name alias from the effective writable scopes for that hook's source (user
and trusted workspace for project hooks; user only for user, system and
extension hooks), preserving aliases required by another distinct key. The
`/hooks enable` subcommand clears the same effective writable scopes and honors
a session's workspace-settings-write ban by leaving that scope untouched and
naming it as surviving. Hooks
disabled directly via `"enabled": false` in their definition are reported as
such and cannot be re-enabled by editing `hooks.disabled`. Administrator-owned
scopes are never edited; if one still disables the hook, the notice names the
remaining scope instead of claiming an enable. Session hooks are not toggleable:
they are registered in memory by a skill or the SDK and have no settings entry
to persist.

After a toggle the dialog recomputes its rows from the settings it just wrote,
so the marker reflects the new state without closing the dialog. Both dialogs
call one shared toggle helper, so they write the same scope, reload the same
way and report the same outcome.

The OpenTUI detail view already carries the registry's own status field, so the
persisted switch is labelled by its config key rather than adding a second
status row. Health and disabled-list membership are memoized on the listing, not
re-probed synchronously on every selection keypress. In a handler row the
registry's disabled reason wins; the persisted switch is shown only for a row the
registry still runs. The toggle key is consumed only when the current step has a
hook row to act on.

Ink resolves the selected target from the live cursor for each keypress and
retains it with that request. A single-flight gate drains queued writes in order,
so multiple move/press pairs cannot repeatedly act on the last row. Leaving the
selection view advances a view generation; a subsequent ordinary `d` in the
same burst cannot start a write against the hidden hook.

OpenTUI reads the live cursor ref after a held-arrow burst, rather than the
index captured by the old render. Like Enter, it also re-checks that this live
cursor belongs to the currently painted selection window; a burst must not
commit a hook the user has not seen. Both dialog owners assign a generation
to each toggle. Every persisted toggle bumps the listing refresh token so the
rows re-read the settings, while only the notice is generation-guarded: an
older async completion cannot overwrite the latest notice. A reload failure
after persistence explicitly says the hook was saved instead of mislabelling
the whole toggle as a failed write.

## Design decisions and rationale

- **Single source of truth with core.** Now that PR 1 (#19955) is merged into
  `main`, `hook-health.ts` re-exports core's `inspectHookHealth` and
  `hook-key.ts` delegates `computeHookKey` to core, eliminating cross-package
  drift while keeping CLI-owned settings mutations modular.
- **Honest process and enforcement boundaries.** Standalone `qwen hooks` writes
  settings on disk and does not claim live mutation of another running process;
  interactive `/hooks` and both dialogs reload the active `HookSystem` in place
  and apply `Config.setDisableAllHooks` when permitted.
- **Location-based deletion instead of key matching.** Command identity prefers
  the raw spelling; health and execution use resolved values. The definition
  position ties those projections to the same raw file entry. Distinct writable
  definitions sharing a key must be narrowed instead of silently deleting one.
- **Scope-isolated union semantics for `hooks.disabled`.** User-scope entries
  can disable system, extension, user, or project hooks from the file the user
  owns; workspace-scope entries govern only project hooks (and `trustGated`
  project skill hooks), matching core's security boundary.
- **`platform_path_mismatch` is always broken on a foreign platform.** The
  reported pain is macOS hooks on Linux. Classifying them as a warning would hide
  them from `disable --broken`, which is the one command that fixes the reported
  case, and a path that happens to exist here still does not make the hook
  portable.
- **Scope-aware writable handling.** Disabling from TUI writes to the user scope;
  enabling clears the effective writable scopes for that hook's source (user and
  trusted workspace for project hooks; user only for user/system/extension hooks).
  A remaining administrator entry or per-entry `"enabled": false` is surfaced,
  not edited or hidden.
- **`doctor` exits 0 with findings.** The report is the deliverable; a non-zero
  exit would make the JSON form unusable in a pipeline.

## Constraints

- No change under `packages/core/src/hooks/**`, `packages/cli/src/serve/**` or
  `packages/web-shell/**`.
- CLI production code imports core through subpaths, never the package root.
- New modules are `kebab-case.ts`; no existing large file grows.
- The health probe performs no execution and no network access.
- Every test isolates its settings files in a temporary directory and never
  reads or writes the real `~/.qwen`.
- New test files stay under the diff-scoped size gate's advisory ceiling.

## Risks

- **Two enforcement points with core.** None: this change adds no CLI-side
  execution filter, so core remains the single place that decides whether a hook
  runs.
- **Standalone CLI edits vs. another running session.** Mitigated by wording in
  `doctor` and CLI help clarifying that standalone writes persist settings until
  an active session reloads or restarts.
- **Position-based deletion against a concurrently edited file.** The enumeration
  and the write happen in one command invocation against one loaded settings
  object. A concurrent external writer is the same exposure every settings write
  in the CLI already has.
- **The probe is intentionally not a shell evaluator.** It honors quotes,
  backslash escapes and command/operator boundaries and understands interpreter
  flags, including inline-code forms, but it does not expand variables, globs,
  command substitutions or heredocs. Unsafe-to-probe forms are left undiagnosed;
  it only checks existence of suitable absolute paths, and never executes them.
  A macOS-path mismatch remains a read-only textual diagnosis even when that
  path happens to exist on this host.

## Validation plan

- Unit tests for the key algorithm (all four types, exec form, matcher
  defaulting), the health probe (each code, exec and shell forms, an interpreter
  pair later in the line, severity precedence), enumeration, target resolution
  (exact, prefix, name, both ambiguity forms), and each mutation (dedup and
  order, external entries preserved, sibling hooks and secrets untouched,
  empty-definition cleanup, system-scope refusal).
- Unit tests for every CLI subcommand including `--broken`, `--all`, `--json`,
  ambiguity rejection and exit codes.
- Unit tests for the new `/hooks` subcommands, including the reload call and the
  write-succeeded-but-reload-failed path.
- Interaction tests for both dialogs: marker rendering, toggle writing the user
  scope, session hooks refused, and unchanged Escape/Enter navigation.
- `npm run build`, `npm run typecheck`, `npm run lint`, a Prettier check, the
  focused CLI unit tests, and `scripts/tests/ts-file-size-ratchet.test.js`.
- An end-to-end run of the built CLI against a temporary `QWEN_HOME` holding a
  macOS-path hook, a missing-script hook and a legacy-timeout hook.

## Acceptance criteria

- `qwen hooks list`, `doctor`, `disable`, `enable` and `remove` all work from a
  terminal, with JSON forms that parse.
- `qwen hooks doctor` names each broken hook and prints a disable command that
  works when pasted.
- `qwen hooks disable --broken` disables every broken hook in one call and
  leaves healthy hooks and unrelated settings keys untouched.
- `qwen hooks remove` deletes exactly one hook, keeps its siblings, and removes
  the definition when it becomes empty.
- An ambiguous prefix or name is refused with the candidate list.
- `/hooks doctor|disable|enable|remove` report a clear result and reload the
  hook system. A distinct same-key writer in another scope is not silently
  selected without an explicit scope or unique name.
- Both dialogs show health markers and toggle a hook with `d` or Space, with
  Escape and Enter behaviour unchanged.
- No test touches the real `~/.qwen`.

## Open questions

- Whether `doctor` should also report extension and session hooks in the
  standalone CLI. They are not writable there, so this change leaves them to the
  dialogs and to `/hooks` in session.
- Whether the TUI toggle should offer a scope choice now that core enforces the
  workspace `hooks.disabled` list for project hooks at runtime.
