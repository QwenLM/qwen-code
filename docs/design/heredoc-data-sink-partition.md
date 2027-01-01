# Positive-Evidence Data-Sink Heredoc Partitioner & Full-Command WASM Memoization

[English](heredoc-data-sink-partition.md) | [简体中文](heredoc-data-sink-partition.zh-CN.md)

- **Status:** Implemented (PR #18869, fixes Issue #18857)
- **Date:** 2026-12-06
- **Modules:**
  - `packages/core/src/permissions/heredoc-partition.ts`
  - `packages/core/src/permissions/permission-manager.ts`
  - `packages/core/src/utils/shell-utils.ts`

---

## 1. Problem Statement

When `run_shell_command` receives a multi-line compound Bash command containing a large heredoc (for example, a 18–75 KB script written via `cat <<'EOF' > probe.mjs`), `PermissionManager.evaluateCompoundCommand()` previously split the raw text on every newline via `splitCommandForRules()` and evaluated each line as a separate sub-command.

Whenever any line inside the command triggered `changesDirectory` (including literal strings like `cd /work/repo` inside a JavaScript heredoc body, or an actual outer `cd` before the heredoc), `evaluateCompoundCommand()` called `resolveDefaultPermission(fullCommand)` — invoking the tree-sitter-bash WASM parser on the **entire** multi-kilobyte command — once per unresolved sub-command. On a 300-line `cd`-bearing heredoc under restrictive rules, baseline (`origin/main`) executed **301 full-command AST parses in 329,527 ms** (~5.5 minutes), freezing the ACP worker thread until killed.

Two separate failure modes existed:

1. **Quadratic/repeated full-command WASM parsing** inside `evaluateCompoundCommand()` whenever `changesDirectory` was true or an unresolved segment already reached `'ask'`.
2. **Allow-rule over-matching on inert heredoc body lines**: treating every body line of a pure data-sink heredoc (`cat <<'EOF' > file`) as an executable shell segment caused irrelevant `Bash(import *)` rules to match JavaScript body lines while leaving every other body line unresolved, multiplying the per-segment AST calls.

---

## 2. Design Goals & Scope Boundaries

### Goals

- Bound full-command WASM parses in `evaluateCompoundCommand()` to **at most 1** per command evaluation (for all compound commands, including executed heredocs and non-heredocs), and short-circuit additional AST parses once `mostRestrictive === 'ask'` while still running per-segment `deny` checks.
- Partition **strictly verified, quoted-delimiter data-sink heredocs** (`cat`/`tee` writing literal text to a non-device sink) into outer commands + inert bodies, so `evaluate()` parses only the tiny outer header(s) while restrictive (`deny` / `ask`) rules still cover both outer commands and heredoc bodies.
- Guarantee **zero permissive regressions** vs `origin/main`: every non-partitioned command stays byte-identical on the conservative baseline splitter, and partitioned data-sink heredocs enforce an `ask` floor unless a tool-wide allow rule matches.
- Keep `trimBashSpaces()` strictly $O(\text{leading} + \text{trailing})$ with a two-pointer scan so wide fixed-width tables inside heredocs never hit quadratic regex backtracking.

### Explicit Non-Goals (Out of Scope)

- **Executed heredoc body-internal / outer `cd` propagation** (`bash <<'EOF'`, `pushd`, `command cd`, wrapper `bash -c 'cd a; bash'`, arithmetic `<<` in executed bodies, `flock -c` / `script -c` launchers, unquoted-body `$(...)` for `Bash(...)` patterns). An earlier hand-rolled executed-heredoc Bash lexer proved non-convergent and exceeded the repository TS file-size ratchet; executed heredocs intentionally stay on the conservative baseline path at exact `origin/main` parity, bounded solely by WASM memoization.
- **L3 AST read-only check cost and redirect nesting in `shellAstParser.ts`**: untouched by this change. `shellAstParser.ts:1071` classifies redirects nested under `heredoc_redirect` as read-only (returning L3 `'allow'`), which this design defends against at L4 via `hasRelevantRules()` + the partition floor; and wide 195 KB fixed-width tables still incur ~120 s in L3's unmodified `shellAstParser.ts` on both base and PR.

---

## 3. Architecture & Safety Invariants

### 3.1 Positive-Evidence Grammar (`heredoc-partition.ts`)

`partitionDataSinkHeredocs(command, toolName, baseCwd)` returns a `DataSinkHeredocPartition` (`{ outerCommands, outerWithoutBodies, bodies }`) **only** when positive evidence proves every heredoc in the command is a pure literal data sink. Any unrecognized syntax returns `null`, falling back immediately to the baseline splitter.

#### Accepted Grammar

- **Tool & shell gate**: `toolName === 'run_shell_command'`, `getShellConfiguration().shell === 'bash'`, command contains both `'<<'` and `'\n'`, and contains **zero** `'\r'` characters (Bash treats `\r` as an ordinary word character, not a line ending).
- **Outer line scanner (`scanOuterLine`)**:
  - Splits segments only on unquoted `&&`, `||`, and single `;` (rejecting `;;`, pipes `|` / `|&`, background `&`, and any separator after a heredoc opener on the same line).
  - Inside single or double quotes, rejects `'\\'` (so `splitCompoundCommand`'s dual `'escape-everywhere'` pass cannot segment the line differently) and inside double quotes rejects `'$'` and ``'`'``.
  - Outside quotes, rejects every character in `UNQUOTED_DISALLOWED_CHARS`: ``\ $ ` ( ) { } * ? [ ] ! # ~``.
  - Accepts only standard FD duplications (`>&1`, `>&2`, `>&-`, `<&0`, `<&1`, `<&2`, `<&-`), clobber `>|` (rejecting malformed `&>|`, `>>|`, `<>|`), and `&>` / `&>>`.
  - Accepts at most **one** quoted-delimiter heredoc opener per line: `<<'DELIM'`, `<<"DELIM"`, `<<-'DELIM'`, `<<-"DELIM"`, where `DELIM` matches `DELIMITER_RE = /^[A-Za-z0-9_.-]+$/` and is followed by end-of-line or one of `' \t<>;&|'`.
- **Closing delimiter**:
  - Scans subsequent lines until a line equals `delim` (stripping leading `'\t'` only when `<<-` was used). An unterminated heredoc returns `null`.
  - `outerWithoutBodies` keeps both the opener line and the closing delimiter line so `extractShellOperationsAcrossCommand` sees a complete heredoc structure.
- **Exact command allowlists**:
  - `PURE_DATA_SINK_COMMANDS`: `'cat'`, `'/bin/cat'`, `'/usr/bin/cat'`, `'tee'`, `'/usr/bin/tee'`, `'/bin/tee'`.
  - `SAFE_PRECEDING_COMMANDS`: exact names and `/bin` / `/usr/bin` paths for `cd` (bare `'cd'` only), `mkdir`, `echo`, `printf`, `true`, `false`, `pwd`, `test`, `[`, `grep`, `rg`, `ls`, `stat`, `touch`, `dirname`, `basename`.
  - Command words must be unquoted (`!parts.cmdQuoted`) and have no leading redirections before the command head.
- **Tracked cwd & `/dev` / `/proc` fences**:
  - `trackedCwds` starts at `path.posix.normalize(baseCwd || '/')` and carries across lines.
  - Preceding `cd` accepts only optional `-L` and `--`, rejecting `-P`, unknown flags, bare `cd`, `cd -`, tilde targets, and multi-arg `cd`. Each `cd` resolves its target against every currently tracked cwd; if `trackedCwds.size > MAX_TRACKED_CWDS` (`8`), partitioning bails out (`null`) to cap scan cost at $O(1)$ per segment.
  - On case-folding platforms (`process.platform === 'win32' || process.platform === 'darwin'`), `normalizeDevicePath()` lowercases paths after `path.posix.normalize` before fence comparisons.
  - `isDevOrProcPath()` rejects any tracked cwd equal to or under `/dev` or `/proc`.
  - `isRestrictedSinkPath()` rejects every redirect target or argument resolving to `/dev` or `/proc` **except** `/dev/null` — uniformly fencing `/dev/fd/*`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/tcp/*`, `/dev/udp/*`, `/dev/tty`, `/dev/console`, `/dev/pts/*`, and `/proc/*`.
  - Trailing non-heredoc lines after a heredoc are kept in `outerCommands` and `outerWithoutBodies` (and mark `allPrecedingSafe = false` if unsafe, blocking any subsequent heredoc in the same command).

#### Bail-Out Summary (Always Returns `null`)

| Category                                        | Examples                                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Non-bash / non-shell / single-line              | PowerShell, `cmd`, non-`run_shell_command`, no `<<` or no `\n`                                                           |
| Any `\r`                                        | CRLF, mixed LF/CRLF, bare CR                                                                                             |
| Executed / non-sink commands                    | `bash <<'EOF'`, `sh <<'EOF'`, `python3 <<'EOF'`, `/tmp/evil/cat`, `./cat`, `'cat'`                                       |
| Unquoted / multi / here-string / unterminated   | `<<EOF`, `<<'A' <<'B'`, `<<<'x'`, missing closing delimiter                                                              |
| Expansions, escapes, globs, comments, pipes, bg | `$(...)`, `` `...` ``, `$VAR`, `\*`, `{}`, `[]`, `#`, `~`, `\|`, `&`, `\|&`, subshells `(...)`                           |
| Device & proc fences                            | `cd /dev`, `cd /proc`, targets under `/dev/*` (other than `/dev/null`) or `/proc/*`, non-standard FD dups (`>&3`, `>&0`) |
| Unsafe preceding command or cwd cap             | `python3 -c 'x' && cat <<'EOF'`, `cd -P`, `cd -`, `>8` tracked cwds                                                      |

---

### 3.2 `PermissionManager` Integration (`permission-manager.ts`)

1. **Bounded Partition Cache**:
   - 2-entry FIFO `heredocPartitionCache` keyed on `${shell}\0${toolName}\0${os.homedir()}\0${envHome}\0${cwdForPartition}\0${cwdForOps}\0${command}`.
   - Only non-null partitions are cached, preventing recursive single-line sub-command checks from evicting the parent heredoc entry.
   - Virtual-op extraction uses `cwdForOps = pathCtx?.cwd ?? process.cwd()` (matching `evaluateSingle`); partitioning uses `cwdForPartition = pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd()`.
2. **Outer & Body Evaluation**:
   - `getOuterVirtualOps()` deduplicates the union of `extractShellOperationsAcrossCommand(entry.command)` and `extractShellOperationsAcrossCommand(outerWithoutBodies)` so pseudo-delimiters inside bodies cannot drop cross-line virtual ops.
   - `evaluate()` evaluates only `partition.outerCommands` (tiny headers) for `Bash(...)` allow rules and AST default checks, then runs `evaluateHeredocBodiesRestrictive()` — checking **only** `deny` and `ask` rules (never `allow` rules) against `getBodySegments()` and `getBodyVirtualOps()`.
   - `getBodySegments()` computes a BFS fixed point over `splitCompoundCommand()` (non-idempotent on nested arithmetic / dual-pass escapes), capped at `MAX_BODY_SPLIT_DEPTH = 16`.
3. **Truncation Fail-Safe & Residual Gap**:
   - If the BFS fixed point hits `MAX_BODY_SPLIT_DEPTH = 16`, `entry.bodySplitTruncated` is set to `true`.
   - Whenever any restrictive rule (`deny` or `ask`, direct or virtual) exists, `evaluateHeredocBodiesRestrictive()` fails closed to `'ask'` (never `'allow'`), and `hasMatchingAskRule()` returns `true` so `pmForcedAsk` becomes `true` and hides "Always allow".
   - **Residual gap**: a truncated body cannot guarantee a `deny` rule match buried beyond depth 16, so it escalates to manual confirmation (`'ask'` + `pmForcedAsk: true`) rather than silent `'allow'` or unverified `'deny'`.
4. **Prefix-Allow `ask` Floor & L3/L4 Consistency**:
   - In `evaluate()`, if `bashDecision === 'allow'` on a partitioned heredoc and `!hasMatchingToolWideAllowRule(toolName, ctx.mcpIdentity)` (which accepts only specifier `undefined | '' | '*' | '**'`), `bashDecision` is floored to `'ask'`.
   - In `hasRelevantRules()`, any partitioned data-sink heredoc returns `true` so `evaluatePermissionRules()` always invokes `evaluate()` instead of accepting L3's `'allow'` (which tree-sitter-bash mistakenly produces for redirects nested under `heredoc_redirect`).
   - In `hasMatchingAskRule()`, besides explicit `ask` rules and the unified `'restrictive'` truncation check, a partitioned heredoc returns `true` when `!hasMatchingToolWideAllowRule(...)` and at least one outer segment matched an `allow` rule via `evaluateSingle`. This sets `pmForcedAsk: true` so the dialog hides "Always allow" whenever persisting a command-scoped `Bash(cat *)` rule could never lift the floor — while leaving empty-rule AUTO mode (`pmForcedAsk: false`) and non-shell callers (`create-sub-session`) unaffected.
5. **WASM Memoization in `evaluateCompoundCommand()`**:
   - `fullCommandDefaultDecision` memoizes `resolveDefaultPermission(fullCommand)` to **at most 1** call when `changesDirectory` is true.
   - Once `mostRestrictive === 'ask'`, subsequent `'default'` sub-commands skip further `resolveDefaultPermission` calls while still checking per-segment `deny` rules.

---

### 3.3 `checkCommandPermissions` Hook (`shell-utils.ts`)

`checkCommandPermissions()` splits commands via `splitCommands()`, which collapses newlines into spaces and would otherwise bypass `PermissionManager`'s heredoc floor and cross-line `cd` virtual-op checks.

- When `pm.isPartitionedDataSinkHeredoc?.(command)` is `true`, `checkCommandPermissions()` evaluates the full command via `pm.isCommandAllowed(command)` first:
  - `'deny'` immediately returns a hard denial (`isHardDenial: true`), even if `sessionAllowlist` contains the exact verbatim command.
  - Otherwise, the existing per-segment loop runs unchanged (so per-segment `deny` still wins over a full-command allowlist entry).
  - After both hard-deny passes succeed, an exact verbatim `sessionAllowlist.has(command)` entry allows one-prompt convergence for `ProceedOnce` / `ProceedAlways`; otherwise any non-`'allow'` full-command verdict appends the raw `command` to `disallowedCommands`.
- Non-partitioned commands skip the hook entirely, keeping exact baseline parity.

---

## 4. Constraints, Risks & Residuals

- **Symlinked `/dev` components**: the partitioner's `/dev` / `/proc` check is purely lexical (no synchronous filesystem I/O inside the pure parser). A pre-existing symlink pointing to `/dev` can partition, but `PermissionManager`'s virtual-op layer resolves real paths and enforces `Write(//dev/...)` deny rules at base parity.
- **Exact full-command session grant vs cross-line `ask`**: in `checkCommandPermissions()`, an exact verbatim `sessionAllowlist` entry matches after hard-deny checks, bypassing an explicit cross-line `ask` rule (matching the existing per-segment session-allowlist precedence; hard denies still block).
- **Pre-existing L3 cost on 195 KB wide tables**: `shellAstParser.ts` (untouched) takes ~120 s on a 4 × 50,000-space heredoc on both base and PR; `PermissionManager` evaluates the same payload in ~150 ms.
- **Pre-existing executed-heredoc cwd gaps**: tracked in the standing review threads (R2-1/R2-2/R2-3) at exact base parity; explicitly outside this PR's scope.

---

## 5. Validation Plan & Acceptance Criteria

1. **Performance A/B**: `cd`-bearing 300-line heredoc drops from >300 full-command AST parses (>300 s) to ≤1 parse (<100 ms); executed 200-line heredoc drops from >200 parses to 1 parse; `trimBashSpaces` stays linear on 50,000-space interior gaps under `expectWithinLatencyBudget(..., { poolMultiplier })`.
2. **Differential parity**: 5-API matrix (`evaluate`, `isCommandAllowed`, `findMatchingDenyRule`, `hasRelevantRules`, `hasMatchingAskRule`) + `evaluatePermissionRules` + `checkCommandPermissions` against `origin/main` (same `web-tree-sitter` WASM verified): **0** divergences on non-partitioned commands and **0** looser verdicts on partitioned commands.
3. **Real `/bin/bash` oracle**: every accepted partition shape writes its body verbatim without triggering execution canaries (`touch`, `$()`, backticks); executed and unquoted negative controls confirm the canary fires when Bash executes a body.
4. **Mutation resistance**: removing any individual guard (case fold on `darwin`/`win32`, `/dev` / `/proc` sink & cwd fences, `MAX_TRACKED_CWDS`, relative/cross-line `cd`, `;`/`||`, `&>` target push, `<<-` false half, `cd --`/`-L`, in-quote backtick, `baseCwd || '/'`, `hasRelevantRules` partition return, `hasMatchingAskRule` floor & truncation signals, `checkCommandPermissions` hook & deny/allowlist ordering, cache lookup/eviction/cwd key, linear `trimBashSpaces`) must turn a dedicated test red.
5. **Real-environment E2E**: drive bundled `dist/cli.js` with isolated `QWEN_HOME`, explicit folder trust, deterministic model stub, and real `/bin/bash` across freeze-shape, inert-body, cross-line deny, trailing-`rm` deny, and executed/unquoted negative-control scenarios.
