# DW2: Native `grep_search` for External Workspaces

[English](external-workspace-grep-search.md) | [简体中文](external-workspace-grep-search.zh-CN.md)

- **Status**: Proposed
- **Baseline commit**: `4945a222710`

## 1. Context & Empirical Baseline

External Workspaces — Personal Workers attached through `worker-gateway` and served under `hosted-workspace-external-files/1` (`--no-shell` / files-only mode) and `hosted-workspace-external-shell/1` (external foreground shell mode) — currently expose only `read_file`, `write_file`, `edit`, `glob`, and (for `external-shell/1`) foreground `run_shell_command`. Native content search (`grep_search`) is unavailable:

- Under `hosted-workspace-external-files/1`, the model has no content-search primitive and must enumerate paths with `glob` and read files individually with `read_file`.
- Under `hosted-workspace-external-shell/1`, the model falls back to `run_shell_command` (`rg`/`grep`), which triggers shell approval prompts in `default`/`auto-edit` modes, loses read-only concurrent batching (`HOSTED_READONLY_TOOL_CONCURRENCY = 6`), incurs foreground shell capture/drain overhead, and bypasses structured containment and host-path relativization.

An empirical audit of HEAD `4945a222710` shows which pieces are already pre-wired and which layers block native `grep_search`:

| Layer                                 | Current state at `4945a222710`                                                                                                                                                                                                                                                                                                                                  | Gap                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Harness read-only concurrency         | `packages/serve/src/hosted-workspace-tool-turn-parallel.ts:37-42` already includes `ToolNames.GREP` in `HOSTED_READONLY_BROKER_TOOL_NAMES`.                                                                                                                                                                                                                     | Declaration, input validation, approval pre-approval, recovery allowlists, and 64 KiB line-bounded truncation cover `glob` only.                                                                                                                                                                                                                                                                                   |
| Harness external profile declarations | `packages/serve/src/hosted-workspace-tool-turn.ts:2486-2505` returns `[...HOSTED_WORKSPACE_FILE_TOOLS, HOSTED_GLOB_TOOL]` and `[...HOSTED_WORKSPACE_EXTERNAL_SHELL_TOOLS, HOSTED_GLOB_TOOL]` early, before calling `this.broker.resolveCapabilities()`.                                                                                                         | No `HOSTED_GREP_TOOL` declaration; external profiles do not consult `/runtimes:capabilities` to check whether the connected Personal Worker supports grep.                                                                                                                                                                                                                                                         |
| Core `RipGrepTool` & `ripgrepUtils`   | `packages/core/src/tools/ripGrep.ts:195-199, 786-790` calls `resolveAndValidatePath(..., { allowFiles: true, allowExternalPaths: true })`; `performRipgrepSearch` (`ripGrep.ts:520-597`) omits `--follow`, passes `--no-config`, and uses `buildSanitizedRipgrepEnv()` (`packages/core/src/utils/ripgrepUtils.ts:304-314`), which blanks `RIPGREP_CONFIG_PATH`. | No `containmentRoot` option (unlike `GlobTool` in `packages/core/src/tools/glob.ts:125, 187-196`); `rgArgs.push(...paths)` (`ripGrep.ts:597`) lacks a preceding `'--'` separator; `runRipgrep` (`ripgrepUtils.ts:796`) hardcodes `RIPGREP_RUN_TIMEOUT_MS = 10_000` (`:40`) and `RIPGREP_BUFFER_LIMIT = 20_000_000` (`:21`, 20 MB) without `killSignal: 'SIGKILL'` or signal forwarding to `resolveHealthyRipgrep`. |
| Worker toolset & executor             | `packages/serve/src/managed-worker-tool-config.ts:401-407` already returns `true` for `getUseRipgrep()` and `getUseBuiltinRipgrep()`, and `getFileReadCacheDisabled()` returns `true` (`:302`).                                                                                                                                                                 | `ToolNames.GREP` is absent from `ALL_MANAGED_TOOL_NAMES` (`managed-worker-tool-config.ts:45-55`), `importToolFactory` (`:538`), `createManagedToolSet` (`managed-runtime-toolset.ts:59-74`), and `ADMITTED_TOOL_NAMES` (`managed-runtime-tool-executor.ts:343-360`). No input/output containment fence, cross-session filtering, or host-path relativization for `grep_search`.                                    |
| Java Control Plane & Runtime Broker   | `ManagedAcpFrames.toolKind` (`ManagedAcpFrames.java:1024`) already maps `"grep_search"` to `"search"`; `DefaultManagedExtensionPermissionPolicy.java:55-59, 241` already normalizes aliases to `"grep_search"` and includes it in `READ_TOOLS`.                                                                                                                 | Hardcoded tool allowlists in `RuntimeDispatchPayloadAdmission.java:118`, `RuntimeExecutionDispatcher.java:216, 305`, `VerifiedDispatchPayload.java:27`, `WorkspaceRuntimeTransport.java:938`, and `WorkspaceProfileLifecycleVerifier.java:339` admit only `read_file`, `write_file`, `edit`, `glob` (and read-only sets admit only `read_file`, `glob`).                                                           |
| Personal Worker & `worker-gateway`    | `PersonalWorkerAgent.capabilities()` (`packages/cli/src/worker/personal-worker-agent.ts:406-416`) advertises `files/1`, `files/list-dir/1`, `workspace/git/1`, and (when shell is enabled) `fg-shell/1`, `terminal/1`. `worker-gateway` reconciles `foregroundShellSupported` via `POST /internal/managed-workspaces/v1/storage:update-capabilities`.           | No grep capability token or runtime `rg` health probe; no `grepSupported` synchronization or `/runtimes:capabilities` exposure to prevent dispatching `grep_search` to older Personal Workers.                                                                                                                                                                                                                     |

## 2. Goals, Non-Goals & Rollout Scope

### Goals

- Enable native, read-only `grep_search` for **both** External Workspace profiles: `hosted-workspace-external-files/1` (pure files / `--no-shell`) and `hosted-workspace-external-shell/1` (external foreground shell).
- Enforce defense-in-depth containment in both `RipGrepTool` (`containmentRoot`) and `ManagedToolExecutor` (matching and strengthening `GlobTool`'s security fence) against path traversal, symlink escapes, CLI flag injection, cross-session leakage, unbounded resource usage, and host-path disclosure.
- Preserve strict backward compatibility with older Personal Workers and older deployments: never declare or dispatch `grep_search` to a Personal Worker that has not advertised the new capability, avoiding runtime `409 managed_runtime_identity_conflict` (`"Managed Runtime does not admit this tool."`) failures without minting new persisted `toolProfile` or `capabilityDigest` versions.
- Unlock read-only concurrent batching (`HOSTED_READONLY_TOOL_CONCURRENCY = 6` on Harness, `VerifiedDispatchPayload.readOnly()` on Runtime Broker) and search pre-approval (`SEARCH_PREAPPROVED_TOOLS`) for `grep_search`.
- Partition delivery into small, independently verifiable slices that stay comfortably within the Core Infrastructure Triage Gate defined in `AGENTS.md`.

### Non-Goals & Phased Boundaries

- **Local Managed Workspaces are explicitly deferred to a follow-up phase.** Local profiles (`hosted-workspace-files/*`, `hosted-workspace-shell/*`, `hosted-workspace-read/1`) carry additional surfaces excluded from External Workspaces by `hasHostedExternalExcludedOptions` (`packages/serve/src/hosted-workspace-profiles.ts:169-195`): Public Plan Mode (`hosted-plan-mode.ts:41`), Team Member Plan Mode (`hosted-workspace-tool-turn.ts:821`), extension read-only asset `extension_source` routing (`hosted-extension-tool-context.ts:39`, `managed-extension-context-setup.ts:591`), Public Child Agent launch pinning (`hosted-workspace-tool-turn.ts:8554`, `ManagedExtensionAgentLaunch.java:335`), resident/CSI file workers (`managed-csi-file-worker.ts`), and local prompt-surface snapshots (`hosted-harness-prompt-surface.integration.test.ts:162`). Slice 1 (Core + Worker Executor) and Slice 2 (Java Broker read-only admission/verifier) lay the shared foundation so flipping Local Managed Workspaces on later requires only a small follow-up PR.
- **No `packages/qwen` (new `qwen --acp` child) changes needed.** `packages/qwen` is not part of the Managed Agent Hosted Harness / Personal Worker runtime execution path and already maps `grep_search` to `'search'` in `packages/qwen/src/acp/update-meta.ts:138`.
- **No new `WorkspaceToolProfiles` strings, no new `capabilityDigest` constants, and no SQL Flyway migrations.** Existing saved External Workspace sessions gain `grep_search` automatically once their Personal Worker upgrades and reconnects.
- **No JS grep fallback on External Workers.** If neither a healthy system `rg` nor the bundled `rg` binary works on the Personal Worker host, the worker simply omits `files/grep/1` instead of falling back to slow, unbounded JS directory scanning.
- **No write operations, no `--follow` symlink traversal, no regex-replace mode, and no Web Shell UI changes** (`ManagedAcpFrames.toolKind` already classifies `grep_search` as `"search"`).

## 3. End-to-End Architecture & Data Flow

### 3.1 Capability Synchronization Flow (Startup & Reconnect)

```text
Personal Worker Agent (packages/cli/src/worker/personal-worker-agent.ts)
  │ Startup health probe: canUseRipgrep(true) (bounded 5s timeout)
  │ capabilities() -> ['files/1', 'files/list-dir/1', 'workspace/git/1',
  │                    ...(rgHealthy ? ['files/grep/1'] : []),
  │                    ...(shellEnabled ? ['fg-shell/1', 'terminal/1'] : [])]
  ▼ register / heartbeat (WebSocket or HTTP poll)
worker-gateway (packages/worker-gateway/src/worker-service.ts)
  │ Persists capabilities_json in SQLite; syncNodeCapabilities() computes:
  │   foregroundShellSupported = capabilities.includes('fg-shell/1')
  │   grepSupported            = capabilities.includes('files/grep/1')
  ▼ POST /internal/managed-workspaces/v1/storage:update-capabilities
Java ExternalStorageRegistrationController -> ExternalStorageRegistrationStore
  │ Persists alias.grepSupported inside existing JSON alias column (no DDL migration)
  │ Legacy rows (field absent / null) decode to allowsGrep() == false (fail-closed)
```

### 3.2 Turn Declaration & Tool Execution Flow

```text
Hosted Harness (packages/serve/src/hosted-workspace-tool-turn.ts)
  │ External profile turn start (external-files/1 or external-shell/1):
  │   POST /runtimes:capabilities -> RuntimeBrokerHttpProtocol -> ManagedRuntimeCoordinator
  │   Response includes optional grepSupported (true iff registered.allowsGrep())
  │   If grepSupported === true -> declare HOSTED_GREP_TOOL alongside HOSTED_GLOB_TOOL
  ▼ Model invokes grep_search (concurrently up to HOSTED_READONLY_TOOL_CONCURRENCY = 6)
  │ Harness validates pattern / path / glob / limit; pre-approved via SEARCH_PREAPPROVED_TOOLS
  ▼ Tool v2 deferred dispatch via HostedWorkspaceBroker
Java Runtime Broker
  │ 1. RuntimeDispatchPayloadAdmission: admits grep_search as External file Tool v2
  │ 2. VerifiedDispatchPayload: marks grep_search readOnly = true (shared read slots)
  │ 3. RuntimeExecutionDispatcher: dispatches & settles failed read claims cleanly
  │ 4. WorkspaceRuntimeTransport: fail-closed check (allowsGrep() == true) before wire relay
  ▼ HTTP tunnel through worker-gateway -> Personal Worker attested runtime (/execute)
Personal Worker ManagedToolExecutor -> RipGrepTool (containmentRoot = session directory)
  │ 1. Input fence: pattern/glob/limit bounds + realpathDeepestExisting + escapesSession
  │    + ownsAnotherSessionDir
  │ 2. Pre-execution sibling dir exclusion (--glob '!<relDir>/**' / '!<relDir>')
  │ 3. Bounded rg execution: --no-config, --, no --follow, --max-filesize, --max-columns,
  │    timeout 10s (SIGKILL), maxBuffer 4 MiB, AbortSignal wired
  │ 4. Full-set post-check (before limit/char truncation): realpath escape fail-closed
  │    + racing sibling hit stripping before totalMatches count
  │ 5. Path relativization (realRoot + root) on llmContent, returnDisplay, resultFilePaths, error
  ▼ Settled ToolResult -> Harness formatHostedBrokerToolResult / hosted-runtime-recovery
  │ Line-bounded truncation backstop to <= 64 KiB (maxInlineResourceBytes)
```

## 4. Layer 1: Tool Declarations, Profiles & Harness Turn Pipeline

### 4.1 Tool Declaration (`packages/serve/src/hosted-workspace-tool-declarations.ts`)

Add `HOSTED_GREP_TOOL: FunctionDeclaration` beside `HOSTED_GLOB_TOOL`:

```ts
export const HOSTED_GREP_TOOL: FunctionDeclaration = {
  name: 'grep_search',
  description:
    'Search file contents in the remote Workspace using a regular expression (ripgrep syntax). Returns workspace-relative file paths, 1-based line numbers, and matching lines. Case-insensitive by default; respects .gitignore and .qwenignore.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        description:
          'Regular expression pattern to search for in file contents.',
      },
      path: {
        type: 'string',
        description:
          'File or directory to search, relative to the saved Session working directory. Omit to search the whole working directory.',
      },
      glob: {
        type: 'string',
        maxLength: 256,
        description:
          'Optional glob filter for files (for example "*.ts", "*.{ts,tsx}", or "!*.min.js").',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        description:
          'Optional maximum number of matching lines to return (default 200, max 500).',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
};
```

Key declaration constraints:

- `additionalProperties: false` keeps the wire input closed and deterministic for canonical request digests.
- `path` is explicitly Workspace-relative (matching `HOSTED_GLOB_TOOL` and `HOSTED_WORKSPACE_FILE_TOOLS`); host paths are rejected.
- `limit` is explicitly bounded (`1..500`, default `200` on managed workers) so models can request narrower or wider slices without unbounded memory or Session Store growth.

### 4.2 Profile Gating & Turn-Start Capability Refresh

In `packages/serve/src/hosted-workspace-tool-turn.ts:2486-2505`:

- Currently, `HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE` and `isHostedWorkspaceExternalShellProfile(this.profile)` return immediately without calling `this.broker.resolveCapabilities()`.
- In addition, `HostedWorkspaceBroker.resolveCapabilities()` (`packages/serve/src/hosted-workspace-broker.ts:511-523`) memoizes `this.capability` once per broker instance.
- **Design**:
  1. Extend `HostedWorkspaceBroker` with a lightweight `resolveExternalGrepSupported(signal?: AbortSignal): Promise<boolean>` (or `resolveCapabilities({ refresh: true })` for external profiles) that queries `POST /runtimes:capabilities` on each external turn start and reads the optional boolean `response['grepSupported'] === true`.
  2. `/runtimes:capabilities` is a control-plane DB read (`ManagedRuntimeCoordinator.java:161-171`) and does **not** provision or wake an idle Personal Worker. Querying it per turn adds one lightweight internal RPC, ensures zero cold-start penalty on conversational turns, and picks up Personal Worker upgrades or downgrades on the very next turn without recreating the Session.
  3. **Graceful degradation**: if an older Runtime Broker omits `grepSupported` or returns `404` on `/runtimes:capabilities`, treat `grepSupported` as `false` and omit `HOSTED_GREP_TOOL` cleanly.
  4. Both `hosted-workspace-external-files/1` and `hosted-workspace-external-shell/1` append `HOSTED_GREP_TOOL` when and only when `grepSupported === true`.
  5. Keep `isHostedWorkspaceGlobProfile` (`packages/serve/src/hosted-workspace-profiles.ts:151-158`) unchanged or add a parallel `isHostedWorkspaceSearchCapableProfile` helper; `hosted-workspace-profiles.ts` requires **no new profile constants**.

### 4.3 Harness Input Validation, Concurrency, Approval & Recovery

Every place in `packages/serve/src` that currently special-cases `'glob'` must be audited and updated cleanly for `'grep_search'`:

1. **Input validation (`packages/serve/src/hosted-workspace-tool-turn.ts`, adjacent to the `call.name === 'glob'` branch at `:4957-5005`)**:
   - `pattern`: must be a non-empty string with length `<= 1000` and no NUL (`\0`) byte.
   - `path`: blank string or `null` is omitted (`delete input['path']`, matching `glob` at `:4975-4984`); otherwise normalized with `normalizeWorkspaceRelativePath(rawPath.trim())` so absolute paths, `..` traversal, and host paths fail immediately as model-correctable validation errors with zero durable Runtime work.
   - `glob` is optional. Omit blank or `null` values. Limit the raw filter to 256 characters and reject control characters. Check the pattern after any leading `!` with `checkHostedGlobPattern()` for balanced braces, at most 64 alternatives and relative paths.
   - `limit`: optional; must be a safe integer in `[1, 500]`.
2. **Read-only parallel dispatch (`packages/serve/src/hosted-workspace-tool-turn-parallel.ts`)**:
   - `HOSTED_READONLY_BROKER_TOOL_NAMES` (`:37-42`) **already contains `ToolNames.GREP`**. No change is required to enable 6-way concurrent execution alongside `read_file` and `glob`.
3. **64 KiB Session Store inline-limit backstop (`hosted-workspace-tool-turn-parallel.ts:225-256, 336-355` and `hosted-runtime-recovery.ts:458-475`)**:
   - `HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes` is `65_536` bytes (`64 KiB`).
   - Generalize `truncateHostedGlobResponse` (or pass a tool-specific truncation hint) so both `call.name === 'glob'` and `call.name === 'grep_search'` keep the longest whole-line prefix that fits within `maxInlineResourceBytes` + `fitsInline(...)` instead of discarding the entire result with `outputOmitted: true`.
   - Apply the same generalization in `packages/serve/src/hosted-runtime-recovery.ts:467` for recovered settled `grep_search` results.
4. **Pre-approval (`packages/serve/src/hosted-tool-approval.ts:105`)**:
   - Add `'grep_search'` to `SEARCH_PREAPPROVED_TOOLS` (`['glob', 'grep_search']`), so `hostedApprovalAsks()` (`:168-177`) pre-approves `grep_search` in `default`, `auto`, and `auto-edit` modes whenever `globProfile` is true (which includes `external-files/1` and `external-shell/1`). Undeclared `grep_search` calls on old workers are still refused before approval.
5. **Recovery & approval-continuation allowlists**:
   - `packages/serve/src/hosted-workspace-tool-turn.ts:3146-3170` (`results_ready` fast-path resume allowlist for `HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE`): include `'grep_search'` in both settled-batch and read-only-batch lists.
   - `packages/serve/src/hosted-workspace-tool-turn.ts:4475-4486` and `packages/serve/src/hosted-approval-continuation.ts:68-78` (`NATIVE_TOOLS`): include `'grep_search'` so a mixed batch (e.g., `grep_search` + `edit` in `default` mode) can serialize and resume its approval continuation cleanly.
6. **Untouched local-only paths (documented for Phase 2)**:
   - `hosted-plan-mode.ts:41` (`HOSTED_PUBLIC_PLAN_READS`), `hosted-workspace-tool-turn.ts:821` (`HOSTED_PLAN_MODE_READS`), `hosted-workspace-tool-turn.ts:8554` (public child launch), `hosted-extension-tool-context.ts:39`, and `managed-extension-context-setup.ts:591` remain untouched in DW2 because External Workspaces exclude plan mode, public child agents, and extension assets.

## 5. Layer 2: Core `RipGrepTool` Containment & Worker Executor Security Fence

### 5.1 Security & Resource Gaps in `RipGrepTool` vs. `GlobTool`

| Dimension               | `GlobTool` at `4945a222710` (`packages/core/src/tools/glob.ts`)                                                                                                    | `RipGrepTool` at `4945a222710` (`packages/core/src/tools/ripGrep.ts`)                                                                                                            | DW2 Design Fix                                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Containment root        | Accepts `GlobToolOptions.containmentRoot` (`glob.ts:125, 187-196`), canonicalized via `realpath` in `glob-contained-native.ts:249-255` and `glob-search.ts:66-68`. | Hardcodes `allowExternalPaths: true` (`ripGrep.ts:198, 788`); no `containmentRoot`.                                                                                              | Add `RipGrepToolOptions.containmentRoot`; enforce canonical realpath containment on target `path` and every output hit.                                                                                                                                          |
| CLI argument separation | N/A (native walk / `fd`).                                                                                                                                          | `rgArgs.push(...paths)` (`ripGrep.ts:597`) has **no `'--'` separator**.                                                                                                          | Always insert `'--'` immediately before `...paths` in `performRipgrepSearch`.                                                                                                                                                                                    |
| Symlink behavior        | Never follows outward symlinks under `containmentRoot`.                                                                                                            | Does not pass `--follow` (`-L`), uses `--no-config` + `RIPGREP_CONFIG_PATH=''`, **but `rg` follows an explicit symlink passed directly in `paths`**.                             | Canonicalize `params.path` with `realpathNearestExisting` / `realpathDeepestExisting` before spawning `rg`; verify every matched file's own realpath AND parent realpath post-execution.                                                                         |
| Cross-session isolation | Input & output `ownsAnotherSessionDir` checks (`managed-runtime-tool-executor.ts:3739, 4018`).                                                                     | None.                                                                                                                                                                            | Input rejection + pre-execution `--glob '!<relDir>/**'` & `'!<relDir>'` exclusions + post-execution racing-sibling stripping before `totalMatches` (zero presence oracle).                                                                                       |
| Timeout & cancellation  | `executionTimeoutMs: 5_000` (`managed-worker-tool-config.ts:544`).                                                                                                 | Hardcoded `RIPGREP_RUN_TIMEOUT_MS = 10_000` (`ripgrepUtils.ts:40`); default `SIGTERM` kill; `runRipgrep` (`:796`) does not forward `signal` to `resolveHealthyRipgrep`.          | Add `RipgrepRunOptions` (`timeoutMs`, `maxBufferBytes`, `killSignal: 'SIGKILL'`); forward `signal` to `resolveHealthyRipgrep`; managed worker sets `executionTimeoutMs: 10_000`.                                                                                 |
| Output & memory bounds  | `maxInlineResourceBytes` backstop + worker cap.                                                                                                                    | `RIPGREP_BUFFER_LIMIT = 20_000_000` (`ripgrepUtils.ts:21`, 20 MB); no `--max-filesize` / `--max-columns`; `DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES = 1000` (`config-constants.ts:8`). | Managed worker configures `maxBufferBytes: 4 * 1024 * 1024` (4 MiB), `--max-filesize 2097152`, `--max-columns 500`, `--max-columns-preview`, `defaultMaxMatches: 200`, `maxMatchesLimit: 500`, `maxOutputChars: 25_000`, `maxOutputBytes: 32_768`, `threads: 2`. |
| Full-set post-check     | Exposes `collectedFilePaths` (pre-slice) checked by executor (`managed-runtime-tool-executor.ts:3995`).                                                            | Exposes only `resultFilePaths` (post-slice visible lines, `ripGrep.ts:422-428`).                                                                                                 | Enforce containment and sibling filtering over **all** parsed matches inside `GrepToolInvocation` before computing `totalMatches` and slicing, and expose `collectedFilePaths` for executor defense-in-depth verification.                                       |
| Host-path hygiene       | `relativizeGlobResult` / `relativizeGlobText` on both success and catch error paths (`managed-runtime-tool-executor.ts:4032, 4132-4142`).                          | Emits absolute paths in `llmContent` and `resultFilePaths`.                                                                                                                      | Format paths relative to `containmentRoot` in `RipGrepTool` AND run `relativizeGlobResult` / `relativizeGlobText` in `ManagedToolExecutor` on both success and error paths.                                                                                      |

### 5.2 `RipGrepTool` & `ripgrepUtils` Enhancements (`packages/core`)

1. **`packages/core/src/utils/ripgrepUtils.ts`**:
   - Add an optional `options?: RipgrepRunOptions` parameter to `runRipgrep(args, signal, useBuiltin, options)` (backward compatible for all existing callers):
     ```ts
     export interface RipgrepRunOptions {
       readonly timeoutMs?: number;
       readonly maxBufferBytes?: number;
       readonly killSignal?: NodeJS.Signals;
       readonly cwd?: string;
     }
     ```
   - Forward `signal` into `resolveHealthyRipgrep(useBuiltin, signal)` at `ripgrepUtils.ts:796` so aborting during binary probing terminates immediately.
   - Pass `options?.timeoutMs ?? wslTimeout()`, `options?.maxBufferBytes ?? RIPGREP_BUFFER_LIMIT`, `options?.killSignal` (using `'SIGKILL'` for managed execution so stuck `rg` workers cannot outlive timeout/abort), and optional `cwd` to `execFile` in `runRipgrepOnce`.
   - Extend `withSingleRipgrepThread(args, expectedThreads)` so EAGAIN retry also handles `--threads 2` (or any `--threads <N>` where `N > 1`), not only `'4'`.
   - Keep `buildSanitizedRipgrepEnv()` (`RIPGREP_CONFIG_PATH = ''`) and `resolveHealthyRipgrep` (PATH `rg` verified with `RIPGREP_SEARCH_PROBE_ARGS` + bundled `vendor/ripgrep/<arch>-<platform>/rg` fallback with `ensureBundledRipgrepExecutable` and `ensureMacBinarySigned`) intact for ARM64/x64 portability across `darwin`, `linux`, and `win32`.

2. **`packages/core/src/tools/ripGrep.ts`**:
   - Add `RipGrepToolOptions` to `new RipGrepTool(config, options?)` (default `options = {}` preserves 100% existing CLI behavior):
     ```ts
     export interface RipGrepToolOptions {
       readonly containmentRoot?: string;
       readonly executionTimeoutMs?: number;
       readonly maxBufferBytes?: number;
       readonly maxOutputChars?: number;
       readonly maxOutputBytes?: number;
       readonly defaultMaxMatches?: number;
       readonly maxMatchesLimit?: number;
       readonly maxFileSizeBytes?: number;
       readonly maxColumns?: number;
       readonly threads?: number;
     }
     ```
   - The internal guard uses `excludeGlobs` for directory exclusions, `isExcludedPath` for single paths and `hasExcludedPaths` for batches. The model-facing JSON schema stays unchanged.
   - **Containment semantics when `containmentRoot` is configured**:
     - Canonicalize `realRoot = realpathNearestExisting(containmentRoot)` (fail closed if `containmentRoot` does not exist or cannot be canonicalized).
     - Never set `allowExternalPaths: true`. In both `validateToolParamValues()` and `execute()`:
       - Resolve `params.path` against `containmentRoot` (rejecting tilde expansion outside `containmentRoot` and any relative/absolute path whose `realpathNearestExisting` escapes `realRoot` via `isSubpath(realRoot, realTarget)`).
       - Reject missing targets or dangling symlinks pointing outside `realRoot` (leveraging `realpathNearestExisting`'s `resolveLeafSymlink` at `packages/core/src/utils/paths.ts:476-510`).
       - Explicitly verify a target symlinked file (`lstat`/`realpath`) resolves inside `realRoot`, closing the `rg <symlink-file>` loophole.
     - Always emit `'--'` immediately before `...paths` in `performRipgrepSearch()`.
     - Never pass `--follow` (`-L`), `--pre`, or `--replace`. Always keep `--no-config`.
     - When configured: pass `--max-filesize <maxFileSizeBytes>` (`2097152`), `--max-columns <maxColumns>` (`500`), `--max-columns-preview`, `--threads <threads>` (`2`), and any pre-execution sibling `excludeGlobs` (`--glob !<relDir>/**`, `--glob !<relDir>`).
     - `rg` applies the size limit during directory walks. Check explicit files against the same byte limit before spawning and treat oversized files as a miss. Recheck Git ignore rules before counting hits for explicit paths and positive globs.
     - **Post-parse full-set verification before counting & slicing**:
       - Cache `realpath` per unique parent directory AND resolve `realpath` of each unique matched file path.
       - If any matched file's canonical parent or canonical file path escapes `realRoot` (e.g., TOCTOU symlink replacement during scan), throw a generic containment error (`'Grep results must stay within the Session working directory.'`) without revealing the target path.
       - Check ownership of all unique paths in one batch. If a sibling appeared during the scan, filter individual hits before counting and truncating. Independently verify all retained paths and honor cancellation between batches.
     - **Bounded output & relative display**:
       - Clamp effective line limit to `Math.min(params.limit ?? defaultMaxMatches, maxMatchesLimit, config.getTruncateToolOutputLines())`.
       - Apply `maxOutputChars` (`25_000`) and UTF-8 `maxOutputBytes` (`32_768`) to the final text, including the header, notices, misses and incomplete searches. Keep Unicode code points intact at each cut.
       - When `containmentRoot` is set, format every emitted match path relative to `realRoot` using `/` separators (and emit `collectedFilePaths` containing all verified canonical hit paths before truncation so `ManagedToolExecutor` can run independent defense-in-depth checks).

### 5.3 Worker Executor Integration (`packages/serve`)

1. **Tool registration & lazy loading**:
   - `packages/serve/src/managed-worker-tool-config.ts`:
     - Add `ToolNames.GREP` to `ALL_MANAGED_TOOL_NAMES` (`:45-55`). Note `SHELL_CAPABLE_MANAGED_TOOL_NAMES` (`:57-60`) remains `[ToolNames.SHELL, MANAGED_AUTOMATION_GATE_TOOL_NAME]` so `grep_search` works in `--no-shell` / `files/1` mode.
     - Add `case ToolNames.GREP:` in `importToolFactory()` (`:538`), dynamically importing `@qwen-code/qwen-code-core/tools/ripGrep.js` (preserving lazy-load startup isolation!) and constructing:
       ```ts
       new RipGrepTool(config, {
         containmentRoot: directory,
         executionTimeoutMs: 10_000,
         maxBufferBytes: 4 * 1024 * 1024,
         maxOutputChars: 25_000,
         maxOutputBytes: 32_768,
         defaultMaxMatches: 200,
         maxMatchesLimit: 500,
         maxFileSizeBytes: 2 * 1024 * 1024,
         maxColumns: 500,
         threads: 2,
       });
       ```
   - `packages/serve/src/managed-runtime-toolset.ts`: register the identically configured `new RipGrepTool(...)` in `createManagedToolSet()` (`:59-74`).
   - `packages/serve/src/managed-runtime-tool-executor.ts`:
     - Add `const RipGrepTool: { readonly Name: string } = { Name: ToolNames.GREP };` at `:116-127` and include `RipGrepTool.Name` in `ADMITTED_TOOL_NAMES` (`:343-360`).
2. **Executor security fence (`packages/serve/src/managed-runtime-tool-executor.ts`)**:
   - **Pre-execution input gate** (mirroring `GlobTool` at `:3678-3747`):
     1. Require `tools.directory !== undefined`.
     2. Validate `pattern` (non-empty string, `<= 1000` chars, no `\0`).
     3. If `params['glob']` is present, strip at most one leading `'!'`, reject NUL/control characters, and validate with `checkHostedGlobPattern()` (`too-complex` → `HOSTED_GLOB_TOO_COMPLEX`, `escapes` → `'Grep glob filter must stay within the Session working directory.'`).
     4. If `params['limit']` is present, validate positive safe integer `<= 500`.
     5. Call `tool.build(params)` first (preserving the `unescapePath` non-idempotency guard documented at `:3702-3719`), then resolve `realRoot = await realpathDeepestExisting(root)` and `realResolved = await realpathDeepestExisting(resolved)`, and reject if `escapesSession(path.relative(realRoot, realResolved))` or `await this.ownsAnotherSessionDir?.(entry.reference.sessionId, realResolved, realRoot)`.
   - **Cross-session pre-exclusion (`packages/serve/src/managed-context-worker.ts`)**:
     - Expose an optional `siblingExcludedDirsForSession?: (sessionId: string, ownDirectory: string) => Promise<readonly string[]>` callback alongside `ownsAnotherSessionDir` (`managed-context-worker.ts:1061-1120`), deriving workspace-relative paths of active non-root sibling sessions strictly inside `ownDirectory` (or all non-root siblings when `ownDirectory === root`) and passing them to `RipGrepTool` as `--glob '!<relDir>/**'` and `--glob '!<relDir>'`.
     - If `mount.rootDirectory()` returns `undefined`, fail closed (refuse execution) rather than running with an empty exclusion list.
   - **Post-execution containment & path relativization**:
     - Independently verify `collectedFilePaths` (falling back to `resultFilePaths`) against `realRoot` using **both** parent realpath and file realpath (stricter than `GlobTool`, because `grep_search` reads file contents) and `ownsAnotherSessionDir`.
     - Relativize `result` (`llmContent`, `returnDisplay`, `error.message`) via `relativizeGlobResult` against both `realRoot` and `root`, and include `RipGrepTool.Name` in the `catch` error relativization branch (`managed-runtime-tool-executor.ts:4132-4142`) so host paths can never leak even on error.
   - **Zero side-effects**:
     - Add `RipGrepTool.Name` alongside `[ReadFileTool.Name, GlobTool.Name]` at `managed-runtime-tool-executor.ts:3862` (non-mutating; no file-history lock; no workspace auto-artifact recording).
     - `ManagedWorkerToolConfig.getFileReadCacheDisabled()` already returns `true` (`managed-worker-tool-config.ts:302`), ensuring `recordGrepResultFileReads()` (`packages/core/src/tools/grepReadTracking.ts:20-22`) is a no-op.
     - `entry.controller.signal` is passed straight into `invocation.execute(entry.controller.signal)`, so cancel requests and runtime shutdown immediately `SIGKILL` the child `rg` process.

## 6. Layer 3: Java Control Plane / Broker Whitelists & Old Personal Worker Compatibility

### 6.1 Complete Hardcoded Tool Whitelist Audit (`4945a222710`)

Every hardcoded tool-name check across `packages/managed-agent-server/**/src/main/**/*.java` was verified by full grep:

| File & line                                                                 | Current code at `4945a222710`                                                                                                                                                                       | DW2 action                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime-broker/.../RuntimeDispatchPayloadAdmission.java:118`               | `!Set.of("read_file", "write_file", "edit", "glob").contains(toolName)` → settles `workspace_tool_unsupported` & throws `400 runtime_payload_invalid`                                               | **Update**: add `"grep_search"` to the External Workspace file Tool v2 set.                                                                                                                                                                                                                                             |
| `runtime-broker/.../RuntimeExecutionDispatcher.java:216`                    | `!Set.of("read_file", "write_file", "edit", "glob").contains(toolName)` → throws `400 runtime_payload_invalid`                                                                                      | **Update**: add `"grep_search"` to the External Workspace file Tool v2 dispatch set.                                                                                                                                                                                                                                    |
| `runtime-broker/.../RuntimeExecutionDispatcher.java:305`                    | `"read_file".equals(...) \|\| "glob".equals(...)` → `executionState.settleFailedReadClaim(claimed, failure)`                                                                                        | **Update**: add `"grep_search"` so failed read-only claims settle cleanly without stranding reads.                                                                                                                                                                                                                      |
| `contracts/.../VerifiedDispatchPayload.java:27`                             | `Set.of("read_file", "glob").contains(toolName)` → `readOnly`                                                                                                                                       | **Update**: add `"grep_search"` to `readOnly` set, automatically enabling shared read dispatch in `SharedDispatchWait.java:160` and `JdbcToolExecutionRepository.java:356, 376, 409`.                                                                                                                                   |
| `control-plane/.../WorkspaceRuntimeTransport.java:938`                      | `requireExternalFile`: `!Set.of("read_file", "write_file", "edit", "glob").contains(toolName)` → `throw WorkspaceExecutionStore.unavailable()` (currently checks only non-shell external requests!) | **Update**: (1) add `"grep_search"` to `requireExternalFile`; (2) enforce a capability-aware fail-closed guard for **both** `EXTERNAL_FILES` and `EXTERNAL_SHELL` external requests whenever `"grep_search".equals(reference.get("toolName"))`, rejecting before wire relay unless `registered.allowsGrep()` is `true`. |
| `persistence/.../WorkspaceProfileLifecycleVerifier.java:339`                | `List.of("read_file", "write_file", "edit", "glob", "web_fetch", "managed_mcp_call", "record_artifact")`                                                                                            | **Update**: add `"grep_search"` so Session close/archive lifecycle verification matches persisted `managed-tool-input` resources for `grep_search`.                                                                                                                                                                     |
| `persistence/.../ManagedExtensionAgentLaunch.java:335`                      | `Set.of("read_file", "glob", "skill").contains(name)`                                                                                                                                               | **No change in DW2**: governs local/package child agents (excluded from External Workspaces). Update in Local Managed Workspace follow-up.                                                                                                                                                                              |
| `server/.../ManagedAcpFrames.java:1024`                                     | `case "grep_search", "glob", "codebase_search" -> "search";`                                                                                                                                        | **Already supported**: no change needed.                                                                                                                                                                                                                                                                                |
| `control-plane/.../DefaultManagedExtensionPermissionPolicy.java:55-59, 241` | Maps `grep_search`/`Grep`/`GrepTool`/`search_file_content`/`SearchFiles` → `"grep_search"`; includes `"grep_search"` in `READ_TOOLS`.                                                               | **Already supported**: no change needed.                                                                                                                                                                                                                                                                                |
| `control-plane/.../ManagedActionService.java:58`                            | `PREVIEW_TOOLS` omits both `glob` and `grep_search`.                                                                                                                                                | **No change in DW2**: search tools are pre-approved and External Workspaces exclude custom permission ask-rules. Revisit only if a future phase permits ask-rules on `grep_search`.                                                                                                                                     |

### 6.2 Old Personal Worker Compatibility & Capability Negotiation

#### Failure Mode Without Negotiation

On any Personal Worker running a pre-DW2 binary, `ADMITTED_TOOL_NAMES` (`packages/serve/src/managed-runtime-tool-executor.ts:343-360`) does not contain `grep_search`. If Harness declares `grep_search` and dispatches it to an un-upgraded Personal Worker, `packages/serve/src/managed-runtime-tool-routes.ts:167-174` rejects `/execute` with:

```json
HTTP 409
{
  "code": "managed_runtime_identity_conflict",
  "error": "Managed Runtime does not admit this tool."
}
```

#### Evaluated Alternatives

| Option                             | Mechanism                                                                                                                                                                                                                                                                                                                                                   | Pros                                                                                                                                                                                                                                                                                                                           | Cons / Verdict                                                                                                                                                                                                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Option A (Recommended)**         | Personal Worker probes `rg` and advertises `'files/grep/1'` → `worker-gateway` syncs `grepSupported` via `storage:update-capabilities` → Java persists `alias.grepSupported` (default `false`) → `/runtimes:capabilities` returns `grepSupported` → Harness declares `HOSTED_GREP_TOOL` iff `true` + `WorkspaceRuntimeTransport` enforces fail-closed gate. | Zero new `toolProfile` strings or `capabilityDigest`s; zero SQL migrations; existing saved sessions gain `grep_search` immediately upon worker upgrade; downgrading a worker degrades cleanly on the next turn; no cold-booting idle workers before model calls; mirrors proven `fg-shell/1` & `workspace/git/1` architecture. | Requires respecting Jackson `FAIL_ON_UNKNOWN_PROPERTIES` rollout order (deploy Java before `worker-gateway` sends `grepSupported`).                                                                                                              |
| **Option B (Rejected)**            | Mint `hosted-workspace-external-files/2`, `hosted-workspace-external-shell/2`, and two new `WorkspaceExecutionProfile` digests.                                                                                                                                                                                                                             | Static profile-to-tool mapping.                                                                                                                                                                                                                                                                                                | Existing saved `/1` sessions never gain `grep_search`; reconnecting an older worker hard-breaks `/2` sessions; touches 30+ placement/migration/drain/reattach checks across Java and TS.                                                         |
| **Option C (Rejected as primary)** | Probe worker `/attest` response for supported tools at provision time.                                                                                                                                                                                                                                                                                      | No `storage:update-capabilities` changes.                                                                                                                                                                                                                                                                                      | `declaredTools()` runs **before** the model call while the Personal Worker may be idle/unprovisioned; forcing `/provision` + `/attest` on every conversational turn introduces cold-start latency and wakes idle Personal Workers unnecessarily. |

#### Wire & Storage Contracts for Option A

1. **Personal Worker (`packages/cli/src/worker/personal-worker-agent.ts`)**:
   - Probe `canUseRipgrep(true)` once at agent startup (bounded by `RIPGREP_TEST_TIMEOUT_MS = 5_000` ms; failures are caught and logged at debug/warn level, setting `this.#grepSupported = false`).
   - In `capabilities()` (`:406-416`):
     - Shell enabled: `['files/1', 'files/list-dir/1', 'workspace/git/1', ...(this.#grepSupported ? ['files/grep/1'] : []), 'fg-shell/1', 'terminal/1']`
     - `--no-shell`: `['files/1', 'files/list-dir/1', 'workspace/git/1', ...(this.#grepSupported ? ['files/grep/1'] : [])]`
   - Both pure files (`external-files/1`) and shell (`external-shell/1`) modes benefit identically.
2. **`worker-gateway` (`packages/worker-gateway`)**:
   - `types.ts`: add optional `readonly grepSupported?: boolean;` alongside `foregroundShellSupported?: boolean;` (`:124`).
   - `java-workspace-client.ts`: extend `UpdateExternalStorageCapabilitiesInput` (`:38-44`) with `readonly grepSupported?: boolean;` and include `grepSupported` in the `POST /internal/managed-workspaces/v1/storage:update-capabilities` body when defined (`:146-158`).
   - `worker-service.ts`: extend `syncNodeCapabilities()` (`:737-790`) to reconcile both `foregroundShellSupported` (`capabilities.includes('fg-shell/1')`) and `grepSupported` (`capabilities.includes('files/grep/1')`), coalescing bursts and reconciling reconnect drift identically to `fg-shell/1`.
3. **Java Control Plane (`packages/managed-agent-server`)**:
   - `contracts/.../ExternalStorageRegistration.java`: add optional `@Nullable Boolean grepSupported` to `StorageAlias` (keeping a backward-compatible constructor overload) and helper `boolean allowsGrep()` returning `Boolean.TRUE.equals(grepSupported)`. Legacy persisted JSON rows without `grepSupported` decode to `null` → `allowsGrep() == false`.
   - `server/.../ExternalStorageRegistrationController.java`: extend `UpdateCapabilitiesRequest` (`:77-79`) with optional `@Nullable Boolean grepSupported`. Because `ExternalStorageRegistrationController` enables `DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES` (`:34`), **Java must be deployed before `worker-gateway` starts sending `grepSupported`**. When an older `worker-gateway` omits `grepSupported` (`null`), `ExternalStorageRegistrationStore.updateCapabilities()` preserves the existing `grepSupported` value (or `null`/false) rather than rejecting the request.
   - `persistence/.../ExternalStorageRegistrationStore.java`: store `alias.grepSupported` in the existing JSON `alias` object (`:211`), return `grepSupported` in `CapabilityUpdateReceipt`, and treat `null` as unchanged when omitted by an older gateway. No Flyway migration is required.
   - `contracts/.../HarnessSessionResolver.java` & `control-plane/.../ManagedRuntimeCoordinator.java:161-171` & `server/.../RuntimeBrokerHttpProtocol.java:293-318`:
     - Extend `HarnessSessionResolver.Capabilities` with `boolean grepSupported` (defaulting to `false` on the existing 2-arg constructor).
     - In `ManagedRuntimeCoordinator.resolveCapabilities()`, for External Workspace sessions, look up the current `RegisteredExternalStorage` and set `grepSupported = registered.allowsGrep()`.
     - In `RuntimeBrokerHttpProtocol` `/runtimes:capabilities`, include `"grepSupported", value.grepSupported()` in the JSON response (or emit when `true` / always emit boolean — emitting `"grepSupported": boolean` is explicit and backward-compatible with older Harnesses that ignore unknown fields in `/runtimes:capabilities`).
   - **Last-line fail-closed dispatch guard (`WorkspaceRuntimeTransport.java`)**:
     - Before forwarding `toolName = "grep_search"` on any External Workspace request (`EXTERNAL_FILES` or `EXTERNAL_SHELL`), re-verify `registered.allowsGrep() == true`. If a worker downgraded mid-turn between `declaredTools()` and `execute()`, Java fails closed before hitting the wire rather than sending `grep_search` to an incompatible worker.

#### Rolling Upgrade / Downgrade Matrix

| Java | `worker-gateway` | Personal Worker                    | Harness    | Observed behavior                                                                                                                                               |
| ---- | ---------------- | ---------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Old  | Old              | Old or New                         | Old        | `grep_search` undeclared; existing behavior unchanged.                                                                                                          |
| New  | Old              | Old or New                         | Old or New | `grepSupported` omitted on update → stays `false`; `/runtimes:capabilities` returns `grepSupported: false`; `grep_search` undeclared (safe).                    |
| New  | New              | Old (no `files/grep/1`)            | New        | Gateway syncs `grepSupported: false`; Harness omits `HOSTED_GREP_TOOL`; no `409` runtime errors.                                                                |
| New  | New              | New (`files/grep/1`, healthy `rg`) | New        | Gateway syncs `grepSupported: true`; Harness declares `HOSTED_GREP_TOOL` on next turn for both `external-files/1` and `external-shell/1`.                       |
| New  | New              | New (`rg` missing/unhealthy)       | New        | Worker omits `files/grep/1`; gateway syncs `grepSupported: false`; Harness omits `HOSTED_GREP_TOOL`.                                                            |
| New  | New              | New → reconnects as Old            | New        | Gateway reconciles `grepSupported: false`; next turn stops declaring `HOSTED_GREP_TOOL`; any in-flight race blocked fail-closed by `WorkspaceRuntimeTransport`. |

> **Deployment ordering constraint**: Because `ExternalStorageRegistrationController` sets `DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES` (`ExternalStorageRegistrationController.java:34`), **Slice 2 (Java)** must roll out before **Slice 3 (`worker-gateway`)** begins sending `grepSupported` on `POST /internal/managed-workspaces/v1/storage:update-capabilities`. (In `managed-local` single-package deployments, both ship together.)

## 7. Sliced Implementation Plan (Core Triage Gate Compliance)

To keep every PR small, single-concern, independently testable, and well below the Core Infrastructure Triage Gate thresholds in `AGENTS.md` (which escalate/scrutinize `packages/core/src/**` and cross-package changes), implementation is split into **three sequential slices**:

| Slice                     | Scope                                                                                                                                                                                                                 | Primary packages                                                                                                          | Estimated production LOC                | Independently mergeable & inert?                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Slice 1 (Implemented)** | `RipGrepTool` `containmentRoot` & bounded `runRipgrep` + Worker Executor registration, security fence (`managed-runtime-grep-guard.ts`), sibling exclusion, path relativization & unit tests                          | `packages/core`, `packages/serve` (worker-side only)                                                                      | ~180–280 target (actual recorded in PR) | **Yes.** Control plane & Harness do not admit/declare `grep_search` yet; zero live behavior change.                                     |
| **Slice 2**               | Java Broker & Control Plane whitelists, read-only dispatch, lifecycle verifier, `ExternalStorageRegistration.grepSupported`, `/runtimes:capabilities`, fail-closed transport guard & Java unit/HTTP/persistence tests | `packages/managed-agent-server` (`contracts`, `persistence`, `runtime-broker`, `control-plane`, `server`, `verification`) | ~140–200 Java LOC                       | **Yes.** Backward compatible with old gateway/worker/Harness (`grepSupported` defaults to `false`). Must deploy before Slice 3 gateway. |
| **Slice 3**               | `worker-gateway` capability sync + Personal Worker `files/grep/1` probe/advertisement + Hosted Harness declaration, validation, pre-approval, recovery, 64 KiB truncation & end-to-end integration tests              | `packages/worker-gateway`, `packages/cli`, `packages/serve` (harness-side)                                                | ~160–220 TS LOC                         | **Yes** (after Slices 1 & 2). Activates DW2 end-to-end for both `external-files/1` and `external-shell/1`.                              |

_(Follow-up Phase — out of DW2 scope)_: **Local Managed Workspace enablement** — small PR adding `HOSTED_GREP_TOOL` to local search/read profiles, plan mode read sets (`hosted-plan-mode.ts:41`, `hosted-workspace-tool-turn.ts:821`), extension asset routing (`hosted-extension-tool-context.ts:39`, `managed-extension-context-setup.ts:591`), child launch pinning (`hosted-workspace-tool-turn.ts:8554`, `ManagedExtensionAgentLaunch.java:335`), and prompt-surface snapshots.

### 7.1 Slice 1 Exact File Manifest

**Production files (Slice 1 — Implemented):**

1. `packages/core/src/utils/ripgrepUtils.ts` — add `RipgrepRunOptions` (`timeoutMs`, `maxBufferBytes`, `killSignal`, `cwd`), forward `signal` to `resolveHealthyRipgrep`, classify `killSignal` timeouts, and generalize `withSingleRipgrepThread` for `--threads <N>` (`N > 1`) before `'--'`.
2. `packages/core/src/tools/ripGrep.ts` — add `RipGrepToolOptions` (`containmentRoot`, `executionTimeoutMs`, `maxBufferBytes`, `maxOutputChars`, `maxOutputBytes`, `defaultMaxMatches`, `maxMatchesLimit`, `maxFileSizeBytes`, `maxColumns`, `threads`) and per-invocation `RipGrepExecutionGuard` (`excludeGlobs`, `isExcludedPath`, `hasExcludedPaths`), insert `'--'` before `...paths`, run with `cwd: realRoot` so root-anchored sibling exclusions (`!/<rel>/**`, `!/<rel>`) apply after user `--glob` without affecting nested same-name directories, validate ignore files against `realRoot` and `isExcludedPath`, enforce `maxColumns` truncation on formatted JSON match lines (since ripgrep's `--json` printer ignores `--max-columns`), enforce canonical realpath containment on input & all parsed matches before `totalMatches`/truncation, emit `collectedFilePaths`, and format contained paths relative to `realRoot`.
3. `packages/serve/src/managed-worker-tool-config.ts` — add `ToolNames.GREP` to `ALL_MANAGED_TOOL_NAMES`, export `MANAGED_RIPGREP_BASE_OPTIONS`, and wire lazy `importToolFactory` with managed bounds.
4. `packages/serve/src/managed-runtime-toolset.ts` — register bounded contained `RipGrepTool` in `createManagedToolSet`.
5. `packages/serve/src/managed-runtime-grep-guard.ts` — dedicated sibling guard module (keeping `managed-runtime-tool-executor.ts` under the `ts-file-size-ratchet` growth threshold) implementing `prepareManagedGrep` (`glob` escape/complexity/control-char validation, sibling `excludeGlobs` + `isExcludedPath` + `hasExcludedPaths` wiring, `params.path` `realpathDeepestExisting` + `ownsAnotherSessionDir` check, and post-execution full-set `collectedFilePaths` parent+file `realpath` verification & dual-root `relativizeText` redaction).
6. `packages/serve/src/managed-runtime-tool-executor.ts` — add `RipGrepTool.Name` to `ADMITTED_TOOL_NAMES`, wire `prepareManagedGrep` / post-verify, exclude stray `file_path`, classify as non-mutating for `fileHistory`, and include in `catch` host-path relativization.
7. `packages/serve/src/managed-context-worker.ts` — share sibling directory scanning (`scanSiblingDirectories`) between `ownsAnotherSessionDir` and `siblingSessionDirsFor` with fail-closed `undefined` when `mount.rootDirectory()` is unavailable or changes mid-scan.
8. `packages/core/src/utils/gitIgnoreParser.ts` — Skip symlinks when rechecking Git ignore rules in managed searches. Existing callers retain their default behavior.

**Collocated test files (prefer sibling topic files under 1,000 lines per `AGENTS.md`):**

1. `packages/core/src/tools/ripGrep.containment.test.ts` — run real searches covering containment, ignore rules with globs, explicit file sizes, exact output budgets, Unicode truncation and cancellation.
2. `packages/core/src/utils/ripgrepUtils.test.ts` — verify process options, cancellation, timeout classification and EAGAIN retry, including a literal `--` pattern.
3. `packages/serve/src/managed-runtime-tool-executor.grep.test.ts` — new focused suite testing `ManagedToolExecutor` security fence for `grep_search` (input validation, symlink escape, TOCTOU post-check, cross-session pre-exclusion & zero presence oracle, host-path relativization on success & error, zero side-effects, abort cancellation).
4. `packages/serve/src/managed-runtime-toolset.test.ts` — update admitted tool list assertions to include `'grep_search'`.
5. `packages/core/src/tools/ripGrep.test.ts` — check bounded output for misses and incomplete searches, plus timeout and buffer errors.
6. `packages/core/src/utils/gitIgnoreParser.test.ts` — check both the default and managed handling of linked ignore files.

### 7.2 Core Security Invariants Checklist

- **S1 — Strict canonical input containment**: When `containmentRoot` is set, `params.path` (after `unescapePath`) must resolve via `realpathNearestExisting` / `realpathDeepestExisting` inside `realRoot`; lexical `..`, absolute paths outside root, tilde paths outside root, dangling symlinks pointing outside root, and symlinked files pointing outside root are rejected before `rg` spawns.
- **S2 — No symlink following during traversal**: `rg` is never invoked with `--follow` / `-L`; `--no-config` and `RIPGREP_CONFIG_PATH=''` neutralize user `~/.ripgreprc` (preventing `--follow` or `--pre` command execution injection).
- **S3 — End-of-options sentinel**: `'--'` always precedes `...paths` in `rgArgs` so no path spelling (e.g., `-e`, `--pre=sh`) can be interpreted as a ripgrep CLI option.
- **S4 — Glob filter bounds**. Both Harness and Worker limit the raw `params.glob` to 256 characters and reject control characters before calling the shared `checkHostedGlobPattern` for path and complexity checks.
- **S5 — Cross-session isolation with zero presence oracle**: Sibling session private directories are blocked on input (`ownsAnotherSessionDir`), excluded prior to scanning (`--glob '!<relDir>/**'` and `'!<relDir>'`), and stripped silently before `totalMatches` calculation on any concurrent TOCTOU race — leaking neither sibling content nor match counts.
- **S6 — Full-set post-execution verification**: Output containment validates **every** parsed match prior to `limit`/char/byte truncation (not only the visible display slice), checking both parent realpath and file realpath to defeat TOCTOU symlink swaps.
- **S7 — Host-path redaction**: Every model-facing channel (`llmContent`, `returnDisplay`, `resultFilePaths`, and `error.message` on both returned errors and thrown exceptions) is relativized against both `realRoot` and `root`; physical worker paths never reach the model or durable Session transcript.
- **S8 — Hard resource & wire-size caps**: Managed `rg` runs with `timeoutMs = 10_000` (`SIGKILL`), `maxBufferBytes = 4 MiB`, `maxFileSizeBytes = 2_097_152`, `maxColumns = 500`, `threads = 2`, `defaultMaxMatches = 200`, `maxMatchesLimit = 500`, `maxOutputChars = 25_000`, `maxOutputBytes = 32_768`, plus Harness `64 KiB` whole-line truncation backstop.
- **S9 — Strict read-only zero side-effects**: `grep_search` never modifies workspace files, never takes file-history locks, never triggers auto-artifact recording, and never populates `FileReadCache` (`getFileReadCacheDisabled() === true`).
- **S10 — Fail-closed backward compatibility**: Legacy registrations default to `allowsGrep() == false`; Personal Workers with missing/unhealthy `rg` omit `files/grep/1`; Harness omits `HOSTED_GREP_TOOL` unless `/runtimes:capabilities` confirms `grepSupported: true`; `WorkspaceRuntimeTransport` refuses `grep_search` before wire relay if `allowsGrep()` is `false`.

### 7.3 Acceptance Test Matrix

| ID      | Category                                  | Test scenario                                                                                                                                                                           | Expected result                                                                                                                                                                                                                                                                               | Slice |
| ------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| **T1**  | Happy path                                | `grep_search` with `pattern`, optional `path` (subdir & single file), `glob` (`"*.ts"`, `"*.{ts,tsx}"`, `"!*.test.ts"`), and `limit` inside workspace                                   | Returns workspace-relative `path:line:text` matches, respects `.gitignore` and `.qwenignore`, zero host paths leaked.                                                                                                                                                                         | 1, 3  |
| **T2**  | Path traversal                            | `path: "../outside"`, `path: "sub/../../outside"`, `path: "/etc/passwd"`, `path: "~/secret"`                                                                                            | Rejected at Harness validation AND independently rejected at Worker/Core before spawning `rg`; error message leaks no physical host root.                                                                                                                                                     | 1, 3  |
| **T3**  | Symlink escape (file & dir)               | Workspace contains `link-dir -> /outside/dir` and `link-file.txt -> /outside/secret.txt`; search root AND explicit `path: "link-dir"` / `path: "link-file.txt"`                         | Root search skips `link-dir` and `link-file.txt` (no `--follow`); explicit `path` targeting either symlink is rejected before spawning `rg`.                                                                                                                                                  | 1     |
| **T4**  | Dangling symlink escape                   | `dangling -> /outside/nonexistent` passed as `path`                                                                                                                                     | Rejected as escaping containment root (via `realpathNearestExisting` leaf symlink resolution), not misclassified as missing-inside-root.                                                                                                                                                      | 1     |
| **T5**  | TOCTOU post-check escape                  | Simulated output hit whose canonical path resolves outside `realRoot` (including hits beyond `limit`)                                                                                   | Executor/Core fails closed with generic `'Grep results must stay within the Session working directory.'` without revealing the escaped path or count.                                                                                                                                         | 1     |
| **T6**  | Cross-session isolation                   | Session A bound at mount root; Session B owns `sessions/b/secret.txt` containing `SECRET_TOKEN`; Session A runs `grep_search(pattern: "SECRET_TOKEN")` at root AND `path: "sessions/b"` | Explicit `path: "sessions/b"` rejected; root search returns **no matches** (identical to `sessions/b` not existing — zero error oracle and zero count leak), including racing sibling creation post-exclusion.                                                                                | 1     |
| **T7**  | Glob filter abuse                         | `glob` with `../**`, `/abs/**`, >256 chars, unbalanced `{a,b`, >64 brace alternatives (`{a,b}{c,d}...`), or NUL byte                                                                    | Rejected by the grep length and control character checks or `checkHostedGlobPattern` in both Harness and Worker.                                                                                                                                                                              | 1, 3  |
| **T8**  | CLI flag injection                        | Pattern starting with `-` (e.g. `--files`), path/filename starting with `-` (e.g. `-e`, `--pre=id`)                                                                                     | Pattern passed after `--regexp`; paths passed after `'--'`; treated strictly as literal pattern/path, never executed as `rg` options.                                                                                                                                                         | 1     |
| **T9**  | Large repo & wire truncation              | Repo with 10,000+ matches, 50 KB single minified line, 5 MB file, and CJK multi-byte matches pushing serialized envelope near/over 64 KiB                                               | Worker caps matches (`default 200` / `max 500`), skips >2M files, truncates long lines at 500 cols, enforces 25k chars / 32 KiB UTF-8; Harness line-truncation backstop guarantees persisted `tool_result <= 64 KiB` (`outputTruncated: true`, never `outputOmitted` for normal line output). | 1, 3  |
| **T10** | Timeout & `AbortSignal` cancel            | Long-running `rg` (or mocked slow binary) aborted via `AbortSignal` or exceeding `executionTimeoutMs`                                                                                   | Child `rg` receives `SIGKILL`, no orphan process remains, executor settles cleanly as `cancelled` or bounded `incomplete`/timeout result.                                                                                                                                                     | 1     |
| **T11** | Zero side-effects                         | Run `grep_search` on files with/without active `fileHistory`                                                                                                                            | Files untouched, no file-history lock acquired, no artifacts recorded, `FileReadCache` untouched (`getFileReadCacheDisabled() === true`).                                                                                                                                                     | 1     |
| **T12** | Old Personal Worker degradation           | Personal Worker connects with `['files/1', 'files/list-dir/1', 'workspace/git/1']` (and with `'fg-shell/1'`, without `'files/grep/1'`)                                                  | Gateway syncs `grepSupported: false`; `/runtimes:capabilities` returns `grepSupported: false`; Harness omits `HOSTED_GREP_TOOL`; direct broker dispatch of `grep_search` is rejected fail-closed by `WorkspaceRuntimeTransport` before reaching worker.                                       | 2, 3  |
| **T13** | Upgrade & downgrade mid-session           | Existing saved `external-files/1` and `external-shell/1` sessions: worker connects without `files/grep/1` → upgrades and reconnects with `files/grep/1` → downgrades again              | Turn 1 omits `grep_search`; Turn 2 declares & executes `grep_search`; Turn 3 omits `grep_search` again — all on the same Session without recreation.                                                                                                                                          | 2, 3  |
| **T14** | Missing / broken `rg` binary              | Personal Worker starts where neither PATH `rg` nor bundled `rg` passes `canUseRipgrep(true)`                                                                                            | Worker omits `files/grep/1` from `capabilities()`, logs warning, stays online for `read_file`/`write_file`/`edit`/`glob`/`fg-shell`.                                                                                                                                                          | 3     |
| **T15** | Concurrent read-only batch & pre-approval | Model emits 6 `grep_search` + `read_file` + `glob` calls in one turn under `default` approval mode on `external-shell/1` and `external-files/1`                                         | All 6 execute concurrently (`HOSTED_READONLY_TOOL_CONCURRENCY = 6`, `VerifiedDispatchPayload.readOnly() == true`), zero operator approval prompts triggered, close/archive passes `WorkspaceProfileLifecycleVerifier`.                                                                        | 2, 3  |

## 8. Risks, Mitigations & Open Decisions

### Risks & Mitigations

- **Jackson strict deserialization (`FAIL_ON_UNKNOWN_PROPERTIES`) on `storage:update-capabilities`**: Deploying a new `worker-gateway` that sends `grepSupported` against an older Java control plane will receive HTTP `400`.
  - _Mitigation_: Enforce rollout order (deploy Slice 2 Java before Slice 3 `worker-gateway`), and document the ordering requirement in release notes and Slice 3 PR description.
- **Per-turn `/runtimes:capabilities` call on external sessions**: External profiles previously skipped `resolveCapabilities()` in `declaredTools()`.
  - _Mitigation_: `/runtimes:capabilities` is an in-control-plane DB query (never triggers `/provision` or wakes a Personal Worker). Keep it bounded by the turn `AbortSignal` and fall back to `grepSupported = false` on `404` or missing field.
- **Multi-session memory pressure on small Personal Workers**: 6 concurrent `grep_search` calls running simultaneously could spike memory if each buffered 20 MB.
  - _Mitigation_: Lower `maxBufferBytes` to `4 MiB` and `threads` to `2` on managed workers (`6 * 4 MiB = 24 MiB` worst-case stdout buffer ceiling) while preserving EAGAIN single-thread retry.
- **`.gitignore` / `.qwenignore` symlinked ignore files**: `performRipgrepSearch` discovers `.qwenignore` files at `ignoreRoot` (`ripGrep.ts:545-589`).
  - _Mitigation_: Under `containmentRoot`, validate any discovered ignore file path stays inside `realRoot` via `realpathNearestExisting` before passing `--ignore-file` to `rg` so a checked-in symlink `.qwenignore -> /outside/file` cannot probe external files via ripgrep parse errors.

### Open Decisions Requiring Sign-Off

1. **Rollout phasing (External-only in DW2 vs. including Local Managed Workspaces)**: This design scopes DW2 to `hosted-workspace-external-files/1` and `hosted-workspace-external-shell/1`, deferring Local Managed Workspaces (`hosted-workspace-files/*`, `hosted-workspace-shell/*`, `hosted-workspace-read/1`) to a small follow-up PR so plan mode, extension assets, child agent pinning, CSI workers, and local prompt snapshots are not coupled to DW2. Confirm whether this phasing is approved.
2. **Capability token & storage field naming**: Confirm Personal Worker capability token `'files/grep/1'` (paralleling `'files/1'` and `'files/list-dir/1'`) and persisted JSON field `alias.grepSupported` on `ExternalStorageRegistration` (paralleling `alias.foregroundShellSupported`), versus introducing a generic `alias.workerCapabilities: string[]` list.
3. **Managed worker resource ceilings**: Confirm defaults (`executionTimeoutMs = 10_000`, `maxBufferBytes = 4 MiB`, `defaultMaxMatches = 200`, `maxMatchesLimit = 500`, `maxFileSizeBytes = 2_097_152`, `maxColumns = 500`, `maxOutputChars = 25_000`, `maxOutputBytes = 32_768`, `threads = 2`).
4. **Slice split (3 slices vs. 2 slices)**: Confirm separating Java Control Plane/Broker (Slice 2) from `worker-gateway` + Personal Worker + Harness (Slice 3) for clean single-language CI runs and safe rolling deployment across `FAIL_ON_UNKNOWN_PROPERTIES`.
