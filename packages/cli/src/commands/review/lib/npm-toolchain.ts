/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { BuildTestReport, CommandResult } from '../build-test.js';
import {
  BUILD_MIN_FREE_BYTES,
  INSTALL_MIN_FREE_BYTES,
  freeDiskBytes,
  gib,
} from './disk.js';
import {
  affectedWorkspaces,
  buildSetFor,
  chainsCommands,
  dependencyClosure,
  hasUnmodeledWorkspaceGlob,
  readRootPackage,
  readWorkspaceGlobs,
  readWorkspacePackages,
  reverseDependencyClosure,
  rootBuildFanOutScript,
  scriptFansOut,
  workspaceDirFor,
  type WorkspacePackage,
} from './workspaces.js';
import { resolveTestScope, type TestScope } from './workspace-scope.js';
import { DEFAULT_WHOLE_CALL_BUDGET_S } from './build-budget.js';
import { killedFromOutside, ranOutOfHeap } from './heap.js';
import { relatedTests, type RelatedSelection } from './related-tests.js';
import type { ReviewToolchainAdapter, ToolchainRunArgs } from './toolchain.js';

/**
 * Below this much remaining whole-call budget a command is NOT attempted: npm
 * cannot boot and produce signal in a few hundred milliseconds, so an
 * "attempt" would manufacture a fake timeout (exitCode null, ok flips false)
 * where an honest notRun says exactly what happened. 15s covers an npm/vitest
 * cold start with headroom for a small suite.
 */
const BUDGET_MIN_ATTEMPT_MS = 15_000;

/**
 * A workspace dir is interpolated into a shell command line inside double
 * quotes. The dirs come from the REVIEWED repo's tree and root manifest —
 * PR-authored input — and POSIX shells expand `$()` and backticks even inside
 * double quotes, so an unescaped name is a command-injection path. Escape the
 * characters that stay live inside double quotes. (Safe names, which is every
 * real one, pass through unchanged.) POSIX scope only: on Windows `shell:
 * true` is cmd.exe, where backslash escapes are not honored and `%VAR%`
 * expands inside double quotes — a `"` cannot appear in a Windows dir name,
 * so the breakout surface there is narrower, but the escape is not a
 * cmd.exe-proof seal.
 */
function shellArg(dir: string): string {
  return `"${dir.replace(/[\\"$`]/g, '\\$&')}"`;
}

/** The build command for a dir: the root package takes no `--workspace`. */
function buildCommand(dir: string): string {
  return dir === '.'
    ? 'npm run build'
    : `npm run build --workspace=${shellArg(dir)}`;
}
/** The test command for a dir: the root package takes no `--workspace`. */
function testCommand(dir: string): string {
  return dir === '.' ? 'npm test' : `npm test --workspace=${shellArg(dir)}`;
}
/**
 * The command that runs only `dir`'s tests related to the diff. `npm exec`
 * runs it in the workspace, with the root's `vitest` — selection admits a
 * suite only where that is the one its `npm test` runs (`sameVitest`).
 * `--yes=false` overrides the run env's `npm_config_yes`, so a missing
 * `vitest` is an error rather than a silent install. The paths are
 * `PATH_TOKEN_RE`-clean, so quoting them is enough.
 */
function relatedCommand(dir: string, selection: RelatedSelection): string {
  const workspace = dir === '.' ? '' : ` --workspace=${shellArg(dir)}`;
  const config = selection.config ? ` --config "${selection.config}"` : '';
  return (
    `npm exec${workspace} --yes=false -- vitest related --run${config} ` +
    selection.paths.map((p) => `"${p}"`).join(' ')
  );
}
/** `relatedCommand`'s grammar; the dir is its first group. */
const RELATED_COMMAND_RE =
  /^npm exec(?: --workspace="([\w@./-]+)")? --yes=false -- vitest related --run(?: --config "(?![-/])[\w@./-]+")?(?: "(?![-/])[\w@./-]+")+$/;

/** The dir a related run ran in (`.` for the root), or undefined for a whole suite. */
export function relatedTestDir(command: string): string | undefined {
  const m = RELATED_COMMAND_RE.exec(command);
  return m ? (m[1] ?? '.') : undefined;
}

/**
 * Whether a run found no test to run: vitest prints this and exits 0, unlike
 * a whole suite that collects nothing (exit 1), so the exit code cannot say
 * it. Every reader of that fact shares this predicate — one reworded message
 * is one edit.
 */
export function foundNoTests(output: string | undefined): boolean {
  return /No test files found/.test(output ?? '');
}

/**
 * The whole-suite command a related run stands in for (`npm test
 * --workspace="<dir>"`), or undefined for a command that is not one.
 */
export function suiteCommandOf(command: string): string | undefined {
  const dir = relatedTestDir(command);
  return dir === undefined ? undefined : testCommand(dir);
}

/**
 * Each suite's test command for one run: the related run where `relatedTests`
 * selects one, the whole suite otherwise. The fresh run and `--resume` build
 * it from the same tree and plan, so a continuation runs what the first call
 * would have.
 */
function testCommands(
  root: string,
  args: Pick<ToolchainRunArgs, 'changedFiles' | 'renamedFrom'>,
  scope: { globs: string[]; singleRoot: boolean; graph: WorkspacePackage[] },
): {
  commandFor: (dir: string) => string;
  /** Why the suites in `dirs` that could have run related ran whole. */
  wholeReason: (dirs: string[]) => string | undefined;
  /** Why nothing in `dirs` was narrowed, when something could have been. */
  bailReason: (dirs: string[]) => string | undefined;
} {
  const related = relatedTests({
    root,
    changed: args.changedFiles,
    renamedFrom: args.renamedFrom ?? [],
    ownerOf: (file) =>
      scope.singleRoot ? null : workspaceDirFor(file, scope.globs),
    reachOf: (dir) => dependencyClosure([dir], scope.graph),
  });
  return {
    commandFor: (dir) => {
      const selection = related.select(dir);
      if (!selection) return testCommand(dir);
      // Only a command the grammar reads back: a dir outside it would run
      // narrowed with nothing in `relatedTests` to say so.
      const command = relatedCommand(dir, selection);
      return RELATED_COMMAND_RE.test(command) ? command : testCommand(dir);
    },
    // The diff-level reason publishes only where a suite that could have
    // narrowed did so BECAUSE of it; a suite that could never narrow under
    // any diff is not evidence for it.
    wholeReason: (dirs) =>
      related.reason !== undefined &&
      dirs.some(
        (d) =>
          related.narrowable(d) && related.bailReason(d) === related.reason,
      )
        ? related.reason
        : undefined,
    bailReason: (dirs) => {
      for (const dir of dirs) {
        if (!related.narrowable(dir)) continue;
        const bail = related.bailReason(dir);
        // The diff-level reason has its own sentence.
        if (bail !== undefined && bail !== related.reason) return bail;
      }
      return undefined;
    },
  };
}

/** A test command as prose names it: a related run by its dir. */
const commandName = (command: string): string => {
  const dir = relatedTestDir(command);
  return dir === undefined ? command : `${dirName(dir)} (related tests)`;
};

/** An outstanding entry: a workspace dir, or a test command, as prose. */
const outstandingName = (item: string): string =>
  item === '.' ? dirName(item) : commandName(item);

/** A dir as prose names it: the root is not a workspace. */
export const dirName = (dir: string): string =>
  dir === '.' ? 'the root package' : dir;

/**
 * Why every suite ran whole, for the note — when one could have run related.
 * Structural too (`wholeSuiteReason`), since a continuation rewrites the note.
 */
function wholeSuiteSentence(reason: string | undefined): string {
  return reason
    ? ` Every suite ran whole, not only the tests related to the diff, because ${reason}.`
    : '';
}

/** Why nothing was narrowed, for the note — actionable, unlike a bare timeout. */
function narrowNoneSentence(bail: string | undefined): string {
  return bail
    ? ` No suite's tests were narrowed to the diff (vitest related): ${bail}.`
    : '';
}

/** The dirs whose suite ran only its related tests, sorted. */
function relatedDirs(test: CommandResult[]): string[] {
  const dirs = test
    .map((t) => relatedTestDir(t.command))
    .filter((d): d is string => d !== undefined);
  return [...new Set(dirs)].sort();
}

/**
 * What the related runs leave out, for the note. A related run that found
 * nothing to run passes (vitest's `passWithNoTests`), and "Everything
 * passed" beside it must not read as a suite that ran.
 */
function relatedTestsSentence(test: CommandResult[]): string {
  // A run killed at its deadline returned no verdict, one that failed
  // without naming a failing test file crashed before any, and one that found
  // nothing ran nothing: none is coverage. The timeout and the failure have
  // their own sentences; the empty run gets the second one below.
  const none = relatedDirs(
    test.filter(
      (t) => t.exitCode === 0 && /No test files found/.test(t.output),
    ),
  );
  const ran = relatedDirs(
    test.filter(
      (t) =>
        !t.timedOut && (t.exitCode === 0 || (t.failingFiles?.length ?? 0) > 0),
    ),
  ).filter((d) => !none.includes(d));
  const names = (dirs: string[]): string => dirs.map(dirName).join(', ');
  return (
    (ran.length > 0
      ? ` In ${names(ran)}, only the tests related to the diff ran ` +
        '(`vitest related`: the tests that import a changed file, name one, ' +
        'or import a module that names one) — not the whole suite. A test ' +
        'that reads a changed file without naming it, lists a directory, or ' +
        'builds the name at run time is not among them.'
      : '') +
    (none.length > 0
      ? ` In ${names(none)}, no test is related to the diff, so none ran.`
      : '')
  );
}
/**
 * The effective npm lockfile `npm ci` reads: `npm-shrinkwrap.json` takes
 * precedence over `package-lock.json` when both exist (R2-1). Uses `lstatSync`
 * (via `pathEntryExists`) so a dangling symlink shrinkwrap is still detected
 * and rejected fail-closed rather than silently skipped.
 */
export function effectiveNpmLockfile(
  root: string,
): 'npm-shrinkwrap.json' | 'package-lock.json' | null {
  if (pathEntryExists(join(root, 'npm-shrinkwrap.json'))) {
    return 'npm-shrinkwrap.json';
  }
  if (pathEntryExists(join(root, 'package-lock.json'))) {
    return 'package-lock.json';
  }
  return null;
}

/**
 * The installer a repo's lockfile calls for, or null when it commits neither.
 * `pnpm-lock.yaml` alone means pnpm. Beside an npm lockfile
 * (`npm-shrinkwrap.json` or `package-lock.json`, e.g. a repo mid-migration)
 * the root manifest's `packageManager` decides, and anything but `pnpm@…`
 * keeps npm, so an npm repo installs exactly as before. Only the install
 * differs: scripts still run through `npm run`.
 */
export function lockfileInstaller(root: string): 'npm' | 'pnpm' | null {
  const npmLock = effectiveNpmLockfile(root) !== null;
  if (!existsSync(join(root, 'pnpm-lock.yaml'))) return npmLock ? 'npm' : null;
  if (!npmLock) return 'pnpm';
  try {
    const manager: unknown = JSON.parse(
      stripUtf8Bom(readFileSync(join(root, 'package.json'), 'utf8')),
    )?.packageManager;
    return typeof manager === 'string' && manager.startsWith('pnpm@')
      ? 'pnpm'
      : 'npm';
  } catch {
    return 'npm';
  }
}

export const OFFLINE_SCRIPTS_STAMP = '.qwen-offline-scripts-complete';

export function lockfileInstallCommand(
  installer: 'npm' | 'pnpm',
  opts?: { ignoreScripts?: boolean; storeDir?: string },
): string {
  const ignore = opts?.ignoreScripts === true;
  if (installer === 'pnpm') {
    if (ignore) {
      const storeFlag = opts?.storeDir ? ` --store-dir ${opts.storeDir}` : '';
      return `corepack pnpm fetch --ignore-scripts --ignore-pnpmfile --reporter=append-only${storeFlag}`;
    }
    return 'corepack pnpm install --frozen-lockfile --reporter=append-only';
  }
  return ignore
    ? 'npm ci --no-audit --no-fund --ignore-scripts'
    : 'npm ci --no-audit --no-fund';
}

export function lockfileOfflineRebuildCommand(
  installer: 'npm' | 'pnpm',
  opts?: { storeDir?: string },
): string {
  if (installer === 'pnpm') {
    const storeFlag = opts?.storeDir ? ` --store-dir ${opts.storeDir}` : '';
    return `corepack pnpm install --frozen-lockfile --offline --reporter=append-only${storeFlag}`;
  }
  return 'npm rebuild --no-audit --no-fund && npm run prepare --if-present';
}

function stripUtf8Bom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

const GIT_DEP_SPEC_RE =
  /^(?:git(?:\+[a-z0-9.+-]+)?:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:|gist:|sourcehut:)/i;
const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[#?].*)?$/;
const NPM_ALIAS_SPEC_RE = /^npm:(?:@[^/@]+\/)?[^@]+@(.+)$/i;
const GIT_URL_SUFFIX_RE = /\.git(?:[#?]|$)/i;

const MAX_NPM_ALIAS_DEPTH = 32;

function isGitResolvedSpec(
  value: unknown,
  opts?: { allowBareShorthand?: boolean },
): boolean {
  if (typeof value !== 'string') return false;
  let trimmed = value.trim();
  if (!trimmed) return false;
  let allowBareShorthand = opts?.allowBareShorthand === true;
  // Unwrap nested `npm:` aliases iteratively with a fail-closed depth cap so a
  // repository-controlled lockfile with deep `npm:a@npm:a@...` nesting cannot
  // trigger a stack overflow `RangeError` (Verify R4 Finding 1).
  for (let depth = 0; ; depth++) {
    const aliasMatch = NPM_ALIAS_SPEC_RE.exec(trimmed);
    if (!aliasMatch) break;
    if (depth >= MAX_NPM_ALIAS_DEPTH) return true;
    trimmed = aliasMatch[1]!.trim();
    if (!trimmed) return false;
    allowBareShorthand = true;
  }
  if (GIT_DEP_SPEC_RE.test(trimmed)) return true;
  if (allowBareShorthand && GITHUB_SHORTHAND_RE.test(trimmed)) {
    return true;
  }
  // Catch https://.../repo.git or https://.../repo.git#<sha> (not registry .tgz tarballs).
  if (
    /^https?:\/\//i.test(trimmed) &&
    GIT_URL_SUFFIX_RE.test(trimmed) &&
    !/\.tgz(?:[?#]|$)/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function findGitDepInNpmLock(lock: Record<string, unknown>): string | null {
  const packages = lock['packages'];
  if (packages && typeof packages === 'object') {
    for (const [pkgKey, entry] of Object.entries(
      packages as Record<string, unknown>,
    )) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const isLocalLink = rec['link'] === true;
      if (
        isGitResolvedSpec(rec['resolved'], {
          allowBareShorthand: !isLocalLink,
        })
      ) {
        return `package "${pkgKey || '(root)'}" resolves via git (${String(rec['resolved'])})`;
      }
      if (isGitResolvedSpec(rec['version'], { allowBareShorthand: true })) {
        return `package "${pkgKey || '(root)'}" uses git version spec (${String(rec['version'])})`;
      }
    }
  }
  const scanLegacyDeps = (deps: unknown): string | null => {
    if (!deps || typeof deps !== 'object') return null;
    for (const [name, entry] of Object.entries(
      deps as Record<string, unknown>,
    )) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (isGitResolvedSpec(rec['resolved'], { allowBareShorthand: true })) {
        return `dependency "${name}" resolves via git (${String(rec['resolved'])})`;
      }
      if (isGitResolvedSpec(rec['version'], { allowBareShorthand: true })) {
        return `dependency "${name}" uses git version spec (${String(rec['version'])})`;
      }
      const nested = scanLegacyDeps(rec['dependencies']);
      if (nested) return nested;
    }
    return null;
  };
  return scanLegacyDeps(lock['dependencies']);
}

function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Path-component containment check (R3-12): unlike a bare `startsWith('..')`,
 * an in-tree directory whose name starts with two dots (e.g. `..vendor` or
 * `..cache`) stays inside `canonicalRoot`.
 */
function isInsideCanonicalRoot(
  canonicalRoot: string,
  realPath: string,
): boolean {
  const rel = relative(canonicalRoot, realPath);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;

type SafeReadResult =
  | { kind: 'absent' }
  | { kind: 'ok'; text: string }
  | { kind: 'error'; reason: string };

/**
 * Bounded, symlink-contained file reader for untrusted repository files
 * inspected before Phase 1 (R3-11): refuses dangling symlinks, symlinks
 * escaping `canonicalRoot`, non-regular files (e.g. `/dev/zero`), and files
 * exceeding `maxBytes`.
 */
function readSafeRepoFile(
  canonicalRoot: string,
  root: string,
  relPath: string,
  maxBytes: number,
): SafeReadResult {
  const filePath = join(root, relPath);
  if (!pathEntryExists(filePath)) return { kind: 'absent' };
  let real: string;
  try {
    real = realpathSync(filePath);
  } catch {
    return {
      kind: 'error',
      reason: `repository \`${relPath}\` is an unresolvable symlink`,
    };
  }
  if (!isInsideCanonicalRoot(canonicalRoot, real)) {
    return {
      kind: 'error',
      reason: `repository \`${relPath}\` resolves outside the repository root`,
    };
  }
  let st;
  try {
    st = statSync(real);
  } catch {
    return {
      kind: 'error',
      reason: `repository \`${relPath}\` could not be inspected`,
    };
  }
  if (!st.isFile()) {
    return {
      kind: 'error',
      reason: `repository \`${relPath}\` is not a regular file`,
    };
  }
  if (st.size > maxBytes) {
    return {
      kind: 'error',
      reason: `repository \`${relPath}\` exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB preflight size limit`,
    };
  }
  try {
    return { kind: 'ok', text: stripUtf8Bom(readFileSync(real, 'utf8')) };
  } catch {
    return {
      kind: 'error',
      reason: `repository \`${relPath}\` could not be read`,
    };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasNonEmptyKey(
  obj: Record<string, unknown>,
  lowerNames: ReadonlySet<string>,
): string | null {
  for (const [k, v] of Object.entries(obj)) {
    if (!lowerNames.has(k.toLowerCase())) continue;
    if (v === null || v === undefined) continue;
    if (typeof v === 'object' && Object.keys(v as object).length === 0) {
      continue;
    }
    return k;
  }
  return null;
}

/**
 * Structural preflight gate before online Phase 1 (`isolateInstallScriptsOffline`).
 *
 * Returns a human-readable refusal reason (fail-closed) whenever the repository
 * contains an execution surface that cannot be proved script-free while network
 * egress and the read-write Corepack mount are open (R2-1, R3-10, R3-11):
 * - npm: unparseable/out-of-tree/oversized effective lockfile
 *   (`npm-shrinkwrap.json` when present, otherwise `package-lock.json`) or
 *   git-protocol / bare-shorthand dependencies (which execute `prepare` inside
 *   npm's git fetch cache during `npm ci --ignore-scripts`).
 * - pnpm: `configDependencies` (in YAML-parsed `pnpm-workspace.yaml`,
 *   `package.json`, or YAML-parsed `pnpm-lock.yaml`, which pnpm fetches before
 *   `pnpm fetch`), `hooks` in `pnpm-workspace.yaml`, or unreadable/dangling/
 *   out-of-tree/non-regular `.npmrc`, `pnpm-workspace.yaml`, `package.json`, or
 *   `pnpm-lock.yaml`. Git-resolved pnpm lockfile entries are allowed because
 *   `pnpm fetch --ignore-scripts --ignore-pnpmfile` suppresses git-dep build
 *   scripts (R3-10); `.pnpmfile.{cjs,mjs}` and `pnpmfileChecksum` also pass
 *   because Phase 1 suppresses them and Phase 2 executes them offline.
 */
export function checkOnlineInstallSafety(
  root: string,
  installer: 'npm' | 'pnpm',
): string | null {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return 'repository root could not be canonicalised for online install preflight';
  }

  if (installer === 'npm') {
    const lockName = effectiveNpmLockfile(root) ?? 'package-lock.json';
    const lockRead = readSafeRepoFile(
      canonicalRoot,
      root,
      lockName,
      MAX_LOCKFILE_BYTES,
    );
    if (lockRead.kind === 'absent') {
      return `${lockName} is missing and cannot be verified for script-free online acquisition`;
    }
    if (lockRead.kind === 'error') {
      return `${lockRead.reason} and cannot be verified for script-free online acquisition`;
    }
    let parsedLock: unknown;
    try {
      parsedLock = JSON.parse(lockRead.text);
    } catch {
      return `${lockName} could not be parsed to verify script-free online acquisition`;
    }
    if (!isPlainRecord(parsedLock)) {
      return `${lockName} is not a valid JSON object`;
    }
    const gitHit = findGitDepInNpmLock(parsedLock);
    if (gitHit) {
      return (
        `${gitHit}; \`npm ci --ignore-scripts\` still executes \`prepare\` ` +
        'inside npm’s git fetch cache while network egress is open'
      );
    }
    return null;
  }

  // installer === 'pnpm'
  const npmrcRead = readSafeRepoFile(
    canonicalRoot,
    root,
    '.npmrc',
    MAX_CONFIG_FILE_BYTES,
  );
  if (npmrcRead.kind === 'error') {
    return `${npmrcRead.reason} to verify safe online acquisition`;
  }

  const wsYamlRead = readSafeRepoFile(
    canonicalRoot,
    root,
    'pnpm-workspace.yaml',
    MAX_CONFIG_FILE_BYTES,
  );
  if (wsYamlRead.kind === 'error') {
    return `${wsYamlRead.reason} to verify absence of online pnpm hooks`;
  }
  if (wsYamlRead.kind === 'ok') {
    let parsedWs: unknown;
    try {
      parsedWs = parseYaml(wsYamlRead.text);
    } catch {
      return 'repository `pnpm-workspace.yaml` could not be parsed as YAML to verify absence of online pnpm hooks';
    }
    if (parsedWs !== null && parsedWs !== undefined) {
      if (!isPlainRecord(parsedWs)) {
        return 'repository `pnpm-workspace.yaml` is not a YAML mapping and cannot be verified safe for online fetch';
      }
      const forbiddenWsKey = hasNonEmptyKey(
        parsedWs,
        new Set(['configdependencies', 'hooks']),
      );
      if (forbiddenWsKey) {
        return `repository \`pnpm-workspace.yaml\` configures \`${forbiddenWsKey}\` that can execute during online fetch`;
      }
    }
  }

  const rootPkgRead = readSafeRepoFile(
    canonicalRoot,
    root,
    'package.json',
    MAX_CONFIG_FILE_BYTES,
  );
  if (rootPkgRead.kind === 'error') {
    return `${rootPkgRead.reason} to verify absence of \`pnpm.configDependencies\``;
  }
  if (rootPkgRead.kind === 'ok') {
    let parsedPkg: unknown;
    try {
      parsedPkg = JSON.parse(rootPkgRead.text);
    } catch {
      return 'repository `package.json` could not be parsed to verify absence of `pnpm.configDependencies`';
    }
    if (!isPlainRecord(parsedPkg)) {
      return 'repository `package.json` is not a JSON object';
    }
    const pnpmSection = parsedPkg['pnpm'];
    if (isPlainRecord(pnpmSection)) {
      const cfgKey = hasNonEmptyKey(
        pnpmSection,
        new Set(['configdependencies']),
      );
      if (cfgKey) {
        return 'repository `package.json` configures `pnpm.configDependencies`, which execute during online fetch';
      }
    }
  }

  const pnpmLockRead = readSafeRepoFile(
    canonicalRoot,
    root,
    'pnpm-lock.yaml',
    MAX_LOCKFILE_BYTES,
  );
  if (pnpmLockRead.kind === 'absent') {
    return 'pnpm-lock.yaml is missing and cannot be verified for script-free online acquisition';
  }
  if (pnpmLockRead.kind === 'error') {
    return `${pnpmLockRead.reason} to verify script-free online acquisition`;
  }
  let parsedPnpmLock: unknown;
  try {
    parsedPnpmLock = parseYaml(pnpmLockRead.text);
  } catch {
    return '`pnpm-lock.yaml` could not be parsed as YAML to verify script-free online acquisition';
  }
  if (!isPlainRecord(parsedPnpmLock)) {
    return '`pnpm-lock.yaml` is not a YAML mapping and cannot be verified for script-free online acquisition';
  }
  if (hasNonEmptyKey(parsedPnpmLock, new Set(['configdependencies']))) {
    return '`pnpm-lock.yaml` pins `configDependencies`, which cannot be proved script-free during online fetch';
  }
  return null;
}

/**
 * Atomic file write via sibling temp file + rename so an EACCES/ENOSPC error
 * never truncates the original repository manifest in place (R3-2).
 */
function atomicWriteFile(targetPath: string, data: string | Buffer): void {
  const dir = dirname(targetPath);
  const tmpPath = join(
    dir,
    `.qwen-manifest-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  let mode: number | undefined;
  try {
    mode = statSync(targetPath).mode & 0o777;
  } catch {
    mode = undefined;
  }
  try {
    writeFileSync(tmpPath, data);
    if (mode !== undefined) {
      try {
        chmodSync(tmpPath, mode);
      } catch {
        // Best-effort permission preservation.
      }
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

type StripScriptsOutcome<T> =
  | { ok: true; value: T; restoreErrors: string[] }
  | { ok: false; reason: string };

/**
 * Temporarily strip `scripts` from the root `package.json`, every workspace
 * `package.json`, every local `file:` dependency `package.json`, and every
 * local package or link target recorded in the effective npm lockfile
 * (`npm-shrinkwrap.json` or `package-lock.json`) during online npm Phase 1,
 * then restore every modified file byte-for-byte via atomic temp+rename in
 * `finally` before offline Phase 2 runs.
 *
 * Handles UTF-8 BOM manifests (preserving the exact original bytes on restore)
 * and resolves in-tree symlinked manifests. Fails closed on out-of-tree or
 * dangling symlinks, corrupt JSON, unwritable manifests, or restoration
 * failures (R2-1, R3-2, R3-12).
 */
function withStrippedManifestScripts<T>(
  root: string,
  workspaceDirs: readonly string[],
  fn: () => T,
): StripScriptsOutcome<T> {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return {
      ok: false,
      reason:
        'repository root could not be canonicalised before stripping manifest scripts',
    };
  }

  const candidates = new Set<string>([join(root, 'package.json')]);
  for (const dir of workspaceDirs) {
    if (dir && dir !== '.') candidates.add(join(root, dir, 'package.json'));
  }
  const npmLockName = effectiveNpmLockfile(root);
  if (npmLockName) {
    const lockRead = readSafeRepoFile(
      canonicalRoot,
      root,
      npmLockName,
      MAX_LOCKFILE_BYTES,
    );
    if (lockRead.kind === 'ok') {
      try {
        const lock = JSON.parse(lockRead.text) as {
          packages?: Record<string, unknown>;
        };
        if (isPlainRecord(lock) && isPlainRecord(lock.packages)) {
          for (const [pkgKey, entry] of Object.entries(lock.packages)) {
            // npm stores local links under node_modules, even when the
            // target itself also has a node_modules path segment.
            if (
              isPlainRecord(entry) &&
              entry['link'] === true &&
              typeof entry['resolved'] === 'string'
            ) {
              candidates.add(resolve(root, entry['resolved'], 'package.json'));
            }
            if (
              !pkgKey ||
              pkgKey.startsWith('node_modules/') ||
              pkgKey.includes('/node_modules/')
            ) {
              continue;
            }
            candidates.add(join(root, pkgKey, 'package.json'));
          }
        }
      } catch {
        // Already checked fail-closed by `checkOnlineInstallSafety()`.
      }
    }
  }

  // BFS-collect local `file:` dependencies across root, workspaces, lockfile
  // local packages, and transitive `file:` -> `file:` chains (never reading
  // manifests outside `canonicalRoot`).
  const queue = [...candidates];
  const scanned = new Set<string>();
  while (queue.length > 0) {
    const manifestPath = queue.shift()!;
    if (scanned.has(manifestPath)) continue;
    scanned.add(manifestPath);
    try {
      const real = realpathSync(manifestPath);
      if (!isInsideCanonicalRoot(canonicalRoot, real)) continue;
      const st = statSync(real);
      if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) continue;
      const parsed = JSON.parse(
        stripUtf8Bom(readFileSync(real, 'utf8')),
      ) as Record<string, unknown>;
      if (!isPlainRecord(parsed)) continue;
      const manifestDir = dirname(manifestPath);
      for (const field of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ] as const) {
        const deps = parsed[field];
        if (!isPlainRecord(deps)) continue;
        for (const spec of Object.values(deps)) {
          if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
          const targetDir = resolve(manifestDir, spec.slice('file:'.length));
          const childManifest = join(targetDir, 'package.json');
          if (!candidates.has(childManifest)) {
            candidates.add(childManifest);
            queue.push(childManifest);
          }
        }
      }
    } catch {
      // Unparseable or dangling manifest will be caught fail-closed in the strip loop below.
    }
  }

  const backups: Array<{ path: string; raw: Buffer }> = [];
  const restoreAll = (): string[] => {
    const failed: string[] = [];
    for (const { path: file, raw } of backups) {
      try {
        atomicWriteFile(file, raw);
      } catch {
        failed.push(relative(canonicalRoot, file) || 'package.json');
      }
    }
    return failed;
  };

  const seenRealPaths = new Set<string>();
  for (const file of candidates) {
    let lst;
    try {
      lst = lstatSync(file);
    } catch {
      // Candidate does not exist on disk.
      continue;
    }
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      restoreAll();
      return {
        ok: false,
        reason: `manifest \`${relative(root, file) || 'package.json'}\` is an unresolvable symlink and cannot be neutralized`,
      };
    }
    if (!isInsideCanonicalRoot(canonicalRoot, real)) {
      restoreAll();
      return {
        ok: false,
        reason: `manifest \`${relative(root, file) || 'package.json'}\` resolves outside the repository root and cannot be neutralized`,
      };
    }
    let st;
    try {
      st = statSync(real);
    } catch {
      restoreAll();
      return {
        ok: false,
        reason: `manifest \`${relative(root, file) || 'package.json'}\` could not be inspected`,
      };
    }
    if (lst.isSymbolicLink()) {
      if (!st.isFile()) {
        restoreAll();
        return {
          ok: false,
          reason: `symlinked manifest \`${relative(root, file) || 'package.json'}\` does not target a regular file`,
        };
      }
    } else if (!lst.isFile()) {
      continue;
    }
    if (st.size > MAX_CONFIG_FILE_BYTES) {
      restoreAll();
      return {
        ok: false,
        reason: `manifest \`${relative(canonicalRoot, real) || 'package.json'}\` exceeds the manifest size limit`,
      };
    }

    if (seenRealPaths.has(real)) continue;
    seenRealPaths.add(real);

    let raw: Buffer;
    let parsed: unknown;
    try {
      raw = readFileSync(real);
      parsed = JSON.parse(stripUtf8Bom(raw.toString('utf8')));
    } catch {
      restoreAll();
      return {
        ok: false,
        reason: `manifest \`${relative(canonicalRoot, real) || 'package.json'}\` could not be parsed as JSON to strip lifecycle scripts`,
      };
    }
    if (!isPlainRecord(parsed)) {
      restoreAll();
      return {
        ok: false,
        reason: `manifest \`${relative(canonicalRoot, real) || 'package.json'}\` is not a JSON object`,
      };
    }
    if (!('scripts' in parsed)) continue;
    const stripped = { ...parsed };
    delete stripped['scripts'];
    const relLabel = relative(canonicalRoot, real) || 'package.json';
    try {
      atomicWriteFile(real, `${JSON.stringify(stripped, null, 2)}\n`);
    } catch (err) {
      restoreAll();
      const detail =
        err instanceof Error && err.message ? err.message : String(err);
      return {
        ok: false,
        reason: `manifest \`${relLabel}\` could not be rewritten to strip lifecycle scripts (${detail})`,
      };
    }
    backups.push({ path: real, raw });
  }

  let value: T;
  let restoreErrors: string[] = [];
  try {
    value = fn();
  } finally {
    restoreErrors = restoreAll();
  }
  return { ok: true, value, restoreErrors };
}

/**
 * The installer's completeness marker — `npm ci` writes
 * `node_modules/.package-lock.json`, and pnpm `node_modules/.modules.yaml`,
 * only once the tree is fully materialised. This is the gate the install
 * phase below reads, exported so `prebuild.ts` answers the fetch report's
 * `installed` off the SAME predicate: the report and Agent 7 can never
 * disagree about whether the tree needs an install.
 */
export function npmInstallComplete(root: string): boolean {
  const marker =
    lockfileInstaller(root) === 'pnpm' ? '.modules.yaml' : '.package-lock.json';
  return existsSync(join(root, 'node_modules', marker));
}
/**
 * The one grammar `testCommand` above emits. Exported for the `--resume`
 * shape gate: a continuation re-executes report-stored `test[].command`
 * strings verbatim under `shell: true`, and the run-identity check pins a
 * report to this run's TREE, not to this program's authorship — a report
 * edited in place keeps its identity. Anything outside the emitter's own
 * grammar is therefore refused before it can be re-run — and `test-delta`
 * imports this same predicate for the report commands it re-runs: one
 * grammar, beside the emitter, for every site that hands a stored command
 * to a shell, so a grammar change cannot silently diverge the two gates.
 * The character class covers every workspace dir this repo shape produces;
 * a dir exotic enough to fall outside it costs that report its resume (a
 * named refusal, pointing at a fresh run), never a verbatim re-execution.
 * The related run (`relatedCommand`) is the second form: its paths are
 * quoted tokens of the same character class, none of them a flag.
 */
export const TEST_COMMAND_RE = new RegExp(
  `${/^npm test(?: --workspace="[\w@./-]+")?$/.source}|${RELATED_COMMAND_RE.source}`,
);

/**
 * Workspace packages the compiler said it could not resolve.
 *
 * Only names that belong to a workspace of *this* repo are returned. A missing
 * third-party module is a broken install or a genuine defect in the diff — not
 * something a wider build set can fix — and widening on it would loop.
 */
export function unresolvedWorkspaceDeps(
  output: string,
  packages: WorkspacePackage[],
): string[] {
  const known = new Map(packages.map((p) => [p.name, p.dir]));
  const found = new Set<string>();
  // `error TS2307: Cannot find module '@scope/workspace' or its corresponding
  // type declarations.` — and the same shape from a bundler.
  const re = /Cannot find module '([^']+)'|Could not resolve "([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const name = m[1] ?? m[2];
    if (!name) continue;
    // `@scope/pkg/sub` resolves against the package `@scope/pkg`.
    const base = name.startsWith('@')
      ? name.split('/').slice(0, 2).join('/')
      : name.split('/')[0];
    if (known.has(base)) found.add(base);
  }
  return [...found];
}

/** Did this command exit cleanly? A timeout's exitCode is null, not 0. */
const succeeded = (r: CommandResult): boolean => r.exitCode === 0;

/**
 * The sentence a report must open with when the install exited non-zero and
 * left a usable tree anyway.
 *
 * Shared, because a CONTINUATION owes it too and the first cut of `--resume`
 * dropped it: the merged note replaced the previous one wholesale, so a report
 * carrying `install.exitCode: 1` arrived at the agent with nothing telling it
 * that failure is infrastructure — and the brief's standing rule is to
 * correlate failures with the diff. The structured field alone was already
 * judged insufficient here (that is why the fresh path prepends this on every
 * return); a continuation is not the place to start relying on it.
 */
function installFailureFraming(install: CommandResult | null): string {
  if (!install || install.exitCode === 0) return '';
  return (
    `\`${install.command}\` exited ${install.exitCode} but left a usable ` +
    '`node_modules`, so the run went ahead. ' +
    'The install failure is an environment/infrastructure result — report it as ' +
    'informational, never as a Critical, and never against this PR. '
  );
}

/**
 * What a skipped root build left undone, for the note: `work` is the script
 * it hands off to, or the root build's own text when it chains more than one
 * command. Says what the skip was based on — the script was TAKEN for a
 * whole-monorepo build, read off its text — and what that leaves unknown,
 * rather than claiming what neither the text nor the manifests can show.
 */
function rootBuildSkipNote(work: string): string {
  return (
    ` The root \`build\` did not run: it runs \`${work}\`, taken for a build of ` +
    'every workspace, and this run built only the ones in `buildSet`. Whatever ' +
    `else \`${work}\` does did not run either — a failure over a file it writes ` +
    'may come from that, not from the diff.'
  );
}

/**
 * How a failed command died, when it died of memory: of heap exhaustion, or
 * SIGKILLed from outside. One precedence — heap first — so the build arm, the
 * test arm and a continuation say the same thing about the same command.
 */
function memoryDeath(r: CommandResult): 'heap' | 'killed' | undefined {
  if (r.timedOut) return undefined;
  if (ranOutOfHeap(r)) return 'heap';
  return killedFromOutside(r) ? 'killed' : undefined;
}

const MEMORY_DEATH = {
  heap: 'ran out of JavaScript heap.',
  killed:
    "was killed (SIGKILL) — most often the kernel's OOM killer or a memory cap.",
} as const;

/**
 * What to make of a memory death. `reached`: whether the diff can have
 * changed what the command compiles or runs — a package it changes, one that
 * depends on such a package, or the root when it changes a root-level file.
 * Only a command outside that reach is called infrastructure outright: a type
 * too big to compile surfaces in its consumers' compile, exactly as a
 * breaking one does.
 */
function memoryDeathVerdict(reached: boolean): string {
  return reached
    ? "It is within the diff's reach: if what the diff adds can grow the compile or " +
        'the run — a deeply recursive or very large type, a big generated file, a ' +
        'suite that holds far more — that is a finding; otherwise it is an ' +
        'infrastructure result — report it as informational.'
    : 'That is an infrastructure result, not a defect in the diff — report it as ' +
        'informational.';
}

/**
 * The note's sentences for failed commands that did not time out, split by
 * `memoryDeath`. Shared by the fresh run's test phase and by a continuation,
 * whose note REPLACES the fresh one — a split only the fresh path made would
 * be undone by the first `--resume`. Every suite ran because the diff reaches
 * it (the test scope is the reverse-dependency closure of what it changes),
 * and a continuation cannot recompute the reach of a carried build failure,
 * so a memory death here gets the reached verdict: the one that cannot
 * certify a death the diff caused away.
 */
function failureSentences(failures: CommandResult[]): string[] {
  const heap = failures.filter((r) => memoryDeath(r) === 'heap').length;
  const killed = failures.filter((r) => memoryDeath(r) === 'killed').length;
  const defects = failures.length - heap - killed;
  return [
    defects > 0
      ? `${defects} command(s) failed. Correlate each error with the diff: a failure ` +
        'in a file the PR changed is a Critical; one in a file it did not touch is ' +
        'pre-existing.'
      : '',
    heap > 0 ? `${heap} command(s) ${MEMORY_DEATH.heap}` : '',
    killed > 0
      ? `${killed} command(s) ${MEMORY_DEATH.killed.replace('was', 'were')}`
      : '',
    heap + killed > 0 ? memoryDeathVerdict(true) : '',
  ].filter(Boolean);
}

/**
 * Continue a previous call's run: the suites it could not reach, and the ones
 * it killed on a deadline its budget had shortened.
 *
 * Install and build are NOT re-run. That is the whole point of a continuation —
 * the tree the previous call installed and compiled is still there, and paying
 * for it again inside a second 600s ceiling would leave no room for the suites
 * this call exists to run. It also means a continuation cannot repair a tree
 * the previous call left half-built, which is why it refuses that case below
 * rather than running suites against artifacts that were never compiled.
 */
function resumeNpmToolchain(
  args: ToolchainRunArgs,
  previous: BuildTestReport,
): BuildTestReport {
  const { root, exec } = args;
  const perCommandMs = args.timeout * 1000;
  const callBudgetMs =
    (args.budget ?? Math.max(args.timeout, DEFAULT_WHOLE_CALL_BUDGET_S)) * 1000;
  const runStarted = Date.now();
  const remainingMs = (): number => callBudgetMs - (Date.now() - runStarted);

  const withNote = (note: string): BuildTestReport => ({
    ...previous,
    note: previous.note ? `${previous.note} ${note}` : note,
  });

  if (previous.toolchain !== 'npm') {
    return withNote(
      'Nothing to resume: the run being continued did not scope an npm ' +
        'toolchain, so it never had suites to leave unrun.',
    );
  }
  if (previous.notBuilt?.length) {
    // A suite against artifacts that were never compiled manufactures failures
    // the diff did not cause — the exact cascade the build phase's own budget
    // stop exists to prevent. A continuation skips the build, so it cannot
    // clear this; say so instead of pretending.
    return withNote(
      `Cannot resume the suites: the run being continued left ` +
        `${previous.notBuilt.join(', ')} unbuilt, and a suite run against ` +
        `packages that were never compiled measures nothing about the diff. ` +
        `Re-run build-test without --resume.`,
    );
  }

  // Three kinds of unfinished work, in the order that spends the budget best:
  // the suites a shortened deadline killed first (they are the expensive ones,
  // and they now get a full deadline), then the AFFECTED suites the budget
  // never reached, then the dependents. The affected-first partition is the
  // fresh path's own invariant re-applied — "the changed workspace's own
  // suite is the highest-value one and must be unstarvable" — and the resume
  // path used to drop it: `notRun` is stored in scope (alphabetical) order,
  // so across a chain of continuations every alphabetical dependent could
  // take a full deadline while the changed workspace's suite was ordered
  // last into the budget's worst tail, every round, until the continuation
  // cap ended the chain with the one suite the diff changed never run.
  const retryCommands = previous.test
    .filter((t) => t.clamped)
    .map((t) => t.command);
  const affectedSet = new Set(previous.affected);
  const pendingDirs = [...(previous.testScope?.notRun ?? [])];
  const orderedPending = [
    ...pendingDirs.filter((d) => affectedSet.has(d)),
    ...pendingDirs.filter((d) => !affectedSet.has(d)),
  ];
  const commands = testCommands(root, args, scopeOf(root));
  const work: Array<{ command: string; dir: string | null }> = [
    ...retryCommands.map((command) => ({ command, dir: null })),
    ...orderedPending.map((dir) => ({
      command: commands.commandFor(dir),
      dir,
    })),
  ];
  if (work.length === 0) {
    // "Every suite ran" and "no suite ever ran" both reach here with nothing
    // to do, and they are opposite facts. A run that ended before its test
    // phase — a failed install, the disk-space gate, a budget spent during the
    // build, or a deliberate --build-only probe — carries neither a test scope
    // nor any test result, and a continuation cannot manufacture one: the
    // scope it would run is computed by the phase that never happened. Saying
    // it reached every suite would be this PR's own Chinese-placeholder defect
    // in English — prose asserting the opposite of the evidence beside it.
    //
    // But the SAME shape also belongs to a run that finished: a single-root
    // package with no test script completes with `test: []` and no scope,
    // and calling that "ended before its test phase" was self-contradictory
    // beside its own carried note ("defines no test script, so no tests
    // ran") — and its re-run advice re-derived the same zero-suite answer at
    // the price of a full fresh install+build. The split is structural:
    // `buildOnly` marks the deliberate probe, `ok: false` marks the runs
    // that died early (failed install, disk gate, budget in the build);
    // an `ok: true` non-probe with no scope and no results ran to
    // completion and simply had nothing to run. The third signal,
    // `endedBeforeTests`, covers the shape the other two cannot: a
    // single-root run whose budget fell below the attempt floor before the
    // first suite — build green (`ok: true`), no probe, no scope — where
    // only the fresh path's own stamp knows the phase ran nothing it was
    // supposed to run.
    const neverTested = previous.test.length === 0 && !previous.testScope;
    const endedEarly =
      neverTested &&
      (previous.buildOnly === true ||
        previous.ok === false ||
        previous.endedBeforeTests === true);
    return withNote(
      endedEarly
        ? 'Nothing to resume: the run being continued ended before its test ' +
            'phase, so it left no scope to continue — no suite ran. Re-run ' +
            'build-test without --resume.'
        : neverTested
          ? 'Nothing to resume: the run being continued completed with no ' +
            'suite to run.'
          : 'Nothing to resume: the run being continued reached every suite ' +
            'in scope.',
    );
  }

  const ranDirs: string[] = [];
  const fresh: CommandResult[] = [];
  const stillPending: string[] = [];
  /** Retries the budget never reached — they carry no dir, so `notRun` cannot
   *  hold them, and the first cut dropped them from the accounting entirely. */
  const unattemptedRetries: string[] = [];
  for (let i = 0; i < work.length; i++) {
    const { command, dir } = work[i];
    const remaining = remainingMs();
    if (remaining < BUDGET_MIN_ATTEMPT_MS) {
      // Same floor the first call uses: below it an attempt cannot boot npm,
      // and a fake timeout is worse than an honest "still to run".
      //
      // Both kinds of unfinished work are counted here. `notRun` is a list of
      // WORKSPACES, so a retry — which is a command, not a dir — cannot go in
      // it; dropping it on that technicality left a suite that is neither run
      // nor named, and a caveat that miscounted what was left.
      for (const left of work.slice(i)) {
        if (left.dir !== null) stillPending.push(left.dir);
        else unattemptedRetries.push(left.command);
      }
      break;
    }
    const deadline = Math.min(perCommandMs, remaining);
    const r = exec(command, root, deadline);
    const clamped = r.timedOut && deadline < perCommandMs;
    fresh.push(clamped ? { ...r, clamped: true } : r);
    if (dir !== null) ranDirs.push(dir);
  }

  // A retried command REPLACES its provisional entry: two entries for one
  // command would double-count in every consumer that walks `test[]` — the
  // failing-file attribution above all — and the older of the two is a result
  // this call exists to supersede.
  const replaced = new Map(
    fresh
      .filter((r) => retryCommands.includes(r.command))
      .map((r) => [r.command, r]),
  );
  const mergedTest = [
    ...previous.test.map((t) => replaced.get(t.command) ?? t),
    ...fresh.filter((r) => !replaced.has(r.command)),
  ];

  const ranSet = new Set(ranDirs);
  const prevScope = previous.testScope;
  /** Suites this call left provisional: killed again on a shortened deadline,
   *  or never reached. They are what makes a further continuation worth it. */
  const stillClamped = mergedTest
    .filter((t) => t.clamped)
    .map((t) => t.command);
  let testScope: TestScope | undefined;
  if (prevScope) {
    // The caveat is REWRITTEN, not appended to, for the same staleness reason
    // the note is: the previous call's budget-stop clause names suites as
    // "still to run" that this call just ran, and the dimension brief tells
    // the agent "caveat present ⇒ scope may be incomplete — quote it". The
    // LIVE limitation survives verbatim, a fresh clause is written only while
    // work actually remains, and a chain that finishes with no live
    // limitation ends with the caveat ABSENT — the field's own contract for
    // "the run covers everything the diff can break".
    //
    // STRUCTURAL, not parsed: the fresh path records the scope's own caveat
    // in `liveCaveat`, and this path carries that string through untouched.
    // Both parsing attempts before it lost: an unanchored phrase match read a
    // PR-authored FILENAME as a machine clause, and the anchored fix still
    // fell to a workspace DIR whose name embeds the segment separator plus
    // the clause grammar — the skipped/unmapped producers interpolate dir
    // lists mid-segment with their honest tail after the list, so the
    // fabricated boundary retired the live limitation's tail with the fake
    // clause. Nothing content-matches an opaque carry-through.
    //
    // No parse remains at all. `liveCaveat` present means "the machine
    // appended clauses, and this is the caveat without them"; absent means
    // the fresh path appended nothing, so the whole caveat is live. Both
    // read structurally; neither can be talked out of a limitation by a
    // PR-authored name.
    const liveCaveat =
      prevScope.liveCaveat !== undefined
        ? prevScope.liveCaveat
        : (prevScope.caveat ?? '');
    const liveSegments = liveCaveat === '' ? [] : [liveCaveat];
    const outstanding = [...stillPending, ...unattemptedRetries];
    if (outstanding.length > 0) {
      // The machine clause this call appends. It is REPLACED whole on the
      // next resume — everything outside `liveCaveat` is machine text and is
      // rebuilt, never content-matched — so its internal punctuation carries
      // no structural meaning anymore; it stays one plain clause for the
      // reader, not for any parser.
      liveSegments.push(
        `a --resume call ran ${ranDirs.length + replaced.size} more ` +
          `command(s), ${outstanding.length} still to run: ` +
          outstanding.map(outstandingName).join(', '),
      );
    }
    // NOT an else: a resume can leave BOTH unattempted work and suites
    // killed again on a shortened deadline, and an else-if kept the
    // provisional half out of the caveat exactly then — the brief quotes
    // the caveat as the live limitation, so a reader of it alone
    // under-counted the work left. An unattempted retry is already named
    // by the still-to-run segment above; naming its stale clamped entry
    // here too would claim it was "killed" on a deadline this call never
    // gave it, so the provisional segment lists only commands the
    // still-to-run segment does not.
    const provisionalOnly = stillClamped.filter(
      (c) => !outstanding.includes(c),
    );
    if (provisionalOnly.length > 0) {
      liveSegments.push(
        `a --resume call left ${provisionalOnly.length} command(s) ` +
          `provisional (killed on a budget-shortened deadline): ` +
          `${provisionalOnly.map(commandName).join(', ')}`,
      );
    }
    const caveat = liveSegments.join('; ');
    testScope = {
      workspaces: [...prevScope.workspaces, ...ranDirs].filter(
        (d) => !stillPending.includes(d) || ranSet.has(d),
      ),
      ...(stillPending.length > 0 ? { notRun: stillPending } : {}),
      ...(caveat ? { caveat } : {}),
      // Carried forward so the NEXT continuation is structural too.
      liveCaveat,
    };
  }

  const timedOut = [
    ...previous.timedOut.filter((c) => !replaced.has(c)),
    ...fresh.filter((r) => r.timedOut).map((r) => r.command),
  ];
  // Recomputed like `relatedTests`: the same diff gives the same reason, and
  // only for a continuation that has suites in hand — a merged run with an
  // empty `test[]` has nothing it can say ran whole.
  const related = relatedDirs(mergedTest);
  const whole =
    mergedTest.length > 0
      ? commands.wholeReason([
          ...(prevScope?.workspaces ?? previous.affected),
          ...pendingDirs,
        ])
      : undefined;
  const notNarrowed =
    mergedTest.length > 0 && related.length === 0
      ? commands.bailReason([
          ...(prevScope?.workspaces ?? previous.affected),
          ...pendingDirs,
        ])
      : undefined;
  const merged: BuildTestReport = {
    ...previous,
    test: mergedTest,
    // Recomputed, not inherited: the previous `false` may have been nothing
    // but the clamped timeout this call just replaced with a pass.
    ok: previous.build.every(succeeded) && mergedTest.every(succeeded),
    // Recomputed for the same staleness reason: the stamp claims the test
    // phase ENTERED and ran nothing, which any suite in `mergedTest`
    // falsifies. A continuation that ran none keeps it — the claim still
    // holds then. JSON.stringify drops the undefined key.
    endedBeforeTests:
      mergedTest.length === 0 ? previous.endedBeforeTests : undefined,
    timedOut,
    // REPLACED, not appended. The note being continued says things that were
    // true when it was written and are not now — "the whole-call budget was
    // spent with 4 suite(s) still to run" reads as this run's verdict, and an
    // agent trusts the prose it is handed. The structured fields (`install`,
    // `build`, `notBuilt`, `testScope`) carry everything the old note
    // summarised; this one describes the run as it now stands.
    // The caveat splice mirrors the fresh path: the brief reads the note,
    // and a scope limitation absent from it is a limitation the agent never
    // quotes.
    note:
      resumedNote(
        previous,
        mergedTest,
        timedOut,
        [...stillPending, ...unattemptedRetries],
        stillClamped,
      ) +
      relatedTestsSentence(mergedTest) +
      wholeSuiteSentence(whole) +
      narrowNoneSentence(notNarrowed) +
      (testScope?.caveat ? ` Caveat: ${testScope.caveat}.` : ''),
    ...(testScope ? { testScope } : {}),
  };
  // Read off the merged commands, not carried: a continuation's suites are
  // related or whole by the same selection, and the field names both.
  if (related.length > 0) merged.relatedTests = related;
  else delete merged.relatedTests;
  if (whole) merged.wholeSuiteReason = whole;
  else delete merged.wholeSuiteReason;
  return merged;
}

/**
 * The scope graph as the fresh run reads it, for a continuation: it runs no
 * scope decision of its own, but its related runs need what each suite can
 * import from.
 */
function scopeOf(root: string): {
  globs: string[];
  singleRoot: boolean;
  graph: WorkspacePackage[];
} {
  const globs = readWorkspaceGlobs(root);
  const rootPkg = readRootPackage(root);
  const singleRoot = globs.length === 0 && rootPkg !== null;
  const { packages } = readWorkspacePackages(root);
  const graph =
    singleRoot && rootPkg
      ? [rootPkg]
      : rootPkg
        ? [rootPkg, ...packages]
        : packages;
  return { globs, singleRoot, graph };
}

/** The merged report's one-line story, rewritten for the continued run. */
function resumedNote(
  previous: BuildTestReport,
  test: CommandResult[],
  timedOut: string[],
  stillPending: string[],
  stillClamped: string[],
): string {
  // Build failures count too: the merged `ok` reads previous.build, and a
  // note that says "everything passed" beside a carried build failure is the
  // prose-contradicts-evidence shape this branch keeps paying for.
  const failures = [
    ...previous.build.filter((r) => !succeeded(r) && !r.timedOut),
    ...test.filter((r) => !succeeded(r) && !r.timedOut),
  ];
  const parts = [
    // The install framing rides through the merge. A continuation that drops
    // it hands the agent `install.exitCode: 1` with no reading of it, against
    // a brief whose standing rule is to correlate failures with the diff.
    installFailureFraming(previous.install) +
      `Continued from a previous build-test call (install and build reused: ` +
      `${previous.build.length} build command(s) already ran).` +
      // The reused build is the one that skipped it: say so again.
      (previous.skippedRootBuild
        ? rootBuildSkipNote(previous.skippedRootBuild)
        : ''),
  ];
  // Split the way the fresh note is: the heap and outside-kill readings ride
  // on the carried results, and this note replaces the one that said them.
  parts.push(...failureSentences(failures));
  if (timedOut.length > 0) {
    parts.push(
      `${timedOut.length} command(s) ran out of time — infrastructure, not a ` +
        `defect in the diff.`,
    );
  }
  // "Every suite has now run" is a claim, and two things can falsify it: a
  // suite this call never reached, and one it reached and killed AGAIN on a
  // deadline its own budget shortened. The first cut counted only the first,
  // so a re-clamped retry — the ordinary outcome when a 401s suite is admitted
  // with 169s left — was reported as a completed run holding a provisional
  // result. An agent trusting that prose stops resuming, and a suite the diff
  // may have broken keeps a timeout as its final verdict.
  if (stillPending.length > 0) {
    parts.push(
      `The budget was spent with ${stillPending.length} command(s) still to ` +
        `run — not run: ${stillPending.map(commandName).join(', ')}. Resume ` +
        'again to reach them.',
    );
  }
  // An unattempted retry rides BOTH lists — its command is still-to-run, and
  // its stale clamped entry survives in the merged test[] — and two
  // additive-looking clauses both naming it made one command read as two or
  // three against the MAX_RESUME_CALLS budget. Worse, this clause claims the
  // command was "killed on a deadline the budget shortened", which is false
  // for a retry this call never started. So the provisional clause names
  // only commands the still-to-run clause does not; a command in both is
  // fully described by "not run".
  const provisionalOnly = stillClamped.filter((c) => !stillPending.includes(c));
  if (provisionalOnly.length > 0) {
    parts.push(
      `${provisionalOnly.length} command(s) are still provisional — killed ` +
        `on a deadline the budget shortened, not on their own: ` +
        `${provisionalOnly.map(commandName).join(', ')}. Resume again to ` +
        'give them a full one.',
    );
  }
  if (stillPending.length === 0 && stillClamped.length === 0) {
    parts.push(
      failures.length === 0 && timedOut.length === 0
        ? 'Every suite in scope has now run, and everything passed.'
        : 'Every suite in scope has now run.',
    );
  }
  return parts.join(' ');
}

function runNpmToolchain(args: ToolchainRunArgs): BuildTestReport {
  if (args.previous) return resumeNpmToolchain(args, args.previous);
  const { root, changedFiles: changed, exec } = args;
  const perCommandMs = args.timeout * 1000;
  // The whole-call wall-clock budget for the call, in milliseconds — measured
  // from the TOP of the run, so install and build time count against it. The
  // default is what the shell tool's hard 600s ceiling leaves usable: the clock
  // outside starts before node does, and the report write must still fit. The
  // floor is one command deadline: a tiny --timeout must not turn the headroom
  // into a negative budget that starves every suite.
  //
  // It no longer derives from `--timeout` (it was `2 × timeout − 30`). That
  // arithmetic equalled the ceiling only while the timeout was 300s, so raising
  // the deadline to fit a real suite would have pushed the derived budget PAST
  // the ceiling — a call the outer kill was guaranteed to discard. The budget
  // belongs to the ceiling; the deadline belongs to the slowest command.
  const callBudgetMs =
    (args.budget ?? Math.max(args.timeout, DEFAULT_WHOLE_CALL_BUDGET_S)) * 1000;
  const runStarted = Date.now();
  /** Budget left for the whole call; every phase spends from it. */
  const remainingMs = (): number => callBudgetMs - (Date.now() - runStarted);
  /** The deadline a timed-out command was actually given, in whole seconds. */
  const deadlineSecs = (r: CommandResult): number =>
    Math.round((r.deadlineMs ?? perCommandMs) / 1000);

  // `unsupported`: build-test cannot safely scope this repo, so the agent's brief
  // falls back to its build/test precedence (installing dependencies first). `ok` is
  // true because nothing was found wrong — it is a handoff, not a failure.
  const unsupportedReport = (note: string): BuildTestReport => ({
    toolchain: 'unsupported',
    affected: [],
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    ok: true,
    timedOut: [],
    note,
  });

  const globs = readWorkspaceGlobs(root);
  let { packages, skipped } = readWorkspacePackages(root);

  // The root package, read once: it decides single-root mode below, and in a
  // workspace monorepo its own test suite is still a dependent the closure
  // must see (a root that declares a dependency on a changed workspace).
  const rootPkg = readRootPackage(root);

  // A workspace-less `package.json` with a build/test script is the most common npm
  // repo shape — treat the root as a single package so it keeps the install, the
  // deadline, and timeout-as-data, instead of dropping to a precedence list that no
  // longer installs. Its build/test commands take no `--workspace` (dir `.`).
  let singleRoot = false;
  const unmodeled = globs.length > 0 && hasUnmodeledWorkspaceGlob(globs);
  if (!unmodeled && globs.length === 0 && rootPkg) {
    packages = [rootPkg];
    singleRoot = true;
  }

  // `unsupported` when there is nothing to scope, OR when the layout uses a glob
  // shape the walker does not model (`packages/**`, `foo-*`, `*/lib`). The second
  // is load-bearing: without it, a diff inside an unmodeled workspace resolves to an
  // EMPTY affected set and the report says "no package to build" — a confident false
  // green for the review's one deterministic check. Falling back to the brief's
  // precedence list is the safe direction. The unmodeled check comes FIRST because
  // `packages/**` also makes `readWorkspacePackages` find nothing.
  if (
    unmodeled ||
    (!singleRoot && (globs.length === 0 || packages.length === 0))
  ) {
    return unsupportedReport(
      unmodeled
        ? 'This repo uses a workspace glob shape this command does not model ' +
            '(e.g. `**`, an inner `*`, or a `foo-*` prefix), so it cannot safely decide ' +
            'which packages the diff touches. Fall back to the build/test precedence in ' +
            'your brief, and give each command a deadline it can actually meet.'
        : globs.length > 0
          ? 'This repo declares npm workspaces, but none resolve to a package with a ' +
            'readable manifest, so there is nothing to scope. Fall back to the ' +
            'build/test precedence in your brief — installing dependencies first — ' +
            'and give each command a deadline it can actually meet.'
          : 'No npm package here to scope (no workspaces, and the root has no build/test ' +
            'script). Fall back to the build/test precedence in your brief — installing ' +
            'dependencies first — and give each command a deadline it can actually meet.',
    );
  }

  // A single-root repo builds and tests its one package whenever the diff changes
  // anything; a workspace repo maps the changed files to the workspaces they live in.
  const affected = singleRoot
    ? changed.length > 0
      ? ['.']
      : []
    : affectedWorkspaces(changed, globs);

  // The test scope, decided up front so the report can disclose it even when
  // there is nothing to run. Undefined for a single-root repo — its one suite
  // is its full suite, and its report must not change shape — and for a
  // build-only call: the merge-base probe runs no tests, and a testScope it
  // never executed would claim a decision the run did not make.
  // The root joins the graph whenever it is a package with a build or test
  // script — not only when it has a TEST suite. Its declared dependencies are
  // edges either way: a member that names the root as a dependency is reached
  // THROUGH the root, and a build-only root dropped from the graph takes every
  // such transitive dependent with it, silently. Which of the root's own
  // scripts run is decided separately (build loop: its `build`; test scope:
  // its `test`, unless it fans out over every workspace — see below).
  let testScope: TestScope | undefined =
    singleRoot || args.buildOnly
      ? undefined
      : resolveTestScope({
          changed,
          globs,
          packages,
          skipped,
          rootPackage: rootPkg,
          rootTestFansOut: rootPkg?.scripts.includes('test')
            ? scriptFansOut(rootPkg.scriptsText['test'])
            : false,
        });
  // The SAME graph feeds the build set, so the built set and the tested set
  // cannot drift apart — and it is the same graph for a build-only probe as
  // for the full run, or the merge-base probe measures a different tree than
  // the run it is the baseline for ("same set, same commands, same verdict").
  // On a name collision a member wins over the root (`dependencyEdges`).
  const scopeGraph = !singleRoot && rootPkg ? [rootPkg, ...packages] : packages;

  // With no affected workspace there is nothing to run at all. Three diffs land
  // here: an empty one; a build-only call (the merge-base probe), which measures
  // nothing about this PR's tests by design; and a diff the workspaces cannot
  // feel (the license family, or a member a negation excludes). Anything else
  // outside the workspaces is disclosed through testScope.caveat — there is no
  // full-suite fallback that could cover it (see the test phase below).
  if (affected.length === 0) {
    return {
      toolchain: 'npm',
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ...(testScope ? { testScope } : {}),
      // The probe stamp rides EVERY producer path: this return already
      // branches on args.buildOnly for its note, and a probe report without
      // the stamp lost its probe answer on --resume.
      ...(args.buildOnly ? { buildOnly: true } : {}),
      ok: true,
      timedOut: [],
      note: args.buildOnly
        ? `The diff changes ${changed.length} file(s), none of them inside a ` +
          'workspace. There is no package to build, and tests are out of scope ' +
          'for a build-only probe.'
        : testScope?.caveat
          ? `The diff changes ${changed.length} file(s), none of them inside a ` +
            'workspace. There is no package to build and no test to run, but ' +
            `the scope decision recorded a caveat: ${testScope.caveat}.`
          : `The diff changes ${changed.length} file(s), none of them inside a ` +
            "workspace (nothing the workspaces' tests can feel). There is no " +
            'package to build and no test to run — this is a complete answer, ' +
            'not a skipped step.',
    };
  }

  // The dir→package map is built from the SCOPE GRAPH, not the workspace list
  // alone: when the root joins the graph, a member that names it as a
  // dependency puts `.` in the build set, and the root's own `build` must run
  // like any other package's — skipping it would compile dependents against
  // artifacts of the root that were never produced.
  const byDir = new Map(scopeGraph.map((p) => [p.dir, p]));

  // A changed dir the walker mapped to something that is NOT a package (a nested
  // package listed before a `*` that also claims its parent segment; a loose file
  // directly under a `packages/*` base) would be dropped from the build set without
  // a trace: zero commands, `ok: true`, "Everything passed" — the confident false
  // green this command exists to prevent. If any affected dir is not a known
  // package, the scoping cannot be trusted; hand the whole thing to the brief's
  // precedence rather than certify a build that never ran.
  const unmapped = affected.filter((d) => d !== '.' && !byDir.has(d));
  if (unmapped.length > 0) {
    return unsupportedReport(
      `The diff touches ${unmapped.join(', ')}, which the workspace globs map to no ` +
        'package (a nested package ordered before a `*`, or a loose file under a ' +
        'workspace base). Scoping cannot be trusted here, so fall back to the ' +
        'build/test precedence in your brief — installing dependencies first — rather ' +
        'than trust a scoped build that would silently skip it.',
    );
  }

  // No `testScope` in the initializer: every return that fires before the
  // test loop runs zero suites, and a scope on it would read as "the suites
  // ran" in the agent's brief. It is attached only once the scope executes.
  const results: BuildTestReport = {
    toolchain: 'npm',
    affected,
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    ok: true,
    timedOut: [],
    note: '',
    // Stamped structurally, not narrated: `--resume` on a report with no
    // tests and no scope needs to tell a deliberate probe apart from a
    // completed zero-suite run, and the note is prose an agent must never
    // have to parse.
    ...(args.buildOnly ? { buildOnly: true } : {}),
  };

  // The install. It lives here, not in the orchestrator, because nothing before
  // this command needs `node_modules`: the eleven diff-reading agents read the
  // diff and grep the source. Run from the orchestrator it blocks the fan-out;
  // run here it overlaps the other agents, which are still reading.
  //
  // A non-zero exit is NOT the end of the run, and finding that out cost a live
  // review. `npm ci` executes the project's `prepare` lifecycle script, and this
  // repo's runs `npm run build` and `npm run bundle` — the whole monorepo. On the
  // PR under review that build hit a **pre-existing** type error in a package the
  // diff does not touch, `npm ci` exited 1, and this command gave up having built
  // and tested nothing: the one deterministic signal a review has, withheld
  // because an unrelated package failed to compile during an install.
  //
  // The packages were installed. `node_modules` was on disk. So the test is not
  // the exit code, it is whether the tree we need is there — and the scoped build
  // below is the authoritative answer anyway. Report the install failure, and
  // carry on to ask the question the review actually came to ask.
  //
  // A **timeout** is the exception, and it is not the same case. A `prepare` hook
  // that fails leaves a *complete* `node_modules` and only the post-install build
  // broken; a timeout kills `npm ci` mid-download and leaves a **partial** tree.
  // Building against that produces "module not found" errors that look like defects
  // in the diff and are not — so a timed-out install aborts, exactly like an install
  // that left no tree at all.
  //
  // Whether to install is gated on the installer's **completeness marker**, not the
  // bare directory. `npm ci` writes `node_modules/.package-lock.json`, and pnpm
  // `node_modules/.modules.yaml`, only once the tree is fully materialised, so a
  // partial tree — left by a timeout here, or by the
  // agent's own shell-tool kill one level up — has the directory but not the marker.
  // Gating on the directory would let every later run *skip* the install and build
  // against that partial tree; gating on the marker reinstalls it.
  //
  // But the installer has to match the lockfile. `workspaces` is also yarn/bun
  // syntax, and those commit neither `package-lock.json` nor `pnpm-lock.yaml`, so
  // `npm ci` would fail-fast on the missing lockfile and mislabel a perfectly usable
  // `node_modules` as a failed install. So install only when there IS one of the two
  // (`lockfileInstaller` picks `npm ci` or `corepack pnpm install`) and the tree
  // is incomplete; a yarn/bun repo that already has a tree is trusted — the build
  // is the authoritative signal, by this command's own argument.
  const installer = lockfileInstaller(root);
  const installComplete =
    args.installComplete ?? ((): boolean => npmInstallComplete(root));

  // A yarn or bun repo (`workspaces` is their syntax too) with no installed tree
  // cannot be installed here: neither installer reads its lockfile, and
  // building against absent dependencies fails with `Cannot find module` **inside the
  // PR's own changed files** — the false-Critical steer this command exists to
  // prevent. A review worktree is cold by construction, so this is the common case,
  // not an edge. Hand it to the brief, naming the tool to install with. (The warm
  // case — a tree already present — is trusted below and never reaches here.)
  const hasExistingDeps = args.installComplete
    ? args.installComplete()
    : existsSync(join(root, 'node_modules'));
  if (args.install && !installer && !hasExistingDeps) {
    const altLock = [
      ['yarn.lock', 'yarn install --frozen-lockfile'],
      ['bun.lockb', 'bun install --frozen-lockfile'],
      ['bun.lock', 'bun install --frozen-lockfile'],
    ].find(([f]) => existsSync(join(root, f)));
    return unsupportedReport(
      altLock
        ? `This is a ${altLock[0]} repo with no installed \`node_modules\`, so \`npm ci\` ` +
            `cannot install it. Run \`${altLock[1]}\` first, then fall back to the ` +
            'build/test precedence in your brief, each command with a deadline it can meet.'
        : 'There is no lockfile and no `node_modules` here, so nothing can be installed ' +
            'deterministically. Install dependencies first, then fall back to the ' +
            'build/test precedence in your brief.',
    );
  }
  const splitOfflineScripts = args.isolateInstallScriptsOffline === true;
  const offlineStampPath = join(root, 'node_modules', OFFLINE_SCRIPTS_STAMP);
  const installReady = (): boolean =>
    installComplete() &&
    (!splitOfflineScripts ||
      Boolean(args.installComplete) ||
      existsSync(offlineStampPath));

  if (args.install && installer && !installReady()) {
    // Disk preflight. The deadline already treats "cannot finish in time" as an
    // infrastructure result and skips ahead with a disclosure; "cannot fit on
    // the disk" is the same class of result, discovered before the command runs
    // instead of 33 seconds into it. An `npm ci` that dies on ENOSPC is
    // strictly worse than one that never starts: it leaves a partial tree AND a
    // full disk that fails every agent scheduled after this one.
    const installCmd = lockfileInstallCommand(installer, {
      ignoreScripts: splitOfflineScripts,
      ...(splitOfflineScripts && installer === 'pnpm' && args.pnpmStoreDir
        ? { storeDir: args.pnpmStoreDir }
        : {}),
    });
    const free = freeDiskBytes(root);
    if (free !== null && free < INSTALL_MIN_FREE_BYTES) {
      results.ok = false;
      results.note =
        `Insufficient disk space (${gib(free)}G free, need ~${gib(INSTALL_MIN_FREE_BYTES)}G): ` +
        `skipped \`${installCmd}\`, so nothing could be built or tested. This ` +
        'is an environment issue, not a code finding — report it as ' +
        'informational.';
      return results;
    }
    if (remainingMs() < BUDGET_MIN_ATTEMPT_MS) {
      // The same floor as the build/test loops: a sub-second `npm ci` cannot
      // produce anything but a fake timeout, so skip and disclose instead.
      results.ok = false;
      results.note =
        `The whole-call budget was spent before the install could start ` +
        `(${args.budget != null ? `--budget ${args.budget}s` : 'default budget'}), ` +
        'so nothing could be built or tested. This is an infrastructure ' +
        'result, not a defect in the diff — report it as informational.';
      return results;
    }
    if (splitOfflineScripts) {
      if (
        installer === 'pnpm' &&
        !args.pnpmStoreDir &&
        args.pnpmStageUnavailableReason
      ) {
        results.ok = false;
        results.note =
          `Refused online Phase 1 install (\`${installCmd}\`) fail-closed: ` +
          `${args.pnpmStageUnavailableReason}. Without a per-run shared pnpm ` +
          'staging directory, offline Phase 2 cannot link fetched packages — ' +
          'report this environment refusal as informational rather than a code defect.';
        return results;
      }
      const unsafeReason = checkOnlineInstallSafety(root, installer);
      if (unsafeReason) {
        results.ok = false;
        results.note =
          `Refused online Phase 1 install (\`${installCmd}\`) fail-closed: ${unsafeReason}. ` +
          'Cannot guarantee script-free execution while network egress and the ' +
          'read-write Corepack mount are open — report this boundary refusal as ' +
          'informational rather than a code defect.';
        return results;
      }
    }
    const runPhase1 = (): CommandResult =>
      exec(
        installCmd,
        root,
        Math.min(perCommandMs, remainingMs()),
        // The one command that needs the registry. When `splitOfflineScripts` is
        // active, `--ignore-scripts` plus stripped manifest `scripts` (for npm
        // workspaces) prevent any PR or dependency lifecycle hook from executing
        // while egress is open; hooks run offline immediately below under
        // `kind: 'build'`.
        'install',
      );
    let install: CommandResult;
    let restoreErrors: string[] = [];
    if (splitOfflineScripts && installer === 'npm') {
      const outcome = withStrippedManifestScripts(
        root,
        [...packages.map((p) => p.dir), ...skipped],
        runPhase1,
      );
      if (!outcome.ok) {
        results.ok = false;
        results.note =
          `Refused online Phase 1 install (\`${installCmd}\`) fail-closed: ${outcome.reason}. ` +
          'Cannot guarantee script-free execution while network egress is open — ' +
          'report this boundary refusal as informational rather than a code defect.';
        return results;
      }
      install = outcome.value;
      restoreErrors = outcome.restoreErrors;
    } else {
      install = runPhase1();
    }
    results.install = install;
    if (install.timedOut) results.timedOut.push(install.command);
    const clearInstallMarkers = (): void => {
      for (const marker of [
        OFFLINE_SCRIPTS_STAMP,
        '.package-lock.json',
        '.modules.yaml',
      ]) {
        try {
          rmSync(join(root, 'node_modules', marker), { force: true });
        } catch {
          // Best effort.
        }
      }
    };
    const discardPartialNodeModules = (): void => {
      // Unlink completeness markers first: if a deep read-only directory
      // causes recursive `rmSync(node_modules)` to fail with EACCES, clearing
      // the markers guarantees the next run will never mistake a partial or
      // un-rebuilt tree for a completed install.
      clearInstallMarkers();
      try {
        rmSync(join(root, 'node_modules'), {
          recursive: true,
          force: true,
          maxRetries: 3,
        });
      } catch {
        // Best effort — markers above are already cleared.
      }
    };
    if (restoreErrors.length > 0) {
      // R3-2: fail closed if manifest restoration failed — never proceed to
      // Phase 2 against script-less manifests or stamp the tree complete.
      clearInstallMarkers();
      results.ok = false;
      results.note =
        `Failed to restore stripped manifest(s) after Phase 1 (${restoreErrors.join(', ')}), ` +
        'so offline Phase 2 and build/test were skipped to avoid running against ' +
        'script-less manifests. This is an environment failure, not a defect in ' +
        'the diff — report it as informational.';
      return results;
    }
    // A timeout leaves a partial tree — remove it, so this is not mistaken next time
    // for a complete install to build against. `spawnSync`'s SIGTERM only kills the
    // direct shell; the orphaned `npm`/`node` grandchildren keep writing the tree, so
    // `rmSync` can race them and throw `ENOTEMPTY` — which must not replace the whole
    // report with a raw error. Best-effort with retries; the marker gate below still
    // decides the outcome.
    // For split pnpm installs, Phase 1 is `pnpm fetch` (which populates the
    // store rather than linking `node_modules`), so Phase 1 completion is
    // decided by `exitCode === 0` rather than `installComplete()`; on failure
    // we clear only the offline stamp without wiping a pre-existing warm
    // `node_modules` tree (R3-8). Phase 2 (`pnpm install --frozen-lockfile
    // --offline`) then links `node_modules` and is gated by `installComplete()`.
    const splitPnpmFetch = splitOfflineScripts && installer === 'pnpm';
    const phase1Failed = splitPnpmFetch
      ? install.timedOut || install.exitCode !== 0
      : install.timedOut || !installComplete();
    if (!splitPnpmFetch && install.timedOut) {
      discardPartialNodeModules();
    } else if (splitPnpmFetch && phase1Failed) {
      try {
        rmSync(offlineStampPath, { force: true });
      } catch {
        // Best effort.
      }
    }
    if (phase1Failed) {
      results.ok = false;
      results.note = splitPnpmFetch
        ? install.timedOut
          ? `Online dependency fetch (\`${install.command}\`) ran out of time (${deadlineSecs(install)}s), ` +
            'so offline install and build/test could not run. This is an infrastructure ' +
            'result, not a defect in the diff — report it as informational.'
          : `Online dependency fetch (\`${install.command}\`) failed (exit ${String(install.exitCode)}), ` +
            'so offline install and build/test could not run. This is an environment ' +
            'failure, not a defect in the diff — report it as informational.'
        : install.timedOut
          ? `\`${install.command}\` ran out of time (${deadlineSecs(install)}s) and left an ` +
            'incomplete `node_modules`, so nothing could be built or tested against it. ' +
            'This is an infrastructure result, not a defect in the diff — report it as ' +
            'informational.'
          : 'The install failed and left no usable `node_modules`, so nothing could be ' +
            'built or tested. This is an environment failure, not a defect in the diff — ' +
            'report it as informational.';
      return results;
    }

    if (splitOfflineScripts) {
      const rebuildCmd = lockfileOfflineRebuildCommand(installer, {
        ...(installer === 'pnpm' && args.pnpmStoreDir
          ? { storeDir: args.pnpmStoreDir }
          : {}),
      });
      if (remainingMs() < BUDGET_MIN_ATTEMPT_MS) {
        // Remove the marker-bearing tree so a later run does not skip the
        // unexecuted offline lifecycle hooks (patch-package / native builds).
        discardPartialNodeModules();
        results.ok = false;
        results.note =
          `The whole-call budget was spent before offline lifecycle scripts (\`${rebuildCmd}\`) could run ` +
          `(${args.budget != null ? `--budget ${args.budget}s` : 'default budget'}), ` +
          'so nothing could be built or tested. This is an infrastructure ' +
          'result, not a defect in the diff — report it as informational.';
        return results;
      }
      const rebuild = exec(
        rebuildCmd,
        root,
        Math.min(perCommandMs, remainingMs()),
        // Offline (`--network none` / `--unshare-net`) with build heap ceiling.
        'build',
      );
      const teardownRank = (s: CommandResult['teardownStatus']): number =>
        s === 'failed' ? 3 : s === 'partial' ? 2 : s === 'clean' ? 1 : 0;
      const mergedTeardown =
        teardownRank(install.teardownStatus) >=
        teardownRank(rebuild.teardownStatus)
          ? install.teardownStatus
          : rebuild.teardownStatus;
      const combinedOutput = [
        install.output.trimEnd(),
        rebuild.output.trimEnd()
          ? `[offline rebuild: ${rebuildCmd}]\n${rebuild.output.trimEnd()}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      const mergedFailing = [
        ...(install.failingFiles ?? []),
        ...(rebuild.failingFiles ?? []),
      ];
      results.install = {
        command: `${install.command} && ${rebuild.command}`,
        exitCode:
          rebuild.exitCode === null
            ? null
            : install.exitCode !== 0
              ? install.exitCode
              : rebuild.exitCode,
        seconds: +(install.seconds + rebuild.seconds).toFixed(2),
        timedOut: rebuild.timedOut,
        output: combinedOutput,
        ...(rebuild.deadlineMs !== undefined
          ? { deadlineMs: rebuild.deadlineMs }
          : install.deadlineMs !== undefined
            ? { deadlineMs: install.deadlineMs }
            : {}),
        ...(mergedFailing.length > 0 ? { failingFiles: mergedFailing } : {}),
        ...(install.heapExhausted || rebuild.heapExhausted
          ? { heapExhausted: true }
          : {}),
        ...((rebuild.signal ?? install.signal)
          ? { signal: rebuild.signal ?? install.signal }
          : {}),
        ...((rebuild.spawnError ?? install.spawnError)
          ? { spawnError: rebuild.spawnError ?? install.spawnError }
          : {}),
        ...(mergedTeardown !== undefined
          ? { teardownStatus: mergedTeardown }
          : {}),
      };
      if (rebuild.timedOut || rebuild.exitCode === null) {
        if (rebuild.timedOut) results.timedOut.push(rebuild.command);
        discardPartialNodeModules();
        results.ok = false;
        results.note = rebuild.timedOut
          ? `Offline lifecycle scripts (\`${rebuild.command}\`) ran out of time ` +
            `(${deadlineSecs(rebuild)}s) and left an incomplete \`node_modules\`, ` +
            'so nothing could be built or tested against it. This is an ' +
            'infrastructure result, not a defect in the diff — report it as ' +
            'informational.'
          : `Offline lifecycle scripts (\`${rebuild.command}\`) terminated ` +
            `abnormally${rebuild.spawnError ? ` (${rebuild.spawnError})` : rebuild.signal ? ` (${rebuild.signal})` : ''} ` +
            'and left an incomplete `node_modules`, so nothing could be built ' +
            'or tested against it. This is an infrastructure result, not a ' +
            'defect in the diff — report it as informational.';
        return results;
      }
      if (splitPnpmFetch && !installComplete()) {
        discardPartialNodeModules();
        results.ok = false;
        results.note =
          'The offline install failed and left no usable `node_modules`, so nothing could be ' +
          'built or tested. This is an environment failure, not a defect in the diff — ' +
          'report it as informational.';
        return results;
      }
      if (rebuild.exitCode === 0) {
        try {
          writeFileSync(offlineStampPath, 'ok\n', 'utf8');
        } catch {
          // Best effort — missing stamp simply causes a future run to re-verify.
        }
      } else {
        // Non-zero Phase 2 exit: clear completeness markers so a future run
        // does not treat a tree whose offline lifecycle scripts failed as
        // cleanly installed, while still letting this run evaluate build/test
        // with `frameInstallFailure()` informational framing.
        clearInstallMarkers();
      }
    }
  }

  // The install exited non-zero but left a usable tree, so the run went
  // ahead: frame the failure on EVERY return from here on — the disk
  // preflight and build-failure returns below fire before the final one,
  // and without the framing the agent can file the install failure as an
  // additional Critical against the PR.
  const frameInstallFailure = (): void => {
    results.note = installFailureFraming(results.install) + results.note;
  };

  // The same preflight before the build phase, at a lower floor. A warm tree
  // skips the install (and its 3 GiB gate) entirely, but a compile that hits
  // ENOSPC mid-write fails with errors that read as defects in the diff — and
  // leaves the disk full for everything that runs after this command.
  const freeForBuild = freeDiskBytes(root);
  if (freeForBuild !== null && freeForBuild < BUILD_MIN_FREE_BYTES) {
    results.ok = false;
    results.note =
      `Insufficient disk space (${gib(freeForBuild)}G free, need ~${gib(BUILD_MIN_FREE_BYTES)}G): ` +
      'skipped the build and tests rather than fill the disk mid-compile. This ' +
      'is an environment issue, not a code finding — report it as informational.';
    frameInstallFailure();
    return results;
  }

  const alsoBuild: string[] = [];
  let set = buildSetFor(affected, scopeGraph);
  const built = new Set<string>();
  const widened = new Set<string>();
  // A root build that fans out over the workspaces (`npm run build
  // --workspaces`) is an aggregator: it produces no artifacts of its own, the
  // scoped loop already builds the members it drives, and as one bare command
  // it is exactly the whole-monorepo build this module exists to stop
  // running. Only a NON-fan-out root build — one that compiles the root's own
  // sources — is worth its deadline.
  const rootBuildText = rootPkg?.scriptsText['build'];
  const rootBuildFansOut = scriptFansOut(rootBuildText);
  // A root build that hands off to a local script which fans out (`node
  // scripts/build.js` running `pnpm -r … run build`) is the same whole-monorepo
  // build, but the script can do work of its own as well — generate a file
  // the root's suite reads — and its source cannot prove otherwise. It is
  // skipped only when nothing in the repository reads what the ROOT package
  // makes, as far as the manifests can say: no root suite of its own (a
  // fan-out root `test` runs no root suite) and no member that depends on the
  // root. Otherwise it runs as written, and costs what it costs. Either way
  // the note says what a skip left undone (`skippedRootWork`).
  //
  // Read from the tree, not from this run's scope, so a build-only probe of
  // the same tree decides the same way. The merge-base probe reads the BASE
  // tree, though, and decides differently when the PR changes the root
  // scripts, the script handed off to, or a member's dependency on the root.
  const handOff =
    rootPkg && !rootBuildFansOut
      ? rootBuildFanOutScript(root, rootBuildText)
      : undefined;
  const rootOutputRead =
    (!!rootPkg?.scripts.includes('test') &&
      !scriptFansOut(rootPkg.scriptsText['test'])) ||
    reverseDependencyClosure(['.'], scopeGraph).length > 1;
  const skippedHandOff = handOff && !rootOutputRead ? handOff : undefined;
  const rootBuildRuns =
    !!rootPkg?.scripts.includes('build') &&
    !rootBuildFansOut &&
    !skippedHandOff;
  // One predicate for both the loop skip and the reported set: a fan-out
  // root's build does not run — never in single-root mode, where the root is
  // the only package there is.
  const rootBuildSkipped = !singleRoot && !rootBuildRuns;
  // What a skipped root build does besides building the members: the script
  // it hands off to, or — when it chains more than one command (`pnpm -r run
  // build && node copy-assets.js`, `node scripts/build.js | tee log`) — its
  // whole text, so a sibling command is named too. Only a bare fan-out does
  // nothing else. Disclosed on every report that carries the root in its set
  // — see `rootBuildSkipNote`.
  const skippedRootWork = !rootBuildSkipped
    ? undefined
    : typeof rootBuildText === 'string' && chainsCommands(rootBuildText)
      ? rootBuildText
      : skippedHandOff;
  const discloseRootSkip = (): void => {
    if (!skippedRootWork || !set.includes('.')) return;
    results.skippedRootBuild = skippedRootWork;
    results.note += rootBuildSkipNote(skippedRootWork);
  };
  const notBuilt: string[] = [];
  // What the diff can have changed the compile of: the packages it changes,
  // everything that depends on them, and the root when it changes a file no
  // workspace owns. A memory death outside this is the machine's.
  const diffReach = new Set(reverseDependencyClosure(affected, scopeGraph));
  if (!singleRoot && changed.some((f) => workspaceDirFor(f, globs) === null)) {
    diffReach.add('.');
  }

  // Build, and let the compiler correct the set. Three widenings is generous: each
  // one is a package the graph could not have known about, and a fourth would mean
  // the graph is not wrong but absent. Every command spends from the same
  // whole-call budget as the tests — an unbounded build phase would hand the
  // outer shell kill a report the budget exists to save.
  for (let attempt = 0; attempt <= 3; attempt++) {
    let failure: CommandResult | null = null;
    let failedDir = '';

    for (const dir of set) {
      if (built.has(dir)) continue;
      const pkg = byDir.get(dir);
      if (!pkg?.scripts.includes('build')) {
        built.add(dir); // Nothing to build is not a failure to build.
        continue;
      }
      if (dir === '.' && rootBuildSkipped) {
        // Fan-out aggregator root: the members it drives are built by this
        // very loop; the bare `npm run build` would re-build all of them
        // inside one deadline (see above).
        built.add(dir);
        continue;
      }
      if (remainingMs() < BUDGET_MIN_ATTEMPT_MS) {
        // The budget is spent: stop building and disclose. Suites of unbuilt
        // packages must not run either — a suite against artifacts never
        // compiled manufactures failures the diff did not cause (the exact
        // lesson of the scoped-build/full-test cascade).
        notBuilt.push(
          ...set.filter(
            (d) => !built.has(d) && byDir.get(d)?.scripts.includes('build'),
          ),
        );
        break;
      }
      const r = exec(
        buildCommand(dir),
        root,
        Math.min(perCommandMs, remainingMs()),
        'build',
      );
      results.build.push(r);
      if (r.timedOut) results.timedOut.push(r.command);
      if (r.exitCode !== 0) {
        failure = r;
        failedDir = dir;
        break;
      }
      built.add(dir);
    }

    if (!failure) break;

    // Did it fail because the set was too small — or mis-ordered? The declared graph
    // under-approximates whenever a package reaches into another's *sources* (a
    // tsconfig `paths` entry into `../cli/src/...` compiles that package's imports
    // without declaring a dependency), and the compiler names the package it could
    // not resolve. Filter on `!built.has(dir)`, not `!set.includes(dir)`: when BOTH
    // the needer and the undeclared-needed package are affected and the alphabet
    // ordered the needer first, the named package is already IN the set but not yet
    // built — re-seeding it into `alsoBuild` (which sorts first) fixes the order. The
    // attempt cap bounds the loop; a package that is truly missing is not in the map.
    //
    // A **timeout** must not enter this path. A build killed at the deadline leaves
    // partial output that can happen to contain a `Cannot find module` line, which
    // would look like a too-small build set and trigger a retry — another full
    // deadline, and another, up to the attempt cap. A timeout is infrastructure, not
    // a graph gap: report it and stop, the same way the install path does.
    // Nor must a heap death or an outside kill, for the same reason: their
    // partial output can name a module too, and a retry would only die again.
    const death = memoryDeath(failure);
    const infraKill = failure.timedOut || death !== undefined;
    const missing = infraKill
      ? []
      : unresolvedWorkspaceDeps(failure.output, packages).filter((name) => {
          const dir = packages.find((p) => p.name === name)?.dir;
          return dir && !built.has(dir);
        });
    if (missing.length === 0 || infraKill || attempt === 3) {
      results.ok = false;
      results.note = failure.timedOut
        ? `\`${failure.command}\` ran out of time (${deadlineSecs(failure)}s). That is an ` +
          'infrastructure result, not a defect in the diff — report it as informational.'
        : death
          ? // A package outside the diff's reach compiles as it did before:
            // its memory death is the machine's. One inside it may have grown
            // by what the diff added.
            `\`${failure.command}\` ${MEMORY_DEATH[death]} ` +
            memoryDeathVerdict(diffReach.has(failedDir))
          : `\`${failure.command}\` failed. Correlate the errors below with the diff: a ` +
            'compile error in a file the PR changed is a Critical; one in a file it did not ' +
            'touch is a pre-existing failure, and belongs in the terminal, not on the PR.';
      results.buildSet = (
        rootBuildSkipped ? set.filter((d) => d !== '.') : set
      ).filter((d) => !notBuilt.includes(d));
      results.widenedWith = [...widened];
      discloseRootSkip();
      frameInstallFailure();
      return results;
    }

    // Drop the failed attempt from the report. It is about to be retried with the
    // package it asked for, and it is **not evidence about this PR**: the build set
    // was too small, which is this command's mistake, not the author's. Left in
    // `build[]`, an agent told "a build failure in a changed file is a Critical"
    // reads `packages/vscode-ide-companion rc=2` and files exactly that — a public
    // blocker on a PR whose build passes. (A timed-out failure cannot reach here — it
    // is terminal above — so only `build[]`, never `timedOut`, can hold it.)
    results.build = results.build.filter((r) => r !== failure);

    for (const name of missing) widened.add(name);
    for (const name of missing) {
      const dir = packages.find((p) => p.name === name)?.dir;
      if (dir) alsoBuild.push(dir);
    }
    // As `alsoBuild`, never as `affected`. The compiler asked for this package
    // because something compiles *against* it; the PR did not change it, so its
    // consumers cannot have been broken by the PR and must not be built.
    set = buildSetFor(affected, scopeGraph, alsoBuild);
  }

  // The build set reports what was (to be) BUILT: a fan-out root whose build
  // was skipped — an aggregator the loop already covered member by member —
  // and packages the budget stopped before building must not linger in it, or
  // the report names builds that never ran.
  results.buildSet = (
    rootBuildSkipped ? set.filter((d) => d !== '.') : set
  ).filter((d) => !notBuilt.includes(d));
  results.widenedWith = [...widened];
  if (notBuilt.length > 0) results.notBuilt = [...notBuilt].sort();

  // Test what the diff can break: the changed workspaces plus their
  // reverse-dependency closure — exactly the suites that define a test script.
  // Testing the changed ones alone under-tests in the one way a compile cannot
  // catch: a behaviour change in `core` leaves every dependent compiling and
  // still fails their suites. The closure is a subset of the build set (which
  // adds compile-time dependencies on top), so every tested package was built
  // above, with everything it compiles against.
  //
  // When the scope decision recorded a caveat — a graph it could not fully
  // compute, a changed file outside every workspace, a closure past half the
  // testable suites — the scoped set still runs and the caveat discloses what
  // it may miss. There is NO fallback to the repo's root `npm test`: on a
  // large monorepo that command cannot finish inside a command deadline (this
  // repo's suite took 31 minutes in CI against a 300-second deadline, and a
  // third of recent diffs would have hit the fallback), so the fallback would
  // only ever report a timeout — zero signal framed as a failure. The scoped
  // set is the run that covers the diff — each command keeps its own deadline.
  //
  // Those per-command deadlines SUM, though, and a large closure can sum past
  // the whole-call ceiling the brief welds on (600s by default) — the outer
  // shell kill then discards the report entirely. So the loop below runs
  // against a whole-call budget that EVERY phase (install, builds, tests)
  // spends from: each command gets the smaller of its own deadline and what
  // remains. A suite killed at the budget boundary is a timeout — already
  // framed as infrastructure — and a partial attempt is signal where a
  // never-attempted suite is none. Below the floor an attempt cannot even
  // boot npm, so the suite goes to notRun instead of manufacturing a fake
  // timeout. A partial report is signal; a discarded one is the "71
  // timeouts, nothing verified" failure this command exists to end.
  const rootHasTest = !!rootPkg?.scripts.includes('test');
  const testDirs = args.buildOnly
    ? []
    : !testScope
      ? affected // single root: its one package, exactly as before scoping
      : testScope.workspaces;
  const runnable = (dir: string): boolean =>
    dir === '.' ? rootHasTest : !!byDir.get(dir)?.scripts.includes('test');
  // Affected first: the changed workspace's own suite is the highest-value
  // one and must be unstarvable — the dependents are the widening, and the
  // widening is what a budget should trim. (The closure is alphabetical, so
  // without this a `zebra` change would run `alpha`'s suite and starve its
  // own.)
  const affectedSet = new Set(affected);
  const runnableDirs = [
    ...testDirs.filter((d) => affectedSet.has(d) && runnable(d)),
    ...testDirs.filter((d) => !affectedSet.has(d) && runnable(d)),
  ];
  // Suites of packages the budget left UNBUILT cannot run — against artifacts
  // never compiled, their failures would be manufactured, not measured.
  const untestable =
    notBuilt.length > 0
      ? new Set(reverseDependencyClosure(notBuilt, scopeGraph))
      : new Set<string>();
  const notRun: string[] = [];
  const commands = testCommands(root, args, {
    globs,
    singleRoot,
    graph: scopeGraph,
  });
  for (let i = 0; i < runnableDirs.length; i++) {
    const dir = runnableDirs[i];
    if (untestable.has(dir)) {
      notRun.push(dir);
      continue;
    }
    // Selected before the clock is read: the name scan it may run is spent
    // from the budget, and the deadline must be what is left after it.
    const command = commands.commandFor(dir);
    const remaining = remainingMs();
    if (remaining < BUDGET_MIN_ATTEMPT_MS) {
      // Below the floor an "attempt" cannot even boot npm — it would
      // manufacture a fake timeout where an honest notRun says what happened.
      // Unfiltered: an untestable dir the budget also stopped must still
      // leave `testScope.workspaces` (which names what RAN), and no dir at
      // index >= i can already have been pushed.
      notRun.push(...runnableDirs.slice(i));
      break;
    }
    // A suite still gets whatever remains — a partial attempt is signal where
    // a never-attempted suite is none, and the tail of the budget has nowhere
    // better to go. What changes is what a kill at that boundary MEANS: a
    // suite that died on a deadline the budget shortened was not too slow,
    // it was started too late, and `--resume` re-runs it with a full one.
    // Measured on PR #9113: `npm test --workspace="packages/cli"` (real cost
    // 401s) was admitted with 286s of its 300s deadline and killed, and
    // nothing downstream could tell that from a suite that genuinely hangs.
    const deadline = Math.min(perCommandMs, remaining);
    const r = exec(command, root, deadline);
    const clamped = r.timedOut && deadline < perCommandMs;
    results.test.push(clamped ? { ...r, clamped: true } : r);
    if (r.timedOut) results.timedOut.push(r.command);
    if (r.exitCode !== 0) results.ok = false;
  }
  const related = relatedDirs(results.test);
  if (related.length > 0) results.relatedTests = related;
  // Only a suite that RAN can say why it ran whole: a call whose budget
  // stopped before the first suite scheduled them and ran none.
  const whole =
    results.test.length > 0 ? commands.wholeReason(runnableDirs) : undefined;
  if (whole) results.wholeSuiteReason = whole;
  // Nothing narrowed although a suite could have: name the gate that stopped
  // it, or a deadline overrun reads as infrastructure with no actionable knob.
  const notNarrowed =
    results.test.length > 0 && related.length === 0
      ? commands.bailReason(runnableDirs)
      : undefined;

  // The test phase ran NOTHING and left work behind: stamp it. A single-root
  // run in this state writes no testScope and keeps ok: true (the build
  // passed), so the stamp is the only structural evidence separating "ended
  // before its test phase" from "completed with no suite to run" — the
  // resume split reads it, and without it a --resume certified the one
  // existing suite as finished (multi-root runs carry the same fact in
  // testScope.notRun; the stamp is simply the phase-level truth either way).
  if (results.test.length === 0 && notRun.length > 0) {
    results.endedBeforeTests = true;
  }
  // A budget stop is STRUCTURAL, not just prose: `testScope.workspaces` is
  // documented (and quoted by the agent's brief) as exactly the suites that
  // ran, so the trimmed suites leave it, and `notRun` names them. Sorted, so
  // both fields are stable and comparable.
  notRun.sort();
  const partialNote =
    [
      notBuilt.length > 0
        ? `the build phase reached the whole-call budget — not built: ` +
          notBuilt.join(', ')
        : '',
      notRun.length > 0
        ? `the whole-call budget (${Math.round(callBudgetMs / 1000)}s) was ` +
          `spent with ${notRun.length} suite(s) still to run — not run: ` +
          notRun.join(', ')
        : '',
    ]
      .filter(Boolean)
      .join('; ') || undefined;
  if (testScope && partialNote) {
    const ran = testScope.workspaces.filter((d) => !notRun.includes(d));
    testScope = {
      workspaces: ran,
      ...(notRun.length > 0 ? { notRun } : {}),
      caveat: testScope.caveat
        ? `${testScope.caveat}; ${partialNote}`
        : partialNote,
      // The machine-readable half: the scope's own caveat, without the
      // budget clause just appended — what a continuation carries through
      // untouched instead of re-parsing the joined prose (see TestScope).
      liveCaveat: testScope.caveat ?? '',
    };
  }
  // No partialNote: nothing machine-appended, so `liveCaveat` is deliberately
  // NOT recorded — its absence tells a continuation the whole caveat is live,
  // and a clean report stays exactly the shape it always was.

  // The scope was executed — only now may the report carry it. Every return
  // between the initializer and here ran zero test commands and must not
  // claim a scoping decision; the one exception, the nothing-to-run answer
  // above, carries the scope precisely because the empty scope IS the answer.
  if (testScope) results.testScope = testScope;

  // Structural, not a content match: a PR-authored path can contain any text.
  let caveatAppended = false;
  if (!results.note) {
    const failed = [...results.build, ...results.test].filter(
      (r) => r.exitCode !== 0,
    );
    // A timeout is a failure (its exitCode is null), but it is NOT a defect in the
    // diff, and the note must not tell the agent to correlate it with one — the
    // brief says timeouts are infrastructure, and an agent trusts the data over its
    // instructions. So a test that runs out of time gets the same infrastructure
    // framing the build-timeout path already gives, not the "a failure is a Critical"
    // message meant for a real compile/assertion failure.
    const realFailures = failed.filter((r) => !r.timedOut);
    if (results.ok) {
      // The tests sentence names the scope, because it is the agent's report
      // that has to be able to say what was and was not run: a scoped run
      // names its suites, and a caveat says what the scope may miss.
      let testsClause: string;
      if (args.buildOnly) {
        testsClause = '. Tests were not run (build-only).';
      } else if (!testScope) {
        testsClause =
          results.test.length === 0
            ? notRun.length > 0
              ? // The loop pushed the suite to notRun: the script exists.
                ', but the whole-call budget was spent before any suite could run.'
              : ', but the package defines no test script, so no tests ran.'
            : ' and ran the tests of the changed ones. Everything passed.';
      } else if (testScope.workspaces.length === 0) {
        testsClause = testScope.notRun?.length
          ? ', but the whole-call budget was spent before any suite could run.'
          : ', but no workspace in scope defines a test script, so no tests ran.';
      } else {
        // The scoped list is filtered to dependents WITH a test script; a
        // build-only dependent is built but never tested, so the note must
        // not claim every declared dependent was covered.
        testsClause =
          ` and ran the tests scoped to ${testScope.workspaces.join(', ')} — ` +
          'the changed workspaces and every workspace declared to depend on ' +
          'them that defines a test script. Everything passed.';
      }
      testsClause +=
        relatedTestsSentence(results.test) +
        wholeSuiteSentence(results.wholeSuiteReason) +
        narrowNoneSentence(notNarrowed);
      if (testScope?.caveat) {
        testsClause += ` Caveat: ${testScope.caveat}.`;
        caveatAppended = true;
      }
      // The root is not a workspace: count it separately, or a 22-member repo
      // reports "of 23" — a number in a report whose thesis is honest numbers.
      // (A single-root repo's one package IS '.', and counts as the one.)
      const builtWorkspaces = results.buildSet.filter(
        (d) => singleRoot || d !== '.',
      ).length;
      const rootSuffix =
        !singleRoot && results.buildSet.includes('.') && !rootBuildSkipped
          ? ' (plus the root package)'
          : '';
      results.note =
        `Built ${builtWorkspaces} of ${packages.length} workspaces${rootSuffix} (the ${affected.length} the ` +
        `diff changes, plus what they compile against${
          widened.size
            ? `, plus ${[...widened].join(', ')} the compiler asked for`
            : ''
        })${testsClause}`;
    } else if (realFailures.length === 0) {
      results.note =
        `${failed.length} command(s) ran out of time (${deadlineSecs(failed[0])}s). A timeout is an ` +
        'infrastructure result, not a defect in the diff — report it as informational.';
    } else {
      // A memory death is not a timeout and not, by itself, a defect either:
      // it gets its own sentence, as the build phase gives it one.
      results.note = [
        ...failureSentences(realFailures),
        failed.length > realFailures.length
          ? '(Commands that timed out are infrastructure, not findings.)'
          : '',
      ]
        .filter(Boolean)
        .join(' ');
    }
    // The ok branch says it inside its tests clause, ahead of the caveat.
    if (!results.ok) {
      results.note +=
        relatedTestsSentence(results.test) +
        wholeSuiteSentence(results.wholeSuiteReason) +
        narrowNoneSentence(notNarrowed);
    }
  }

  // A failure note must carry the caveat too — the note is what the brief
  // renders first, and "a test failed AND the budget dropped suites" must not
  // read as a plain failure. (The ok branch already appended it above.) The
  // decision is the boolean, not a search of prose: the whole-suite reason
  // interpolates a PR-authored path, which may itself contain "Caveat:".
  if (results.testScope?.caveat && !caveatAppended) {
    results.note += ` Caveat: ${results.testScope.caveat}.`;
  }

  // Single-root repos carry no testScope, so a budget stop is disclosed on
  // the note itself. (With a scope, the caveat above already says it.)
  if (partialNote && !results.testScope) {
    results.note = results.note
      ? `${results.note} ${partialNote}.`
      : partialNote;
  }

  discloseRootSkip();

  // The build and test results below are real, and the install failure is
  // not a finding about this PR. (A `prepare` script that builds the whole
  // project, as this repo's does, fails on any pre-existing error anywhere
  // in it.)
  frameInstallFailure();
  return results;
}

export const npmToolchainAdapter: ReviewToolchainAdapter = {
  // A root package.json alone is not an npm build project — docs sites, husky,
  // and lint configs put one in Java repos. Apply only when runNpmToolchain can
  // actually scope something: MODELED workspaces that resolve to at least one
  // package, or a root build/test script. Mirroring the run-side gate here
  // matters at mixed roots: an unmodeled-glob declaration (`packages/**`,
  // `foo-*`) or a zero-package glob used to apply npm anyway, block a second
  // adapter's selection, and drop the repo to the very `unsupported` handoff
  // this guard exists to prevent — even though npm.run would immediately
  // concede unsupported and the other adapter alone would have succeeded.
  // When ZERO adapters
  // apply at an npm-shaped root, runBuildTest delegates here anyway so the
  // report carries runNpmToolchain's precise handoff note (the unmodeled-glob
  // gate below is that diagnostic path, not dead code).
  applies: (root) => {
    const globs = readWorkspaceGlobs(root);
    if (globs.length > 0) {
      return (
        !hasUnmodeledWorkspaceGlob(globs) &&
        readWorkspacePackages(root).packages.length > 0
      );
    }
    return readRootPackage(root) !== null;
  },
  run: runNpmToolchain,
};
