# Hooks Core: Persistent Disable, Execution Resilience, and Static Health Diagnosis

[English](hooks-core-disable-and-resilience.md) | [简体中文](hooks-core-disable-and-resilience.zh-CN.md)

Status: implemented (PR 1 of the hooks management initiative, 2026-12-11).
Scope: `packages/core` hooks subsystem plus CLI config/schema wiring. The Web
Shell management UI (PR 2) and the CLI TUI management UI (PR 3) consume the
contract defined here; this document is their shared reference.

## Problem statement

On Linux daemon hosts, `~/.qwen/settings.json` accumulates hooks injected by
external tools or synced from macOS machines. Most of these entries have no
`name` field, reference macOS-only paths such as `/Users/...` or
`*.app/Contents/...`, and are rewritten into `hooks.<Event>` arrays every time
the external client restarts. Three gaps make this painful:

1. The only off switch is the top-level `disableAllHooks: true`, which disables
   every hook and historically required a process restart. The `disabled`
   field inside `hooks` was listed in `HOOKS_CONFIG_FIELDS` but never consumed,
   and `HookRegistry.setHookEnabled` is in-memory only and requires a `name`,
   so unnamed injected hooks cannot be addressed at all.
2. When an async command hook exits non-zero without printing anything (bash
   exits 127 for a missing script), `executeCommandHookInBackground` had no
   error object to report and degraded to `Unknown error`. Every occurrence
   was injected into the model context through `<qwen:async-hook-context>`
   with no deduplication, so each tool call repeated the same noise.
3. There was no static diagnosis telling the user a hook is broken before it
   runs, and no session-level protection against a hook that keeps failing.

## Current state (before this change)

- `HookRegistry` loaded every valid definition with `enabled: true`;
  `hooks.disabled` was skipped as a non-event key.
- `disableAllHooks` was a read-only `Config` field consulted at startup; the
  schema marked it `requiresRestart: true`.
- `AsyncHookRegistry.fail()` pushed one error message per failure, unbounded.
- `HooksListingRow` had no stable identity, no health information, and no
  auto-mute state.

## Goals

- Persistently disable individual hooks — including unnamed ones — across
  restarts and external rewrites, via a stable key or a name.
- Toggle `disableAllHooks` live without a process restart, fail-closed in
  every restricted mode.
- Make async hook failures diagnosable (exit code plus first stderr line) and
  stop identical failure notices from flooding the model context.
- Auto-mute repeatedly failing non-blocking hooks for the session, never
  touching blocking safety hooks.
- Expose read-only static health diagnosis on every listing row.

## Scope boundaries

- In scope: core hooks modules, `Config`, CLI `settingsSchema.ts`,
  `hook-settings.ts` passthrough verification, the CLI settings-watcher hot
  reload wiring, and the compile-forced exhaustive-switch case in the openTUI
  hooks dialog plus its i18n keys.
- Out of scope: Web Shell UI (PR 2), CLI `/hooks` TUI features (PR 3), any
  change to hook execution semantics for blocking hooks, and any network
  probing. Health diagnosis is local and read-only.

## Shared contract (PR 2 / PR 3 must align)

### Stable hook key

`packages/core/src/hooks/hook-key.ts` exports `computeHookKey`:

```
v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>
```

`canonicalJson` covers only execution-relevant fields:

- `command`: `JSON.stringify({ type: 'command', command, args })` when
  `Array.isArray(args)`, otherwise `JSON.stringify({ type: 'command', command })`.
- `http`: `JSON.stringify({ type: 'http', url })`.
- `prompt`: `JSON.stringify({ type: 'prompt', prompt })`.
- `function`: `JSON.stringify({ type: 'function', id: id ?? name ?? 'unknown' })`.

Cosmetic fields (description, statusMessage, timeout, name) do not change the
key. Command hooks in both exec and shell form hash their configured literal
executable and args (`commandForDisplay` / `argsForDisplay`, falling back to
the older command and args), so moving to another home directory does not
orphan a persisted key.
`isHookDisabledByList` matches a `hooks.disabled` entry against either the
stable key or the hook's non-empty `name`.

### Persistent disable fields

- `hooks.disabled?: string[]`, declared in `settingsSchema.ts` with
  `MergeStrategy.UNION` (a lower scope cannot re-enable what a higher scope
  disabled). `HOOKS_CONFIG_FIELDS` already lists `disabled`.
- Per-hook `enabled?: boolean` on `CommandHookConfig`, `HttpHookConfig`, and
  `PromptHookConfig` (default `true`). `false` keeps the hook configured but
  never executing.
- The registry consumes both at load; a persistent settings-driven disable has
  `enabled = false` and lists with `disabledReason: 'settingsDisabled'`, whereas
  an in-memory toggle uses `'registryDisabled'`.
- `HooksListingRow` gains `hookKey: string`, `health?: HookHealthStatus`, and
  `muteMessage?: string`; `HooksListingDisabledReason` gains
  `'settingsDisabled'` and `'autoMuted'`.

### Static health diagnosis

`packages/core/src/hooks/hook-health.ts` exports `inspectHookHealth` and:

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

Probes are filesystem existence checks and text inspection only — no hook is
ever executed. For command hooks (exec or shell form):

- `platform_path_mismatch` (broken): `/Users/` or `.app/Contents/` in an
  executable or interpreter-script position on non-darwin platforms (excluding
  URLs, Windows drive paths, unrelated command arguments, and comments). Checked
  first, because it is the root cause of the missing-file symptom. Even globbed
  macOS script paths (`bash /Users/alice/*.sh`) are reported without expansion
  or filesystem probing.
- `missing_executable` (broken): an absolute-path executable that does not
  exist (exec-form `command`, or the leading non-env-assignment word of a shell
  command segment). Exec-form hooks never apply shell-syntax filters, so a
  missing absolute binary with glob arguments (`--include=*.ts`) is still
  diagnosed.
- `missing_script` (broken): an absolute script path referenced by
  `bash/sh/zsh/node/python/python3` that does not exist, including quoted paths
  with spaces, positively known no-argument/fixed-arity flags (`bash -eu
/abs/script.sh`, `bash -o errexit`, `bash --noprofile --norc`, `python3 -u`),
  `env` / `env -S` wrappers, mid-command references (`cd x && bash
/abs/script.sh`), and exec-form interpreter args. The probe fails closed on
  any unrecognized interpreter or `env` flag (such as `bash --init-file`),
  unclosed quotes, dangling/newline redirections, heredocs, command/process
  substitutions, and unexpanded shell variables (`$VAR`, `${VAR}`), returning no
  path error rather than misclassifying healthy hooks.
- `legacy_ms_timeout` (warning): read via `describeHookTimeout`, including
  numeric-string legacy milliseconds, not only numeric `timeout` values.
- Shell globs/braces skip `existsSync` probing per probed path token (after the
  pure platform-path check, so `/missing-bin *.txt` still diagnoses
  `missing_executable` while `bash /opt/*.sh` skips probing), and heredocs /
  command or process substitutions skip probing altogether: runtime-only
  expansions are not safe to inspect statically, and command substitution must
  never run during a read-only diagnosis.

Non-command hooks report `{ status: 'ok' }`.

## Proposed solution (implemented)

### Registry consumption and reload semantics

`HookRegistry` UNIONs only the trusted system and user scopes' `disabled` lists
(via shared `collectDisabledHookEntries`). A project scope's entries are kept
separate and apply only to project hooks, never cross scope to user/system
hooks; extensions cannot contribute them at all. The approval hash includes only executable event definitions — stripping both
top-level `hooks.disabled` and nested per-hook `enabled` (safe because
`summarizeProjectHooks` displays every runnable hook regardless of `enabled`) —
so toggling a reviewed hook off or back on neither creates an approval subject
nor invalidates a previously reviewed command list. At
load, an entry is disabled when `enabled === false` or the corresponding list
matches it (agent-scoped ephemeral entries ignore the list but honor their own
`enabled`); non-boolean `enabled` values emit a validation warning. Reload
keeps three invariants:

- The in-memory enabled snapshot never re-enables a persistently disabled
  entry (the settings outrank the snapshot). Persistent-disable membership is
  tracked per entry object (`WeakSet`), so sibling entries sharing a name or
  lacking a name never collide across reloads.
- A disable that came from the settings is not snapshotted as an in-memory
  toggle, so removing the list entry re-enables the hook on the next reload.
  Follow-up UIs (PR 2 / PR 3) therefore edit settings (`hooks.disabled` or
  per-hook `enabled`) and reload to persist changes across reloads.
- A failed reload rolls back entries, the disabled list, and the persistent
  disable tracking together. Every entry uses full invocation identity for its
  in-memory reload snapshot, so `if` variants and same-named siblings do not
  alias even though they deliberately share the persistent v1 key. A unique
  named entry also falls back to its name when its content is edited on disk;
  that fallback is disabled whenever siblings share the name.

For session hooks, `SessionHooksManager.getAllSessionHooks(sessionId)` stays
unfiltered so listings and skill-hook dedup see `enabled: false` entries, while
execution accessors and the subagent container-execution guard
(`hasEnabledHostHooks`) check executable state (`enabled !== false` and
`!isSessionHookDisabledBySettings(entry)`, with `trustGated` controlling
project-scope matching). Listing/session status
uses the same `isSessionHookDisabledBySettings` predicate. HookSystem forwards
the lists on initialize and every reload. `HookSystem.setHookEnabled(nameOrKey,
true)` clears their auto-mute by name or stable key too (refusing entries
disabled by settings), and `Config.startNewSession`
clears the breaker, dedup signatures, missing-command warnings, and HTTP `once`
tracking on a real session transition (not for a same-id resume). The
ACP Session also rebinds a trusted transport-scoped invocation context to the
rotated Config id after `/clear`, so a later daemon prompt does not fail stale
id validation; a context belonging to another session is still rejected.

### Execution resilience

- `executeCommandHookInBackground` uses the sanitized single-line failure
  detail (`systemMessage`, stderr, stdout, or `Hook exited with code <N>`)
  instead of degrading to `Unknown error`, and records the outcome with the
  circuit breaker even when a repeated missing-command notice is suppressed.
- `AsyncHookRegistry` deduplicates failure notices by session + per-hook
  execution identity (`dedupKey`, falling back to the name) + message: the first
  occurrence reaches the model context, identical repeats stay in the debug log.
  Timeout warnings use the same path. `clearSession` forgets the session's
  signatures, and `HookSystem.reload()` clears all signatures so a reloaded hook
  that still fails reports a fresh error.
- `HookCircuitBreaker` (new module) mutes non-blocking command/http hooks for
  the session: immediately on deterministic missing errors (spawn `ENOENT`, or
  shell-form exit 127 when the hook's own leading executable does not resolve),
  or after 3 consecutive failures (configurable threshold). When a shell hook's
  own executable resolves (for example `bash audit.sh` failing inside with exit
  127), exit 127 counts as an ordinary failure toward the threshold and uses a
  message naming an invoked command rather than telling the user to fix a valid
  hook path. Successes clear the streak but never an active mute. Cancellations
  and synchronous exit-2 blocking outcomes are not operational failures (async
  exit-2 errors cannot block and still count). `HookEventHandler` filters
  already-muted hooks before progress/telemetry events and `if` checks, and
  `HookRunner.executeHook` defensively skips them with a bare success result
  (`output: undefined`) so muted hooks never fabricate `stopHookCount` or
  synthetic outputs; async outcomes are recorded when the background execution
  completes, not at launch.
- Fail-closed guard: any hook with `onFailure: 'block'` is never auto-muted,
  on any event, no matter how often it fails. Synchronous command and HTTP
  hooks on every blocking-capable event — all 8 events accepted by
  `onFailureNoEffectReason` (`PreToolUse`, `PostToolUse`, `PostToolBatch`,
  `UserPromptSubmit`, `UserPromptExpansion`, `PreCompact`, `PermissionRequest`,
  `TodoCreated`) plus `Stop`, `SubagentStop`, `PostToolUseFailure`, and
  `TodoCompleted` — are also exempt a priori even without `onFailure: 'block'`
  so transient failures can never pre-empt a deliberate `exit 2` or deny
  decision. Asynchronous command hooks cannot block and remain eligible on every
  event, and synchronous hooks on purely observational events (`Notification`,
  `SessionStart`, `SessionEnd`, `FileChanged`, etc.) remain eligible. On any
  eligible event, a key that returns a deliberate synchronous blocking decision
  is also protected until an explicit reset/reload; the blocking outcome clears
  the ordinary failure streak. Function and prompt hooks are likewise
  ineligible. Every lookup (`isMuted` / `getMuteState`) re-checks
  `isEligible(config, eventName)` and blocking history as defense in depth.
- Recovery: in today's CLI, the user-facing recovery path is reloading hooks
  (for example via `/hooks`), which calls `HookSystem.reload()` and resets the
  breaker plus async dedup signatures; the `autoMuted` message points directly
  to reloading hooks rather than promising an interactive button that ships in
  PR 2 / PR 3. Programmatically, `HookSystem.setHookEnabled(nameOrKey, true)`
  accepts either a hook's `name` or its stable `hookKey`, updates in-memory
  `entry.enabled`, and clears the matching entry's mute and dedup signature.
  Enabling a hook persistently disabled by settings is refused with a warning
  in both directions (the settings entry has to be removed and hooks reloaded),
  rather than temporarily overriding those settings and contradicting reload.

### Live disableAllHooks toggle

- `Config.setDisableAllHooks(disabled)` flips the field live and serializes
  concurrent calls. With an existing hook system, `HookEventHandler.executeHooks`
  and the `hasHooks*` fast paths consult `getDisableAllHooks()` on every event,
  so disabling stops execution immediately and re-enabling resumes it;
  FileChanged watch paths are refreshed for the new state.
- Before a lazy enable (when no HookSystem exists and none is initializing),
  both the interactive CLI's settings watcher and the daemon's `workspaceReload` replace the Config's
  captured hook maps with the current settings, then rebuild the approval
  subject from that same block and re-apply its saved hash-bound decision via
  `Config.setProjectHooksApproval()`. Approval of a new block can never
  authorize the stale startup block. An existing or initializing registry
  instead retains its reviewed definitions until the approval-aware `/hooks`
  reload; a global switch must not point new approval at an older running
  registry. `/hooks` itself records the current subject even during YOLO, so
  leaving YOLO cannot apply an older approval to the replacement block. An
  unapproved/pending subject stays withheld after enabling. The daemon applies
  this to its bootstrap Config, every in-progress session Config and published
  sessions, reading each session's own workspace settings rather than leaking
  the primary workspace's switch across workspaces. A final apply of freshly re-read workspace settings immediately before
  publication covers a reload that raced session creation; approval decisions
  also join an initializing HookSystem before reloading it. `runAcpAgent` also
  runs a `SettingsWatcher` over the bootstrap settings (disposed on managed
  shutdown, signals, and EOF) that re-reads fresh disk settings and calls the
  shared `applyHooksReloadToKnownConfigs` helper so daemon/ACP children hot-toggle
  `disableAllHooks` on disk edits without an explicit `workspaceReload` RPC.
- When startup skipped the hook system (`disableAllHooks: true`), enabling
  builds it through the same wiring as startup, preserving the startup
  `skipFileWatching` option and rolling back cleanly on initialization error or
  mid-flight shutdown. The MessageBus `HOOK_EXECUTION_REQUEST` subscription was
  extracted to `packages/core/src/config/hook-execution-bus.ts` so both paths
  share it verbatim (this also shrinks `config.ts` under the line-count
  ratchet).
- Restricted-mode requests are ignored under shell execution sandbox, bare mode,
  safe mode, the new `disableAllHooksLocked` policy flag (set by the CLI for
  read-only agent hosts and SSH workspaces), managed dispatchers, hook-skipping
  replay helpers, and during/after shutdown. Before initialization completes,
  the latest requested value already gates execution and is reconciled when
  startup succeeds, so a settings edit in that window is never dropped.
- The schema marks `disableAllHooks` `requiresRestart: false`;
  `registerDisableAllHooksHotReload` (CLI `hot-reload.ts`, wired in `llm.tsx`
  next to the MCP/modelProviders listeners) forwards the merged value on
  settings changes. Per-hook `hooks.disabled` edits apply on the next `/hooks`
  reload or session start — the watcher deliberately does not re-register
  project hooks, which must pass the approval gate.

### Listing surface

`buildHooksListing` computes `hookKey` for every row and only computes a
read-only `health` diagnosis when `includeHealth(config)` explicitly returns
true; omitted predicates skip probing, so the read-only dialog does no
filesystem work merely to display a list. ACP/daemon status accepts `includeHealth: true` on all three routes
(`GET /workspace/hooks`, `GET /workspaces/:workspace/hooks`, and
`GET /session/:id/hooks`) and forwards it through the ACP bridge and TypeScript
SDK clients (`DaemonClient` / `WorkspaceDaemonClient`), while ordinary status
calls remain probe-free. This keeps synchronous existence checks off
unexpanded and unrequested paths (important on network-backed filesystems).
It consumes the persistent list and per-hook `enabled` on the settings-only path, reads
unfiltered `getAllSessionHooks(sessionId)` so `enabled: false` session rows
remain visible as `settingsDisabled`, and marks breaker-muted entries
`enabled: false, disabledReason: 'autoMuted'` with the breaker's message.
Reason priority stays outermost-first: bare > safe > disableAllHooks > trust >
approval > settings disable > entry switch > auto-mute. The openTUI dialog's
exhaustive switch gains `'settingsDisabled'` and `'autoMuted'` cases
(compile-forced), its read-only detail view shows `Key:` (plus `Mute:` and an
on-demand single-row `Health:` check when non-ok without probing the list),
and non-interactive `/hooks list` prints each hook's `hookKey`; the i18n keys
were added for en, zh, zh-TW, ar, and ru (the latter two have key-parity
tests), other locales fall back to English.

## Design decisions and rationale

- **Distinguish persistent `'settingsDisabled'` from in-memory
  `'registryDisabled'`.** Settings persist across restarts, so describing a
  settings-driven entry as "turned off for this session" would be false; the new
  reason preserves the in-memory label and makes the remedy clear in both docs
  and locale keys. `'autoMuted'` names session-scoped circuit breaking;
  recovery is a hooks reload rather than a settings edit.
- **Separate persistent key (`computeHookKey`) vs in-session breaker key
  (`getCircuitBreakerKey`).** `computeHookKey` intentionally omits `if` and
  `onFailure` so cross-restart `hooks.disabled` entries match the shared
  PR 1/2/3 contract; `getCircuitBreakerKey` prefixes `eventName` ahead of
  `getHookKey` (which includes `if` and `onFailure`), isolating mute state per
  event and keeping blocking variants separate. The two identities stay
  strictly separate.
- **Dedup by exact message, not rate limiting.** Identical operational failures
  carry identical messages after the exit-code fix; emitting once per signature
  is simpler than a time window and cannot silently drop a changed error.
- **Watcher forwards only `disableAllHooks`.** A generic hooks reload from the
  watcher would bypass the project-hooks approval gate; per-hook disable
  entries are consumed by the existing reload path instead.
- **Health probes never execute.** Existence checks and text inspection are
  side-effect-free, so listings can render them freely.

## Constraints

- TypeScript line-count ratchet: `config.ts` shrank (subscription extraction);
  its pin is lowered accordingly. New modules stay well under the threshold.
- No behavior change for blocking hooks, managed dispatchers, or restricted
  modes.
- Tests never touch the real `~/.qwen`; fixtures use `os.tmpdir()` and
  `Storage.runWithRuntimeBaseDir`.

## Risks

- The health diagnosis is conservative and fail-closed: hooks using unrecognized
  interpreter/`env` flags, heredocs, command/process substitutions, or globs
  report `ok` rather than risking false positives, so broken paths hidden behind
  those constructs are not statically flagged.
- Message-exact dedup suppresses a repeat whose message is byte-identical even
  if the underlying cause differs; the first notice still names the failure.
  Dedup keys include the per-hook execution identity (`dedupKey` /
  `getCircuitBreakerKey`), so distinct hooks sharing an executable (for
  example two `node` hooks with different `args`) each report their first
  failure independently.
- Two hooks that differ only by their `if` condition share one `v1`
  `computeHookKey` (per the canonical-JSON contract above), so disabling that
  key disables both rows. Follow-up UIs (PR 2 / PR 3) should document this or
  introduce a `v2` key if independent toggling of `if`-variants is required.
  The in-memory reload snapshot key uses the full invocation identity
  (`getHookKey`) for unnamed entries, so these variants do not lose or swap
  their in-memory enabled state on reload.
- Muting is session-scoped by design; a restarted session retries the hook.
- Disabling a hook that participates in a `sequential: true` group skips its
  input rewrite for downstream hooks in that group. This is consistent with
  honoring the user's explicit disable switch; safety hooks with
  `onFailure: 'block'` are never auto-muted.

## Validation plan

- New unit suites (all passing at the PR head):
  - `hook-key.test.ts`: format, canonical JSON per type, matcher/event
    discrimination, cosmetic stability, list matching.
  - `hook-health.test.ts`: every code, quoted/mid-command/exec-form paths,
    platform arms (linux/win32/darwin), warning precedence, tmpdir isolation.
  - `hook-circuit-breaker.test.ts`: threshold boundary (3 mutes, 2 does not),
    ENOENT/127 immediacy, streak reset, fail-closed block-hook negative
    witness, ineligible types, reset semantics.
  - `hook-registry-disabled.test.ts`: name/key/per-hook disable, UNION across
    scopes, extension lists, reload invariants, agent-hook exemption.
  - `hook-runner-resilience.test.ts`: real spawned processes — exit-code
    message, stderr first line, dedup, ENOENT mute-and-skip, 3-failure mute,
    block-hook negative witness, streak reset via a marker file.
  - `hook-system-resilience.test.ts`: reload reset, manual recovery, live
    toggle witnessed by a marker file the hook would create.
  - `hooks-listing-resilience.test.ts`: hookKey/health on rows, autoMuted
    reason and message, reason priority, session enabled:false, settings path.
  - `config-disable-all-hooks.test.ts`: live toggle both directions, lazy
    build, idempotence, and every fail-closed arm (bare, safe, sandbox, policy
    lock, skipHooks, pre-init).
  - CLI: `hot-reload-hooks.test.ts` (forwarding, default, error surfacing, and
    current-block replacement before approval), `hook-settings.test.ts`
    (disabled passthrough).
- Existing suites re-run: the whole `packages/core/src/hooks` directory,
  `hookSystem.test.ts` (runner double updated for the new accessor).
- Gates: `npm run build`, `npm run typecheck`, `npm run lint`, format check,
  `scripts/tests/ts-file-size-ratchet.test.js`, and the diff-scoped test-file
  size gate.

## Acceptance criteria

- An unnamed injected hook can be persistently disabled by its stable key and
  stays disabled across reloads and restarts; removing the entry re-enables it.
- `disableAllHooks` edits take effect in a running session; restricted modes
  can never be unlocked by the setter.
- A missing-script async hook reports its exit code, appears once in the model
  context, and is auto-muted for the session; a blocking hook with the same
  failure keeps running and blocking.
- Every listing row carries `hookKey`; probed rows carry optional `health`,
  which UIs can opt into per expanded row. Broken macOS-path hooks are
  diagnosed without execution.

## Open questions / follow-ups

- PR 2 (Web Shell) and PR 3 (CLI TUI) build the management UI on this contract:
  per-hook toggle writing `hooks.disabled`, health display, and mute recovery.
- Whether the watcher should also trigger an approval-aware hooks reload for
  `hooks.disabled` edits is left to those PRs; this PR keeps the gate intact.
