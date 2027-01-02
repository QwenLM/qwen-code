# Hooks: Daemon Management API, Hot-Reload Broadcast, and Web Shell Management UI

[简体中文](hooks-daemon-webshell-management.zh-CN.md)

Status: implemented in this PR (PR 2 of the hooks-management series).

## Problem

The Web Shell workspace hooks dialog is read-only: it lists the hooks the
workspace's ACP child reports and lets the user approve or reject an untrusted
project's pending hooks. A user who finds a broken, noisy, or unwanted hook in
`~/.qwen/settings.json` (user scope) or `.qwen/settings.json` (workspace scope)
cannot act on it from the Web Shell:

- there is no way to disable a single hook, or all hooks at once
  (`disableAllHooks` exists as a setting but is not exposed as a control);
- there is no way to delete a hook entry from settings;
- nothing shows which hooks are statically broken (missing executable or
  script, cross-platform paths, legacy millisecond timeouts);
- the sidebar overview gives no hint that a workspace has broken hooks.

External tooling (for example a managed profile writer) may also re-inject a
hook entry into `hooks.<Event>` after the user removed it; a disable mechanism
that only edits the event arrays would be undone by the next re-injection.

## Goals

1. Daemon HTTP management routes for hooks, on both the primary and the
   workspace-qualified surfaces, with the same ownership boundaries as the
   sibling settings routes.
2. A stable per-hook key (`hookKey`) and a read-only static health status,
   computed in the serve layer under a contract shared with PR 1 (hooks core)
   and PR 3 (CLI TUI).
3. Persistent disable state (`hooks.disabled`) that survives re-injection of
   the original entry by external tools, plus the existing top-level
   `disableAllHooks` toggle.
4. Best-effort hot reload of live sessions after a write, and a workspace
   event that refreshes the Web Shell; a cold daemon (no ACP child) works and
   reports `reloaded: false`.
5. A Web Shell management UI: master switch, broken-hook banner with one-click
   bulk disable, filter chips, per-hook health badge, enable/disable switch,
   and delete with confirmation; a quick entry from the turn-level hook
   statistics; a broken-hook warning in the sidebar overview.

## Scope boundaries

- This PR does not modify `packages/core/src/hooks/*` (PR 1 owns the core
  hook-system consumption of `hooks.disabled`, the core `hookKey` export, and
  the core health check). It does not modify the CLI `commands/hooks.tsx` or
  the TUI `/hooks` dialog (PR 3).
- PR 1 (`#19955`) has since landed on `main`, so `hooks.disabled` enforcement
  (`settingsDisabled`), `autoMuted`, and live `disableAllHooks` hot toggling
  are active end-to-end. Serve-layer health enrichment reuses child-computed
  health when `?includeHealth=true` is requested (while sanitizing resolved
  env secrets from `health.message`) and enforces `HookRegistry` scope
  isolation (`workspace` `hooks.disabled` applies only to `project` hooks).
- Recent per-hook execution error summaries (`errorCount` / `lastError` /
  `lastErrorAt`) are optional in the contract. The daemon has no per-hook
  execution error aggregation today (execution outcomes live in the transcript
  hook-lifecycle telemetry), so this PR does not invent a store; the fields
  stay absent and the UI does not render them.

## Shared contract (identical in PR 1 / PR 2 / PR 3)

### Stable hookKey

```
v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>
```

`canonicalJson` by hook type:

- `command` with an `args` array:
  `JSON.stringify({ type: 'command', command: config.command, args: config.args })`
- `command` without `args`:
  `JSON.stringify({ type: 'command', command: config.command })`
- `http`: `JSON.stringify({ type: 'http', url: config.url })`
- `prompt`: `JSON.stringify({ type: 'prompt', prompt: config.prompt })`
- `function`: `JSON.stringify({ type: 'function', id: config.id ?? config.name ?? 'unknown' })`

Command keys use `commandForDisplay` and `argsForDisplay` when present, so
rotating an environment variable does not change the identity. Execution and
health still use the resolved values. Deletion maps the key to the raw entry
positionally and drops the disable entries it leaves orphaned. Reload
snapshots the approval hash for the loaded project block and its environment,
so only a decision for that exact replacement applies.

Two properties of the shared contract are deliberate and bounded here:

- `http` and `prompt` hash the resolved `url` / `prompt`; the contract has no
  display spelling for them. Changing a referenced variable therefore yields a
  new identity: a persisted disable entry stops addressing that hook, and its
  card reports it enabled again rather than claiming a disable that no longer
  applies. A user-scope write records every runtime's alias at write time
  (below), which covers the runtimes registered then, not a later env change.
- Fields outside `canonicalJson` (`if`, `onFailure`, `async`, and `name` on
  command/http/prompt hooks) do not change the identity, so such variants
  alias. The surface marks same-source collisions `ambiguous` and refuses both
  the toggle and the delete instead of acting on one of the aliased hooks.

### Persistence

- `hooks.disabled?: string[]` — disabled `hookKey`s, deduplicated and
  order-preserving on write. Because the list lives beside the event arrays
  rather than inside them, an external writer that re-adds the original entry
  to `hooks.<Event>` does not resurrect the hook: the key stays listed.
- `disableAllHooks?: boolean` — the existing top-level key.

The write surface edits these lists by key; it does not re-address a key to the
tier that owns it. Core's `HookRegistry` is the layer that decides reach: a
workspace list applies only to `project` hooks, while the user/system list
applies to every settings source. So a workspace-scope `disable` carrying a
user-tier key persists that key and answers 200, but the hook keeps running and
the read surface keeps reporting it enabled with no `disabledScopes` — the write
reports what was stored and reloaded, not that a particular hook stopped. The
dialog addresses each row by its owning scope (`project` → workspace, everything
else → user), so it never produces that inert entry. `enable` refuses a key
another scope still holds only when the requested scope itself has no safely
removable entry for it; when the requested scope holds the key, or a non-shared
non-empty name no runtime claims, it clears that copy so the dialog can clear
every writable owner in turn instead of deadlocking on two scopes that each
refuse while the other still holds it. A `workspace`-scope write is refused
with 409 `workspace_settings_inactive` when workspace settings are inactive
(for example the workspace resolves to `$HOME` and shares the user file),
matching the CLI guard; user-scope writes remain available.

`enable` also clears a disable written as the hook's non-empty `name`, the
other identity core matches. The requested key itself is always cleared — key
addressing cannot tell two hooks that share one key apart. When more than one
hook mints the key, a key-only enable clears only the key entry and leaves
every name entry alone, because it cannot identify which same-key hook the
caller meant. A name is resolved
from the settings scopes the daemon can see, and a name any other hook claims
(as a name or as a key) is left alone, so the write never re-enables a hook
the caller did not name — the same rule the CLI toggle applies. Names and keys
the live runtimes report for hooks this settings write cannot see are treated
as claimed too: extension hooks on the target runtime (plus an untrusted
target's live project hooks, which the settings snapshot does not load), and
project or extension hooks of a sibling runtime on a user-scope write. That lookup is
best-effort — a cold or failing child reports nothing — and session
(skill/SDK) hooks are not part of the workspace listing, so their entries stay
outside this set. In that shared-name case the list is unchanged and the
response is an ordinary 200 with nothing to write; a name entry that only a
hook outside these scopes owns is never pruned by an `enable`.

Deleting a hook clears the entries it orphaned in the same write batch, in
that scope's list only: its key when no other hook keeps minting it, and its
own name when no other hook carries it or claims it as a key (the same
shared-ownership and live-runtime guards apply). A user-scope delete also
clears the alias keys a prior disable recorded for the other live runtimes'
environments, only when no other settings hook still mints them. Re-adding an identical hook
therefore does not leave it born disabled. Entries another scope still holds
are untouched — a workspace-scope write cannot edit the user file.

### Read-only static health

```ts
{ status: 'ok' | 'warning' | 'broken';
  code?: 'missing_executable' | 'missing_script'
       | 'platform_path_mismatch' | 'legacy_ms_timeout';
  message?: string }
```

## Design

### Serve-layer contract module

`packages/serve/src/support/runtime/hooks-key.ts` implements `hookKey`.
`packages/cli/src/serve/hooks-management-contract.ts` re-exports it and
checks health without executing hooks. The daemon's cross-platform path check
runs first, so a POSIX path on Windows reports `platform_path_mismatch`
rather than core's `missing_executable`. Core's `inspectHookHealth` is then
the authority the TUI renders: its `broken` verdict is returned verbatim (the
wire's redacted exec form is handed to core as an args-less invocation), so a
shell interpreter flag core understands (for example `bash -e`) is probed
identically here. When core reports no `broken` verdict, serve adds the probes
core cannot make without a workspace (keeping a legacy-timeout `warning` as
the fallback verdict), and its own probes may still turn the result `broken`:

- exec form: the executable must exist and be executable for the daemon's
  PATH/workspace resolution, expanding project-directory placeholders →
  otherwise `broken / missing_executable`;
- shell or interpreter invocation (shell form, or an exec hook whose command
  is an interpreter): a Windows-style path on POSIX (or a POSIX path on
  Windows) in the head or a script argument → `broken / platform_path_mismatch`;
  a relative or bare script name resolved against the workspace cwd and PATH
  that does not exist → `broken / missing_script`;
- legacy millisecond timeouts are core's `legacy_ms_timeout` warning, which
  serve keeps as the fallback verdict when its own probes find nothing broken;
- other types: `ok` (no static check).

Checks are read-only (`fs` existence/access probes), resolve relative paths
against the workspace cwd, and never execute anything.

### GET enrichment

`packages/cli/src/serve/workspace-hooks-status.ts` enriches the status the
facade already returns (live ACP child listing, or the idle placeholder):

- health is emitted only when a diagnosis exists; missing proof does not
  fabricate an `ok`. The ACP child computes `hookKey` before redacting
  exec arguments and marks its literal-safe projection internally for the
  daemon. The marker is stripped from management responses. A legacy child
  payload without that marker is conservatively projected read-only, even if
  it already carries a key: potentially expanded command/URL/prompt/text,
  matcher, free-form diagnostics and destructive identities are withheld.
  Required text fields are empty placeholders and do not become management
  keys or support an inferred `ok` health; event/source/enabled/health state
  remains available and the global toggle remains usable. `commandText` is
  never enough to reconstruct a key;
- both serializers apply a runtime whitelist instead of trusting TypeScript
  types alone. Finite numbers, real booleans, known shell/event/source/health
  enums and pure string arrays can be retained; compound or unknown values are
  omitted, never stringified. Invalid required command/URL/prompt text becomes
  an empty placeholder and cannot support a management key or an inferred
  healthy status;
- primary and qualified GET and DELETE resolve placeholders with the selected
  `runtime.env.effectiveEnv` so both identify the same hook even when the
  primary workspace has different environment values;
- `hooks.disabled` owners are read from raw settings, deduplicated and
  order-preserved internally for exact scope attribution. The raw
  `disabledHookKeys` list is withheld from public responses; regular rows keep
  their key and owner scopes. A row with an expanded matcher is read-only,
  without exposing the secret-bearing v1 key prefix;
- an entry whose key is listed and that the runtime still reports enabled is
  overlaid to `enabled: false` with `disabledReason: 'disabled_by_key'`;
  PR 1's landed core consumption enforces that persisted disable immediately;
- `allHooksDisabled` / `allHooksDisabledScope` report the effective top-level
  toggle and its source (system > trusted workspace > user > system defaults).
  `disabled` remains the runtime observation, not a prediction of a restart;
- `disabledScopes` identifies the owners of each disabled entry, whether it
  addresses the hook by key or by non-empty `name` (including env-expanded
  names resolved from the system and system-defaults scopes). Enable targets
  the writable owners separately, never an unrelated file. System-owned keys
  are read-only. Session hooks are outside this overlay. Same-source key
  collisions are marked `ambiguous`, the dialog disables their toggle, and
  DELETE refuses multiple matches with 409;
- for health, retain a child `broken` and never downgrade it. A unique
  settings match can refine a plain `ok` (missing file/script, platform,
  and legacy timeout checks); ambiguous keys are not upgraded from masked
  data. Both child- and serve-derived free-form diagnostics, including
  circuit-breaker `muteMessage` text, are stripped when they could carry
  expanded values (including any non-empty command `env` or HTTP `headers`
  map, which may hold expanded entries). Literal shell-form spawn errors
  remain visible only when no exec arguments, matcher expansion, `$` command
  placeholders, resolver-original-value metadata, or env/headers maps can be
  involved;
- `brokenCount` counts entries whose health is `broken`.

The facade's `getWorkspaceHooksStatus` calls the enrichment for both the
primary and the qualified GET, and the daemon status summary passes the
primary runtime environment into the same facade, so the surfaces cannot
drift. It projects
incoming child data before the settings read/fallback path, so an exception
cannot expose the unprocessed child payload. The session hooks GET applies the
same projection before returning its response. Withheld values are never used
to infer a destructive identity.

### Write routes

`packages/cli/src/serve/routes/workspace-hooks.ts` registers:

| Route                                      | Scope allowed       |
| ------------------------------------------ | ------------------- |
| `PATCH /workspace/hooks/state`             | `user`, `workspace` |
| `DELETE /workspace/hooks`                  | `user`, `workspace` |
| `PATCH /workspaces/:workspace/hooks/state` | `workspace` only    |
| `DELETE /workspaces/:workspace/hooks`      | `workspace` only    |

All four sit behind `mutate({ strict: true })`. The qualified routes resolve
the runtime with `resolveWorkspaceRuntimeFromParam` and gate on
`requireTrustedWorkspaceRuntime` + the generation guard; a `user` scope on a
qualified route is rejected with 400 (`invalid_scope`), never silently
redirected to the primary runtime. Untrusted or closed-generation runtimes
follow the same failure semantics as the sibling qualified settings routes.

`PATCH …/hooks/state` accepts:

- `disableAllHooks: boolean` + `scope` — writes the top-level key and applies
  `Config.setDisableAllHooks` during live reload (landed in PR 1 `#19955`).
  Returns `reloaded: true` when live runtimes apply the toggle, or
  `reloaded: false, requiresRestart: true` on a cold daemon or when a locked
  runtime refuses the live change;
- primary workspace writes require trust (403 otherwise). The approval hash
  excludes only non-executable disable metadata (`hooks.disabled` and per-hook
  `enabled`), not any executable definitions;
- `GET /workspace/hooks` and `GET /workspaces/:workspace/hooks` explicitly
  return `writable: true` when writing is supported; omitted write routes
  (for example under `experimentalPairedEngines`) return `writable: false`.
  An older daemon's missing field is treated as read-only in the dialog. For
  `user`-scope writes, cold siblings (`SessionNotFoundError`) do not downgrade
  a live reload to `reloaded: false`;
- `disable: string[]` / `enable: string[]` + `scope` — adds/removes `hookKey`s
  in `hooks.disabled` (dedup, order-preserving; enabling removes the key).
  A batch disable of every broken hook is the same call with the broken keys.
  Primary `scope: 'user'` writes and deletes also accept an optional
  `environmentWorkspace` (validated against `workspaceRegistry`, rejecting
  unknown, inactive, internal, or SSH workspaces with 400) so non-primary
  dialogs resolve per-workspace env placeholders accurately and expand
  equivalent user keys across registered runtimes without moving user writes
  onto the qualified surface.

`DELETE …/hooks` accepts `hookKey` + `scope` (+ optional `eventName` to narrow
the search). It removes exactly one hook config, not its matcher group:

1. under the settings write lock, read the scope's resolved hooks block and
   compute each entry's `hookKey`;
2. find the entry whose key matches (and event, when given);
3. splice that one config out of a clone of the raw (`originalSettings`)
   block; drop the definition when its `hooks` array becomes empty, and the
   event key when its definition array becomes empty;
4. write the changed event subtree (`hooks.<Event>`) back: arrays replace on
   merge and an empty subtree is written as `undefined`, which removes the
   key from disk (a whole-block `hooks` write would deep-merge and keep the
   deleted key).

Because the read-modify-write runs on the raw block under the same lock the
settings routes use, other hooks in the same group, unrelated settings, and
unredacted `env`/`headers` secrets are preserved; a redacted sentinel is never
written. An unknown key answers 404 (`hook_not_found`).

### Hot reload and refresh

After a successful persist the route best-effort invokes a new control
ext-method `qwen/control/workspace/hooks/reload` on the current runtime's
bridge and returns `reloaded: boolean` (false on a cold daemon or an older
child). The child handler (`packages/cli/src/acp-integration/hooks-reload.ts`,
delegated from `acpAgent.ts` in a two-line case) mirrors the TUI `/hooks`
reload for every live config bound to the workspace root (bootstrap + active
sessions, scoped by the admission workspace root like `projectHooksApprove`):

1. Wait for any initializing hook config to settle; one failed initialization
   becomes a per-config reload failure without preventing siblings from
   applying the settings write;
2. reload the user/workspace settings scopes atomically (system scopes
   separately, so a broken administrator file cannot block the user's edit);
3. `config.setHooksFromSettings(resolveHookSettingsForConfig(...))`; use the
   core predicate to apply or keep the disable-all hook system, and return a
   failure when a policy-locked runtime refuses the live toggle;
4. re-derive the project-hooks approval gate for the new block
   (`applyProjectHooksApproval`), so an edited project block stays pending
   until re-approved — fail-closed, never runs an unreviewed block;
5. reload an already-present `hookSystem`.

The route then publishes a `settings_changed` workspace event; the Web Shell
session provider bumps `settingsVersion`, which re-fetches the hooks dialog
and the overview. A user-scope write additionally reloads and notifies every
non-primary runtime, each re-deriving its own effective hook maps. If any
runtime fails to reload, the write remains persisted and returns `reloaded: false`.
The daemon still attempts every remaining runtime. The bridge forwards the
reload to live sibling ACP shards and requires affirmative acknowledgements
from each. Event publication failures are logged.

### SDK and bridge types

- `@qwen-code/acp-bridge`: exec display uses `commandText` only. Raw `args`,
  `env` and `headers` are absent; `hasCustomPath` conveys only a PATH override.
  `ServeWorkspaceHooksStatus` gains the enrichment fields; a
  `ServeHookHealthStatus` type and the reload ext-method constant are added.
  Expanded text and string-array fields (including names, descriptions,
  status messages, models, conditions, prompt text, and URLs) use the
  literal value recorded by the trusted resolver in its internal original-value
  metadata. Caller-supplied and untrusted-project copies of this metadata are
  stripped; the wire never exposes the metadata itself.
  An expanded matcher is likewise shown as its literal placeholder. Because
  the v1 key prefix embeds the matcher, that entry's public `hookKey` is
  omitted and it is read-only (the global master toggle still applies); its
  internal key and exact-delete identity are unchanged. Raw
  `disabledHookKeys` lists are not exposed over HTTP, while ordinary rows keep
  their key and owner scopes used by precise enable operations.
- `@qwen-code/sdk/daemon`: the matching `Daemon*` types, request/result types
  for the two writes, and typed client methods on both `DaemonClient`
  (primary) and `WorkspaceDaemonClient` (qualified).
- Ratchet hygiene: the SDK client file and the daemon types barrel sit at
  their size ceilings, so this PR extracts two cohesive blocks into sibling
  modules (the client's trailing abort/turn/prompt free functions; the hooks
  diagnostic type group) and re-exports them, lowering the pins to the new
  sizes. The new request/result types live in their own module re-exported
  from the package surface. The extracted helper functions behave as before.
- SDK compatibility: the public types intentionally remove
  `DaemonCommandHookConfig.env` and `DaemonHttpHookConfig.headers` to avoid
  reintroducing resolved secrets into listings. TypeScript consumers reading
  those optional fields must stop doing so before upgrading.

### Web Shell

`WorkspaceHooksDialog` becomes a management surface:

- top control row: `disableAllHooks` shows its write target or a system lock;
  when broken hooks exist and the master switch has not disabled all hooks,
  a warning banner offers one batched `disable` call per settings scope. The
  button targets only enabled, writable broken hooks and hides if none qualify;
- filter chips: all / broken / disabled / user / project;
- per-hook card: health badge (`ok` / `warning` / `broken` with the reason
  copy), an enable/disable Switch writing `hooks.disabled` (persisted beside
  the event arrays so external re-injection cannot re-enable it), and a
  delete button for `user` / `project` entries with an AlertDialog
  confirmation stating permanent removal from settings and the target scope.
  An `autoMuted` hook has no `hooks.disabled` entry, so its Switch renders
  without `disabledScopes` and toggling it persists a `disable` for its write
  scope (matching the CLI toggle), turning the breaker state into an explicit
  persistent disable;
- user-scope writes go through the primary route, workspace-scope writes
  through the qualified route for the dialog's workspace; the disable switch
  is offered for settings-backed sources (user, project, system, extensions),
  while session hooks stay read-only because the persistent list does not
  address ephemeral entries; delete stays limited to user/project entries;
- an optional focus hint highlights the card matching a hook name/event when
  opened from the statistics dialog.

`HookStatistics` gains a "manage hooks" entry in the dialog footer and a
per-row action on failed executions; both open the management dialog for the
session's workspace (the failed-row action passes the hook name as the focus
hint). The execution telemetry carries no command/url, so a direct one-click
disable from a statistics row is not possible without guessing the key; the
guided entry is the honest affordance.

`workspaceOverviewModel` summarizes `brokenCount` and raises the hooks chip's
warning tone when it is positive, with a localized tooltip.

New interactive copy is available in EN, zh-CN, zh-TW, ru and ar.

## Constraints

- No core hook implementation or TUI management changes. The environment
  resolver's safe display projections are shared with PR 1's already-landed
  key consumption; the serve module uses the same v1 key contract.
- Qualified routes never write user scope and never fall back to the primary
  runtime.
- Writes preserve unrelated settings and raw secrets; deletion is positional
  on the raw block, matched by management key.
- File-size ratchets: new logic lives in new modules; the at-ceiling SDK
  client file and types barrel shrink via extraction; `App.tsx`, `acpAgent.ts`,
  `workspace-status.ts`, and `workspace-service/index.ts` grow by at most a
  few delegation lines. After the main merge tightened the `acpAgent.ts` and
  `server.ts` ceilings, the hook wire serializer and the settings broadcaster
  move to `acp-integration/hooks-wire.ts` and `serve/settings-broadcast.ts`
  so both files stay under their pins. The
  document-export renderer budget is unchanged from main: moving the
  management copy into an interactive-only pack removed the growth that
  previously forced a re-track (paired measurement against the then
  merge-base `335559b6fc3`: base 2,193,907 bytes, head 2,193,788 bytes).

## Risks

- The management key vs raw-block deletion mapping assumes env resolution
  preserves entry structure (it maps values in place). A malformed entry the
  registry skips simply never matches a key and cannot be deleted through
  this API (404), which is the safe outcome.
- The static health probe prefers the selected runtime's `effectiveEnv` PATH
  (falling back to the daemon process PATH when unavailable), which can still
  differ from a custom hook shell environment; verdicts are advisory
  diagnostics, never a guarantee about execution.
- PR 1 (`#19955`) is now merged on `main`, so `hooks.disabled` enforcement
  and live `disableAllHooks` hot toggling take effect immediately on live
  sessions; only cold daemons or policy-locked sessions report
  `requiresRestart: true`.
- The app registers the management dialog at startup. Extracting the tab-stop
  helper keeps `App.tsx` below its tightened size ceiling.

## Validation plan

- Unit: contract vectors (key format, canonical JSON per type, health codes),
  write builders (dedup/order, batch, positional delete, empty-definition
  cleanup, secret preservation), route tests (primary vs qualified boundary,
  untrusted/closed generation, 404s, cold-daemon `reloaded: false`), reload
  handler scoping, Web Shell component tests (switch, bulk disable, delete
  confirmation, filters, overview warning).
- Gates: `npm run build && npm run typecheck`, affected package unit tests,
  `npm run lint`, format check, `scripts/tests/ts-file-size-ratchet.test.js`,
  and the diff-scoped test-file-size evaluator.
- E2E: isolated cold-daemon probe (before/after) exercising GET enrichment,
  PATCH state, DELETE unknown-key 404, and the qualified user-scope refusal.

## Acceptance criteria

1. Both GET surfaces return `health`, `allHooksDisabled`, its source scope
   when set, and `brokenCount`, while withholding the raw `disabledHookKeys`
   list. Entries with a safe literal key remain manageable; an expanded matcher
   or an unmarked legacy payload (even one already carrying a key) is read-only.
2. PATCH/DELETE on the primary surface write user or workspace scope; the
   qualified surface refuses user scope with 400 and never touches the global
   file.
3. The persisted disable list survives re-injection of the original entry into
   the event array (the list lives beside the event arrays) and is enforced by
   the core hook registry (with `workspace` `hooks.disabled` scoped strictly
   to `project` hooks).
4. Deleting one hook leaves its siblings, other settings, and raw secrets
   intact; an empty definition is cleaned up.
5. A write returns `reloaded` truthfully and emits `settings_changed`; a cold
   daemon returns `reloaded: false` and still persists.
6. The dialog renders the management controls with full i18n; the statistics
   dialog links into it; the overview warns on broken hooks.
7. All gates above pass on this branch alone.

## Revision (review round 2)

Changes made in response to the triage review and the sandboxed verification at
`53b13ce7`:

- **Cross-runtime fan-out.** A `user`-scope write changes the global file every
  runtime reads, so both write handlers reload and notify every non-primary
  runtime through one shared post-write helper (`reloadAndPublish`), mirroring
  the sibling settings route's `updateSiblingSessionWorkflows`. Each sibling
  re-derives its own effective maps; a draining or dead sibling is logged and
  does not fail the write. Workspace-scope writes keep the single-runtime
  audience.
- **Generation re-check after persist.** `persistOrRespond` asserts the
  generation before and after the write, so a generation that closes mid-write
  answers 503 instead of 200 and skips the reload and broadcast.
- **Daemon-free managed-host bundle.** The managed-host build now stubs
  `WorkspaceHooksDialog`: the Java managed-agent host has no daemon workspace,
  so the manage entry can never open there. This reuses the stub mechanism the
  transcript build already applies to interactive-only surfaces, and keeps the
  dialog's daemon-SDK import graph out of the managed-host bundle (zero daemon
  runtime markers). Injecting the dialog through the session provider instead
  would pull it into every graph that reaches the provider, including the
  integration typecheck program, whose `nodenext` resolution rejects the
  extensionless imports of the shared `ui/*` primitives.
  _Superseded in round 5:_ a build-time stub cleans the bundle but not the
  source graph, which `chat-core/boundary.test.ts` walks; the static import is
  removed instead and the stub withdrawn.
- **Interactive-only catalog pack.** The `workspaceHooks.*` keys and the two
  manage-entry `hooks.*` keys move to
  `client/components/dialogs/workspace-hooks-messages.ts` with a transcript
  stub, following the daemon-status pack. This keeps the management copy
  (including its `settings.json` literal) out of the document export renderer.
- **Ratchet headroom after the main merge.** Main tightened the `acpAgent.ts`
  and `server.ts` ceilings, so the hook wire serializer moves to
  `acp-integration/hooks-wire.ts` and the settings broadcaster to
  `serve/settings-broadcast.ts`; both moves are byte-identical. The
  document-export renderer budget re-track is reverted: with the management
  copy in an interactive-only pack, the paired measurement against the then
  merge-base `335559b6fc3` is base 2,193,907 / head 2,193,788 bytes, so main's own pin passes
  without a warning.
- **Honest disable copy.** Until PR 1's registry consumption lands, the badge
  reads "Disabled (not yet enforced)" and the switch note says the list is
  recorded but not enforced, in EN, zh-CN, zh-TW, and ru.
- **Delete positional guard.** The raw entry at the located position must be a
  keyable hook before splicing. Key equality is deliberately not used: a
  `${VAR}` command hashes differently before resolution, so re-keying would
  reject legitimate env-form deletes.
- **Coverage.** A provider-level assertion that the statistics source carries
  the session's `workspaceCwd`; route tests for the fan-out, the post-persist
  generation close on both surfaces, and a dead sibling; write builder tests
  for a drifted raw position; catalog parity and copy-contract tests; a
  build-artifact assertion that the management copy stays interactive.

Findings 2/3/4 of the review (untrusted folder, safe mode, merged-map
resurrection) were not reproduced by the sandboxed verification and do not
apply to this path: `reloadHooks` re-reads through the live ACP child's own
`LoadedSettings`, which `loadSettings` creates with
`skipWorkspaceSettings: !workspaceTrusted`, and it always supplies separated
scopes; core's execution accessor withholds project hooks in safe mode.
Finding 5 (the settings schema entry) is owned by PR 1, which adds
`DISABLED_HOOKS_SETTING` to `hooks.properties`.

## Revision (review round 3)

- **Conservative interpreter-flag script probe.** The static probe treated the
  first token after an interpreter as a script path, so inline-code shapes
  (`bash -c '…'`, `node -e '…'`) and value-taking flags were reported
  `missing_script`. The probe now skips boolean short flags (`python3 -u x.py`)
  and stops at inline-code, stdin, long, or value-taking flags, reporting those
  shapes healthy. Three new contract tests; restoring the first-token capture
  kills three of them, and re-adding the stdin flag to the boolean set kills
  the stdin case. Round 4 removed `-O`/`-E` from the boolean set as well
  (bash `-O` takes a shopt name, ruby `-E` an encoding); three more shapes
  are pinned, and re-adding either letter kills them.
- **Settings-only disable controls.** Ephemeral session hooks kept a disable
  Switch and were included in the bulk-disable keys even though the persistent
  `hooks.disabled` list cannot address them (the hooks-core registry exempts
  agent-scope entries). The Switch is now hidden for session sources, the bulk
  action excludes them, and the banner button hides when no settings-backed
  broken hook remains; the button carries a localized note that session hooks
  stay untouched, rendered as visible text (and a hover title) so touch users
  see it. Two component tests plus an E2E assertion pin this; removing the
  switch gate kills the read-only test and removing the bulk exclusion kills
  the two bulk tests.
- **Documentation corrections.** The hot-reload section still described the
  pre-fan-out single-runtime limitation; it now describes the cross-runtime
  fan-out. The probe flag semantics, the session read-only scope, and the
  daemon-environment PATH advisory are documented.
- **Verification at 307dae4fa08.** Full build and typecheck exit 0; CLI
  six-file battery 1687/1687; Web Shell six-suite battery 802/802; SDK hooks
  client 4/4; production file-size ratchet 9/9; diff-scoped test-file-size gate
  15 files within limits; managed-host bundle 0/8 daemon markers with all four
  positives present; paired export-renderer measurement against merge-base
  `335559b6fc3`: base 2,193,907 / head 2,193,788 bytes (main's pin passes without
  a warning); Chromium E2E 3/3 and container WebKit mobile 1/1; isolated
  real-daemon probe 17/17 (two live ACP children, user-scope fan-out
  `reloaded: true`, per-runtime shadow re-derivation, persisted-key overlay on
  both runtimes, `settings_changed` on both session streams, cold-daemon
  `reloaded: false` with persistence, precise delete with sibling/unrelated/
  secret preservation, empty-event cleanup, literal-key env-hook delete,
  unknown-key 404, qualified user-scope 400, re-injection overlay).
- **Environment disclosures.** On Node 26 the built-in `localStorage` getter
  shadows jsdom's unless `--localstorage-file` is set, so one pre-existing
  provider test reds locally without the flag; the battery was run with the
  flag and a single worker (802/802). CI's Node 22/24 lanes are unaffected. One
  Chromium E2E red observed while a concurrent build saturated CPU did not
  reproduce without load (3/3 in 4.9s). In the isolated rig the workspace
  folders stay trust-gated, so project hooks report `pendingApproval`; the
  persisted-key overlay and re-injection witnesses therefore use a user-source
  hook, and workspace-scope isolation is additionally covered by route tests.
  macOS and Windows remain untested locally.

## Revision (review round 4)

- **Exec-form secrets no longer cross the serve wire.** Main's redaction
  contract keeps raw exec-form `args` out of the hook listing (the display
  text prefers `argsForDisplay`); the round-1 wire addition of `args` leaked
  resolved secret values and reds the merged `acpAgent` listing test (the
  Linux unit shard and its ubuntu aggregation gate). The wire now carries
  only `commandText`, and the child computes `hookKey` from its registry
  config so exec-form keys stay identical to the core contract; the serve
  enrichment prefers the child-supplied key and falls back to the wire
  config for older children (superseded in round 6: the wire fallback was
  removed and hooks without a child-supplied key stay read-only). The dead
  `args` field is removed from the
  bridge and SDK command-hook types.
- **Value-taking short flags `-O`/`-E` removed from the boolean set**
  (finding 1): `bash -O extglob x.sh` and `ruby -E utf-8 x.rb` report
  healthy; three new contract shapes, mutant re-adds kill them.
- **The bulk scope note is visible text**, not only a hover title
  (finding 3), in all four locales; component and E2E assertions pin it.
- **The session read-only E2E layer actually landed** (finding 2): the
  round-3 harness/spec edits had been reverted by a paired-measurement
  checkout before commit; they are re-applied, run, and committed here.
  Gate-kill counts corrected: switch gate kills 1 test, bulk gate kills 2.
- **Verification at 7dac9082f01.** Full build and typecheck exit 0; CLI six-file battery 1688/1688 plus the previously-red hooks listing test green; Web Shell six suites 803/803; SDK hooks 4/4; ratchet 9/9; diff-scoped test-size gate 15 files; lint 0 and Prettier clean over the whole diff; managed-host 0/8 markers with positives; transcript clean of daemon markers; paired export measurement against merge-base a9a529b4a5c: base 2,194,876 / head 2,194,757 (main re-tracked its own pin to the base; head sits 119 bytes below it, no warning); Chromium E2E 3/3 and container WebKit 1/1; six round-4 mutants killed with byte-identical restores; real-daemon probe 16/16 (two live ACP children via dummy-credential sessions, no model calls: user-scope fan-out reloaded true, per-runtime shadow re-derivation, persisted-key overlay on both runtimes, settings_changed on both session streams, cold-daemon reloaded false with persistence, precise delete with sibling/unrelated/secret preservation, empty-event and empty-container prune, literal-key env-hook delete, exec-form wire redaction with child-key parity and delete, unknown-key 404, qualified user-scope 400, re-injection overlay). The 78 managed-parent acpAgent failures reproduce on a pure-main base arm (missing getProjectMemoryOwner mock) and are inherited, not patched here. The round-4 claim that env values may ride the wire verbatim is superseded by the round-5 revision below (env and headers now stay off the wire entirely). The round-4/5 attribution of 78 "inherited" managed-parent failures is withdrawn: they only appear when QWEN_CODE_SERVE=1 leaks from a serve session into the test process (the managed-parent path then calls a method the test mock lacks); with the variable cleared the suite is green, matching the round-5 container's 1030/1030. The four acp-bridge shutdown failures remain genuinely inherited from #16771 (env-independent; single-file control arm).

## Revision (review round 5)

- **Resolved `env` and http `headers` no longer cross the hooks-management
  wire.** The settings loader expands `${VAR}` inside both, so the listing was
  shipping resolved secrets to the browser. The management UI reads neither
  field, and neither participates in `hookKey`, health or delete; the core
  settings surface already masks the same two fields (`redactHookSecrets`),
  and `GET /workspace/settings` does not serve `hooks` at all. The serializer
  now omits them, the two workspace-listing expectations are updated, and a
  wire-boundary suite pins the omission with resolved-secret fixtures.
- **Correction to the round-4 disclosure.** Its justification for leaving
  `env` on the wire — "the settings surface exposes them anyway" — is inverted
  and is withdrawn here. The round-4 note that 78 `acpAgent.test.ts` failures
  are inherited also no longer reproduces in the round-5 container, which
  reports 1030/1030 on both arms.
- **Serve package boundary (#19476).** The round-4 placement of the shared key
  contract in `packages/cli/src/runtime/hooks-key.ts` tripped the serve boundary
  gate: serve may only import CLI modules on the allowlist, and the allowlist
  grows only through #19476. The contract now lives at
  `packages/serve/src/support/runtime/hooks-key.ts`; both the serve management
  surface and the ACP child listing import it through
  `@qwen-code/serve/support/runtime/hooks-key.js`, which the #8084 direction
  rule permits. The old CLI path is removed rather than kept as a shim, since
  no importer remains. `check:serve-boundary` passes with 63 imports against 63
  allowlist entries.
- **Source-level managed-host boundary.** Once the lint gate was green the
  unit shards ran for the first time at this head and exposed two PR-caused
  failures. `chat-core/boundary.test.ts` walks the _source_ import graph from
  `managed-host.tsx` and still saw
  `WorkspaceHooksDialog.tsx => @qwen-code/web-shell/daemon-react-sdk`, because
  the round-2 stub only applied at build time. `HookStatistics` therefore no
  longer imports the dialog at all: a daemon-free registry
  (`components/messages/hook-manage-dialog.ts`) holds the component, the daemon
  app entry (`App.tsx`, which already imports the dialog and sits outside both
  the managed-host and the integration graphs) registers it, and the manage
  entry renders only when a dialog is registered. The build-time stub and its
  vite wiring are withdrawn as redundant. The registry mirrors the dialog's
  props rather than deriving them — a type-only import would re-enter the
  integration typecheck program — and a test in the dialog's own suite pins
  the assignability.
- **process.env guard.** The health probe resolves a bare executable name
  through the host `PATH`; that access is now registered in
  `allowedProcessEnvAccesses` with its reason, as the guard requires.
- **Verification.** cli hooks battery 70/70 across six files including the new
  wire-boundary suite; the workspace hooks listing expectation passes;
  `process-env-guard` 3/3; the managed-host source boundary guard plus the
  statistics and dialog suites 30/30; App, build-artifact and the whole
  messages directory 2498/2498 across 77 files; full typecheck including the
  integration project 0 errors; managed-host bundle 0/8 daemon markers with
  the build-time stub removed; ratchet and Prettier/ESLint clean.
  Mutations: re-adding `env` reds two wire cases, re-adding `headers` reds one,
  restoring the static dialog import reds the managed-host boundary guard, and
  dropping the `PATH` allowance reds the env guard; every source restores
  byte-identical. Locally `acpAgent.test.ts` is
  952/1030 with all 78 failures carrying the inherited
  `getProjectMemoryOwner is not a function` signature in the MCP/managed-parent
  family — the signature round 4 reproduced on a pure-main base arm, unrelated
  to this two-field omission (retracted in the next revision below: these 78
  failures were a local false red caused by `QWEN_CODE_SERVE=1` leaking into
  the test process; clearing the variable passes 1030/1030). The remaining shard-2/2 reds are inherited: four
  acp-bridge shutdown cases from #16771 (alignment fix #20065 open) and the
  broker preferred-port case (#20051 open); this PR touches neither subsystem.

## Revision (review round 5, takeover of an idle parallel WIP)

- **Secret-bearing fields fully off the hook wire.** Command `env` and http
  `headers` are omitted from the serve listing (they carry resolved secrets);
  exec-form `args` were already replaced by the placeholder-preserving display
  text in round 4. The settings-facing hook listing in acpAgent masks the same
  two fields via `redactHookSecrets` and restores them on write, and the
  management UI reads neither (key, health and delete never use them), so no
  consumer loses data. New `hooks-wire.test.ts` pins both omissions plus
  shell-form and other-type passthrough; the acpAgent listing expectations are
  updated; re-adding `env` or `headers` to the serializer kills the new tests.
- **Concurrent-WIP takeover.** An idle parallel session left this hardening
  uncommitted in the shared worktree. Audited cross-surface (the UI reads
  neither field; public bridge/SDK types remove both fields), corrected its
  unsupported doc claim that the inherited failures stopped reproducing (they
  do not; single-test and single-file control arms below), and completed
  verification, commit and push.
- **CI at d78260ffb9a (run 48841408771).** `Lint & Static` red = `npm audit`
  ENOLOCK inside the runner's isolated lint HOME (lockfile missing from that
  runner's cache, hz10-11); `Test (ubuntu)` and `Integration Tests (no-AK)`
  are aggregation gates logging `SHARDS_RESULT: skipped` — cascades, no test
  signal. Later cross-PR runs of the same workflow show Lint success, i.e. a
  runner-cache transient. A full rerun was issued without an accompanying push.
- **Inherited reds, corrected attribution.** The 78 managed-parent `acpAgent`
  failures reported in rounds 4-5 are a local false red: `QWEN_CODE_SERVE=1`
  leaking from a serve session activates the managed-parent path whose mock
  lacks `getProjectMemoryOwner`; clearing the variable greens the suite
  (1030/1030, matching the round-5 container). The 4 `acp-bridge` shutdown
  failures are genuinely inherited from #16771 (env-independent; reverting only
  `session-control-plane.ts` to `6ea8e197c3d^` turns them green, 1173/1173).
- **Verification at 228fc93f3ca.** Full build and typecheck exit 0; CLI eight-file battery 1694/1694 (incl. wire-boundary and process-env-guard); Web Shell seven-suite battery 811/811 (incl. the chat-core source-graph boundary); serve-boundary + acp-boundary + ratchet gates 45 passed / 1 skipped; SDK hooks 4/4; lint 0 and Prettier clean; managed-host 0/8 daemon markers with positives; transcript clean of daemon markers; paired export base 2,194,876 / head 2,194,757 (merge-base a9a529b4a5c); Chromium E2E 3/3 and container WebKit 1/1 refreshed at this head; real-daemon probe 16/16 with whole-body secret-absence assertions. Round-5 deltas: command env and http headers fully off the hook wire (wire-boundary tests; re-adding either kills them); the hooks manage dialog moved to a daemon-free capability registry registered only by the daemon app entry (build-time stub withdrawn; the chat-core boundary test pins the source graph); the hook key contract lives in packages/serve/src/support/runtime per the serve import-boundary gate. Attribution correction: the 78 managed-parent failures are a local QWEN_CODE_SERVE=1 env-leak false red (cleared: 1030/1030); the 4 acp-bridge shutdown failures remain inherited from #16771 (single-file control arm). CI at d78260ffb9a: Lint ENOLOCK isolated-home cache transient plus two aggregation-gate cascades; full rerun issued.

## Revision (2026-12-13, adversarial privacy audit)

- **Legacy payloads needed a separate admission boundary.** The old child
  serializer sends command `env`, HTTP `headers`, and resolved text. The
  daemon's spread of a child entry could therefore leak these values even when
  the new serializer was secret-free. Enrichment alone also allowed the
  settings-failure fallback to return unprocessed child data. The daemon now
  normalizes child status before that path and before session-hook responses.
- **Projection evidence is not an authorization input.** The current child
  adds `HOOK_PUBLIC_PROJECTION` only after its real serializer; it is not read
  from settings or inferred from `hookKey`. Unmarked payloads are reduced to
  typed event/source/enabled/health state and required empty command/URL/prompt
  fields. Text, matcher, hookId and disabled-reason text, mute diagnostics and
  the destructive management key are withheld. The marker is removed before
  public responses, and the global toggle and normal write/generation guards
  remain unchanged. Older clients cannot be made writable on the strength of a
  redacted payload or an old key.
- **Runtime validation, not just type declarations.** Follow-up review found
  that weakly validated nested settings could put expanded secrets in fields
  such as timeout, or even command itself. Both current and legacy serializers
  now retain only finite numbers, real booleans, known enum values and pure
  string arrays where those types are expected. Unknown event/source/health
  enums and compound values are withheld; placeholders never support a key or
  an inferred `ok`. Healthy literal fields remain present.
- **Circuit-breaker diagnostics are another secret-bearing surface.** A real
  failure can put the expanded executable path in the mute reason. Public
  `muteMessage` is now omitted whenever the hook may have expanded values
  (including a non-empty command `env` or HTTP `headers` map) or its matcher
  was expanded. Core retains the original error internally. Literal shell-form
  spawn errors remain visible only when no exec arguments, matcher expansion,
  `$` command placeholders, resolver-original-value metadata, or env/headers
  maps can be involved. Ordinary literal commands, URLs, and prompts remain
  visible through the current projection.
- **The regression arms are deliberately asymmetric.** One arm has a legacy
  key alongside expanded command/env/header/text despite having no current
  marker; another proves that a current literal projection survives while the
  transport marker does not escape. A real `spawn` ENOENT feeds a real
  `HookCircuitBreaker`, first demonstrating the raw diagnostic and then checking
  that both public status shapes omit it. These tests do not change the
  original raw settings, command identity, or approval hash. The independently
  executed daemon and browser scenarios remain separate acceptance legs.

## Follow-up

- PR 1 (`#19955`, merged): core consumption of `hooks.disabled`, core
  `hookKey`/health exports, and live `disableAllHooks` hot toggling; the serve
  health probe can be further consolidated onto core's health helper in a
  subsequent cleanup if desired.
- PR 3: CLI TUI parity using the same contract.
- Per-hook execution error aggregation, if wanted, needs a daemon-side store
  fed by hook-lifecycle telemetry (out of scope here).

## Revision (cross-runtime dialog and trust follow-up)

- **Session ownership remains intact.** A selected-runtime multiplex
  subscription still resolves a session within that runtime; the active
  session must not be borrowed to subscribe to a different workspace's event
  stream. The dialog uses the provider's existing event signals only when the
  connection is connected with an active session id and the displayed
  workspace matches that session. A workspace whose session has not been
  created yet, other workspaces, Standalone and Live connections use serialized
  read-only management queries every five seconds through the selected
  workspace route. Each poll is scheduled only after the previous read
  settles. Converting to a primary-session subscription is never a fallback.
  Standalone and Live connections have no product workspace cwd: the daemon's
  primary cwd must not enable event-driven refresh for them. They use the same
  serialized read-only polling fallback. This is explicitly a polling
  compatibility behavior, not a claim of live workspace-wide SSE.
- **Unsupported or unavailable observation degrades conservatively.** An
  untrusted secondary cannot be promoted to a primary subscription, and an
  untyped legacy transport is not used as evidence of scoped observation.
  Read-only polling keeps the selected workspace authoritative; write,
  generation, approval and runtime-lifecycle rules are unchanged. Within the
  current workspace, existing signals still trigger immediate refresh.
- **Approval metadata is a readable, limited projection.** An untrusted
  secondary may report `initialized: false` and no loaded hook entries while
  still reporting a pending approval and its hash-scoped literal list. The
  sidebar uses that actual pending list to make the Hooks review entry
  reachable; it does not invent initialized hooks or expose resolved
  executable forms. Trust and project-hook execution remain unchanged.
- **Revoking trust also narrows retained presentation.** Only the Hooks
  facet remains readable for an untrusted secondary. Earlier MCP, skill,
  extension, channel and context summaries are not replayed from the retained
  overview after trust is lost, including through header actions. Other
  management surfaces retain their trusted-only gates.

## Revision (cross-runtime identity and error envelope hardening)

- **An expanded alias must resolve back to its raw origin.** For each runtime,
  the daemon resolves the raw user hooks with that runtime's own environment;
  it never reuses an environment-selected snapshot as a different runtime's
  layer. A new alias is accepted only when its event, raw definition index and
  raw hook index still match the unique origin. Ambiguous, missing or sibling
  positions are not expanded. This permits the same dynamic hook to be
  disabled under each runtime's key without disabling a literal hook that
  happens to resolve to the same identity. Command deletion remains bound to
  its original literal identity.
- **Error envelopes are projected as well as hook rows.** Current and legacy
  child errors can contain expanded commands, paths or other values. Public
  errors retain only the known `hooks` / `session_hooks` kinds, `error`
  status, a validated closed-set `errorKind` when present, and daemon-authored
  generic text. Raw error messages, hints, malformed cells and unknown
  categories are withheld. Non-array error envelopes are overwritten and
  discarded rather than surviving the `...status` spread. Sanitization remains
  before enrich, so fallback construction cannot replay
  the original envelope. Internal runtime diagnostics, approval hashes and
  destructive hook identities are unchanged.
