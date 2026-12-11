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
key. `isHookDisabledByList` matches a `hooks.disabled` entry against either the
stable key or the hook's non-empty `name`.

### Persistent disable fields

- `hooks.disabled?: string[]`, declared in `settingsSchema.ts` with
  `MergeStrategy.UNION` (a lower scope cannot re-enable what a higher scope
  disabled). `HOOKS_CONFIG_FIELDS` already lists `disabled`.
- Per-hook `enabled?: boolean` on `CommandHookConfig`, `HttpHookConfig`, and
  `PromptHookConfig` (default `true`). `false` keeps the hook configured but
  never executing.
- The registry consumes both at load; a persistently disabled entry has
  `enabled = false` and lists with `disabledReason: 'registryDisabled'` (the
  existing union member, reused for compatibility).
- `HooksListingRow` gains `hookKey: string`, `health?: HookHealthStatus`, and
  `muteMessage?: string`; `HooksListingDisabledReason` gains `'autoMuted'`.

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

- `platform_path_mismatch` (broken): `/Users/` or `.app/Contents/` references
  on non-darwin platforms. Checked first, because it is the root cause of the
  missing-file symptom.
- `missing_executable` (broken): an absolute-path executable that does not
  exist (exec-form `command`, or the leading token of a shell command).
- `missing_script` (broken): an absolute script path referenced by
  `bash/sh/zsh/node/python/python3` that does not exist, including quoted paths
  with spaces, mid-command references (`cd x && bash /abs/script.sh`), and
  exec-form interpreter args.
- `legacy_ms_timeout` (warning): a command timeout still read as legacy
  milliseconds (`isLegacyMillisecondHookTimeout`, values >= 1000).

Non-command hooks report `{ status: 'ok' }`.

## Proposed solution (implemented)

### Registry consumption and reload semantics

`HookRegistry` UNIONs the `disabled` string lists from system, user, project,
and active extension scope objects. At load, an entry is disabled when
`enabled === false` or the persistent list matches it (agent-scoped ephemeral
entries ignore the list but honor their own `enabled`). Reload keeps two
invariants:

- The in-memory enabled snapshot never re-enables a persistently disabled
  entry (the settings outrank the snapshot).
- A disable that came from the settings is not snapshotted as an in-memory
  toggle, so removing the list entry re-enables the hook on the next reload.

### Execution resilience

- `executeCommandHookInBackground` now builds a clear error when the result
  has no error object: `Hook failed with exit code <N>: <first non-empty
stderr line, truncated to 200 chars>`.
- `AsyncHookRegistry` deduplicates failure notices by session + hook name +
  message: the first occurrence reaches the model context, identical repeats
  stay in the debug log. Timeout warnings use the same path. `clearSession`
  forgets the session's signatures.
- `HookCircuitBreaker` (new module) mutes non-blocking command/http hooks for
  the session: immediately on deterministic missing errors (spawn `ENOENT` or
  exit 127), or after 3 consecutive failures (configurable threshold).
  Successes clear the streak but never an active mute. Cancellations and
  blocking outcomes are not failures. `HookRunner.executeHook` skips muted
  hooks with an empty success result; async outcomes are recorded when the
  background execution completes, not at launch.
- Fail-closed guard: any hook with `onFailure: 'block'` is never auto-muted,
  on any event, no matter how often it fails. Function and prompt hooks are
  likewise ineligible.
- `HookSystem.reload()` resets the breaker; `setHookEnabled(name, true)`
  clears the mute of the matching entries (manual recovery).

### Live disableAllHooks toggle

- `Config.setDisableAllHooks(disabled)` flips the field live. With an existing
  hook system, `HookEventHandler.executeHooks` and the `hasHooks*` fast paths
  consult `getDisableAllHooks()` on every event, so disabling stops execution
  immediately and re-enabling resumes it; FileChanged watch paths are
  refreshed for the new state.
- When startup skipped the hook system (`disableAllHooks: true`), enabling
  builds it through the same wiring as startup. The MessageBus
  `HOOK_EXECUTION_REQUEST` subscription was extracted to
  `packages/core/src/config/hook-execution-bus.ts` so both paths share it
  verbatim (this also shrinks `config.ts` under the line-count ratchet).
- Fail-closed: the setter is a no-op under shell execution sandbox, bare mode,
  safe mode, the new `disableAllHooksLocked` policy flag (set by the CLI for
  read-only agent hosts and SSH workspaces), managed dispatchers, hook-skipping
  replay helpers, and before initialization.
- The schema marks `disableAllHooks` `requiresRestart: false`;
  `registerDisableAllHooksHotReload` (CLI `hot-reload.ts`, wired in `llm.tsx`
  next to the MCP/modelProviders listeners) forwards the merged value on
  settings changes. Per-hook `hooks.disabled` edits apply on the next `/hooks`
  reload or session start — the watcher deliberately does not re-register
  project hooks, which must pass the approval gate.

### Listing surface

`buildHooksListing` computes `hookKey` and `health` for every row, consumes the
persistent list and per-hook `enabled` on the settings-only path, honors
`enabled: false` for session rows, and marks breaker-muted entries
`enabled: false, disabledReason: 'autoMuted'` with the breaker's message.
Reason priority stays outermost-first: bare > safe > disableAllHooks > trust >
approval > entry switch > auto-mute. The openTUI dialog's exhaustive switch
gains the `'autoMuted'` case (compile-forced); the i18n key was added for en,
zh, zh-TW, ar, and ru (the latter two have key-parity tests), other locales
fall back to English.

## Design decisions and rationale

- **Reuse `'registryDisabled'` for persistent disable.** The listing union
  already had a member for "the entry's own switch"; adding a second member
  would force every consumer to distinguish two states that render identically
  today. `'autoMuted'` is new because it is a genuinely different remedy
  (reload or re-enable, not a settings edit).
- **Breaker keyed by the in-session execution identity (`getHookKey`), not the
  stable hook key.** The breaker lives and dies with the session; the stable
  key exists for cross-restart addressing. Two matchers sharing one command
  share failure fate, which is acceptable for operational failures.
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

- The health diagnosis is heuristic: a `/Users/` substring in an unrelated
  argument is flagged on non-darwin platforms. This matches the injected-hook
  signature the feature targets; false positives are warnings to the user, not
  execution changes.
- Message-exact dedup suppresses a repeat whose message is byte-identical even
  if the underlying cause differs; the first notice still names the failure.
- Muting is session-scoped by design; a restarted session retries the hook.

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
  - CLI: `hot-reload.test.ts` (forwarding, default, error surfacing),
    `hook-settings.test.ts` (disabled passthrough).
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
- Every listing row carries `hookKey` and `health`; broken macOS-path hooks are
  diagnosed without execution.

## Open questions / follow-ups

- PR 2 (Web Shell) and PR 3 (CLI TUI) build the management UI on this contract:
  per-hook toggle writing `hooks.disabled`, health display, and mute recovery.
- Whether the watcher should also trigger an approval-aware hooks reload for
  `hooks.disabled` edits is left to those PRs; this PR keeps the gate intact.
