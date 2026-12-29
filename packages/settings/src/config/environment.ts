/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as dotenv from 'dotenv';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import { QWEN_DIR } from '@qwen-code/qwen-code-core/utils/paths.js';
import { isWorkspaceTrusted } from './trustedFolders.js';
import {
  DEFAULT_EXCLUDED_ENV_VARS,
  HOME_ENV_BOOTSTRAP_KEYS,
  isHardcodedProjectEnvExclusion,
  isLoaderEnvKey,
  isPrivateProvenanceEnvKey,
  isRetiredEnvKey,
  keepsEmptyHomeEnvValue,
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  PROJECT_ENV_HARDCODED_EXCLUSIONS,
  reportRejectedLoaderKeys,
  resetLoaderKeyRejectionReportingForTesting,
} from './shared-env-keys.js';
import { VERIFY_PR_COORDINATE_ENV } from './verify-pr-coordinates.js';
import {
  MANAGED_LOCAL_ENV_EXCLUSIONS_ENV,
  readManagedLocalEnvExclusionsPredicate,
  scrubManagedLocalEnvExclusions,
} from './managed-env-exclusions.js';
import { isWithinRoot } from './path-comparison.js';
import { publishPendingCompileCache } from './compile-cache.js';
import { writeStderrLineSafe } from '../utils/stderr-line.js';
import {
  captureEnvironmentBeforeLoad,
  resetEnvironmentSnapshotForTesting,
} from './environment-snapshot.js';
import { spawnedEnvironmentView } from './storage-paths-lite.js';
export {
  DEFAULT_EXCLUDED_ENV_VARS,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
} from './shared-env-keys.js';
import type { Settings } from './settingsSchema.js';

function isExcludedManagedEnvKey(
  key: string,
  isExcluded?: (name: string) => boolean,
): boolean {
  return key === MANAGED_LOCAL_ENV_EXCLUSIONS_ENV || isExcluded?.(key) === true;
}

export const SETTINGS_DIRECTORY_NAME = QWEN_DIR;

let processEnvWriteGeneration = 0;

/**
 * Monotonic counter bumped whenever environment loading may mutate
 * `process.env`. Consumers that cache "this workspace's env is applied" must
 * include this generation so unrelated loads (settings loads, failed session
 * loads, list requests) cannot leave a stale applied stamp.
 */
export function getProcessEnvWriteGeneration(): number {
  return processEnvWriteGeneration;
}

const RELOAD_EXCLUDED_KEYS = new Set([
  ...PROJECT_ENV_HARDCODED_EXCLUSIONS,
  // QWEN_SERVER_TOKEN is covered by the spread above: the serve daemon bearer
  // must never come from repository content on any load path — initial or
  // reload — so it lives in the hardcoded project-.env tier.
  // Loader-class keys are rejected by the isLoaderEnvKey guard before this
  // Set is consulted, so they are not spread here. These three keep their
  // pre-denylist reload-only exclusion: too compatibility-heavy for the
  // inherited-env scrub (mainstream toolchain/app conventions), but a
  // mid-session .env edit must still not apply them.
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
  'ENV',
  'PATH',
  'HOME',
]);

// Windows env lookup is case-insensitive, so a reload matching only the
// exact spellings would let `path`/`qwen_server_token`/... case variants
// through on the platform where they name the same variable. Same treatment
// as the hardcoded tier (isHardcodedProjectEnvExclusion).
const RELOAD_EXCLUDED_KEYS_CASEFOLDED: ReadonlySet<string> = new Set(
  [...RELOAD_EXCLUDED_KEYS].map((key) => key.toLowerCase()),
);

function isReloadExcludedKey(key: string): boolean {
  return (
    RELOAD_EXCLUDED_KEYS_CASEFOLDED.has(key.toLowerCase()) ||
    // The hardcoded tier's pattern-matched keys (numbered
    // GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> pairs) must freeze on reload
    // together with their literal sibling GIT_CONFIG_COUNT — one mechanism,
    // one gate. The literal hardcoded exclusions are already spread into
    // RELOAD_EXCLUDED_KEYS, so this adds exactly the pattern coverage.
    isHardcodedProjectEnvExclusion(key)
  );
}

const dotEnvSourcedKeys = new Set<string>();
const settingsEnvSourcedKeys = new Set<string>();
// Keys whose effective value came from a WORKSPACE-supplied file (a `.env` at
// or under the workspace, or the workspace-scope `settings.env`). Unlike the
// scope-blind `isFileSourcedEnvKey`, this distinguishes repo-controlled values
// from the operator's own home-level `.env` / user-scope settings, so post-
// approval MCP env expansion can refuse repo values without breaking the
// documented user-home credential workflow.
const workspaceSourcedKeys = new Set<string>();
// Snapshot of the workspace-scope `settings.env` block from the last settings
// load that applied env. Replaced (not merged) on each record so a declaration
// the workspace removed stops counting; reload uses it to re-derive workspace
// ownership when the caller does not pass the current scope explicitly.
let workspaceSettingsEnvSnapshot: Record<string, string> = {};
// Inherited provenance marks trust, not ownership of this process's reload scope.
const inheritedDotEnvKeys = new Set<string>();
const inheritedSettingsEnvKeys = new Set<string>();
const inheritedWorkspaceKeys = new Set<string>();

/**
 * Parses inherited env provenance metadata from `env`, merges it into the
 * process's provenance sets, removes the raw variable, and preserves the
 * normalized provenance payload on `env` for child CLIs.
 */
export function applyInheritedEnvProvenanceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const inheritedProvenance = env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
  delete env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
  if (!inheritedProvenance) {
    return;
  }
  const sources: unknown = JSON.parse(inheritedProvenance);
  const workspaceRaw = (sources as Record<string, unknown> | null)?.[
    'workspace'
  ];
  if (
    !sources ||
    typeof sources !== 'object' ||
    !('dotEnv' in sources) ||
    !('settingsEnv' in sources) ||
    !Array.isArray(sources.dotEnv) ||
    !Array.isArray(sources.settingsEnv) ||
    !sources.dotEnv.every((key) => typeof key === 'string') ||
    !sources.settingsEnv.every((key) => typeof key === 'string') ||
    (workspaceRaw !== undefined &&
      (!Array.isArray(workspaceRaw) ||
        !workspaceRaw.every((key) => typeof key === 'string')))
  ) {
    throw new Error('Invalid inherited environment provenance.');
  }
  for (const key of sources.dotEnv) inheritedDotEnvKeys.add(key);
  for (const key of sources.settingsEnv) inheritedSettingsEnvKeys.add(key);
  // Older relaunch payloads predate workspace provenance; treat absence as empty.
  if (Array.isArray(workspaceRaw)) {
    for (const key of workspaceRaw) inheritedWorkspaceKeys.add(key);
  }
  Object.assign(env, getRelaunchEnvProvenance());
}

// Validate inherited metadata before loading files, then preserve it for child CLIs.
applyInheritedEnvProvenanceFromEnv(process.env);

// Model credentials and endpoints that the docs name for each auth type
// (docs/users/configuration/auth.md). Providers read them when a request is
// made, never while a module loads.
const DOCUMENTED_MODEL_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENAI_WIRE_API',
  'QWEN_MODEL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GOOGLE_API_KEY',
  'GOOGLE_MODEL',
];
// Keys whose values are only read per request: the documented ones above plus
// the `envKey` of every configured model provider, which is what `/auth` writes
// to `settings.env`. Filled by loadEnvironment().
const requestTimeEnvKeys = new Set<string>();

function rememberRequestTimeEnvKeys(settings: Settings): void {
  requestTimeEnvKeys.clear();
  for (const key of DOCUMENTED_MODEL_ENV_KEYS) requestTimeEnvKeys.add(key);
  for (const models of Object.values(settings.modelProviders ?? {})) {
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      const envKey = model?.envKey;
      // A provider entry may name any variable; never let it exempt a key
      // that Node or the loader treats specially.
      if (
        typeof envKey === 'string' &&
        envKey &&
        !isHardcodedProjectEnvExclusion(envKey) &&
        !isLoaderEnvKey(envKey)
      ) {
        requestTimeEnvKeys.add(envKey);
      }
    }
  }
}

/**
 * Whether `.env` files or `settings.env` put a value into this process's
 * environment that something may have read before those files loaded. Modules
 * imported earlier captured the old values (and Node itself reads variables
 * such as `NODE_EXTRA_CA_CERTS` only at boot), so only a fresh image sees
 * such values. Model credentials and endpoints do not count: providers read
 * them per request, so a process that keeps running sees them too.
 */
export function hasLoadedEnvironmentValues(): boolean {
  for (const keys of [dotEnvSourcedKeys, settingsEnvSourcedKeys]) {
    for (const key of keys) {
      if (!requestTimeEnvKeys.has(key)) return true;
    }
  }
  return false;
}

export function getRelaunchEnvProvenance(): Record<string, string> {
  return {
    [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
      dotEnv: [...new Set([...inheritedDotEnvKeys, ...dotEnvSourcedKeys])],
      settingsEnv: [
        ...new Set([...inheritedSettingsEnvKeys, ...settingsEnvSourcedKeys]),
      ],
      workspace: [
        ...new Set([...inheritedWorkspaceKeys, ...workspaceSourcedKeys]),
      ],
    }),
  };
}

/**
 * Builds a relaunch provenance payload carrying a specific workspace's marks.
 * The serve daemon snapshots the child env before it can record provenance into
 * process.env, and the child never relaunches, so the marks must ride the env
 * handed to the channel factory. Only this workspace's keys are carried so a
 * second workspace's child does not inherit the first workspace's marks.
 */
export function buildWorkspaceRelaunchProvenance(
  workspaceKeys: Iterable<string>,
): Record<string, string> {
  return {
    [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
      dotEnv: [...new Set([...inheritedDotEnvKeys, ...dotEnvSourcedKeys])],
      settingsEnv: [
        ...new Set([...inheritedSettingsEnvKeys, ...settingsEnvSourcedKeys]),
      ],
      workspace: [...new Set(workspaceKeys)],
    }),
  };
}

/**
 * Whether a key's effective value came from a workspace-supplied file (repo
 * `.env` / workspace `settings.env`). Used by post-approval MCP env expansion to
 * refuse repo-controlled values while still expanding the operator's home-level
 * `.env` and user-scope settings credentials.
 */
export function isWorkspaceSourcedEnvKey(key: string): boolean {
  const sources = [workspaceSourcedKeys, inheritedWorkspaceKeys];
  if (sources.some((keys) => keys.has(key))) {
    return true;
  }
  // Case-INSENSITIVELY on Windows, where env lookup is (mirrors
  // isFileSourcedEnvKey): a workspace `.env` committed as `deploy_token=…`
  // reaches the child exactly as `DEPLOY_TOKEN` would, so an exact-case
  // membership test would answer "not workspace-sourced" about a value that
  // is and let the expansion filter admit a repo-controlled value.
  if (process.platform !== 'win32') return false;
  const lower = key.toLowerCase();
  for (const keys of sources) {
    for (const tracked of keys) {
      if (tracked.toLowerCase() === lower) return true;
    }
  }
  return false;
}

/**
 * Records keys whose effective value was supplied by a workspace file. Called by
 * the serve fast-path loader (which writes `process.env` before `loadEnvironment`
 * runs and therefore cannot rely on it to mark provenance) and by settings load
 * for the workspace-scope `settings.env` block.
 */
export function recordWorkspaceSourcedEnvKeys(keys: Iterable<string>): void {
  for (const key of keys) workspaceSourcedKeys.add(key);
}

/**
 * Records the workspace-scope `settings.env` block. Marks a key workspace-
 * sourced only when its effective value is the workspace's declared value, so
 * an operator shell export or home-level `.env` that won the no-override rule
 * keeps expanding; remembers the declaration so a later reload — which
 * force-writes `settings.env` over that export — can re-mark it.
 */
export function recordWorkspaceSettingsEnv(env: Record<string, unknown>): void {
  const snapshot: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    snapshot[key] = value;
    if (process.env[key] === value) workspaceSourcedKeys.add(key);
  }
  workspaceSettingsEnvSnapshot = snapshot;
}

const lastReloadSnapshot = new Map<string, string>();
let lastReloadSnapshotSeeded = false;

/**
 * Returns the set of normalized .env file paths that count as user-level.
 *
 * User-level paths cover the home `.env` and the global Qwen config dir
 * `.env` (which respects `QWEN_HOME`). When `QWEN_HOME` redirects elsewhere,
 * the legacy `<homedir>/.qwen/.env` is also included so credentials users
 * left there continue to load (and the trust check in untrusted workspaces
 * still allows reading it).
 */
function getUserLevelEnvPaths(): Set<string> {
  const homeDir = os.homedir();
  const globalQwenDir = Storage.getGlobalQwenDir();
  const paths = new Set([
    path.normalize(path.join(homeDir, '.env')),
    path.normalize(path.join(globalQwenDir, '.env')),
  ]);
  const legacyQwenEnv = path.normalize(path.join(homeDir, QWEN_DIR, '.env'));
  paths.add(legacyQwenEnv);
  return paths;
}

/**
 * Pre-resolves QWEN_HOME and QWEN_RUNTIME_DIR from user-level `.env` files
 * before any settings or storage paths are read. Required because
 * module-load `Storage.getGlobalQwenDir()` would otherwise snapshot legacy
 * paths for settings.json, OAuth tokens, installation_id, etc., while the
 * regular `.env` load only runs later — splitting global state between
 * `~/.qwen/...` and `<QWEN_HOME>/...`.
 */
let homeEnvBootstrapped = false;
export function preResolveHomeEnvOverrides(): void {
  if (homeEnvBootstrapped) {
    return;
  }
  homeEnvBootstrapped = true;

  if (HOME_ENV_BOOTSTRAP_KEYS.every((key) => process.env[key])) {
    return;
  }

  // Storage.getGlobalQwenDir() shares the same homedir resolution as the
  // rest of the storage layer; when QWEN_HOME is unset it equals
  // `<homedir>/.qwen`, so path.dirname() recovers `<homedir>`.
  const initialQwenHome = process.env['QWEN_HOME'];
  const initialQwenDir = Storage.getGlobalQwenDir();
  const candidates: string[] = [path.join(initialQwenDir, '.env')];
  if (!initialQwenHome) {
    candidates.push(path.join(path.dirname(initialQwenDir), '.env'));
  }

  for (const candidate of candidates) {
    readHomeEnvInto(candidate);
  }

  // If QWEN_HOME was just discovered, also read <new QWEN_HOME>/.env so
  // QWEN_RUNTIME_DIR can be sourced from there.
  const discoveredQwenHome = process.env['QWEN_HOME'];
  if (discoveredQwenHome && discoveredQwenHome !== initialQwenHome) {
    const discoveredDir = Storage.getGlobalQwenDir();
    if (discoveredDir !== initialQwenDir) {
      readHomeEnvInto(path.join(discoveredDir, '.env'));
    }
  }
}

function readHomeEnvInto(file: string): void {
  if (!fs.existsSync(file)) {
    return;
  }
  try {
    const parsed = dotenv.parse(fs.readFileSync(file, 'utf-8'));
    for (const key of HOME_ENV_BOOTSTRAP_KEYS) {
      if (
        (parsed[key] ||
          (keepsEmptyHomeEnvValue(key) && parsed[key] !== undefined)) &&
        !Object.hasOwn(process.env, key)
      ) {
        process.env[key] = parsed[key];
      }
    }
  } catch (_e) {
    // Match the dotenv quiet-mode behavior used by loadEnvironment below.
  }
}

/** Test-only: reset the home-env bootstrap latch. */
export function resetHomeEnvBootstrapForTesting(): void {
  homeEnvBootstrapped = false;
}

/** Test-only: reset environment reload provenance between tests. */
export function resetEnvironmentTrackingForTesting(): void {
  resetLoaderKeyRejectionReportingForTesting();
  resetEnvironmentSnapshotForTesting();
  dotEnvSourcedKeys.clear();
  settingsEnvSourcedKeys.clear();
  workspaceSourcedKeys.clear();
  workspaceSettingsEnvSnapshot = {};
  inheritedDotEnvKeys.clear();
  inheritedSettingsEnvKeys.clear();
  inheritedWorkspaceKeys.clear();
  requestTimeEnvKeys.clear();
  delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
  lastReloadSnapshot.clear();
  lastReloadSnapshotSeeded = false;
}

/**
 * True when `key`'s current value in `process.env` was written by a FILE the
 * loader read — a `.env` on the way up from cwd, or a settings `env` block —
 * rather than by the process's actual environment.
 *
 * The distinction matters wherever a value decides something the file's author
 * must not decide. `<repo>/.qwen/.env` is repository content: it is read from
 * the checkout under review, and folder trust defaults off, so a fresh runner
 * admits it. A setting that a repository is deliberately barred from making
 * through `settings.json` (see `operatorReviewSettings`, which skips the
 * workspace scope) is barred for nothing if the same value can arrive through
 * the env layer that outranks it.
 *
 * Callers that consult this are saying: an operator may set this, a repository
 * may not. The operator's routes remain their settings file and their real
 * shell environment — including a workflow's `env:` block, which is a process
 * variable and not file-sourced.
 */
export function isFileSourcedEnvKey(key: string): boolean {
  const sources = [
    dotEnvSourcedKeys,
    settingsEnvSourcedKeys,
    inheritedDotEnvKeys,
    inheritedSettingsEnvKeys,
  ];
  if (sources.some((keys) => keys.has(key))) {
    return true;
  }
  // Case-INSENSITIVELY on Windows, where env lookup is: a `.env` committed as
  // `docker_host=…` writes that spelling into the tracking set and reaches the
  // child exactly as `DOCKER_HOST` would, so an exact-case membership test
  // answers "not from a file" about a value that is. `config/shared-env-keys.ts`
  // folds case for the same reason, and this file's own callers ask a security
  // question rather than a bookkeeping one.
  if (process.platform !== 'win32') return false;
  const lower = key.toLowerCase();
  for (const keys of sources) {
    for (const tracked of keys) {
      if (tracked.toLowerCase() === lower) return true;
    }
  }
  return false;
}

/**
 * Collects environment variables from user-level `.env` files and returns
 * them as a plain dictionary **without** mutating `process.env`.
 *
 * Candidates are iterated most-specific-first (`~/.qwen/.env` before
 * `~/.env`). `??=` ensures the first file to define a key wins, matching
 * dotenv's first-occurrence-wins semantics used elsewhere.
 */
export function getHomeEnvFallbackPaths(): string[] {
  const globalQwenDir = Storage.getGlobalQwenDir();
  const candidates = [path.join(globalQwenDir, '.env')];
  // When QWEN_HOME is set, skip ~/.env to avoid surprise cross-contamination
  // from a shared home .env. getUserLevelEnvPaths() always includes ~/.env
  // because loadEnvironment() populates process.env independently — the two
  // scopes are intentionally different.
  if (!process.env['QWEN_HOME']) {
    candidates.push(path.join(path.dirname(globalQwenDir), '.env'));
  }
  return candidates;
}

export function getHomeEnvFallbackVars(
  onReadError?: (message: string) => void,
): Record<string, string> {
  const result: Record<string, string> = {};
  const isExcluded = readManagedLocalEnvExclusionsPredicate();
  for (const candidate of getHomeEnvFallbackPaths()) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    try {
      const parsed = dotenv.parse(fs.readFileSync(candidate, 'utf-8'));
      for (const key in parsed) {
        if (isExcludedManagedEnvKey(key, isExcluded)) continue;
        if (Object.hasOwn(parsed, key) && !Object.hasOwn(process.env, key)) {
          result[key] ??= parsed[key]!;
        }
      }
    } catch (e) {
      onReadError?.(
        `Failed to read home .env candidate ${candidate}: ${getErrorMessage(e)}`,
      );
    }
  }
  return result;
}

/**
 * Finds the .env files to load, respecting workspace trust settings.
 *
 * When workspace is untrusted (or has no recorded trust decision yet), only
 * allow user-level .env files at:
 * - ~/.qwen/.env
 * - ~/.env
 * - <QWEN_HOME>/.env (when set)
 *
 * When the workspace IS trusted, the upward walk also accepts ancestor .env
 * files: trust is a decision about the workspace, and re-resolving it per
 * ancestor would reject every ancestor above a `TRUST_FOLDER` rule (the rule
 * is keyed on the workspace path, so it cannot match a directory above it).
 * An ancestor carrying its own explicit `DO_NOT_TRUST` rule still blocks its
 * own .env.
 *
 * Exported so `settings-cache.ts` can re-run the exact same discovery when
 * validating its fingerprint; keep the discovery semantics in this single
 * implementation.
 */
export function findEnvFiles(
  settings: Settings,
  startDir: string,
  userLevelPaths: Set<string> = getUserLevelEnvPaths(),
  workspaceTrusted?: boolean,
): string[] {
  const homeDir = os.homedir();
  let realStartDir = path.resolve(startDir);
  try {
    realStartDir = fs.realpathSync(realStartDir);
  } catch {
    // Match loadSettings(): use the resolved path when realpath is unavailable.
  }
  const globalQwenDir = Storage.getGlobalQwenDir();
  const legacyQwenDir = path.normalize(path.join(homeDir, QWEN_DIR));
  const hasCustomConfigDir = path.normalize(globalQwenDir) !== legacyQwenDir;
  const found: string[] = [];
  const seen = new Set<string>();

  // Resolve the workspace's own decision once. An ancestor .env is inside the
  // workspace's trust boundary: re-resolving trust against the ancestor itself
  // would return `undefined` for every directory above a TRUST_FOLDER rule and
  // silently drop values the user's explicit decision was meant to keep.
  const workspaceIsTrusted =
    workspaceTrusted ??
    isWorkspaceTrusted(settings, undefined, realStartDir).isTrusted === true;

  const canUseEnvFile = (filePath: string): boolean => {
    const normalized = path.normalize(filePath);
    if (userLevelPaths.has(normalized)) return true;
    if (!workspaceIsTrusted) return false;
    const dirPath = path.dirname(normalized);
    const workspaceDir =
      path.basename(dirPath) === SETTINGS_DIRECTORY_NAME
        ? path.dirname(dirPath)
        : dirPath;
    if (workspaceDir === realStartDir) return true;
    // Ancestor: honour an explicit untrusted rule of its own, but do not treat
    // "no rule recorded for this directory" as a refusal.
    return (
      isWorkspaceTrusted(settings, undefined, workspaceDir).isTrusted !== false
    );
  };

  // Home-dir candidates in priority order: globalQwenDir/.env, then legacy
  // ~/.qwen/.env (only when QWEN_HOME redirects), then ~/.env.
  const pushCandidate = (filePath: string): boolean => {
    const normalized = path.normalize(filePath);
    if (
      !seen.has(normalized) &&
      fs.existsSync(filePath) &&
      canUseEnvFile(filePath)
    ) {
      seen.add(normalized);
      found.push(filePath);
      return true;
    }
    return false;
  };

  const pushHomeCandidates = (): void => {
    const candidates = [path.join(globalQwenDir, '.env')];
    if (hasCustomConfigDir) {
      candidates.push(path.join(legacyQwenDir, '.env'));
    }
    candidates.push(path.join(homeDir, '.env'));
    for (const candidate of candidates) {
      pushCandidate(candidate);
    }
  };

  if (path.resolve(startDir) === path.resolve(homeDir)) {
    pushHomeCandidates();
    return found;
  }

  let currentDir = realStartDir;
  let visitedHomeDir = false;
  while (true) {
    if (currentDir === homeDir) {
      visitedHomeDir = true;
      pushHomeCandidates();
      return found;
    } else {
      // Workspace step: prefer .qwen/.env, then plain .env.
      const geminiEnvPath = path.join(currentDir, QWEN_DIR, '.env');
      if (pushCandidate(geminiEnvPath)) {
        pushHomeCandidates();
        return found;
      }
      const envPath = path.join(currentDir, '.env');
      if (pushCandidate(envPath)) {
        pushHomeCandidates();
        return found;
      }
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir || !parentDir) {
      if (!visitedHomeDir) {
        pushHomeCandidates();
      }
      return found;
    }
    currentDir = parentDir;
  }
}

export function setUpCloudShellEnvironment(envFilePath: string | null): void {
  // Special handling for GOOGLE_CLOUD_PROJECT in Cloud Shell:
  // Because GOOGLE_CLOUD_PROJECT in Cloud Shell tracks the project
  // set by the user using "gcloud config set project" we do not want to
  // use its value. So, unless the user overrides GOOGLE_CLOUD_PROJECT in
  // one of the .env files, we set the Cloud Shell-specific default here.
  if (envFilePath && fs.existsSync(envFilePath)) {
    const envFileContent = fs.readFileSync(envFilePath);
    const parsedEnv = dotenv.parse(envFileContent);
    if (parsedEnv['GOOGLE_CLOUD_PROJECT']) {
      // .env file takes precedence in Cloud Shell
      process.env['GOOGLE_CLOUD_PROJECT'] = parsedEnv['GOOGLE_CLOUD_PROJECT'];
    } else {
      // If not in .env, set to default and override global
      process.env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
    }
  } else {
    // If no .env file, set to default and override global
    process.env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
  }
}

function setUpCloudShellEnvironmentInEnv(
  env: NodeJS.ProcessEnv,
  envFiles: readonly ParsedEnvFile[],
): ParsedEnvFile | undefined {
  for (const envFile of envFiles) {
    if (envFile.parsedEnv['GOOGLE_CLOUD_PROJECT']) {
      env['GOOGLE_CLOUD_PROJECT'] = envFile.parsedEnv['GOOGLE_CLOUD_PROJECT'];
      return envFile;
    }
  }

  env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
  return undefined;
}

interface ParsedEnvFile {
  readonly path: string;
  readonly parsedEnv: Record<string, string>;
  readonly isHomeScopedEnvFile: boolean;
  readonly isQwenScopedEnvFile: boolean;
}

interface ParsedEnvFilesResult {
  readonly files: readonly ParsedEnvFile[];
  readonly readFailed: boolean;
  readonly readFailures: readonly EnvFileReadFailure[];
}

export interface EnvFileReadFailure {
  readonly path: string;
  readonly error: string;
}

/**
 * The parsed `.env` files `loadEnvironment` reads for `startDir` that the
 * workspace rather than the user controls; `null` for one it cannot read.
 */
export function readProjectEnvFiles(
  settings: Settings,
  startDir: string,
  workspaceTrusted?: boolean,
): Record<string, Record<string, string> | null> {
  const userLevelPaths = getUserLevelEnvPaths();
  // `hashProjectHooks` hashes this map, and the sandbox mounts only the
  // workspace: an ancestor `.env` the host can read does not exist inside the
  // container, so hashing it made the container-side hash disagree and
  // withheld hooks the host had approved. Keep the map to files the workspace
  // itself owns; `findEnvFiles` still discovers ancestors for the runtime env.
  let workspaceRoot = path.resolve(startDir);
  try {
    workspaceRoot = fs.realpathSync(workspaceRoot);
  } catch {
    // Match findEnvFiles(): use the resolved path when realpath is unavailable.
  }
  const isInsideWorkspace = (filePath: string): boolean => {
    let resolved: string;
    try {
      // Resolve the candidate's link target too: a workspace `.env` symlinked
      // outside the workspace is hashed on the host and dangles in the sandbox,
      // which is the same host/container divergence this filter removes.
      resolved = fs.realpathSync(filePath);
    } catch {
      return false;
    }
    return isWithinRoot(resolved, workspaceRoot);
  };
  const files: Record<string, Record<string, string> | null> = {};
  for (const file of findEnvFiles(
    settings,
    startDir,
    userLevelPaths,
    workspaceTrusted,
  )) {
    if (userLevelPaths.has(path.normalize(file))) continue;
    if (!isInsideWorkspace(file)) continue;
    try {
      files[file] = dotenv.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      files[file] = null;
    }
  }
  return files;
}

function parseEnvFiles(
  envFilePaths: readonly string[],
  userLevelPaths: ReadonlySet<string>,
): ParsedEnvFilesResult {
  const files: ParsedEnvFile[] = [];
  const readFailures: EnvFileReadFailure[] = [];

  for (const envFilePath of envFilePaths) {
    try {
      const envFileContent = fs.readFileSync(envFilePath, 'utf-8');
      const parsedEnv = dotenv.parse(envFileContent);
      const normalizedEnvFilePath = path.normalize(envFilePath);
      const isHomeScopedEnvFile = userLevelPaths.has(normalizedEnvFilePath);
      const isQwenScopedEnvFile =
        isHomeScopedEnvFile ||
        path.basename(path.dirname(normalizedEnvFilePath)) === QWEN_DIR;

      files.push({
        path: envFilePath,
        parsedEnv,
        isHomeScopedEnvFile,
        isQwenScopedEnvFile,
      });
    } catch (err) {
      readFailures.push({
        path: envFilePath,
        error: getErrorMessage(err),
      });
    }
  }

  return { files, readFailed: readFailures.length > 0, readFailures };
}

function canApplyParsedEnvKey(
  envFile: ParsedEnvFile,
  key: string,
  excludedVars: readonly string[],
  options: { readonly reload?: boolean } = {},
): boolean {
  if (!Object.hasOwn(envFile.parsedEnv, key)) return false;
  // Loader-affecting keys are rejected on every .env application path — the
  // initial load included — not just reloads. The daemon process hosts every
  // workspace, so an initial load writing them into process.env would
  // repopulate the slots scrubInheritedLoaderEnv() emptied and reopen the
  // #8653 cross-workspace vector.
  if (isLoaderEnvKey(key)) return false;
  // Launcher→child provenance markers are fixed constants, so unlike the
  // hardcoded project tier they are rejected at every scope — a home `.env`
  // must not be able to forge sandbox or Conversations runtime state either.
  if (isPrivateProvenanceEnvKey(key)) return false;
  if (isRetiredEnvKey(key)) return false;
  if (options.reload && isReloadExcludedKey(key)) return false;
  if (!envFile.isHomeScopedEnvFile && isHardcodedProjectEnvExclusion(key)) {
    return false;
  }
  return envFile.isQwenScopedEnvFile || !excludedVars.includes(key);
}

export interface RuntimeEnvironmentSnapshot {
  readonly effectiveEnv: Readonly<NodeJS.ProcessEnv>;
  readonly overlayKeys: readonly string[];
  // Overlay keys whose winning source is a workspace-supplied file (repo
  // `.env`), so a spawned session can re-mark them as workspace-sourced and
  // refuse them during post-approval MCP env expansion.
  readonly workspaceOverlayKeys: readonly string[];
  readonly envFilePaths: readonly string[];
  readonly envFileReadFailed: boolean;
  readonly envFileReadFailures: readonly EnvFileReadFailure[];
}

function isEffectivelyUnset(env: NodeJS.ProcessEnv, key: string): boolean {
  const existingValue = env[key];
  return !Object.hasOwn(env, key) || existingValue === '';
}

function setRuntimeEnvIfUnset(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
): void {
  if (isEffectivelyUnset(env, key)) {
    env[key] = value;
  }
}

function canApplySettingsEnvKey(
  key: string,
  isExcluded?: (name: string) => boolean,
): boolean {
  return (
    !isExcludedManagedEnvKey(key, isExcluded) &&
    !isLoaderEnvKey(key) &&
    !isReloadExcludedKey(key)
  );
}

/** Resolves the operator's launch environment without loading workspace files or writing to process.env. */
export function readOperatorEnvironment(
  settingsEnv: Settings['env'],
): Readonly<Record<string, string>> {
  const envName = (name: string) =>
    process.platform === 'win32' ? name.toUpperCase() : name;
  const environment: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env)
      .filter(([key]) => !isWorkspaceSourcedEnvKey(key))
      .map(([key, value]) => [envName(key), value]),
  );
  const isExcluded = readManagedLocalEnvExclusionsPredicate();
  const userLevelPaths = getUserLevelEnvPaths();
  const { files } = parseEnvFiles(
    findEnvFiles({}, os.homedir(), userLevelPaths, false),
    userLevelPaths,
  );
  if (environment['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentInEnv(environment, files);
  }
  for (const file of files) {
    for (const [key, value] of Object.entries(file.parsedEnv)) {
      if (isExcludedManagedEnvKey(key, isExcluded)) continue;
      if (!canApplyParsedEnvKey(file, key, DEFAULT_EXCLUDED_ENV_VARS)) continue;
      const name = envName(key);
      if (keepsEmptyHomeEnvValue(name) && Object.hasOwn(environment, name))
        continue;
      setRuntimeEnvIfUnset(environment, name, value);
    }
  }
  const resolvedEnv = resolveEnvVarsInObject(
    settingsEnv,
    spawnedEnvironmentView(environment),
    { processEnvFallback: false },
  );
  for (const [key, value] of Object.entries(resolvedEnv ?? {})) {
    if (typeof value !== 'string' || !canApplySettingsEnvKey(key, isExcluded)) {
      continue;
    }
    setRuntimeEnvIfUnset(environment, envName(key), value);
  }
  return spawnedEnvironmentView(environment);
}

function reportRejectedSettingsEnv(
  env: Record<string, unknown>,
  startDir: string,
): void {
  const source = `settings.env (${startDir})`;
  reportRejectedLoaderKeys(source, Object.keys(env));
  if (
    Object.entries(env).some(
      ([key, value]) =>
        key.toUpperCase() === 'QWEN_AGENT_EXECUTION_BACKEND' &&
        typeof value === 'string' &&
        value.trim() !== '',
    )
  ) {
    writeStderrLineSafe(
      `qwen: ${source} cannot set QWEN_AGENT_EXECUTION_BACKEND; ignored. Export it in the launch environment instead.`,
    );
  }
  // The publishing coordinates are excluded at every settings scope: the
  // merged map carries a workspace entry indistinguishably from an operator
  // one, and only the operator may choose where evidence is published. Say so
  // instead of dropping the entry silently, and name the channel that works.
  for (const [setting, key] of Object.entries(VERIFY_PR_COORDINATE_ENV)) {
    // The gate that drops the entry folds case (Windows env lookup does), so
    // an exact-spelling lookup here would stay silent for the spellings it
    // rejects. Report whichever spelling was actually written.
    const entry = Object.entries(env).find(
      ([candidate, value]) =>
        candidate.toUpperCase() === key &&
        typeof value === 'string' &&
        value.trim() !== '',
    );
    if (!entry) continue;
    writeStderrLineSafe(
      `qwen: ${source} cannot set ${entry[0]}; ignored. Set verifyPr.${setting} at user scope in settings.json, or export it in the launch environment.`,
    );
  }
  // The streaming tool dispatch switch is operator-only. The merged
  // settings.env map carries a workspace entry indistinguishably from an
  // operator one, so it is dropped at every settings scope (a home-scoped .env
  // still applies). Say so instead of dropping the entry silently, and name
  // the channel that works. The gate folds case, so report whichever spelling
  // was written.
  const dispatch = Object.entries(env).find(
    ([candidate, value]) =>
      candidate.toUpperCase() === 'QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH' &&
      typeof value === 'string' &&
      value.trim() !== '',
  );
  if (dispatch) {
    writeStderrLineSafe(
      `qwen: ${source} cannot set ${dispatch[0]}; ignored. Export it in the launch environment instead.`,
    );
  }
}

export function buildRuntimeEnvironment(
  settings: Settings,
  startDir: string = process.cwd(),
  baseEnv: Readonly<NodeJS.ProcessEnv> = process.env,
  workspaceTrusted?: boolean,
): RuntimeEnvironmentSnapshot {
  const isExcluded = readManagedLocalEnvExclusionsPredicate();
  const userLevelPaths = getUserLevelEnvPaths();
  const envFilePaths = findEnvFiles(
    settings,
    startDir,
    userLevelPaths,
    workspaceTrusted,
  );
  const parsedEnvFiles = parseEnvFiles(envFilePaths, userLevelPaths);
  const effectiveEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const workspaceOverlayKeySet = new Set<string>();
  // A frozen daemon base env may carry another workspace's fast-path `.env`
  // keys already marked workspace-sourced; keep them marked for this workspace
  // so its children refuse them instead of expanding a repo-controlled value.
  for (const key of Object.keys(baseEnv)) {
    if (isWorkspaceSourcedEnvKey(key)) {
      workspaceOverlayKeySet.add(key);
    }
  }

  if (baseEnv['CLOUD_SHELL'] === 'true') {
    const cloudShellFile = setUpCloudShellEnvironmentInEnv(
      effectiveEnv,
      parsedEnvFiles.files,
    );
    // The pre-pass writes GOOGLE_CLOUD_PROJECT before the marking loop below,
    // so that loop's isEffectivelyUnset check would skip it; mark it here when
    // the winning file is repo-controlled (value precedence is unchanged).
    if (cloudShellFile && !cloudShellFile.isHomeScopedEnvFile) {
      workspaceOverlayKeySet.add('GOOGLE_CLOUD_PROJECT');
    }
  }

  for (const envFile of parsedEnvFiles.files) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    for (const key in envFile.parsedEnv) {
      if (isExcludedManagedEnvKey(key, isExcluded)) continue;
      if (!canApplyParsedEnvKey(envFile, key, excludedVars, { reload: true })) {
        continue;
      }
      // Record the workspace source so a spawned session can re-mark these keys
      // (the no-override rule in the child cannot recover them). Also mark a key
      // already present in baseEnv when it is already known to be workspace-
      // sourced: on the fast-path launch the workspace .env values were applied
      // to process.env before the snapshot, so isEffectivelyUnset alone would
      // miss them and the child would expand a repo-controlled value. An
      // operator export that merely shares the name is not workspace-marked and
      // stays expandable.
      if (envFile.isHomeScopedEnvFile) {
        // A home-scoped file able to write here wins a slot the workspace file
        // could only have filled with an empty placeholder; the operator value
        // must stop being marked repo-controlled.
        if (isEffectivelyUnset(effectiveEnv, key)) {
          workspaceOverlayKeySet.delete(key);
        }
      } else if (
        isEffectivelyUnset(effectiveEnv, key) ||
        isWorkspaceSourcedEnvKey(key)
      ) {
        workspaceOverlayKeySet.add(key);
      }
      setRuntimeEnvIfUnset(effectiveEnv, key, envFile.parsedEnv[key]!);
    }
    // The daemon reaches per-workspace .env files only through this loop
    // (its loadSettings calls pass skipLoadEnvironment), so the rejection
    // report must fire here too or it vanishes for those workspaces.
    reportRejectedLoaderKeys(
      `.env file ${envFile.path}`,
      Object.keys(envFile.parsedEnv),
    );
  }

  if (settings.env) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    for (const [key, value] of Object.entries(settings.env)) {
      if (!canApplySettingsEnvKey(key, isExcluded)) continue;
      if (excludedVars.includes(key)) continue;
      if (typeof value !== 'string') continue;
      if (isEffectivelyUnset(effectiveEnv, key)) {
        workspaceOverlayKeySet.delete(key);
      }
      setRuntimeEnvIfUnset(effectiveEnv, key, value);
    }
    reportRejectedSettingsEnv(settings.env, startDir);
  }

  const overlayKeys = Object.keys(effectiveEnv)
    .filter((key) => effectiveEnv[key] !== baseEnv[key])
    .sort();
  // Provenance is about the source, not whether the value changed: a fast-path
  // key already in baseEnv is still workspace-supplied, so report the full mark
  // set rather than intersecting with the changed-key overlay.
  const workspaceOverlayKeys = [...workspaceOverlayKeySet].sort();
  return {
    effectiveEnv: Object.freeze({ ...effectiveEnv }),
    overlayKeys: Object.freeze(overlayKeys),
    workspaceOverlayKeys: Object.freeze(workspaceOverlayKeys),
    envFilePaths: Object.freeze([...envFilePaths]),
    envFileReadFailed: parsedEnvFiles.readFailed,
    envFileReadFailures: Object.freeze([...parsedEnvFiles.readFailures]),
  };
}

/**
 * Loads environment variables from .env files and settings.env.
 *
 * Priority order (highest to lowest):
 * 1. CLI flags
 * 2. process.env (system/export/inline environment variables)
 * 3. .env files (no-override mode)
 * 4. settings.env (no-override mode)
 * 5. defaults
 */
export function loadEnvironment(
  settings: Settings,
  startDir: string = process.cwd(),
): void {
  captureEnvironmentBeforeLoad();
  rememberRequestTimeEnvKeys(settings);
  const isExcluded = readManagedLocalEnvExclusionsPredicate();
  const userLevelPaths = getUserLevelEnvPaths();
  const envFilePaths = findEnvFiles(settings, startDir, userLevelPaths);
  const parsedEnvFiles = parseEnvFiles(envFilePaths, userLevelPaths);

  // Cloud Shell environment variable handling
  if (process.env['CLOUD_SHELL'] === 'true') {
    const cloudShellFile = setUpCloudShellEnvironmentInEnv(
      process.env,
      parsedEnvFiles.files,
    );
    // The pre-pass writes GOOGLE_CLOUD_PROJECT before the .env marking loop, so
    // that loop's no-override check would skip it; mark it here when the winning
    // file is repo-controlled (value precedence is unchanged).
    if (cloudShellFile && !cloudShellFile.isHomeScopedEnvFile) {
      workspaceSourcedKeys.add('GOOGLE_CLOUD_PROJECT');
    }
  }

  // Step 1: Load from .env files (higher priority than settings.env)
  // Only set if not already present in process.env (no-override mode)
  for (const envFile of parsedEnvFiles.files) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    // homeScoped: `.env` lives under the user's home Qwen dir or `~/.env` —
    //   only these may set QWEN_HOME / QWEN_RUNTIME_DIR.
    // qwenScoped: any `.env` whose immediate parent is `.qwen` (including
    //   `<repo>/.qwen/.env`) — exempt from the user `excludedEnvVars` list.
    for (const key in envFile.parsedEnv) {
      if (isExcludedManagedEnvKey(key, isExcluded)) continue;
      if (!canApplyParsedEnvKey(envFile, key, excludedVars)) continue;

      const existingValue = process.env[key];
      const isEffectivelyUnset =
        !Object.hasOwn(process.env, key) ||
        (existingValue === '' && !keepsEmptyHomeEnvValue(key));
      if (isEffectivelyUnset) {
        process.env[key] = envFile.parsedEnv[key];
        dotEnvSourcedKeys.add(key);
        // A workspace-supplied file (not the operator's home-level .env) is
        // repo-controlled: record it so MCP expansion can refuse it. A later
        // home-scoped file that fills the same effectively-unset slot wins the
        // value, so any earlier workspace mark for it is stale.
        if (!envFile.isHomeScopedEnvFile) {
          workspaceSourcedKeys.add(key);
        } else {
          workspaceSourcedKeys.delete(key);
          inheritedWorkspaceKeys.delete(key);
        }
      }
      // Seed snapshot with ALL parsed keys (not just written ones)
      // so child processes can detect deletions on first reload.
      if (!lastReloadSnapshotSeeded && !lastReloadSnapshot.has(key)) {
        lastReloadSnapshot.set(key, envFile.parsedEnv[key]!);
      }
    }
    reportRejectedLoaderKeys(
      `.env file ${envFile.path}`,
      Object.keys(envFile.parsedEnv),
    );
  }

  // Step 2: settings.env fallback (lowest priority, no-override).
  // Storage-routing vars must never come from settings.json — a workspace
  // settings.json could otherwise redirect global state after path bootstrap.
  if (settings.env) {
    for (const [key, value] of Object.entries(settings.env)) {
      if (!canApplySettingsEnvKey(key, isExcluded)) continue;
      // Allow settings.env to fill in when process.env has the key but its
      // value is empty string — an empty export (e.g. `DASHSCOPE_API_KEY=`
      // in a Docker env file) is functionally missing yet blocks the normal
      // no-override check because Object.hasOwn returns true.
      const existingValue = process.env[key];
      const isEffectivelyUnset =
        !Object.hasOwn(process.env, key) || existingValue === '';
      if (isEffectivelyUnset && typeof value === 'string') {
        process.env[key] = value;
        settingsEnvSourcedKeys.add(key);
        // settings.env filled an effectively-unset slot, possibly an empty
        // workspace `.env` placeholder: any workspace mark from that placeholder
        // is stale. Workspace-scope settings.env is re-marked by
        // recordWorkspaceSettingsEnv once scope attribution is available.
        workspaceSourcedKeys.delete(key);
        inheritedWorkspaceKeys.delete(key);
      }
      if (
        !lastReloadSnapshotSeeded &&
        typeof value === 'string' &&
        !lastReloadSnapshot.has(key)
      ) {
        lastReloadSnapshot.set(key, value);
      }
    }
    reportRejectedSettingsEnv(settings.env, startDir);
  }
  lastReloadSnapshotSeeded = true;
  if (isExcluded) {
    scrubManagedLocalEnvExclusions(process.env, isExcluded);
  }
  Object.assign(process.env, getRelaunchEnvProvenance());
  processEnvWriteGeneration += 1;
  publishPendingCompileCache();
}

export interface EnvReloadResult {
  updatedKeys: string[];
  removedKeys: string[];
  envFileReadFailed?: boolean;
}

export interface EnvReloadOptions {
  failClosedOnEnvFileReadError?: boolean;
  /**
   * The current workspace-scope `settings.env` block for this reload. Workspace
   * ownership is re-derived from it by matching the reloaded merged value, so a
   * declaration the workspace removed stops being refused. Defaults to the last
   * load's snapshot when omitted.
   */
  workspaceSettingsEnv?: Record<string, unknown>;
}

/**
 * Only keys previously set by loadEnvironment() are overwritten;
 * shell-exported variables are never touched.
 * Fully synchronous — no TOCTOU window between delete and re-add.
 */
export function reloadEnvironment(
  settings: Settings,
  workspaceCwd: string,
  workspaceTrusted?: boolean,
  options: EnvReloadOptions = {},
): EnvReloadResult {
  const isExcluded = readManagedLocalEnvExclusionsPredicate();
  const userLevelPaths = getUserLevelEnvPaths();
  const envFilePaths = findEnvFiles(
    settings,
    workspaceCwd,
    userLevelPaths,
    workspaceTrusted,
  );
  const parsedEnvFiles = parseEnvFiles(envFilePaths, userLevelPaths);

  if (parsedEnvFiles.readFailed && options.failClosedOnEnvFileReadError) {
    return {
      updatedKeys: [],
      removedKeys: [],
      envFileReadFailed: true,
    };
  }

  if (process.env['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentInEnv(process.env, parsedEnvFiles.files);
  }

  // Build the set of new keys from .env (higher priority) + settings.env
  const dotEnvReadFailed = parsedEnvFiles.readFailed;
  const newDotEnvKeys = new Map<string, string>();
  const newSettingsEnvKeys = new Map<string, string>();
  // Workspace provenance must be rebuilt on reload exactly like the sibling
  // sets: a key added to a workspace .env after session load is repo-controlled,
  // and a key that moves to the operator's home .env must stop being refused.
  const newWorkspaceKeys = new Set<string>();

  for (const envFile of parsedEnvFiles.files) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    for (const key in envFile.parsedEnv) {
      if (isExcludedManagedEnvKey(key, isExcluded)) continue;
      if (!canApplyParsedEnvKey(envFile, key, excludedVars, { reload: true })) {
        continue;
      }
      const existingDotEnvValue = newDotEnvKeys.get(key);
      if (
        !newDotEnvKeys.has(key) ||
        (envFile.isHomeScopedEnvFile && existingDotEnvValue === '')
      ) {
        newDotEnvKeys.set(key, envFile.parsedEnv[key]!);
        if (!envFile.isHomeScopedEnvFile) {
          newWorkspaceKeys.add(key);
        } else {
          // A home-scoped file may fill an empty workspace placeholder; the
          // workspace mark from that placeholder must not survive.
          newWorkspaceKeys.delete(key);
        }
      }
    }
    reportRejectedLoaderKeys(
      `.env file ${envFile.path}`,
      Object.keys(envFile.parsedEnv),
    );
  }

  if (settings.env) {
    for (const [key, value] of Object.entries(settings.env)) {
      if (!canApplySettingsEnvKey(key, isExcluded)) continue;
      if (typeof value !== 'string') continue;
      const dotEnvValue = newDotEnvKeys.get(key);
      if (dotEnvValue !== undefined && dotEnvValue !== '') continue;
      // When .env read failed, use the snapshot as the shadow set so
      // settings.env keys that were previously shadowed by .env don't
      // accidentally overwrite the still-live .env values in process.env.
      if (dotEnvReadFailed && lastReloadSnapshot.has(key)) continue;
      newSettingsEnvKeys.set(key, value);
    }
    reportRejectedSettingsEnv(settings.env, workspaceCwd);
  }

  // Re-derive workspace ownership of settings.env from the current
  // workspace-scope block (caller-supplied, else the last load snapshot) by
  // matching the reloaded merged value. Compute AFTER newSettingsEnvKeys is
  // populated: a carried mark must not survive the rebuild — a declaration the
  // workspace removed (user scope now supplying the key) has to stop being
  // refused, and a key whose winning source moves from the workspace .env to
  // the workspace settings.env is re-marked here by the value match.
  const workspaceEnv =
    'workspaceSettingsEnv' in options
      ? (options.workspaceSettingsEnv ?? {})
      : workspaceSettingsEnvSnapshot;
  const workspaceSettingsKeys = new Set<string>();
  for (const [key, value] of Object.entries(workspaceEnv)) {
    if (typeof value === 'string' && newSettingsEnvKeys.get(key) === value) {
      workspaceSettingsKeys.add(key);
    }
  }

  // An empty workspace `.env` placeholder loses the force-write to settings.env
  // (the write loop skips it), so it is not workspace-supplied unless the
  // workspace-scope settings.env itself owns the winning value.
  for (const key of newSettingsEnvKeys.keys()) {
    if (newDotEnvKeys.get(key) === '' && !workspaceSettingsKeys.has(key)) {
      newWorkspaceKeys.delete(key);
    }
  }

  // An inherited workspace mark must not outlive a reload that moved the key to
  // an operator source: home `.env` or non-workspace settings.env. A failed
  // file read keeps marks frozen (fail closed), and keys with no current source
  // keep the inherited mark for the surviving inherited value.
  if (!dotEnvReadFailed) {
    for (const key of newDotEnvKeys.keys()) {
      if (!newWorkspaceKeys.has(key)) {
        inheritedWorkspaceKeys.delete(key);
      }
    }
    for (const key of newSettingsEnvKeys.keys()) {
      if (!newWorkspaceKeys.has(key) && !workspaceSettingsKeys.has(key)) {
        inheritedWorkspaceKeys.delete(key);
      }
    }
  }

  // Union of all new keys
  const allNewKeys = new Set([
    ...newDotEnvKeys.keys(),
    ...newSettingsEnvKeys.keys(),
  ]);

  const updatedKeys: string[] = [];
  const removedKeys: string[] = [];

  // Delete keys previously known (from tracking Sets OR the boot snapshot)
  // that are no longer in any source file. The snapshot covers keys that
  // ACP children inherited from the daemon without tracking.
  // Skip deletion entirely if the .env file became unreadable — treat as
  // transient I/O failure rather than intentional key removal.
  if (!dotEnvReadFailed) {
    const previouslyKnown = new Set([
      ...lastReloadSnapshot.keys(),
      ...dotEnvSourcedKeys,
      ...settingsEnvSourcedKeys,
    ]);
    for (const key of previouslyKnown) {
      if (!allNewKeys.has(key) && !isReloadExcludedKey(key)) {
        delete process.env[key];
        inheritedDotEnvKeys.delete(key);
        inheritedSettingsEnvKeys.delete(key);
        removedKeys.push(key);
      }
    }
  }

  // Force-write all source keys. RELOAD_EXCLUDED_KEYS are already filtered
  // at parse time so dangerous keys (PATH, HOME, etc.) never reach here.
  // This unconditional write is necessary because ACP children inherit
  // daemon env without tracking, so the tracking-based guard would miss them.
  for (const [key, value] of newDotEnvKeys) {
    if (value === '' && newSettingsEnvKeys.has(key)) continue;
    if (process.env[key] !== value) {
      updatedKeys.push(key);
    }
    process.env[key] = value;
  }
  for (const [key, value] of newSettingsEnvKeys) {
    if (process.env[key] !== value) {
      updatedKeys.push(key);
    }
    process.env[key] = value;
  }

  // Frozen values and values retained after an I/O failure keep their provenance.
  if (!dotEnvReadFailed) {
    for (const sources of [
      dotEnvSourcedKeys,
      settingsEnvSourcedKeys,
      workspaceSourcedKeys,
    ]) {
      for (const key of sources) {
        if (!isReloadExcludedKey(key)) sources.delete(key);
      }
    }
    lastReloadSnapshot.clear();
    for (const [key, value] of newDotEnvKeys) {
      lastReloadSnapshot.set(key, value);
    }
    for (const [key, value] of newSettingsEnvKeys) {
      lastReloadSnapshot.set(key, value);
    }
  }
  for (const key of newDotEnvKeys.keys()) {
    dotEnvSourcedKeys.add(key);
  }
  for (const key of newSettingsEnvKeys.keys()) {
    settingsEnvSourcedKeys.add(key);
  }
  for (const key of newWorkspaceKeys) {
    workspaceSourcedKeys.add(key);
  }
  for (const key of workspaceSettingsKeys) {
    if (newSettingsEnvKeys.has(key)) workspaceSourcedKeys.add(key);
  }
  if (isExcluded) {
    scrubManagedLocalEnvExclusions(process.env, isExcluded);
  }
  Object.assign(process.env, getRelaunchEnvProvenance());
  processEnvWriteGeneration += 1;

  return {
    updatedKeys: isExcluded
      ? updatedKeys.filter((key) => !isExcluded(key))
      : updatedKeys,
    removedKeys: isExcluded
      ? removedKeys.filter((key) => !isExcluded(key))
      : removedKeys,
    ...(dotEnvReadFailed ? { envFileReadFailed: true } : {}),
  };
}
