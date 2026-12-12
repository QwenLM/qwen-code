# Hooks CLI and TUI Management

[English](hooks-cli-tui-management.md) | [简体中文](hooks-cli-tui-management.zh-CN.md)

Status: implemented in this change (PR 3 of the hooks management split).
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

### Enforcement boundary on the current base

The base revision does not read `hooks.disabled` anywhere. Core lists
`disabled` in `HOOKS_CONFIG_FIELDS` only so the registry skips it as a non-event
key; the only switch core honours today is the top-level `disableAllHooks`.
Per-hook enforcement is PR 1's change to `packages/core/src/hooks/**`.

This change therefore persists the per-hook switch and reports the persisted
state. It does not claim a hook stopped running. A newly started process reads
its `disableAllHooks` value, while saving it inside a running session reports
that a restart is required. `remove` also removes the definition from the
settings file and reloads an already-active hook registry.

## Goals

- A terminal user can list, diagnose, disable, re-enable and precisely delete
  hooks without opening an editor.
- A conversational user can do the same through `/hooks` subcommands, with the
  hook system reloaded in place.
- Both dialogs mark unhealthy hooks and let the user toggle one hook without
  leaving the dialog.
- Every write preserves the rest of the settings file: sibling hooks, unrelated
  keys, comments and formatting outside the modified event block, and entries
  an external tool injected.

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

PR 1, PR 2 and PR 3 implement the same three pieces so each builds and passes CI
on the base revision independently. After PR 1 lands, this change's local
helpers are replaced by re-exports from core; the contract below is what makes
that swap mechanical.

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

The key is computed from the resolved configuration, the same object the
registry runs, so an environment-expanded command keys identically in all three
changes.

### Persisted switches

- `hooks.disabled?: string[]` holds disabled hook keys or hook names. Entries
  are deduplicated with first-seen order preserved. The lists of all scopes are
  unioned: an entry in any scope disables the hook.
- `disableAllHooks?: boolean` is the existing top-level switch.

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

The probe is static and local: it stats paths, it never spawns a process and
never issues a request.

## Proposed changes

### CLI-side contract module

Two new modules under `packages/cli/src/config/`:

- `hook-health.ts` owns `HookHealthStatus` and `inspectHookHealth`.
- `hook-management.ts` owns `computeHookKey`, the settings enumeration, the
  disabled-list union, target resolution, and the settings mutations.

Both are new files, so no existing large file grows.

#### Health probe

The probe is a verbatim local copy of the core change's implementation, so all
three surfaces give one hook the same verdict; once that change lands this
module becomes a re-export of its export.

For a command hook it inspects the command text and, in exec form, the arguments
joined to it:

1. A macOS-style path (`/Users/…` or `*.app/Contents/…`) anywhere in that text on
   a non-darwin platform: `broken` / `platform_path_mismatch`, whether or not the
   path exists. This is the reported failure and is checked first, because the
   existence probes would only see its symptom. Being broken rather than warning
   is what lets `disable --broken` catch it.
2. Exec form (`args` is an array): an absolute `command` that does not exist is
   `broken` / `missing_executable`; when `command` is an interpreter, its first
   absolute argument that does not exist is `broken` / `missing_script`.
3. Shell form: the first token, when absolute and missing, is
   `broken` / `missing_executable`. Then every interpreter token (`bash`, `sh`,
   `zsh`, `node`, `python`, `python3`, matched by basename) followed by an
   absolute token that does not exist is `broken` / `missing_script` — scanning
   the whole line, so `cd x && bash /abs/script.sh` is covered.
4. A command `timeout` that `isLegacyMillisecondHookTimeout` accepts:
   `warning` / `legacy_ms_timeout`, reusing core's threshold rather than
   restating it.
5. Otherwise `ok`.

Tokenisation honors single and double quotes, so a quoted absolute script path
with spaces is probed as one path. Only absolute paths are probed: a bare name is
resolved through PATH at run time, which a static read cannot decide. The probe
checks existence, not the executable bit.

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

The location is what makes deletion precise. Keys are computed from resolved
values, while a write must edit the raw file, and the two differ whenever a
`${VAR}` placeholder was expanded. Recording the position during enumeration
lets the mutation splice the raw block at the same position instead of trying to
match a key against unexpanded text.

Malformed definitions are skipped for display, mirroring the registry: a
non-event key, a non-array definition list, a definition without a `hooks`
array, and a hook without its type's required literal field.

#### Target resolution

`resolveHookTarget` accepts, in order:

1. an exact hook key;
2. a unique hook-key prefix;
3. a unique hook `name`.

More than one candidate at the first matching tier is an ambiguity error that
lists the candidates, never a silent pick. No candidate is a not-found error.
Exact key wins over prefix, so a name that happens to be a prefix of another
hook's key cannot shadow the key the user pasted.

#### Mutations

- Disabled-list edits read the scope's raw `hooks.disabled`, add or remove
  entries, and write the list back through `settings.setValue`, which merges
  only that path into the file and preserves comments and formatting outside the
  modified event subtree. The edited event array may be re-serialized normally.
  An empty
  result removes the key rather than writing `[]`.
- Enabling removes both the key entry and the name entry for that hook, because
  either form disables it. It then reports any other scope whose list still
  disables the hook, so a union that survives the edit is not reported as
  success.
- `remove` splices one hook out of the raw definition at the recorded location,
  drops the definition when its `hooks` array becomes empty, and drops the event
  key when its definition list becomes empty. Sibling hooks, sibling definitions,
  unrelated event keys and every other settings key are untouched. System-scope
  hooks are refused with an explanation, because that file belongs to the
  administrator.
- `disableAllHooks` is written as an explicit `true` or `false` at the chosen
  scope.

All writes go through the raw `originalSettings` block, never the resolved one,
so an expanded secret is never written back to disk. State matching still uses
resolved entries. To enable a hook, each raw placeholder is paired with its
resolved counterpart, so a placeholder that currently resolves to its key or
name is removed while unrelated placeholders retain their literal text. Every
scope write is followed by an atomic reread that restores this resolved view
before another toggle or remaining-scope check. A failed reread is surfaced as
an error after the successful write; it must not turn a later toggle into the
opposite operation or erase the fact that settings were saved.

### `qwen hooks` subcommands

`packages/cli/src/commands/hooks.tsx` becomes a yargs parent that requires a
subcommand, following the `sessions` and `mcp` parents. The subcommands live in
`packages/cli/src/commands/hooks/`:

| Command                                                         | Behaviour                                                                                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `list [--broken] [--json]`                                      | Every settings-scope hook with key, source, event, matcher, enabled state and health. `--broken` keeps only broken/warning. |
| `doctor [--json]`                                               | Health summary across scopes, one line per finding, and a copy-pasteable disable command for each broken hook.              |
| `disable <target> [--scope user\|workspace] [--broken] [--all]` | Add the resolved key, every broken key, or set `disableAllHooks: true`.                                                     |
| `enable <target> [--scope user\|workspace] [--all]`             | Remove the key and name entries, or set `disableAllHooks: false`.                                                           |
| `remove <target> [--scope user\|workspace]`                     | Delete one hook from the settings file that defines it.                                                                     |

`--scope` defaults to `user` for the switch commands, because the user file is
writable regardless of folder trust and the disabled lists are unioned. For
`remove` the scope is optional and defaults to the scope that defines the hook,
searching user then workspace; an explicit scope restricts the search.

`--json` writes one JSON object per line to stdout, and notes go to stderr, so a
pipeline never receives prose. Human output sanitizes hook-derived text before
it reaches the terminal, following the `sessions list` precedent.

The JSON text escapes DEL, C1 and the U+2028/U+2029 line separators. Its
decoded keys, matchers and other strings remain unchanged while raw controls
never reach the terminal or split JSONL records. Each row also carries
`trusted`. An untrusted workspace hook is listed for management with
`enabled: false`, `disabledReason: "untrusted-workspace"` and `trusted: false`;
its health remains a read-only diagnosis.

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
interactive mode, listing otherwise. It gains `doctor`, `disable` and `enable`
with the same target syntax as the CLI. Each mutation writes the settings, then
calls the existing `reloadHooksFromSettings` and reports the outcome as a
message. Hook definitions reload in place only when a HookSystem is already
active. On this base, the global `disableAllHooks` value is read-only after Config
initialization, so saving it does not mutate the running switch. An inactive
HookSystem or a mismatch between that running value and the saved one produces a
visible restart-required error rather than claiming a completed reload. A
higher-precedence `disableAllHooks: false` is reported separately, as is a reload
failure after a successful write.

`/hooks doctor` suggests the complete target as a JSON string, and the command
parser decodes that quoted argument rather than splitting it on whitespace.
Repeated spaces, embedded quotes and escaped controls therefore survive the
round trip. This preserves identity inside slash commands instead of introducing
a new shell-quoting convention. A missing Config reports that the write was
saved but no reload could run, rather than claiming the definitions reloaded.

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
untrusted folder, and the union means the entry disables a project or system
hook just the same. Enabling removes both key and name forms from the user and
workspace lists. Administrator-owned scopes are never edited; if one still
disables the hook, the notice names the remaining scope instead of claiming an
enable. Session hooks are not toggleable: they are registered in memory by a
skill or the SDK and have no settings entry to persist.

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

Ink records toggle intents, then runs them from the commit that includes the
latest selection instead of invoking persistence with a target captured by the
old render. A batch keeps every request and runs it in order; older async
completions cannot overwrite the newest notice or row state. A later navigation
that leaves no valid hook target cancels the pending action rather than acting
on a hidden row.

OpenTUI reads the live cursor ref after a held-arrow burst, rather than the
index captured by the old render. Like Enter, it also re-checks that this live
cursor belongs to the currently painted selection window; a burst must not
commit a hook the user has not seen. Both dialog owners assign a generation
to each toggle; an older
async completion cannot overwrite the latest notice or refresh its rows with a
stale result. A reload failure after persistence explicitly says the hook was
saved instead of mislabelling the whole toggle as a failed write.

## Design decisions and rationale

- **Local contract helpers instead of waiting for core.** The three changes must
  each build on the base revision. Duplicating roughly a hundred lines of key
  and health logic for one release is cheaper than serialising the three PRs,
  and the swap to core exports is a re-export once PR 1 lands.
- **Persisted state, not a runtime claim.** Because core does not read
  `hooks.disabled` on this base, messages and markers describe the persisted
  switch. Claiming a hook stopped running would be false until PR 1 lands.
- **Location-based deletion instead of key matching.** Keys are derived from
  resolved values; the file holds raw values. Position is the only identity that
  survives both readings.
- **Union semantics for the disabled lists.** It lets a user disable a system or
  extension hook from their own file, which is the only file they can write.
- **`platform_path_mismatch` is always broken on a foreign platform.** The
  reported pain is macOS hooks on Linux. Classifying them as a warning would hide
  them from `disable --broken`, which is the one command that fixes the reported
  case, and a path that happens to exist here still does not make the hook
  portable.
- **Symmetric writable-scope handling.** Disabling always goes to the user scope,
  while enabling clears the user and workspace entries rather than appending a
  contradictory user entry when the hook is disabled only in workspace settings.
  A remaining administrator entry is surfaced, not edited or hidden.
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

- **Per-hook disable is inert until PR 1 lands.** Mitigated by wording that
  reports the persisted switch, and by stating the dependency in the PR body and
  the recommended merge order.
- **Two enforcement points after PR 1.** None: this change adds no enforcement,
  so core remains the single place that decides whether a hook runs.
- **Position-based deletion against a concurrently edited file.** The enumeration
  and the write happen in one command invocation against one loaded settings
  object. A concurrent external writer is the same exposure every settings write
  in the CLI already has.
- **Quote-aware but not shell-aware tokenisation.** The probe splits on
  whitespace honoring quotes, and does not interpret shell syntax such as
  variable expansion or subshells. It only ever stats absolute paths it finds, so
  an unexpanded path can be missed; the macOS-path rule is deliberately textual
  and reports broken even when such a path exists here.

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
- `/hooks doctor|disable|enable` report a clear result and reload the hook system.
- Both dialogs show health markers and toggle a hook with `d` or Space, with
  Escape and Enter behaviour unchanged.
- No test touches the real `~/.qwen`.

## Open questions

- Whether `doctor` should also report extension and session hooks in the
  standalone CLI. They are not writable there, so this change leaves them to the
  dialogs and to `/hooks` in session.
- Whether the TUI toggle should offer a scope choice once PR 1's core enforcement
  makes the workspace list observable at runtime.
