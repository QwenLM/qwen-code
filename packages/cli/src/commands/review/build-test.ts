/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review build-test`: run the project's own build and tests over the code
// the PR actually changed, and report what happened as data.
//
// Agent 7's brief was a paragraph. It named `npm run build`, then `npm test`, and
// set a 120-second timeout on each. Measured against the harness's own subagent
// transcripts — the record the agent does not write — that paragraph produced
// **139 command timeouts across 89 review sessions, 71 of them `npm run build`**.
// On this repo a cold full build takes 125 seconds. The deadline the skill set was
// five seconds short of the command the skill mandated, so *every* high-effort
// review spent two minutes proving nothing, and then spent several more model
// turns discovering the timeout, ruling it "environmental", and improvising a
// narrower command — which is the command it should have been handed.
//
// Three things are therefore decided here rather than in prose:
//
//   - **The scope.** A two-file PR in one package does not need the other fifteen
//     built. The plan report names every changed file; the root package.json names
//     the workspaces; the build set follows. For PR #6866 that is 6 packages, not
//     19 — 65 seconds, not 125.
//
//   - **The widening.** A workspace's declared dependencies UNDER-approximate what
//     its compile needs: `vscode-ide-companion` maps a tsconfig path straight into
//     `../cli/src`, so its typecheck compiles CLI sources and needs a package it
//     never declares. Modelling that statically over-approximates instead (all of
//     the CLI's dependencies get dragged in). So the set is not predicted — it is
//     *corrected*: build it, and when the compiler says `TS2307: Cannot find module
//     '@scope/pkg'` about a workspace package, add that package and try again.
//     It converges on the minimal correct set and needs to model nothing.
//
//   - **The deadline.** A command that runs out of time is an infrastructure
//     result, not a defect in the diff, and it is reported as one. A review must
//     never file "the build timed out" as a Critical against a PR.

import type { CommandModule } from 'yargs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  CONTAINER_PNPM_STORE,
  boxedRunLeftContainer,
  bwrapCommand,
  closeGuestSessionSync,
  containerCommand,
  containerCommandEnv,
  containerName,
  containerPathFor,
  describeExecutionBoundary,
  executeViaGuestBridgeSync,
  guestCommandEnv,
  handOffRefused,
  mountRootFor,
  reapContainer,
  reapVmWorker,
  refuseUnsandboxedPhase,
  reviewSandboxImage,
  runtimeIsRootless,
  runtimeClientEnv,
  sandboxPolicy,
  sandboxVerdict,
  trustInputFromPlan,
  type CommandKind,
  type ContainerRuntime,
  type ReviewExecutionBoundary,
  type ReviewTeardownStatus,
  type ReviewTrustInput,
  type SandboxPolicy,
} from './lib/sandboxed-exec.js';
import {
  DEFAULT_COMMAND_TIMEOUT_S,
  DEFAULT_WHOLE_CALL_BUDGET_S,
} from './lib/build-budget.js';
import { failingFilesOf } from './lib/failing-files.js';
import {
  lockfileInstaller,
  npmToolchainAdapter,
  TEST_COMMAND_RE,
} from './lib/npm-toolchain.js';
import {
  selectToolchainAdapter,
  type ReviewToolchainAdapter,
} from './lib/toolchain.js';
import { type TestScope } from './lib/workspace-scope.js';
import { declaredBuildHeapMb } from './lib/workspaces.js';
import { heapBannerIn, raiseHeap, raiseNpmHeap } from './lib/heap.js';

/**
 * The root toolchains build-test can select. One today; the registry exists so
 * the next one is a registration rather than another branch in this file.
 */
export const toolchainAdapters: readonly ReviewToolchainAdapter[] = [
  npmToolchainAdapter,
];

/** A command this run actually executed, and what it did. */
export interface CommandResult {
  command: string;
  /** `null` when the command was killed by the deadline. */
  exitCode: number | null;
  seconds: number;
  timedOut: boolean;
  /** Trimmed output: enough to correlate a failure with the diff. */
  output: string;
  /**
   * Test files the runner named as failing, measured off the UNTRIMMED output
   * at capture time. Absent when the command named none.
   *
   * `output` is bounded, and a failing suite's FAIL lines do not fit inside the
   * bound: measured on a live review of PR #9113, a `packages/core` run whose
   * rescued summary line read `Test Files  11 failed` reached `test-delta` with
   * exactly ONE FAIL line still in the report. Everything downstream that
   * attributes a failure — `test-delta`'s netNew/shared sets above all — was
   * re-parsing that bounded text, so ten failing files were invisible to the
   * measurement: absent from `shared` (understating what is pre-existing) and
   * absent from `netNew` (the direction that loses a failure the PR caused).
   * The raw text exists here and nowhere else; record the set while it does.
   */
  failingFiles?: string[];
  /**
   * True when the command failed and its UNTRIMMED output carries V8's
   * heap-exhaustion banner. Measured here for the reason `failingFiles` is:
   * `output` keeps a bounded head and tail, and a banner with more than the
   * tail after it — siblings of a parallel build still printing — is cut.
   * Absent otherwise.
   */
  heapExhausted?: boolean;
  /**
   * The signal that killed the command, when it left no exit status. Absent
   * otherwise.
   */
  signal?: string;
  /**
   * The error code that kept the command from running or finishing (ENOENT,
   * EACCES, ENOBUFS), other than its deadline's — that is `timedOut`. With
   * `signal`, what tells an outside kill from the rest of the null-status
   * deaths (see `killedFromOutside`).
   */
  spawnError?: string;
  /**
   * The deadline the command was actually given (ms) — the whole-call budget
   * shortens it below the per-command default, and the timeout note must
   * quote the number that fired, not the flag default.
   */
  deadlineMs?: number;
  /**
   * True when the deadline this command got was shortened by the whole-call
   * budget rather than being its own — i.e. it was started with less time than
   * `--timeout` allows.
   *
   * A clamped timeout is a PROVISIONAL result: the command was not too slow,
   * the call was too late. Measured on PR #9113, `npm test
   * --workspace="packages/cli"` was admitted with 286s of a 300s deadline and
   * killed — half the whole call spent to learn nothing, and the suite was
   * recorded as timed-out rather than as still-to-run, so nothing downstream
   * could retry it. `--resume` reads this flag and re-runs those commands with
   * a full deadline in the next call.
   */
  clamped?: boolean;
  /** Verified container teardown status when a boxed run was interrupted or timed out. */
  teardownStatus?: ReviewTeardownStatus;
}

export interface BuildTestReport {
  /** The scoped toolchain that ran, or `unsupported` when selection was unsafe. */
  /**
   * `refused` is not a kind of repository — it is the absence of a run.
   * `unsupported` means "this command could not scope your repo, go run the
   * build yourself", which is a real instruction the brief acts on; routing a
   * sandbox refusal into it would send the agent to run the reviewed code by
   * hand with its own shell, which is the exact thing the policy forbade.
   */
  toolchain: 'npm' | 'unsupported' | 'refused';
  /** Workspace dirs the diff changed. */
  affected: string[];
  /** What was built, dependencies first — after any widening. */
  buildSet: string[];
  /**
   * Packages the whole-call budget stopped BEFORE their build ran, when that
   * happened. Structural for the same reason `notRun` is: a tree missing
   * these was never fully compiled, and consumers of this report
   * (`base-tree`'s availability gate) must be able to see that without
   * parsing prose.
   */
  notBuilt?: string[];
  /**
   * What a skipped root `build` runs, when the root build did not run and
   * that left work undone: the local script it hands off to (see
   * `rootBuildFanOutScript`), or the root build's whole text when it chains
   * more than one command. Structural so a `--resume` merge, which rewrites
   * the note, can say it again.
   */
  skippedRootBuild?: string;
  /** Packages the compiler asked for that the dependency graph had not predicted. */
  widenedWith: string[];
  install: CommandResult | null;
  build: CommandResult[];
  test: CommandResult[];
  /**
   * True when the run was a deliberate `--build-only` probe. Structural,
   * because `--resume`'s nothing-to-resume answer keys on it: a probe's
   * report has no tests and no scope BY CHOICE, and without the stamp that
   * shape is indistinguishable from a completed zero-suite run.
   */
  buildOnly?: boolean;
  /**
   * True when the test phase was ENTERED and ran nothing — the whole-call
   * budget fell below the attempt floor (or the unbuilt closure covered
   * every suite) before the first test command started. Structural for the
   * same reason `buildOnly` is: a single-root run in this state carries no
   * `testScope` and keeps `ok: true` (the build passed), so without the
   * stamp `--resume` read it as a COMPLETED zero-suite run — certifying an
   * existing, unrun suite as finished and dropping the re-run advice that
   * is the only path to ever running it.
   */
  endedBeforeTests?: boolean;
  /**
   * What the test phase covered, so the review can state exactly what was and
   * was not run: `workspaces` lists exactly the suites the run executes, and
   * `caveat` — when present — says why that set may be incomplete. Only set
   * for workspace monorepos on a test-running call: a single-package repo's
   * one suite IS its full suite, and a build-only probe runs no tests, so
   * neither may claim a scoping decision it never made.
   */
  testScope?: TestScope;
  /**
   * The dirs whose suite ran only the tests related to the diff (`vitest
   * related`), not the whole suite — read off the test commands, sorted.
   * Absent when every suite ran whole: a script that is not a plain `vitest
   * run`, or a diff the import graph cannot see through (`relatedTests`).
   */
  relatedTests?: string[];
  /**
   * Why every suite ran whole where a related run could have stood in — the
   * diff changes what no import graph sees through (`wholeSuiteReason`).
   * Absent when a suite ran related, or when none could have.
   */
  wholeSuiteReason?: string;
  /**
   * True when every build and test command exited 0. An install that exits non-zero
   * but leaves a usable tree (a failed `prepare` hook) does NOT set this false — the
   * build below is the authoritative signal, and the `note` explains the install.
   */
  ok: boolean;
  /**
   * Commands killed by the deadline. These are NOT findings: a review must not
   * file "the build timed out" as a defect in someone's pull request.
   */
  timedOut: string[];
  /** Why the run did what it did, in one line — rendered into the agent's report. */
  note: string;
  /**
   * The run this report belongs to: the tree it ran in, and the commit the
   * plan fetched (absent for a local review, whose plan carries no sha).
   *
   * This is what `--resume` verifies, because the report's PATH is not an
   * identity: `--out` is stable per PR across review rounds, `fetch-pr`'s
   * stale-sweep removes only the worktree and branch ref, and the review's
   * own cleanup runs post-review — so a round that dies between the report
   * write and cleanup (the interrupted state `--resume` exists for) leaves a
   * well-shaped report behind for the NEXT round to find. Resuming it would
   * keep the old commit's passing entries on the new round's tree —
   * certifying old-commit passes for the new commit — and skip the install
   * the fresh worktree never had.
   *
   * `plan` is the per-round discriminator every mode has. A LOCAL review
   * recreates nothing the other two clauses can see — its plan carries no
   * sha, and its worktree is the project root, never destroyed — so a stale
   * report from an interrupted local round matched all three and certified
   * pre-edit results for the edited tree. Every round writes its plan afresh
   * (capture-local locally, fetch-pr for a PR), so the plan file's mtime
   * separates rounds in both modes; within one round nothing rewrites it
   * between the fresh call and a resume.
   *
   * `tree` is the part path and sha cannot supply: `fetch-pr` DESTROYS and
   * recreates the worktree every round, at the same path, for the same sha —
   * so a stale report from an interrupted round matches both and is admitted
   * onto a bare tree with no node_modules and no dist, whose every suite then
   * fails with resolution errors framed as candidate PR Criticals. The inode
   * and birth time of the worktree root name the INSTANCE: a recreated
   * directory keeps the path and changes both. No legitimate continuation
   * crosses a recreation — the valid resumes all happen inside one round,
   * on the tree the first call ran in.
   */
  run?: {
    sha?: string;
    root: string;
    tree?: { ino: number; birth: number };
    /** The plan file's mtimeMs, rounded — the per-round discriminator. */
    plan?: number;
  };
  /** Structured execution boundary metadata (trust class, backend, escalations, teardown). */
  executionBoundary?: ReviewExecutionBoundary;
}

/** Output kept per command: the head and tail, which is where a failure names itself. */
const KEEP_HEAD = 2_000;
const KEEP_TAIL = 6_000;

/**
 * Did this spawn die on its deadline?
 *
 * Exported so `test-delta`'s rerun asks the SAME question rather than
 * re-deriving it — a copy there used `error.message.includes('ETIMEDOUT')`,
 * which misses an external SIGTERM and fed a silent "base is green".
 */
export function spawnTimedOut(r: {
  error?: Error;
  signal?: NodeJS.Signals | null;
  status?: number | null;
}): boolean {
  return (
    (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ||
    (r.signal === 'SIGTERM' && r.status === null)
  );
}

/** The module-resolution errors the widening loop reads to grow the build set. */
const MODULE_ERROR_RE = /Cannot find module '[^']+'|Could not resolve "[^"]+"/;

/**
 * Runner summary lines, rescued from a trimmed middle like module errors are.
 *
 * On a FAILING suite the failure details land in the tail and push the
 * `Tests  3 failed | 1132 passed` summary into the omitted middle — measured on
 * a live review of PR #8176, where `test-plan`'s count check found no summary
 * anywhere in an 8 000-char report of a 3-failure run. The summary is the one
 * line that says what the whole run amounted to; keep it.
 */
const RUNNER_SUMMARY_RE = /^\s*(?:Tests?|Test Files):?\s+\d/;

/** SGR color sequences — stripped per line before the summary test, because a
 *  real runner interleaves them BETWEEN tokens (`Tests\x1b[2m  \x1b[22m3 failed`),
 *  where no anchored pattern can step over them. The rescued line itself keeps
 *  its original bytes. */
// eslint-disable-next-line no-control-regex -- ESC is the character under test
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

export function trimOutput(s: string): string {
  if (s.length <= KEEP_HEAD + KEEP_TAIL) return s;
  const middle = s.slice(KEEP_HEAD, s.length - KEEP_TAIL);
  // Rescue module-resolution errors from the omitted middle. The widening loop
  // reads this trimmed output to decide what to add to the build set — a `Cannot
  // find module` line lost to trimming (a long TypeScript log can push one past the
  // head and before the tail) would end the widening early and surface a real
  // graph gap as a false build error. Report stays bounded; the signal survives.
  // CAPPED: the rescue exists to save a handful of summary/module-error lines,
  // and an uncapped predicate made the whole trim a no-op on 40k lines of
  // `Test <n>: …` prose (measured in review — 1.6 MB in, 1.6 MB out). Past the
  // cap the trim's bounded-output contract wins and the rest stays omitted.
  const RESCUE_MAX = 40;
  const rescued = middle
    .split('\n')
    .filter(
      (l) =>
        MODULE_ERROR_RE.test(l) ||
        RUNNER_SUMMARY_RE.test(l.replace(ANSI_SGR_RE, '')),
    )
    .slice(0, RESCUE_MAX);
  const omitted = s.length - KEEP_HEAD - KEEP_TAIL;
  const marker = rescued.length
    ? `\n\n... [${omitted} characters omitted; module-resolution errors and runner summaries kept] ...\n${rescued.join('\n')}\n\n`
    : `\n\n... [${omitted} characters omitted] ...\n\n`;
  return s.slice(0, KEEP_HEAD) + marker + s.slice(-KEEP_TAIL);
}

/**
 * The environment every build/test/install command runs under.
 *
 * `QWEN_SKIP_PREPARE` is the load-bearing entry, and it is exported and tested so
 * a future edit to this env cannot silently drop it. Without it, `npm ci` builds
 * the whole project through this repo's `prepare` hook — `npm run build` + `npm
 * run bundle` over every workspace, ~190s — which is entirely wasted, because this
 * command does its own *scoped* build right after. `prepare.js` reads this exact
 * flag, and its own comment names this exact case: "Release workflow jobs set this
 * when they run explicit build/bundle steps after npm ci." In a TUI A/B on PR
 * #6866 the install-time full build was the single largest thing left in Agent 7.
 * Harmless on any repo that does not read it.
 *
 * `heapMb` is the heap a build or install command gets — see
 * `declaredBuildHeapMb` — at least: a channel that already sets more keeps
 * it, as the root build would never have run below the declared one. A Web
 * Shell review cannot set it from outside: `qwen serve` drops an inherited
 * `NODE_OPTIONS`.
 *
 * Two channels reach a lifecycle script, and each is raised on its own,
 * keeping everything else it says. `NODE_OPTIONS`, unless npm has
 * `node-options` of its own (`npmNodeOptions`, as npm computes them in this
 * environment) — then npm REPLACES the script's `NODE_OPTIONS` with those, so
 * they are raised too and handed back through `npm_config_node_options`,
 * which outranks every `.npmrc`.
 */
export function buildRunEnv(
  base: NodeJS.ProcessEnv = process.env,
  heapMb?: number,
  npmNodeOptions?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    CI: '1',
    npm_config_yes: 'true',
    QWEN_SKIP_PREPARE: '1',
  };
  if (heapMb === undefined) return env;
  // Replaced, not appended: with two heap flags the child gets whichever V8
  // reads last.
  const nodeOptions = raiseHeap(base['NODE_OPTIONS'] ?? '', heapMb);
  if (nodeOptions !== undefined) env['NODE_OPTIONS'] = nodeOptions;
  const npmOptions =
    npmNodeOptions === undefined
      ? undefined
      : raiseNpmHeap(npmNodeOptions, heapMb);
  if (npmOptions !== undefined) {
    // One spelling: npm reads the variable case-insensitively, and two of
    // them leave the winner to the environment's order.
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'npm_config_node_options') delete env[key];
    }
    env['npm_config_node_options'] = npmOptions;
  }
  return env;
}

const npmNodeOptionsCache = new Map<string, string | undefined>();

/** What npm needs to start: the host variables a container's query keeps. */
const NPM_STARTUP_ENV = new Set(['path', 'pathext', 'systemroot', 'comspec']);

/**
 * Stands in for `NODE_OPTIONS` while npm is asked: an option that does
 * nothing, so a preload there neither runs in the query nor prints into its
 * answer.
 */
const NODE_OPTIONS_STAND_IN = '--title=qwen-review-node-options';

/** `env` with `name` set to `value`, in one spelling (Windows has `Path`). */
function withEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
): NodeJS.ProcessEnv {
  const out = Object.fromEntries(
    Object.entries(env).filter(([k]) => k.toUpperCase() !== name),
  );
  out[name] = value;
  return out;
}

/**
 * The `PWD` a command's POSIX shell reports: the directory it starts in, as
 * `getcwd` spells it. (A shell keeps an inherited `PWD` that already names
 * that directory: another spelling of the same place.) `cmd.exe` sets none,
 * so on Windows the inherited one stands: undefined.
 */
function shellPwd(cwd: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

/**
 * The `node-options` npm hands a lifecycle script in place of its
 * `NODE_OPTIONS`, or undefined when npm has none. Any layer can set it — the
 * tree's `.npmrc`, the user's or the global one, `npm_config_node_options` —
 * so it is asked of npm itself, in the tree the command runs in.
 *
 * npm expands a `${VAR}` in it from its own environment, so it is asked in
 * the command's: `env`, with `PWD` set to `pwd`, the directory the command's
 * shell reports — this process's `PWD` names another. `NODE_OPTIONS` alone is
 * not passed as is: a preload there would run in this npm and print into its
 * answer, so a stand-in goes in its place and the answer gets the real value
 * back. `isolated` asks for a container: the tree's own `.npmrc` only, as its
 * HOME is empty and `containerEnv` passes no npm configuration — and `env` is
 * then the container's, so a `${VAR}` naming a host variable expands as it
 * does there.
 *
 * A query that fails, or answers more than one line, reads as none. Once per
 * tree and environment.
 */
export function npmNodeOptions(
  cwd: string,
  {
    env = buildRunEnv(process.env),
    pwd = shellPwd(cwd),
    isolated = false,
  }: { env?: NodeJS.ProcessEnv; pwd?: string; isolated?: boolean } = {},
): string | undefined {
  const nodeOptions = Object.entries(env).find(
    ([k]) => k.toUpperCase() === 'NODE_OPTIONS',
  )?.[1];
  let query = pwd === undefined ? env : withEnvVar(env, 'PWD', pwd);
  if (nodeOptions !== undefined) {
    query = withEnvVar(query, 'NODE_OPTIONS', NODE_OPTIONS_STAND_IN);
  }
  const key = JSON.stringify([cwd, isolated, nodeOptions, query]);
  if (npmNodeOptionsCache.has(key)) return npmNodeOptionsCache.get(key);
  const r = spawnSync(
    'npm',
    [
      'config',
      'get',
      'node-options',
      // Two different paths: npm refuses to load one file as both. The
      // global one names a child of the null device, which cannot exist.
      ...(isolated
        ? ['--userconfig', devNull, '--globalconfig', join(devNull, 'npmrc')]
        : []),
    ],
    {
      cwd,
      env: query,
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32',
    },
  );
  const value = r.status === 0 ? (r.stdout ?? '').trim() : '';
  const options =
    value === '' ||
    value === 'null' ||
    value === 'undefined' ||
    /[\r\n]/.test(value)
      ? undefined
      : value.split(NODE_OPTIONS_STAND_IN).join(nodeOptions ?? '');
  npmNodeOptionsCache.set(key, options);
  return options;
}

/**
 * The environment a command runs with outside a container: `buildRunEnv`,
 * with npm's own `node-options` read in that same environment.
 */
function directRunEnv(
  cwd: string,
  heapMb: number | undefined,
): NodeJS.ProcessEnv {
  const env = buildRunEnv(process.env, heapMb);
  if (heapMb === undefined) return env;
  return buildRunEnv(process.env, heapMb, npmNodeOptions(cwd, { env }));
}

/**
 * The shell a POSIX command runs under: it runs the command, and when the
 * deadline's SIGTERM (or an interrupt) arrives it kills the command's whole
 * process tree before dying of that same signal. (On an interrupt, bash
 * before 5.0, which is macOS's `/bin/sh`, exits 130 instead.) Exported for
 * its tests; `$1` is the command.
 *
 * `spawnSync` signals only its own child. A test runner's workers are that
 * child's grandchildren, so a suite the deadline killed left them reparented
 * to init and still running, outside every process tree this pipeline
 * measures or cleans up. Measured on an 8-CPU machine: a killed `packages/cli`
 * suite left 7 vitest workers that grew to 28 GB in four minutes, until the
 * kernel's OOM killer started taking processes.
 *
 * The tree is read while it is still a tree: the walk runs before anything in
 * it dies, so nothing has been reparented yet. The `stat` files go through
 * `cat`, which skips one whose process exited after the glob. Handed the files
 * itself, awk stops at the first it cannot open (mawk, gawk and busybox awk
 * all do) and never reads the rest, so on a busy machine, where something
 * exits during almost every walk, the command's tree went unkilled. Same
 * process group as before, so a signal to the caller's group still reaches
 * every process directly.
 * The command runs as a background job, which a POSIX shell starts with
 * SIGINT ignored — hence the INT trap, without which a Ctrl+C would leave the
 * suite running. Its exit status is the command's, as under `sh -c`.
 *
 * The traps go in before the job starts, so a signal can no longer land
 * between the job's start and the traps and kill only the shell. What is left
 * is the step between the fork and `c=$!`; a signal there finds `c` empty and
 * reaps nothing. Reading `$!` in the trap instead would close that too, but
 * zsh expands `$!` to 0 before any job, and the walk from pid 0 is every
 * process on the machine. macOS's `/bin/sh` runs zsh when
 * `/private/var/select/sh` points at it (see sh(1)); it points at bash by
 * default.
 */
export const REAPING_SHELL = `cmd=$1
shift
reap() {
  [ -n "$1" ] || return 0
  { if [ -r /proc/self/stat ]; then
      cat /proc/[0-9]*/stat 2>/dev/null |
        awk '{ s = $0; sub(/^.*\\) /, "", s); split(s, f, " "); print $1, f[2] }'
    else
      ps -A -o pid= -o ppid=
    fi; } |
    awk -v root="$1" '
      { kids[$2] = kids[$2] " " $1 }
      END {
        n = 1; q[1] = root
        for (i = 1; i <= n; i++) { m = split(kids[q[i]], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] }
        for (i = 1; i <= n; i++) print q[i]
      }' |
    xargs kill -KILL 2>/dev/null
}
c=
trap 'reap "$c"; trap - TERM; kill -TERM $$' TERM
trap 'reap "$c"; trap - INT; kill -INT $$' INT
( eval "$cmd" ) &
c=$!
wait "$c"`;

/**
 * Exported for the one thing an injected `exec` cannot cover: that the failing
 * set is measured HERE, off the raw text, and survives a trim that drops the
 * FAIL lines it was parsed from.
 */
/**
 * The container argv for one reviewed-repository command, or null to run it
 * directly.
 *
 * Null covers three cases and they are not the same thing: the policy is off
 * (today's behaviour), no runtime answered under `auto`, or this command's cwd
 * is not inside a review temp dir — which is the case for a `/review` of a
 * local checkout, where the tree under test IS the user's own working copy and
 * there is no `.qwen/tmp` sibling layout to mount. The `required` policy is
 * NOT handled here: refusing is the caller's decision, because only the caller
 * knows what evidence it is about to mark unavailable.
 */
type BoxedSpawnSpec =
  | {
      kind: 'container';
      file: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      name: string;
      runtime: ContainerRuntime;
    }
  | {
      kind: 'bwrap';
      file: string;
      args: string[];
      env: NodeJS.ProcessEnv;
    };

function containerised(
  command: string,
  cwd: string,
  kind: CommandKind,
  heapMb: number | undefined,
  trustContext?: ReviewTrustInput,
  corepackDir?: string,
  pnpmStageDir?: string,
): BoxedSpawnSpec | null {
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  if (verdict.kind !== 'container' && verdict.kind !== 'bwrap') return null;
  const tmpDir = mountRootFor(cwd);
  if (tmpDir === null) return null;
  // The CANONICAL spelling, matching the mount: the bind mount is created from
  // the root's realpath, so a lexical `--workdir` names a directory the
  // sandbox does not have and every command fails before it starts.
  const workdir = containerPathFor(cwd);
  if (workdir === null) return null;
  const activePnpmStageDir = kind !== 'test' ? pnpmStageDir : undefined;
  // npm is asked in the sandbox's environment: its own entries, and of the
  // host's only what npm needs to start.
  const containerQueryEnv = (): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        NPM_STARTUP_ENV.has(k.toLowerCase()),
      ),
    ),
    ...Object.fromEntries(
      containerCommandEnv({
        tmpDir,
        kind,
        heapMb,
        ...(corepackDir ? { corepackDir } : {}),
        ...(activePnpmStageDir ? { pnpmStageDir: activePnpmStageDir } : {}),
      }).map((entry) => {
        const eq = entry.indexOf('=');
        return [entry.slice(0, eq), entry.slice(eq + 1)];
      }),
    ),
  });
  const heapOpts =
    heapMb === undefined
      ? {}
      : {
          heapMb,
          npmNodeOptions: npmNodeOptions(cwd, {
            env: containerQueryEnv(),
            pwd: workdir,
            isolated: true,
          }),
        };
  if (verdict.kind === 'bwrap') {
    return {
      kind: 'bwrap',
      ...bwrapCommand(command, {
        cwd: workdir,
        tmpDir,
        kind,
        bwrapPath: verdict.bwrapPath,
        ...(corepackDir ? { corepackDir } : {}),
        ...(activePnpmStageDir ? { pnpmStageDir: activePnpmStageDir } : {}),
        ...heapOpts,
      }),
    };
  }
  const name = containerName();
  return {
    kind: 'container',
    ...containerCommand(command, {
      cwd: workdir,
      tmpDir,
      kind,
      ...(corepackDir ? { corepackDir } : {}),
      ...(activePnpmStageDir ? { pnpmStageDir: activePnpmStageDir } : {}),
      ...heapOpts,
      name,
      runtime: verdict.runtime,
      rootless: runtimeIsRootless(verdict.runtime),
      image: reviewSandboxImage(),
    }),
    env: runtimeClientEnv(),
    name,
    runtime: verdict.runtime,
  };
}

export interface MicrovmBuildSession {
  sessionId: string;
  socketPath: string;
  initialized: boolean;
  installed: boolean;
  /** Whether the session-bound close frame was acknowledged intact. */
  closeStatus?: 'clean' | 'partial' | 'failed';
  /** Why cleanup could not be verified (e.g. guest peer protocol skew). */
  closeReason?: string;
}

export function run(
  command: string,
  cwd: string,
  timeoutMs: number,
  kind: CommandKind = 'test',
  trustContext?: ReviewTrustInput,
  vmSession?: MicrovmBuildSession,
  corepackDir?: string,
  pnpmStageDir?: string,
): CommandResult {
  const started = Date.now();
  // spawnSync validates `timeout` as an unsigned integer: the adapters'
  // budget arithmetic can hand it a fractional value (a decimal --timeout
  // or --budget), which throws ERR_OUT_OF_RANGE and kills the whole call
  // with no report, or zero, which arms no kill timer at all. Coerce once
  // at the one boundary every command crosses.
  const deadlineMs = Math.max(1, Math.round(timeoutMs));
  // This is the reviewed repository's own command — `npm ci` with whatever
  // install scripts the PR committed, its build, its suite — so it is the
  // thing #9556 is about. `containerised` returns null when the run is not
  // sandboxed, and the direct spawn below is unchanged for that case.
  // A build or an install gets the heap the root build declares; an install
  // because `npm ci` runs `prepare`, which is the whole-project build on many
  // repos.
  const heapMb = kind === 'test' ? undefined : declaredBuildHeapMb(cwd);
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  if (verdict.kind === 'microvm') {
    const guestEnv = guestCommandEnv(kind, heapMb);
    const useReuse = Boolean(vmSession?.initialized);
    const bridgeResult = executeViaGuestBridgeSync(verdict.socketPath, {
      command,
      kind,
      timeoutMs: deadlineMs,
      env: guestEnv,
      ...(useReuse ? {} : { workspaceDir: cwd }),
      ...(vmSession
        ? {
            workspaceSessionId: vmSession.sessionId,
            workspaceMode: useReuse ? 'reuse' : 'replace',
          }
        : {}),
    });
    let markerFault = false;
    if (vmSession && !bridgeResult.timedOut && !bridgeResult.protocolError) {
      vmSession.initialized = true;
      if (kind === 'install') {
        // Verify the installer's real completeness marker inside the guest
        // session (never on the host worktree, which is not mounted RW).
        const marker =
          lockfileInstaller(cwd) === 'pnpm'
            ? '.modules.yaml'
            : '.package-lock.json';
        const markerCheck = executeViaGuestBridgeSync(verdict.socketPath, {
          command: `test -f node_modules/${marker}`,
          kind: 'test',
          timeoutMs: Math.min(5_000, deadlineMs),
          env: guestCommandEnv('test'),
          workspaceSessionId: vmSession.sessionId,
          workspaceMode: 'reuse',
        });
        markerFault =
          markerCheck.timedOut || Boolean(markerCheck.protocolError);
        vmSession.installed =
          markerCheck.ok &&
          !markerCheck.timedOut &&
          !markerCheck.protocolError &&
          markerCheck.exitCode === 0;
      }
    }
    let teardownStatus: ReviewTeardownStatus | undefined;
    if (bridgeResult.timedOut || bridgeResult.protocolError || markerFault) {
      teardownStatus = verdict.workerPidFile
        ? reapVmWorker({
            pidFile: verdict.workerPidFile,
            expectedExeTokens: [verdict.backend],
          }).status
        : 'partial';
    }
    const raw =
      `${bridgeResult.stdout}${bridgeResult.stderr}` +
      (bridgeResult.protocolError
        ? `${bridgeResult.stdout || bridgeResult.stderr ? '\n' : ''}[microvm-bridge ${verdict.backend}] ${bridgeResult.protocolError}\n`
        : '');
    const failingFiles = failingFilesOf(raw, cwd);
    const heapExhausted = bridgeResult.exitCode !== 0 && heapBannerIn(raw);
    const spawnError = bridgeResult.timedOut
      ? undefined
      : bridgeResult.protocolError
        ? 'EPROTO'
        : undefined;
    return {
      command,
      exitCode: bridgeResult.protocolError ? null : bridgeResult.exitCode,
      seconds: Math.round((Date.now() - started) / 1000),
      timedOut: bridgeResult.timedOut,
      output: trimOutput(raw),
      deadlineMs,
      ...(failingFiles.length > 0 ? { failingFiles } : {}),
      ...(heapExhausted ? { heapExhausted } : {}),
      ...(bridgeResult.signal ? { signal: bridgeResult.signal } : {}),
      ...(spawnError ? { spawnError } : {}),
      ...(teardownStatus !== undefined ? { teardownStatus } : {}),
    };
  }
  const boxed = containerised(
    command,
    cwd,
    kind,
    heapMb,
    trustContext,
    corepackDir,
    pnpmStageDir,
  );
  const r = boxed
    ? spawnSync(boxed.file, boxed.args, {
        cwd,
        encoding: 'utf8',
        timeout: deadlineMs,
        maxBuffer: 64 * 1024 * 1024,
        // SIGKILL, not the default SIGTERM, and only on the boxed branch.
        // `spawnSync` sends its `killSignal` at the deadline and then WAITS for
        // the child to exit — so an attached runtime client that forwards the
        // signal and keeps waiting on a workload whose own trap ignores it
        // never returns, and the `killContainer` below is never reached. That
        // is what made the round-4 machinery unreachable rather than wrong.
        // SIGKILL cannot be ignored, so the client dies, the call returns, and
        // the container is then reaped BY NAME at the daemon — which is where
        // the deadline had to be enforced all along.
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        // For containers this is the RUNTIME CLIENT's env (the container gets
        // an allowlist via `--env`). For `bwrap`, `boxed.env` IS the allowlist
        // directly (compatible with bwrap 0.4.x which lacks `--clearenv`).
        env: boxed.env,
      })
    : spawnSync(
        // `shell: true` on Windows, where there is no process tree to walk
        // from a shell; everywhere else, the shell that cleans up after a
        // killed command — see `REAPING_SHELL`.
        process.platform === 'win32' ? command : '/bin/sh',
        process.platform === 'win32'
          ? []
          : ['-c', REAPING_SHELL, 'sh', command],
        {
          cwd,
          shell: process.platform === 'win32',
          encoding: 'utf8',
          timeout: deadlineMs,
          maxBuffer: 64 * 1024 * 1024,
          // A build that asks a question is a build that hangs until the deadline.
          stdio: ['ignore', 'pipe', 'pipe'],
          env: directRunEnv(cwd, heapMb),
        },
      );
  let teardownStatus: ReviewTeardownStatus | undefined;
  if (boxed && boxedRunLeftContainer(r.status)) {
    if (boxed.kind === 'container') {
      // The deadline killed the CLIENT; the container outlives it — see the
      // `--name` comment in `containerCommand`. Reach the daemon and verify the
      // container stopped, then record the teardown result.
      teardownStatus = reapContainer(boxed.runtime, boxed.name).status;
    } else if (r.signal !== null) {
      // `bwrap` runs with `--unshare-pid --die-with-parent`, so SIGKILLing it
      // causes the kernel to reap every descendant in its PID namespace.
      teardownStatus = 'clean';
    }
  }
  // `spawnSync` sets `error.code === 'ETIMEDOUT'` when the deadline fired — that is
  // the authoritative signal. The `SIGTERM`/null-status pair is only a fallback: it
  // also matches an external SIGTERM (a container stop), and it misses a non-default
  // `killSignal`. Check the authoritative one first.
  const timedOut = spawnTimedOut(r);
  const raw = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  // Parsed from `raw`, not from the trimmed field below — that is the whole
  // point (see CommandResult.failingFiles). Omitted when empty so an install or
  // a build, which name no test file, does not carry an empty list; a consumer
  // reads absent as "this seam supplied no measurement" and falls back to
  // re-parsing `output`, exactly as it did before this field existed.
  const failingFiles = failingFilesOf(raw, cwd);
  const heapExhausted = r.status !== 0 && heapBannerIn(raw);
  const signal = r.status === null ? r.signal : null;
  const spawnError = timedOut
    ? undefined
    : (r.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    command,
    exitCode: r.status,
    seconds: Math.round((Date.now() - started) / 1000),
    timedOut,
    output: trimOutput(raw),
    deadlineMs,
    ...(failingFiles.length > 0 ? { failingFiles } : {}),
    ...(heapExhausted ? { heapExhausted } : {}),
    ...(signal ? { signal } : {}),
    ...(spawnError ? { spawnError } : {}),
    ...(teardownStatus !== undefined ? { teardownStatus } : {}),
  };
}

export { unresolvedWorkspaceDeps } from './lib/npm-toolchain.js';

interface BuildTestArgs {
  plan: string;
  worktree: string;
  out?: string;
  timeout: number;
  install: boolean;
  /**
   * Build, then stop — do not run the changed workspaces' tests.
   *
   * For the merge-base tree an A/B probe compares against. Base's tests were
   * green before this PR existed and running them measures nothing about it;
   * what the probe needs from that tree is a compiled `dist/` to run against,
   * and paying for the suite twice is the difference between an A/B a reviewer
   * will use and one they will skip. Defaults false, so the PR-side call is
   * unchanged.
   */
  buildOnly?: boolean;
  /**
   * Whole-call wall-clock budget in seconds. Defaults to what the shell tool's
   * hard 600s ceiling leaves usable (`DEFAULT_WHOLE_CALL_BUDGET_S`), floored at
   * one per-command deadline. Measured from the top of the call — install and
   * build time count against it. The closure's per-command deadlines SUM, and a
   * large one sums past the tool timeout the brief welds onto the call — whose
   * outer kill discards the report. Suites the budget cannot reach are named in
   * `notRun`, and `--resume` continues them in the next call.
   */
  budget?: number;
  /**
   * Continue the run recorded in `--out` instead of starting a new one.
   *
   * The ceiling is per CALL, not per run: one shell invocation cannot exceed
   * 600s, and this repo needs more than that to finish its suites (install 24s
   * + the builds + `packages/core` 106s + `packages/cli` 401s, before four more
   * suites). A resumed call skips install and build — the tree is already
   * installed and compiled by the call being continued — and runs the suites
   * that call could not reach (`testScope.notRun`) plus any it started with a
   * budget-clamped deadline and killed (`clamped`). Results merge into the same
   * report, so every consumer keeps reading one artifact.
   */
  resume?: boolean;
  /**
   * How to run a command. Injectable so the tests can build the states that are
   * hard to force out of real npm — chiefly the one that cost a live review: an
   * install that exits non-zero and leaves a working `node_modules` behind.
   */
  exec?: (
    command: string,
    cwd: string,
    timeoutMs: number,
    kind?: CommandKind,
  ) => CommandResult;
}

/** The plan's fetched commit, when it has one — a local plan does not. */
function planShaFrom(planPath: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as {
      fetchedSha?: unknown;
    };
    return typeof parsed?.fetchedSha === 'string' && parsed.fetchedSha
      ? parsed.fetchedSha
      : undefined;
  } catch {
    // changedFilesFrom throws the descriptive error for an unreadable plan;
    // this reader must not race it to a worse one.
    return undefined;
  }
}

/** The old paths of the plan's renames (`DiffFile.renameFrom`). */
function renamedFromIn(planPath: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as {
      files?: Array<{ renameFrom?: unknown }>;
    };
    const files = Array.isArray(parsed?.files) ? parsed.files : [];
    return files
      .map((f) => f?.renameFrom)
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
  } catch {
    // As `planShaFrom`: changedFilesFrom owns the error for a bad plan.
    return [];
  }
}

/** The changed files, from whichever plan report produced them. */
function changedFilesFrom(planPath: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `build-test: cannot read the plan ${planPath}: ${(err as Error).message}`,
    );
  }
  // A plan that parses to `null`, a number, or an array would otherwise reach
  // `report.files` and throw a raw `TypeError` past the descriptive-error path the
  // neighbouring cases get. Name the real problem instead.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `build-test: the plan ${planPath} is not a JSON object (got ` +
        `${parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : typeof parsed}).`,
    );
  }
  const report = parsed as { files?: Array<{ path?: unknown }> };
  const files = Array.isArray(report.files) ? report.files : [];
  return files
    .map((f) => f?.path)
    .filter((p): p is string => typeof p === 'string' && p.length > 0);
}

/**
 * The report a `--resume` call continues, read from where it will be rewritten.
 *
 * Refusing is the whole value: a resume with no report to continue would run
 * install and build inside a budget the caller sized for suites, and produce a
 * report that looks like a complete run of a tree it never finished compiling.
 */
function previousReport(out: string | undefined): BuildTestReport {
  if (!out) {
    throw new Error(
      'build-test: --resume needs --out — it continues the run recorded there.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(out, 'utf8'));
  } catch (err) {
    throw new Error(
      `build-test: --resume cannot read the report it would continue ` +
        `(${out}): ${(err as Error).message}. Run build-test without ` +
        `--resume first.`,
    );
  }
  // The base gate FIRST, and nothing may read a field before it: `JSON.parse`
  // returns `null` for the literal `null`, and reading `.testScope` off that
  // throws a raw TypeError from inside the function whose entire purpose is to
  // refuse with a named fix.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `build-test: --resume expected a build-test report at ${out}, and that ` +
        `file is not one. Run build-test without --resume first.`,
    );
  }
  const shape = parsed as {
    test?: unknown;
    build?: unknown;
    timedOut?: unknown;
    testScope?: { workspaces?: unknown; notRun?: unknown };
  };
  // Every array the continuation walks, and every ELEMENT of the two it walks
  // per-item. `test: [null]` cleared a gate that checked only `Array.isArray`
  // and then died on `reading 'clamped'` — the same stack trace the gate
  // exists to replace, one layer deeper.
  const commandsOk = (v: unknown): boolean =>
    Array.isArray(v) &&
    v.every(
      (e) =>
        !!e &&
        typeof e === 'object' &&
        !Array.isArray(e) &&
        typeof (e as { command?: unknown }).command === 'string' &&
        (e as { command: string }).command.length > 0,
    );
  // `testScope` is optional — a build-only or single-root report carries none —
  // but a PRESENT one is walked for both of its lists, so a truthy non-object
  // (or a scope whose lists are not lists) has to be refused here rather than
  // becoming a `.filter of undefined` inside the merge.
  // The identity the resume gate walks — validated HERE, like every other
  // field the continuation reads: `tree: null` slipped past a gate that
  // checked only presence shapes and crashed on `null.ino` inside the very
  // check that exists to refuse with a named fix.
  const runShape = (parsed as { run?: unknown }).run;
  const runOk =
    runShape === undefined ||
    (typeof runShape === 'object' &&
      runShape !== null &&
      !Array.isArray(runShape) &&
      typeof (runShape as { root?: unknown }).root === 'string' &&
      (runShape as { root: string }).root.length > 0 &&
      ((runShape as { sha?: unknown }).sha === undefined ||
        typeof (runShape as { sha?: unknown }).sha === 'string') &&
      ((runShape as { plan?: unknown }).plan === undefined ||
        typeof (runShape as { plan?: unknown }).plan === 'number') &&
      ((): boolean => {
        const tree = (runShape as { tree?: unknown }).tree;
        return (
          tree === undefined ||
          (typeof tree === 'object' &&
            tree !== null &&
            !Array.isArray(tree) &&
            typeof (tree as { ino?: unknown }).ino === 'number' &&
            typeof (tree as { birth?: unknown }).birth === 'number')
        );
      })());
  // The other fields the continuation walks: `affected` seeds the
  // affected-first ordering (`new Set(...)` throws on a non-iterable),
  // `notBuilt` gates the unbuilt-tree refusal (`.length` on `true` skips the
  // refusal SILENTLY and runs suites against packages that were never
  // compiled — the worst direction), and the two caveat strings are coerced
  // into prose the agent's brief quotes.
  // Element shapes too, not only the lists: `notRun` entries become shell
  // commands (`npm test --workspace=<dir>`), so a `[null]` that cleared an
  // arrays-only check crashed in the escaper instead of refusing here.
  // Non-empty, not merely string-typed: a '' workspace becomes the command
  // `npm test --workspace=""`, which npm resolves to the root suite — a
  // different measurement wearing the requested one's name.
  const strings = (v: unknown): boolean =>
    Array.isArray(v) && v.every((e) => typeof e === 'string' && e.length > 0);
  const affectedOk = strings((parsed as { affected?: unknown }).affected);
  // Read by the nothing-to-resume split (deliberate probe vs completed
  // zero-suite run) — validated like every other field the continuation
  // reads, so a corrupted stamp refuses here instead of steering the
  // message off a non-boolean truthiness.
  const buildOnlyShape = (parsed as { buildOnly?: unknown }).buildOnly;
  const buildOnlyOk =
    buildOnlyShape === undefined || typeof buildOnlyShape === 'boolean';
  const endedBeforeShape = (parsed as { endedBeforeTests?: unknown })
    .endedBeforeTests;
  const endedBeforeOk =
    endedBeforeShape === undefined || typeof endedBeforeShape === 'boolean';
  // Same rule for `ok`, which the split reads beside it: required on the
  // report, so undefined is refused too.
  const okOk = typeof (parsed as { ok?: unknown }).ok === 'boolean';
  const notBuiltShape = (parsed as { notBuilt?: unknown }).notBuilt;
  const notBuiltOk = notBuiltShape === undefined || strings(notBuiltShape);
  // Quoted into the continuation's note, and read for truthiness there, so
  // '' is refused with the rest: it would mean "absent" and "present" at once.
  const skippedRootShape = (parsed as { skippedRootBuild?: unknown })
    .skippedRootBuild;
  const skippedRootOk =
    skippedRootShape === undefined || strings([skippedRootShape]);
  const scope = shape.testScope;
  const scopeOk =
    scope === undefined ||
    (typeof scope === 'object' &&
      scope !== null &&
      !Array.isArray(scope) &&
      strings(scope.workspaces) &&
      (scope.notRun === undefined || strings(scope.notRun)) &&
      ((scope as { caveat?: unknown }).caveat === undefined ||
        typeof (scope as { caveat?: unknown }).caveat === 'string') &&
      ((scope as { liveCaveat?: unknown }).liveCaveat === undefined ||
        typeof (scope as { liveCaveat?: unknown }).liveCaveat === 'string'));
  if (
    !commandsOk(shape.test) ||
    !commandsOk(shape.build) ||
    !strings(shape.timedOut) ||
    !affectedOk ||
    !buildOnlyOk ||
    !endedBeforeOk ||
    !okOk ||
    !notBuiltOk ||
    !skippedRootOk ||
    !scopeOk ||
    !runOk
  ) {
    throw new Error(
      `build-test: --resume expected a build-test report at ${out}, and that ` +
        `file is not one. Run build-test without --resume first.`,
    );
  }
  // Shape is not authorship. The identity check pins a report to this run's
  // tree/sha/plan — an edited-in-place report keeps all three — and the
  // continuation re-executes clamped `test[].command` strings VERBATIM under
  // `shell: true`. So the commands themselves are held to the grammar the
  // emitter can produce, the same policy test-delta applies before re-running
  // report-derived commands. Checked over every entry, not only the clamped
  // ones: `clamped` is a field of the same untrusted file, and a report
  // carrying any command this emitter cannot write is not this emitter's.
  const alien = (shape.test as Array<{ command: string }>).find(
    (t) => !TEST_COMMAND_RE.test(t.command),
  );
  if (alien) {
    throw new Error(
      `build-test: --resume refuses the report at ${out}: test command ` +
        `${JSON.stringify(alien.command)} is not one build-test itself runs ` +
        `(npm test [--workspace="<dir>"], or its vitest related run), so the ` +
        `report is not a build-test run this command can continue. Run ` +
        `build-test without --resume first.`,
    );
  }
  return parsed as BuildTestReport;
}

/**
 * A report that says the phase ran nothing, and why.
 *
 * Module scope because two callers need it: the phase gate inside the run, and
 * the hand-off conversion at the exit.
 */
function refusedReport(why: string): BuildTestReport {
  return {
    toolchain: 'refused',
    affected: [],
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    timedOut: [],
    // NOT `ok: true`. `unsupportedReport`'s hand-off is `ok` because nothing
    // was found wrong; here something WAS — the phase could not be run under
    // the policy in force — and a reader that treats this as a clean hand-off
    // would go do by hand exactly what the policy just refused.
    ok: false,
    note:
      `no build or test evidence: ${why}. This phase would have had to run ` +
      `the reviewed repository's own commands, which is what the policy ` +
      `forbids — so it ran nothing rather than running them unsandboxed. Do ` +
      `not read this as a passing build, and do not run the commands by hand ` +
      `to fill the gap.`,
  };
}

/**
 * The hand-off is an EXECUTION too, and it is the one that leaves this
 * process: `unsupportedReport` tells the agent to install and build with its
 * own shell — see the `toolchain: "unsupported"` rule in the brief — and that
 * shell is contained by nothing here. The phase gate cannot catch it, because
 * the gate passes exactly when a runtime answered and the tree is mountable,
 * which is when a repo the adapters cannot scope still reaches the hand-off.
 *
 * At the ONE exit every report crosses, and that placement is the point. The
 * first attempt tested a precondition (`!applicable` — the filtered adapter
 * ARRAY, never falsy) and was dead code. The second wrapped the two
 * `adapter.run` returns and missed the `!adapter` branch's own `unsupported`
 * report. Both were the same mistake at different addresses: guarding routes
 * one at a time in a function with several. There is exactly one place a
 * report can reach a caller, so the conversion belongs there.
 */
function runBuildTestUnguarded(
  args: BuildTestArgs,
  trustContext: ReviewTrustInput | undefined = trustInputFromPlan(args.plan),
  vmSession?: MicrovmBuildSession,
  corepackDir?: string,
  pnpmStageDir?: string,
  pnpmStageUnavailableReason?: string,
): BuildTestReport {
  // yargs `type: 'number'` coerces `--timeout abc` to NaN rather than
  // rejecting it; NaN defeats every budget-floor comparison and reaches
  // spawnSync as an invalid deadline — ERR_OUT_OF_RANGE with no report.
  // Reject both flags at the one boundary every call crosses.
  if (!Number.isFinite(args.timeout)) {
    throw new Error(
      `build-test: --timeout must be a finite number of seconds (got ${String(args.timeout)}).`,
    );
  }
  if (args.budget !== undefined && !Number.isFinite(args.budget)) {
    throw new Error(
      `build-test: --budget must be a finite number of seconds (got ${String(args.budget)}).`,
    );
  }
  const root = resolve(args.worktree);
  const changedFiles = changedFilesFrom(args.plan);
  // `trustContext` is passed in from `runBuildTest`, which read it BEFORE this
  // function executes anything. The plan lives under the container-visible
  // temp mount, so re-reading it after the build would let a reviewed command
  // rewrite its own trust report.
  const runIdentity: {
    sha?: string;
    root: string;
    tree?: { ino: number; birth: number };
    plan?: number;
  } = {
    ...((sha) => (sha ? { sha } : {}))(planShaFrom(args.plan)),
    root,
    ...(() => {
      try {
        return { plan: Math.round(statSync(args.plan).mtimeMs) };
      } catch {
        // changedFilesFrom already threw the descriptive error for an
        // unreadable plan; an unstatable one cannot reach here.
        return {};
      }
    })(),
    ...(() => {
      try {
        const st = statSync(root);
        // birthtimeMs is 0 on filesystems that do not record it, and an
        // immediate delete-and-recreate at the same path CAN reuse the inode
        // (measured on ext4) — so on such filesystems this fingerprint may
        // collide across instances. The plan mtime below is the discriminator
        // that still separates ROUNDS there; the fingerprint adds instance
        // separation where the filesystem supports it. Rounded: a serialized
        // float that re-parses a hair off must not fail an honest same-tree
        // resume.
        return { tree: { ino: st.ino, birth: Math.round(st.birthtimeMs) } };
      } catch {
        // No tree to fingerprint is no tree to build in; the adapter's own
        // errors say that better than a stat failure here could.
        return {};
      }
    })(),
  };
  // A resumed call continues a report; without one there is nothing to
  // continue, and silently starting a fresh run would re-install and re-build
  // inside a budget the caller sized for suites alone. Fail loudly instead.
  if (args.resume && args.buildOnly) {
    // The continuation dispatch would win and silently ignore the flag: a
    // resume runs suites and skips builds, a build-only probe runs builds and
    // skips suites — together they name no work at all.
    throw new Error(
      'build-test: --resume and --build-only contradict each other — a ' +
        'continuation reuses the build and runs the remaining suites. Drop ' +
        'one of the two.',
    );
  }
  const previous = args.resume ? previousReport(args.out) : undefined;
  if (previous) {
    // The report must be THIS run's, not merely well-shaped: the out path is
    // stable across rounds and nothing sweeps it on an interrupted round, so a
    // stale report is exactly what an interrupted round leaves behind. A
    // report with no identity at all cannot prove it belongs here — it
    // predates the stamp, or something else wrote it — and the safe reading
    // is the same as a mismatch.
    const prev = previous.run;
    // The tree fingerprint mismatches when EITHER side has one and the other
    // does not, or both do and they differ. Both-absent passes: a filesystem
    // that yields no stat cannot be held to a fingerprint it never produced.
    const treeMismatch =
      (prev?.tree === undefined) !== (runIdentity.tree === undefined) ||
      (prev?.tree !== undefined &&
        runIdentity.tree !== undefined &&
        (prev.tree.ino !== runIdentity.tree.ino ||
          prev.tree.birth !== runIdentity.tree.birth));
    const planMismatch = (prev?.plan ?? null) !== (runIdentity.plan ?? null);
    if (
      !prev ||
      prev.root !== runIdentity.root ||
      (prev.sha ?? null) !== (runIdentity.sha ?? null) ||
      treeMismatch ||
      planMismatch
    ) {
      throw new Error(
        `build-test: --resume found a report at ${args.out} from a different ` +
          `run (${
            prev
              ? treeMismatch && prev.root === runIdentity.root
                ? `it ran in a PREVIOUS instance of ${prev.root} — the ` +
                  `worktree has been recreated since (fetch-pr rebuilds it ` +
                  `every round), so its installed and compiled state is gone`
                : planMismatch &&
                    prev.root === runIdentity.root &&
                    !treeMismatch
                  ? `it ran against a previous round's plan — each round ` +
                    `captures its own, so its results describe the tree ` +
                    `before this round's changes`
                  : `it ran in ${prev.root}${prev.sha ? ` at ${prev.sha}` : ''}`
              : 'it records no run identity'
          }; this run is in ${runIdentity.root}${
            runIdentity.sha ? ` at ${runIdentity.sha}` : ''
          }). Continuing it would certify another round's results for this ` +
          `one. Run build-test without --resume first.`,
      );
    }
  }
  const initialVerdict = sandboxVerdict(
    undefined,
    undefined,
    undefined,
    trustContext,
  );
  const isolateInstallScriptsOffline =
    (initialVerdict.kind === 'container' || initialVerdict.kind === 'bwrap') &&
    mountRootFor(root) !== null;
  const runArgs = {
    root,
    changedFiles,
    renamedFrom: renamedFromIn(args.plan),
    timeout: args.timeout,
    install: args.install,
    buildOnly: args.buildOnly,
    budget: args.budget,
    previous,
    ...(isolateInstallScriptsOffline
      ? { isolateInstallScriptsOffline: true }
      : {}),
    ...(isolateInstallScriptsOffline && pnpmStageDir
      ? { pnpmStoreDir: CONTAINER_PNPM_STORE }
      : {}),
    ...(isolateInstallScriptsOffline &&
    !pnpmStageDir &&
    pnpmStageUnavailableReason
      ? { pnpmStageUnavailableReason }
      : {}),
    ...(vmSession ? { installComplete: () => vmSession.installed } : {}),
    exec:
      args.exec ??
      ((cmd: string, cwd: string, timeoutMs: number, kind?: CommandKind) =>
        run(
          cmd,
          cwd,
          timeoutMs,
          kind,
          trustContext,
          vmSession,
          corepackDir,
          pnpmStageDir,
        )),
  };
  // BEFORE anything is executed or handed off. Under `review.sandbox: required`
  // or `tiered` with no eligible runtime answering, this phase must produce no
  // build/test evidence rather than produce it by running the reviewed
  // repository's code unsandboxed. It sits here and not at the spawn because
  // one route never reaches a spawn at all: a repo this adapter cannot scope is
  // handed to the AGENT's own shell (`unsupportedReport`), which would
  // otherwise run the install and the suite with nothing consulted.
  const refusal = refuseUnsandboxedPhase(
    root,
    initialVerdict,
    undefined,
    undefined,
    trustContext,
  );
  if (refusal && args.resume) {
    // THROW on a continuation, never return. The handler writes whatever this
    // returns to `--out`, which on a resume is the very report the call was
    // asked to continue — so returning the refusal below would overwrite a
    // partial run's install, builds and finished suites, and the refusal
    // report carries no run identity, so every later `--resume` would fail the
    // identity check ("records no run identity") even after a runtime came
    // back. One transient probe failure would cost the round its whole
    // build-test chain. This is the invariant the `!adapter` branch below
    // states in its own words; a policy refusal is subject to it too.
    throw new Error(
      `refusing to continue this run: ${refusal}. The report at ${args.out} ` +
        `is left as it was — re-run without --resume once the policy can be ` +
        `satisfied, or lower review.sandbox.`,
    );
  }
  if (refusal) {
    return refusedReport(refusal);
  }
  const { adapter, applicable } = selectToolchainAdapter(
    root,
    toolchainAdapters,
  );
  if (!adapter) {
    // A continuation must never answer with a FRESH report. The handler writes
    // whatever this returns to `--out`, which for a resume is the very file
    // the run was asked to continue — so a wrong or pruned `--worktree` would
    // replace an in-flight report (its install record, its passed suites, its
    // clamped entries) with `{"toolchain":"unsupported"}`, and the chain is
    // dead even after the path is fixed. Throwing reaches the handler's catch,
    // which writes nothing. The adapter's own refusals already preserve the
    // input by spreading it; these returns predate `--resume` and do not.
    if (previous) {
      throw new Error(
        `build-test: --resume cannot continue the run recorded at ` +
          `${args.out}: no supported toolchain applies at ${root}. The report ` +
          `is left untouched — check --worktree, then resume again.`,
      );
    }
    if (applicable.length > 1) {
      // Unreachable with one registered adapter, and deliberately kept: the
      // selection contract is "exactly one, or nothing", and the second
      // adapter must land in a file that already refuses to guess between
      // them rather than one that has to grow the branch.
      return {
        toolchain: 'unsupported',
        affected: [],
        buildSet: [],
        widenedWith: [],
        install: null,
        build: [],
        test: [],
        ok: true,
        timedOut: [],
        note:
          'More than one toolchain applies at the repository root. build-test will ' +
          'not guess which one owns this diff, so it ran nothing — report the ' +
          'ambiguity as a handoff instead of substituting ad hoc build or test ' +
          'commands.',
      };
    }
    // A root package.json marks an npm-shaped repo that npm's own gate refused
    // (an unmodeled workspace glob, workspaces that resolve to no package, or
    // no root build/test script). Delegate the handoff to the npm adapter so
    // the report carries its precise reason instead of the generic one — an
    // agent told "no npm project here" about a repo that IS one gets a worse
    // steer than the shape it cannot scope named. run() returns its
    // unsupported report before executing any command on every root where
    // applies() is false.
    if (existsSync(join(root, 'package.json'))) {
      return { ...npmToolchainAdapter.run(runArgs), run: runIdentity };
    }
    return {
      toolchain: 'unsupported',
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ok: true,
      timedOut: [],
      note:
        'No supported npm project here to scope. Fall back to the ' +
        'build/test precedence in your brief — installing dependencies first — ' +
        'and give each command a deadline it can actually meet.',
    };
  }
  try {
    return { ...adapter.run(runArgs), run: runIdentity };
  } finally {
    if (vmSession?.initialized) {
      const closed = closeGuestSessionSync(
        vmSession.socketPath,
        vmSession.sessionId,
      );
      vmSession.closeStatus = closed.ok ? 'clean' : 'partial';
      vmSession.closeReason = closed.reason;
    }
  }
}

export const buildTestCommand: CommandModule = {
  command: 'build-test',
  describe:
    'Build the workspaces the diff changes (and what they compile against), ' +
    'test those plus their dependents, with a deadline the commands can ' +
    'actually meet',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe:
          'Path to the plan report from fetch-pr / plan-diff / capture-local',
      })
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe:
          'The tree to build in — the PR worktree for a PR review, or the project ' +
          'root for a local review. Never a PR-mode build of the main checkout.',
      })
      .option('out', {
        type: 'string',
        describe: 'Write the JSON report here',
      })
      .option('timeout', {
        type: 'number',
        default: DEFAULT_COMMAND_TIMEOUT_S,
        describe:
          'Per-command deadline in seconds. Kept strictly below the 600s (600000ms) ' +
          "tool timeout the agent's brief welds onto the whole call, so a single hung " +
          "command's own deadline fires — and build-test reports it as data — before " +
          'the outer shell kill would discard the report. The default is sized to ' +
          "this repo's slowest single command (`npm test --workspace=packages/cli`, " +
          'measured at 401s): a deadline below the slowest suite is not a margin, it ' +
          'is a guaranteed timeout. Commands that would SUM past the whole call are ' +
          'stopped and disclosed instead — see --budget and --resume.',
      })
      .option('budget', {
        type: 'number',
        describe:
          'Whole-call wall-clock budget in seconds, measured from the top of ' +
          'the call — install and build time count against it (default: ' +
          `${DEFAULT_WHOLE_CALL_BUDGET_S}s, what the shell tool's hard 600s ` +
          'ceiling leaves after headroom for process startup and the report ' +
          'write). A suite still gets whatever remains — a partial attempt is ' +
          'signal where a never-attempted suite is none — but a kill at that ' +
          'boundary is recorded as clamped: provisional, not "too slow", and ' +
          '--resume gives it a full deadline in the next call. Only suites the ' +
          'budget cannot attempt at all are named notRun. A partial report ' +
          'survives where the outer shell kill would discard the whole one.',
      })
      .option('install', {
        type: 'boolean',
        default: true,
        describe:
          'Fetch dependencies first: `npm ci`, or `corepack pnpm install` for a ' +
          'pnpm lockfile, when node_modules is absent',
      })
      .option('build-only', {
        type: 'boolean',
        default: false,
        describe:
          "Build, then stop — skip the changed workspaces' tests. For the " +
          'merge-base tree an A/B probe compares against, whose suite says ' +
          'nothing about this PR.',
      })
      .option('resume', {
        type: 'boolean',
        default: false,
        describe:
          'Continue the run recorded in --out instead of starting a new one: ' +
          'skip install and build (the tree is already installed and compiled) ' +
          'and run the suites the previous call left in notRun, plus any it ' +
          'started with a budget-shortened deadline and killed. Results merge ' +
          'into the same report. The 600s ceiling is per CALL, so this is how a ' +
          'repo whose suites do not fit one call still finishes them.',
      }),
  handler: (argv) => {
    const args = argv as unknown as BuildTestArgs;
    try {
      const report = runBuildTest(args);
      if (args.out) {
        writeFileSync(args.out, JSON.stringify(report, null, 2));
      }
      writeStdoutLine(JSON.stringify(report, null, 2));
    } catch (err) {
      // `changedFilesFrom` throws a descriptive message on a missing/unreadable/
      // invalid plan. Surface that message and exit cleanly, rather than letting a
      // raw stack trace reach the agent as the whole of Agent 7's result.
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};

/**
 * Turn a hand-off into a refusal when the policy forbids one.
 *
 * Exported and separate from `runBuildTest` so the conversion — the half that
 * has been wrong twice, first as a dead precondition and then as a wrapper on
 * two of the three routes — is reachable by a test without a live container
 * runtime. What stays unpinned is only that `runBuildTest` calls it, which is
 * one visible line rather than a branch hiding in a long function.
 */
/**
 * Whether converting this report would destroy the run it was asked to
 * continue.
 *
 * A predicate for the same reason `applyHandOffPolicy` is one: the conversion
 * it guards returns a report, the handler writes whatever is returned, and a
 * fresh refusal carries no run identity — so on a `--resume` it replaces the
 * in-flight report and every later resume fails the identity check. The other
 * two continuation exits enforce that invariant with a throw; this one was
 * added after both and did not.
 */
export function resumeWouldDestroyReport(
  report: BuildTestReport,
  resume: boolean,
  policy: SandboxPolicy = sandboxPolicy(),
): boolean {
  return resume && handOffRefused(report.toolchain, policy);
}

function aggregateTeardownStatus(
  report: BuildTestReport,
  closeStatus?: 'clean' | 'partial' | 'failed',
): ReviewTeardownStatus {
  const cmds = [
    ...(report.install ? [report.install] : []),
    ...report.build,
    ...report.test,
  ];
  const statuses = [
    ...cmds
      .map((c) => c.teardownStatus)
      .filter((s): s is ReviewTeardownStatus => s !== undefined),
    ...(closeStatus !== undefined ? [closeStatus] : []),
  ];
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('partial')) return 'partial';
  if (statuses.includes('clean')) return 'clean';
  return 'not-applicable';
}

export function applyHandOffPolicy(
  report: BuildTestReport,
  policy: SandboxPolicy = sandboxPolicy(),
): BuildTestReport {
  const trigger =
    policy === 'required' || policy === 'tiered'
      ? `review.sandbox is "${policy}"`
      : 'QWEN_REVIEW_FORCE_HARDWARE=1';
  return handOffRefused(report.toolchain, policy)
    ? refusedReport(
        `${trigger} and no toolchain adapter could scope ` +
          `this repository, so the only remaining route was to hand its ` +
          `install, build and test commands to an agent shell this policy ` +
          `cannot contain`,
      )
    : report;
}

export function runBuildTest(args: BuildTestArgs): BuildTestReport {
  const trustContext = trustInputFromPlan(args.plan);
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  const mountable = mountRootFor(resolve(args.worktree)) !== null;
  const vmSession: MicrovmBuildSession | undefined =
    !args.exec && verdict.kind === 'microvm'
      ? {
          sessionId: `bt-${randomBytes(6).toString('hex')}`,
          socketPath: verdict.socketPath,
          initialized: false,
          installed: false,
        }
      : undefined;
  // Host-owned per-run corepack cache OUTSIDE `tmpDir`: mounted RW only during
  // Phase 1 (`--ignore-scripts`, zero PR code executing) and RO during Phase 2
  // / build / test, then removed in `finally` so reviewed code can never poison
  // a subsequent online `corepack pnpm install`. If `TMPDIR` is missing or
  // unwritable, fall back to `undefined` (in-sandbox ephemeral COREPACK_HOME)
  // rather than aborting before any command or report is produced (R2-4).
  let corepackDir: string | undefined;
  let pnpmStageDir: string | undefined;
  let pnpmStageUnavailableReason: string | undefined;
  if (
    !args.exec &&
    (verdict.kind === 'container' || verdict.kind === 'bwrap') &&
    mountable
  ) {
    try {
      corepackDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'qwen-review-corepack-')),
      );
    } catch {
      corepackDir = undefined;
    }
    if (lockfileInstaller(resolve(args.worktree)) === 'pnpm') {
      try {
        const stage = realpathSync(
          mkdtempSync(join(tmpdir(), 'qwen-review-pnpm-')),
        );
        mkdirSync(join(stage, 'store'), { recursive: true });
        mkdirSync(join(stage, 'cache'), { recursive: true });
        pnpmStageDir = stage;
      } catch (err) {
        pnpmStageDir = undefined;
        const detail =
          err instanceof Error && err.message ? err.message : String(err);
        pnpmStageUnavailableReason = `could not create per-run pnpm staging directory under TMPDIR (${tmpdir()}): ${detail}`;
      }
    }
  }
  let report: BuildTestReport;
  try {
    report = runBuildTestUnguarded(
      args,
      trustContext,
      vmSession,
      corepackDir,
      pnpmStageDir,
      pnpmStageUnavailableReason,
    );
  } finally {
    for (const dir of [corepackDir, pnpmStageDir]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of per-run host temp dir.
      }
    }
  }
  // The THIRD continuation exit, and the one the invariant had not reached.
  // "A continuation must never answer with a FRESH report" is enforced by a
  // throw at the refusal gate and at `!adapter`; this conversion was added
  // after both and returns a report of its own, which the handler writes
  // unconditionally — so a policy that tightened between the first call and
  // the resume would replace the in-flight report with an identity-less
  // refusal, and every later `--resume` would fail the identity check. That
  // costs the round its whole build-test chain over a setting change.
  //
  // The trigger is ordinary: the policy is read per call, so an operator
  // raising it — or a workflow's `env:` — between call one and the resume is
  // enough, on the unscopeable repo shapes (yarn/pnpm/bun) that reach a
  // hand-off in the first place.
  if (resumeWouldDestroyReport(report, args.resume === true)) {
    throw new Error(
      `refusing to continue this run: this repository's toolchain cannot be ` +
        `scoped, and review.sandbox is now "${sandboxPolicy()}", so continuing would ` +
        `replace the report at ${args.out} with a refusal that records no run ` +
        `identity — killing the resume chain. Re-run without --resume under ` +
        `the new policy.`,
    );
  }
  const finalReport = applyHandOffPolicy(report);
  const teardownStatus = aggregateTeardownStatus(
    finalReport,
    vmSession?.closeStatus,
  );
  const effectiveBackend =
    finalReport.toolchain === 'refused'
      ? 'refused'
      : verdict.kind === 'microvm'
        ? verdict.backend
        : (verdict.kind === 'container' || verdict.kind === 'bwrap') &&
            mountable
          ? verdict.kind
          : 'direct';
  const boundaryNote =
    teardownStatus === 'failed'
      ? verdict.kind === 'microvm'
        ? `microVM (${verdict.backend}) teardown verification failed — worker may still be running`
        : 'container teardown verification failed — a timed-out container may still be running'
      : teardownStatus === 'partial' && verdict.kind === 'microvm'
        ? `microVM (${verdict.backend}) teardown or guest session cleanup could not be fully verified${vmSession?.closeReason ? `: ${vmSession.closeReason}` : ''}`
        : (verdict.kind === 'container' || verdict.kind === 'bwrap') &&
            !mountable
          ? `tree is not under a review temp dir, so commands ran directly rather than in ${verdict.kind === 'bwrap' ? 'bwrap' : 'a container'}`
          : undefined;
  const executionBoundary = describeExecutionBoundary({
    verdict,
    backend: effectiveBackend,
    trustContext,
    teardownStatus,
    ...(boundaryNote !== undefined ? { note: boundaryNote } : {}),
  });
  return { ...finalReport, executionBoundary };
}
