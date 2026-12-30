/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  readOperatorSandboxSettings,
  stripUtf8Bom,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import stripJsonComments from 'strip-json-comments';
import { V1_INDICATOR_KEYS } from '@qwen-code/settings/config/migration/versions/v1-to-v2-shared.js';
import {
  DEFAULT_EXCLUDED_ENV_VARS,
  HOME_ENV_BOOTSTRAP_KEYS,
  isHardcodedProjectEnvExclusion,
  isLoaderEnvKey,
  isPrivateProvenanceEnvKey,
  keepsEmptyHomeEnvValue,
  reportRejectedLoaderKeys,
} from '@qwen-code/settings/config/shared-env-keys.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { getPathComparisonVariants } from '@qwen-code/settings/config/path-comparison.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
  type TrustPrecedenceRule,
} from '@qwen-code/settings/config/trust-precedence.js';
import { publishPendingCompileCache } from '@qwen-code/settings/config/compile-cache.js';
import { captureEnvironmentBeforeLoad } from '@qwen-code/settings/config/environment-snapshot.js';
import { recordWorkspaceSourcedEnvKeys } from '@qwen-code/settings/config/environment.js';
import type { Settings } from '@qwen-code/settings/config/settingsSchema.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';

type ServeFastPathPolicy = Pick<
  NonNullable<Settings['policy']>,
  'consensusQuorum' | 'permissionStrategy'
>;
type ServeFastPathPolicyInput = {
  [Key in keyof ServeFastPathPolicy]?: unknown;
};
export type ServeFastPathSettings = Pick<
  Settings,
  'advanced' | 'context' | 'env' | 'security' | 'tools'
> & {
  general?: Pick<
    NonNullable<Settings['general']>,
    'chatRecording' | 'language'
  >;
  policy?: ServeFastPathPolicyInput;
  serve?: {
    channels?: unknown;
    allowedOrigins?: unknown;
    tokenQr?: unknown;
    maxSessions?: unknown;
    sessionPrWatch?: unknown;
    eventInbox?: unknown;
    oauth?: unknown;
    autofixPr?: unknown;
  };
  /**
   * Operator-only per-scope provenance for `serve.allowedOrigins`, keeping
   * user-editable entries separate from read-only `system`/`systemDefaults`
   * policy entries. Populated only when at least one operator scope sets it.
   */
  serveAllowedOriginScopes?: {
    systemDefaults?: unknown;
    user?: unknown;
    system?: unknown;
  };
  /**
   * Report-only: keys a workspace settings file set that only
   * operator-owned scopes may set (`serve.tokenQr`, `serve.maxSessions` and
   * `serve.sessionPrWatch` are the restricted keys this reader would
   * otherwise honor). The values never enter the summary; the serve boot
   * names the drop on stderr, matching the warning the interactive CLI
   * raises through getSettingsWarnings.
   */
  ignoredWorkspaceKeys?: string[];
  /**
   * Workspace-scope `settings.env` keys whose declared value is the merged
   * value. Lets the environment apply record provenance only for workspace-
   * controlled entries, not a user/system-scope `settings.env` entry.
   */
  workspaceEnvKeys?: string[];
};
const V2_SETTINGS_VERSION = 2;
type CachedTrustRule = TrustPrecedenceRule<string>;
let homeEnvBootstrapped = false;
let cachedTrustedFoldersPath: string | undefined;
let cachedTrustedFolderRules: CachedTrustRule[] | undefined;

function getTrustedFoldersPathFastPath(): string {
  return (
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] ??
    path.join(getGlobalQwenDirLite(), 'trustedFolders.json')
  );
}

function getUserLevelEnvPathsFastPath(): Set<string> {
  const homeDir = os.homedir();
  const globalQwenDir = getGlobalQwenDirLite();
  return new Set([
    path.normalize(path.join(homeDir, '.env')),
    path.normalize(path.join(globalQwenDir, '.env')),
    path.normalize(path.join(homeDir, SETTINGS_DIRECTORY_NAME, '.env')),
  ]);
}

export function preResolveServeFastPathHomeEnvOverrides(): void {
  if (homeEnvBootstrapped) return;
  homeEnvBootstrapped = true;

  if (HOME_ENV_BOOTSTRAP_KEYS.every((key) => process.env[key])) {
    return;
  }

  const initialQwenHome = process.env['QWEN_HOME'];
  const initialQwenDir = getGlobalQwenDirLite();
  readHomeEnvIntoFastPath(path.join(initialQwenDir, '.env'));
  if (!initialQwenHome) {
    readHomeEnvIntoFastPath(path.join(path.dirname(initialQwenDir), '.env'));
  }

  const discoveredQwenHome = process.env['QWEN_HOME'];
  if (discoveredQwenHome && discoveredQwenHome !== initialQwenHome) {
    const discoveredDir = getGlobalQwenDirLite();
    if (discoveredDir !== initialQwenDir) {
      readHomeEnvIntoFastPath(path.join(discoveredDir, '.env'));
    }
  }
}

function readHomeEnvIntoFastPath(file: string): void {
  if (!fs.existsSync(file)) return;
  try {
    const parsed = dotenv.parse(fs.readFileSync(file, 'utf8'));
    for (const key of HOME_ENV_BOOTSTRAP_KEYS) {
      if (
        (parsed[key] ||
          (keepsEmptyHomeEnvValue(key) && parsed[key] !== undefined)) &&
        !Object.hasOwn(process.env, key)
      ) {
        process.env[key] = parsed[key];
      }
    }
  } catch {
    // Match dotenv quiet-mode behavior used by the full environment loader.
  }
}

/** Test-only: reset the home-env bootstrap latch. */
export function resetServeFastPathHomeEnvBootstrapForTesting(): void {
  homeEnvBootstrapped = false;
  cachedTrustedFoldersPath = undefined;
  cachedTrustedFolderRules = undefined;
}

export function getHomeEnvFallbackVarsFastPath(): Record<string, string> {
  const globalQwenDir = getGlobalQwenDirLite();
  const candidates = [path.join(globalQwenDir, '.env')];
  if (!process.env['QWEN_HOME']) {
    candidates.push(path.join(path.dirname(globalQwenDir), '.env'));
  }

  const result: Record<string, string> = {};
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = dotenv.parse(fs.readFileSync(candidate, 'utf8'));
      for (const key in parsed) {
        if (Object.hasOwn(parsed, key) && !Object.hasOwn(process.env, key)) {
          result[key] ??= parsed[key]!;
        }
      }
    } catch {
      // Ignore home .env read failures on the fast path; full loader reports.
    }
  }
  return result;
}

function findEnvFilesFastPath(
  settings: ServeFastPathSettings,
  startDir: string,
  userLevelPaths: Set<string> = getUserLevelEnvPathsFastPath(),
): string[] {
  const homeDir = os.homedir();
  let realStartDir = path.resolve(startDir);
  try {
    realStartDir = fs.realpathSync(realStartDir);
  } catch {
    // Match loadSettings(): use the resolved path when realpath is unavailable.
  }
  const globalQwenDir = getGlobalQwenDirLite();
  const legacyQwenDir = path.normalize(
    path.join(homeDir, SETTINGS_DIRECTORY_NAME),
  );
  const hasCustomConfigDir = path.normalize(globalQwenDir) !== legacyQwenDir;
  const found: string[] = [];
  const seen = new Set<string>();

  // Mirror findEnvFiles() in config/environment.ts: decide trust once for the
  // workspace, then only reject an ancestor that carries its own explicit
  // untrusted rule. Re-resolving per ancestor would drop every .env above a
  // TRUST_FOLDER rule — and on this path the value would also never reach the
  // daemon's frozen base environment.
  const workspaceIsTrusted =
    isWorkspaceTrustedFastPath(settings, realStartDir) === true;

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
    return isWorkspaceTrustedFastPath(settings, workspaceDir) !== false;
  };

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

  let currentDir = realStartDir;
  let visitedHomeDir = false;
  while (true) {
    if (currentDir === homeDir) {
      visitedHomeDir = true;
      pushHomeCandidates();
      return found;
    } else {
      const qwenEnvPath = path.join(
        currentDir,
        SETTINGS_DIRECTORY_NAME,
        '.env',
      );
      if (pushCandidate(qwenEnvPath)) {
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

function setUpCloudShellEnvironmentFromFilesFastPath(
  envFilePaths: readonly string[],
): void {
  for (const envFilePath of envFilePaths) {
    if (!fs.existsSync(envFilePath)) continue;
    const parsedEnv = dotenv.parse(fs.readFileSync(envFilePath));
    if (parsedEnv['GOOGLE_CLOUD_PROJECT']) {
      process.env['GOOGLE_CLOUD_PROJECT'] = parsedEnv['GOOGLE_CLOUD_PROJECT'];
      return;
    }
  }
  process.env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
}

// Loader-affecting keys must never enter process.env here: this fast path
// runs before runQwenServeImpl freezes daemonRuntimeBaseEnv, so anything it
// writes is baked into the base env distributed to every workspace's session
// subprocesses — the exact #8653 vector the daemon-side scrub closes.
// Rejected keys are stashed for the daemon to persist via
// consumeServeFastPathRejectedLoaderKeys() once its durable log exists.
//
// The declaration sits above its writers: this module is imported early in
// the CLI bootstrap, and a future import cycle that reaches a writer during
// module evaluation must not hit a TDZ ReferenceError.
let serveFastPathRejectedLoaderKeys: readonly string[] = [];

export function loadServeFastPathEnvironment(
  settings: ServeFastPathSettings,
  startDir: string = process.cwd(),
): void {
  captureEnvironmentBeforeLoad();
  const userLevelPaths = getUserLevelEnvPathsFastPath();
  const envFilePaths = findEnvFilesFastPath(settings, startDir, userLevelPaths);
  const rejectedLoaderKeys: string[] = [];

  if (process.env['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentFromFilesFastPath(envFilePaths);
  }

  for (const envFilePath of envFilePaths) {
    try {
      const parsedEnv = dotenv.parse(fs.readFileSync(envFilePath, 'utf8'));
      const excludedVars =
        settings.advanced?.excludedEnvVars ?? DEFAULT_EXCLUDED_ENV_VARS;
      const normalizedEnvFilePath = path.normalize(envFilePath);
      const isHomeScopedEnvFile = userLevelPaths.has(normalizedEnvFilePath);
      const isQwenScopedEnvFile =
        isHomeScopedEnvFile ||
        path.basename(path.dirname(normalizedEnvFilePath)) ===
          SETTINGS_DIRECTORY_NAME;

      for (const key in parsedEnv) {
        if (!Object.hasOwn(parsedEnv, key)) continue;
        if (isLoaderEnvKey(key)) continue;
        // Home-scoped files are exempt from the hardcoded exclusions below,
        // so the private Conversations provenance marker — which the daemon
        // would otherwise freeze into daemonRuntimeBaseEnv and hand to every
        // spawned session — needs its own every-scope rejection here.
        if (isPrivateProvenanceEnvKey(key)) continue;
        if (!isHomeScopedEnvFile && isHardcodedProjectEnvExclusion(key)) {
          continue;
        }
        if (!isQwenScopedEnvFile && excludedVars.includes(key)) {
          continue;
        }
        if (!Object.hasOwn(process.env, key)) {
          process.env[key] = parsedEnv[key];
          // The fast-path writes process.env before loadEnvironment runs, so it
          // must record workspace provenance itself (loadEnvironment's
          // no-override rule cannot retro-mark keys already present).
          if (!isHomeScopedEnvFile) {
            recordWorkspaceSourcedEnvKeys([key]);
          }
        }
      }
      rejectedLoaderKeys.push(
        ...reportRejectedLoaderKeys(
          // Raw candidate path, matching the source label environment.ts
          // reports — the warn-once dedup is keyed on this string.
          `.env file ${envFilePath}`,
          Object.keys(parsedEnv),
        ),
      );
    } catch {
      // Errors are ignored to match dotenv quiet-mode behavior.
    }
  }

  if (settings.env) {
    for (const [key, value] of Object.entries(settings.env)) {
      if (isHardcodedProjectEnvExclusion(key)) continue;
      if (isLoaderEnvKey(key)) continue;
      if (!Object.hasOwn(process.env, key) && typeof value === 'string') {
        process.env[key] = value;
        // The merged block also carries operator-scope entries; only a
        // workspace-declared value that won the merge is repo provenance.
        if (settings.workspaceEnvKeys?.includes(key)) {
          recordWorkspaceSourcedEnvKeys([key]);
        }
      }
    }
    rejectedLoaderKeys.push(
      ...reportRejectedLoaderKeys(
        `settings.env (${startDir})`,
        Object.keys(settings.env),
      ),
    );
  }
  publishPendingCompileCache();
  serveFastPathRejectedLoaderKeys = [
    ...new Set([...serveFastPathRejectedLoaderKeys, ...rejectedLoaderKeys]),
  ];
}

// The fast path rejects loader keys before initDaemonLogger exists, and the
// warn-once map dedupes any later daemon-side warning for the same file+key,
// so stash the rejections for the daemon to persist once its durable log is
// up — boot stderr rarely survives systemd/desktop launches.
export function consumeServeFastPathRejectedLoaderKeys(): readonly string[] {
  const keys = serveFastPathRejectedLoaderKeys;
  serveFastPathRejectedLoaderKeys = [];
  return keys;
}

function readTrustedFolderRulesFastPath(): readonly CachedTrustRule[] {
  const trustedFoldersPath = getTrustedFoldersPathFastPath();
  if (
    cachedTrustedFolderRules &&
    cachedTrustedFoldersPath === trustedFoldersPath
  ) {
    return cachedTrustedFolderRules;
  }
  if (!fs.existsSync(trustedFoldersPath)) {
    cachedTrustedFoldersPath = trustedFoldersPath;
    cachedTrustedFolderRules = [];
    return cachedTrustedFolderRules;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      stripJsonComments(fs.readFileSync(trustedFoldersPath, 'utf8')),
    );
  } catch (err) {
    throw new Error(
      `Failed to read serve fast path trusted folders from ${trustedFoldersPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Serve fast path trusted folders file ${trustedFoldersPath} must be a JSON object.`,
    );
  }
  const out: Record<string, string> = {};
  for (const [rulePath, trustLevel] of Object.entries(parsed)) {
    if (typeof trustLevel === 'string') {
      out[rulePath] = trustLevel;
    }
  }
  cachedTrustedFoldersPath = trustedFoldersPath;
  cachedTrustedFolderRules = buildTrustedFolderRules(out);
  return cachedTrustedFolderRules;
}

function buildTrustedFolderRules(
  trustedFolders: Record<string, string>,
): CachedTrustRule[] {
  return buildTrustPrecedenceRules(
    Object.entries(trustedFolders).map(([rulePath, trustLevel]) => ({
      path: rulePath,
      trustLevel,
    })),
  );
}

function isPathTrustedFastPath(location: string): boolean | undefined {
  const rules = readTrustedFolderRulesFastPath();
  return resolveTrustDecision(rules, getPathComparisonVariants(location));
}

function isWorkspaceTrustedFastPath(
  settings: ServeFastPathSettings,
  realWorkspaceDir: string,
): boolean | undefined {
  if (settings.security?.folderTrust?.enabled !== true) {
    return true;
  }
  return isPathTrustedFastPath(realWorkspaceDir);
}

function readSettingsSummary(
  filePath: string,
  includeServe = false,
  includeOperatorServe = false,
  ignoredKeys?: string[],
): ServeFastPathSettings {
  if (!fs.existsSync(filePath)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      stripJsonComments(stripUtf8Bom(fs.readFileSync(filePath, 'utf8'))),
    );
  } catch (err) {
    throw new Error(
      `Failed to read serve fast path settings from ${filePath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Serve fast path settings file ${filePath} must be a JSON object.`,
    );
  }
  // serve.tokenQr, serve.maxSessions and serve.sessionPrWatch are honored
  // from operator-owned scopes only (see pickFastPathSettings); a workspace
  // file that sets any of them gets the drop reported, never the value.
  const serveSection = parsed['serve'];
  if (
    ignoredKeys !== undefined &&
    !includeOperatorServe &&
    isPlainObject(serveSection)
  ) {
    if (serveSection['tokenQr'] !== undefined) {
      ignoredKeys.push('serve.tokenQr');
    }
    if (serveSection['allowedOrigins'] !== undefined) {
      ignoredKeys.push('serve.allowedOrigins');
    }
    if (serveSection['maxSessions'] !== undefined) {
      ignoredKeys.push('serve.maxSessions');
    }
    if (serveSection['eventInbox'] !== undefined) {
      ignoredKeys.push('serve.eventInbox');
    }
    if (serveSection['sessionPrWatch'] !== undefined) {
      ignoredKeys.push('serve.sessionPrWatch');
    }
    if (serveSection['oauth'] !== undefined) {
      ignoredKeys.push('serve.oauth');
    }
    if (serveSection['autofixPr'] !== undefined) {
      ignoredKeys.push('serve.autofixPr');
    }
  }
  return pickFastPathSettings(parsed, includeServe, includeOperatorServe);
}

function shouldUseLegacyFastPathKeys(value: Record<string, unknown>): boolean {
  const version = value['$version'];
  if (typeof version === 'number' && version >= V2_SETTINGS_VERSION) {
    return false;
  }
  return V1_INDICATOR_KEYS.some((key) => {
    if (!(key in value)) return false;
    const item = value[key];
    return !(typeof item === 'object' && item !== null && !Array.isArray(item));
  });
}

function pickFastPathSettings(
  value: Record<string, unknown>,
  includeServe = false,
  includeOperatorServe = false,
): ServeFastPathSettings {
  const out: ServeFastPathSettings = {};
  const useLegacyKeys = shouldUseLegacyFastPathKeys(value);
  const env = value['env'];
  if (isPlainObject(env)) {
    out.env = pickStringRecord(env);
  }

  const general = value['general'];
  if (isPlainObject(general)) {
    const chatRecording = general['chatRecording'];
    if (chatRecording !== undefined && typeof chatRecording !== 'boolean') {
      throw new Error(
        'Serve fast path settings general.chatRecording must be a boolean.',
      );
    }
    // Tolerated, not thrown: resolveChannelLocale already reads a non-string
    // as English, and throwing here would discard the whole summary — taking
    // the PR-watch subscription and the permission policy with it.
    const language =
      typeof general['language'] === 'string' ? general['language'] : undefined;
    if (chatRecording !== undefined || language !== undefined) {
      out.general = {
        ...(chatRecording !== undefined ? { chatRecording } : {}),
        ...(language !== undefined ? { language } : {}),
      };
    }
  }

  const advanced = value['advanced'];
  if (isPlainObject(advanced)) {
    const pickedAdvanced: NonNullable<ServeFastPathSettings['advanced']> = {};
    const excludedEnvVars = advanced['excludedEnvVars'];
    if (excludedEnvVars !== undefined && !isStringArray(excludedEnvVars)) {
      throw new Error(
        'Serve fast path settings advanced.excludedEnvVars must be a string array.',
      );
    }
    if (excludedEnvVars !== undefined) {
      pickedAdvanced.excludedEnvVars = excludedEnvVars;
    }
    const runtimeOutputDir = advanced['runtimeOutputDir'];
    if (
      runtimeOutputDir !== undefined &&
      typeof runtimeOutputDir !== 'string'
    ) {
      throw new Error(
        'Serve fast path settings advanced.runtimeOutputDir must be a string.',
      );
    }
    if (runtimeOutputDir !== undefined) {
      pickedAdvanced.runtimeOutputDir = runtimeOutputDir;
    }
    if (Object.keys(pickedAdvanced).length > 0) {
      out.advanced = pickedAdvanced;
    }
  }
  if (useLegacyKeys && out.advanced?.excludedEnvVars === undefined) {
    const legacyExcludedEnvVars = value['excludedProjectEnvVars'];
    if (isStringArray(legacyExcludedEnvVars)) {
      out.advanced = {
        ...(out.advanced ?? {}),
        excludedEnvVars: legacyExcludedEnvVars,
      };
    }
  }

  const security = value['security'];
  if (isPlainObject(security)) {
    const folderTrust = security['folderTrust'];
    if (isPlainObject(folderTrust)) {
      const enabled = folderTrust['enabled'];
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        throw new Error(
          'Serve fast path settings security.folderTrust.enabled must be a boolean.',
        );
      }
      if (enabled !== undefined) {
        out.security = { folderTrust: { enabled } };
      }
    }
  }
  if (
    useLegacyKeys &&
    out.security === undefined &&
    Object.hasOwn(value, 'folderTrust')
  ) {
    const legacyFolderTrust = value['folderTrust'];
    if (
      legacyFolderTrust !== undefined &&
      typeof legacyFolderTrust !== 'boolean'
    ) {
      throw new Error(
        'Serve fast path settings folderTrust must be a boolean.',
      );
    }
    if (legacyFolderTrust !== undefined) {
      out.security = { folderTrust: { enabled: legacyFolderTrust } };
    }
  }

  const tools = value['tools'];
  if (isPlainObject(tools)) {
    const pickedTools: NonNullable<ServeFastPathSettings['tools']> = {};
    const approvalMode = tools['approvalMode'];
    if (typeof approvalMode === 'string') {
      pickedTools.approvalMode = approvalMode as NonNullable<
        ServeFastPathSettings['tools']
      >['approvalMode'];
    }
    const sandbox = tools['sandbox'];
    if (typeof sandbox === 'boolean' || typeof sandbox === 'string') {
      pickedTools.sandbox = sandbox;
    }
    if (Object.keys(pickedTools).length > 0) {
      out.tools = pickedTools;
    }
  }
  const legacyApprovalMode = value['approvalMode'];
  if (
    useLegacyKeys &&
    out.tools?.approvalMode === undefined &&
    typeof legacyApprovalMode === 'string'
  ) {
    out.tools = {
      ...(out.tools ?? {}),
      approvalMode: legacyApprovalMode as NonNullable<
        ServeFastPathSettings['tools']
      >['approvalMode'],
    };
  }
  const legacySandbox = value['sandbox'];
  if (
    useLegacyKeys &&
    out.tools?.sandbox === undefined &&
    (typeof legacySandbox === 'boolean' || typeof legacySandbox === 'string')
  ) {
    out.tools = {
      ...(out.tools ?? {}),
      sandbox: legacySandbox,
    };
  }

  const context = value['context'];
  if (isPlainObject(context)) {
    const pickedContext: NonNullable<ServeFastPathSettings['context']> = {};
    const fileName = context['fileName'];
    if (typeof fileName === 'string' || isStringArray(fileName)) {
      pickedContext.fileName = fileName;
    }
    const fileFiltering = context['fileFiltering'];
    if (isPlainObject(fileFiltering)) {
      const customIgnoreFiles = fileFiltering['customIgnoreFiles'];
      if (isStringArray(customIgnoreFiles)) {
        pickedContext.fileFiltering = { customIgnoreFiles };
      }
    }
    if (Object.keys(pickedContext).length > 0) {
      out.context = pickedContext;
    }
  }
  const legacyContextFileName = value['contextFileName'];
  if (
    useLegacyKeys &&
    out.context?.fileName === undefined &&
    (typeof legacyContextFileName === 'string' ||
      isStringArray(legacyContextFileName))
  ) {
    out.context = {
      ...(out.context ?? {}),
      fileName: legacyContextFileName,
    };
  }
  const legacyFileFiltering = value['fileFiltering'];
  if (
    useLegacyKeys &&
    out.context?.fileFiltering === undefined &&
    isPlainObject(legacyFileFiltering)
  ) {
    const customIgnoreFiles = legacyFileFiltering['customIgnoreFiles'];
    if (isStringArray(customIgnoreFiles)) {
      out.context = {
        ...(out.context ?? {}),
        fileFiltering: { customIgnoreFiles },
      };
    }
  }

  const policy = value['policy'];
  if (isPlainObject(policy)) {
    const pickedPolicy: NonNullable<ServeFastPathSettings['policy']> = {};
    if (Object.hasOwn(policy, 'permissionStrategy')) {
      pickedPolicy.permissionStrategy = policy['permissionStrategy'];
    }
    if (Object.hasOwn(policy, 'consensusQuorum')) {
      pickedPolicy.consensusQuorum = policy['consensusQuorum'];
    }
    out.policy = pickedPolicy;
  }

  const serve = value['serve'];
  if (isPlainObject(serve)) {
    const channels = includeServe ? serve['channels'] : undefined;
    // serve.tokenQr pushes the operator's stable bearer into captured
    // stdout, and serve.maxSessions is a daemon-wide resource cap, so only
    // operator-owned scopes (user/system/system-defaults) may set either —
    // never a workspace file, trusted or not. Values are passed through
    // untyped on purpose: this reader is shared with policy.* and
    // serve.channels, and throwing here would discard the whole summary —
    // downgrading permission mediation to its default — because of one bad
    // value. The consumers validate and warn.
    const tokenQr = includeOperatorServe ? serve['tokenQr'] : undefined;
    const allowedOrigins = includeOperatorServe
      ? serve['allowedOrigins']
      : undefined;
    const maxSessions = includeOperatorServe ? serve['maxSessions'] : undefined;
    // serve.sessionPrWatch spends daemon-wide gh budget and injects prompts
    // into sessions across workspaces, so a repository must not switch it on
    // for the whole daemon. The trust-gated channel alias is the per-workspace
    // path.
    const sessionPrWatch = includeOperatorServe
      ? serve['sessionPrWatch']
      : undefined;
    const eventInbox = includeOperatorServe ? serve['eventInbox'] : undefined;
    const oauth = includeOperatorServe ? serve['oauth'] : undefined;
    const autofixPr = includeOperatorServe ? serve['autofixPr'] : undefined;
    if (
      channels !== undefined ||
      allowedOrigins !== undefined ||
      tokenQr !== undefined ||
      maxSessions !== undefined ||
      eventInbox !== undefined ||
      sessionPrWatch !== undefined ||
      oauth !== undefined ||
      autofixPr !== undefined
    ) {
      out.serve = {
        ...(channels !== undefined ? { channels } : {}),
        ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
        ...(tokenQr !== undefined ? { tokenQr } : {}),
        ...(maxSessions !== undefined ? { maxSessions } : {}),
        ...(eventInbox !== undefined ? { eventInbox } : {}),
        ...(sessionPrWatch !== undefined ? { sessionPrWatch } : {}),
        ...(oauth !== undefined ? { oauth } : {}),
        ...(autofixPr !== undefined ? { autofixPr } : {}),
      };
    }
  }

  return out;
}

/**
 * Merges `serve.sessionPrWatch` across operator scopes (`system-defaults < user
 * < system`), preserving earlier scope properties and merging `actions` maps by
 * key so daemon boot and runtime hot reload agree.
 */
export function mergeSessionPrWatchSetting(
  prev: unknown,
  next: unknown,
): unknown {
  if (next === undefined) return prev;
  if (!isPlainObject(prev) || !isPlainObject(next)) return next;
  const prevActions = prev['actions'];
  const nextActions = next['actions'];
  return {
    ...prev,
    ...next,
    ...(isPlainObject(prevActions) && isPlainObject(nextActions)
      ? { actions: { ...prevActions, ...nextActions } }
      : {}),
  };
}

function mergeFastPathSettings(
  ...sources: readonly ServeFastPathSettings[]
): ServeFastPathSettings {
  const merged: ServeFastPathSettings = {};
  for (const source of sources) {
    if (source.env) {
      merged.env = { ...(merged.env ?? {}), ...source.env };
    }
    if (source.general) {
      merged.general = { ...(merged.general ?? {}), ...source.general };
    }
    if (source.advanced?.excludedEnvVars) {
      merged.advanced = {
        ...(merged.advanced ?? {}),
        excludedEnvVars: unique([
          ...(merged.advanced?.excludedEnvVars ?? []),
          ...source.advanced.excludedEnvVars,
        ]),
      };
    }
    if (source.advanced?.runtimeOutputDir !== undefined) {
      merged.advanced = {
        ...(merged.advanced ?? {}),
        runtimeOutputDir: source.advanced.runtimeOutputDir,
      };
    }
    if (source.security?.folderTrust) {
      merged.security = {
        ...(merged.security ?? {}),
        folderTrust: {
          ...(merged.security?.folderTrust ?? {}),
          ...source.security.folderTrust,
        },
      };
    }
    if (source.tools) {
      merged.tools = { ...(merged.tools ?? {}), ...source.tools };
    }
    if (source.context) {
      merged.context = {
        ...(merged.context ?? {}),
        ...source.context,
        ...(source.context.fileFiltering
          ? {
              fileFiltering: {
                ...(merged.context?.fileFiltering ?? {}),
                ...source.context.fileFiltering,
              },
            }
          : {}),
      };
    }
    if (source.policy) {
      merged.policy = { ...(merged.policy ?? {}), ...source.policy };
    }
    if (source.serve) {
      const {
        allowedOrigins,
        tokenQr,
        maxSessions,
        eventInbox,
        sessionPrWatch,
        oauth,
        autofixPr,
      } = source.serve;
      if (
        allowedOrigins !== undefined ||
        tokenQr !== undefined ||
        maxSessions !== undefined ||
        eventInbox !== undefined ||
        sessionPrWatch !== undefined ||
        oauth !== undefined ||
        autofixPr !== undefined
      ) {
        merged.serve = {
          ...(merged.serve ?? {}),
          ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
          ...(tokenQr !== undefined ? { tokenQr } : {}),
          ...(maxSessions !== undefined ? { maxSessions } : {}),
          ...(eventInbox !== undefined ? { eventInbox } : {}),
          ...(sessionPrWatch !== undefined
            ? {
                sessionPrWatch: mergeSessionPrWatchSetting(
                  merged.serve?.sessionPrWatch,
                  sessionPrWatch,
                ),
              }
            : {}),
          ...(oauth !== undefined ? { oauth } : {}),
          ...(autofixPr !== undefined ? { autofixPr } : {}),
        };
      }
    }
  }
  return merged;
}

export interface ServeFastPathGlobalScopesSnapshot {
  readonly operator: ReturnType<typeof readOperatorSandboxSettings>;
  readonly system: ServeFastPathSettings;
  readonly systemDefaults: ServeFastPathSettings;
  readonly user: ServeFastPathSettings;
  readonly initialTrustCheckSettings: ServeFastPathSettings;
  readonly realHomeDir: string;
  readonly homeEnvFallback: Readonly<Record<string, string>>;
}

export interface ServeFastPathGlobalScopesOptions {
  /** Reuse a pre-read operator sandbox snapshot from earlier in the same boot. */
  operator?: ReturnType<typeof readOperatorSandboxSettings>;
}

/**
 * Reads the workspace-independent settings layers once so multi-workspace
 * startup scans do not re-read and re-parse global files per workspace.
 */
export function readServeFastPathGlobalScopesSnapshot(
  options: ServeFastPathGlobalScopesOptions = {},
): ServeFastPathGlobalScopesSnapshot {
  preResolveServeFastPathHomeEnvOverrides();
  const operator = options.operator ?? readOperatorSandboxSettings();
  const system = readSettingsSummary(getSystemSettingsPath(), false, true);
  const systemDefaults = readSettingsSummary(
    getSystemDefaultsPath(),
    false,
    true,
  );
  const user = readSettingsSummary(
    path.join(getGlobalQwenDirLite(), 'settings.json'),
    false,
    true,
  );
  // `system-defaults` participates so an operator enabling
  // `security.folderTrust` there reaches the same answer the merged settings
  // use; the workspace scope stays out, since a workspace file that only a
  // trusted workspace may contribute cannot decide its own trust.
  const initialTrustCheckSettings = mergeFastPathSettings(
    systemDefaults,
    user,
    system,
  );
  const resolvedHomeDir = path.resolve(os.homedir());
  let realHomeDir = resolvedHomeDir;
  try {
    realHomeDir = fs.realpathSync(resolvedHomeDir);
  } catch {
    // Match loadSettings(): fall back to the resolved path if unavailable.
  }
  const homeEnvFallback = getHomeEnvFallbackVarsFastPath();
  return {
    operator,
    system,
    systemDefaults,
    user,
    initialTrustCheckSettings,
    realHomeDir,
    homeEnvFallback,
  };
}

export function createServeFastPathGlobalScopesSnapshotReader(
  operator: ServeFastPathGlobalScopesOptions['operator'],
): () => ServeFastPathGlobalScopesSnapshot {
  let snapshot: ServeFastPathGlobalScopesSnapshot | undefined;
  return () =>
    (snapshot ??= readServeFastPathGlobalScopesSnapshot({ operator }));
}

export interface ServeFastPathLoadOptions {
  /**
   * Reports a workspace settings document that exists but cannot be read.
   * Operator scopes are already read by then; a repo-local file must not be
   * able to discard them (and with them `serve.maxSessions`).
   */
  onWorkspaceSettingsError?: (error: Error) => void;
  /**
   * Optional pre-read snapshot of global scopes (`systemDefaults`, `user`,
   * `system`, operator sandbox, home env fallback) reused across workspaces
   * during one startup pass. Omitting this preserves fresh disk reads.
   */
  globalScopesSnapshot?: ServeFastPathGlobalScopesSnapshot;
}

export function loadServeFastPathSettings(
  workspaceDir: string,
  options: ServeFastPathLoadOptions = {},
): ServeFastPathSettings {
  const globalScopes =
    options.globalScopesSnapshot ?? readServeFastPathGlobalScopesSnapshot();
  const {
    operator,
    system,
    systemDefaults,
    user,
    initialTrustCheckSettings,
    realHomeDir,
    homeEnvFallback,
  } = globalScopes;
  const resolvedWorkspaceDir = path.resolve(workspaceDir);
  let realWorkspaceDir = resolvedWorkspaceDir;
  try {
    realWorkspaceDir = fs.realpathSync(resolvedWorkspaceDir);
  } catch {
    // Match loadSettings(): use the resolved path when realpath is unavailable.
  }

  const trustDecision = isWorkspaceTrustedFastPath(
    initialTrustCheckSettings,
    realWorkspaceDir,
  );
  const isTrusted = trustDecision ?? false;
  const startupChannelsTrusted = trustDecision === true;

  const workspaceSettingsPath = path.join(
    realWorkspaceDir,
    SETTINGS_DIRECTORY_NAME,
    'settings.json',
  );
  const workspaceSettingsActive = realWorkspaceDir !== realHomeDir;
  const ignoredWorkspaceKeys: string[] = [];
  let workspaceFromDisk: ServeFastPathSettings = {};
  if (workspaceSettingsActive) {
    try {
      workspaceFromDisk = readSettingsSummary(
        workspaceSettingsPath,
        startupChannelsTrusted,
        false,
        ignoredWorkspaceKeys,
      );
    } catch (err) {
      // Default contract: throw so the fast-path launcher can fall back to the
      // full settings loader. Callers that must preserve already-read operator
      // settings (the serve boot) pass onWorkspaceSettingsError to skip only
      // this scope and report it.
      if (!options.onWorkspaceSettingsError) throw err;
      options.onWorkspaceSettingsError(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }
  const workspace = isTrusted ? workspaceFromDisk : {};

  const merged = mergeFastPathSettings(systemDefaults, user, workspace, system);
  if (operator.tools?.executionSandbox !== undefined) {
    merged.tools = {
      ...merged.tools,
      executionSandbox: operator.tools.executionSandbox as NonNullable<
        Settings['tools']
      >['executionSandbox'],
    };
  }
  if (startupChannelsTrusted && workspaceFromDisk.serve) {
    merged.serve = {
      ...(merged.serve ?? {}),
      channels: workspaceFromDisk.serve.channels,
    };
  }
  const workspaceEnv = workspace.env ?? {};
  const workspaceEnvKeys = Object.keys(workspaceEnv).filter(
    (key) => merged.env?.[key] === workspaceEnv[key],
  );
  if (
    systemDefaults.serve?.allowedOrigins !== undefined ||
    user.serve?.allowedOrigins !== undefined ||
    system.serve?.allowedOrigins !== undefined
  ) {
    merged.serveAllowedOriginScopes = {
      ...(systemDefaults.serve?.allowedOrigins !== undefined
        ? { systemDefaults: systemDefaults.serve.allowedOrigins }
        : {}),
      ...(user.serve?.allowedOrigins !== undefined
        ? { user: user.serve.allowedOrigins }
        : {}),
      ...(system.serve?.allowedOrigins !== undefined
        ? { system: system.serve.allowedOrigins }
        : {}),
    };
  }
  const resolved = resolveEnvVarsInObject(
    merged as Settings,
    homeEnvFallback as Record<string, string>,
  ) as ServeFastPathSettings;
  if (workspaceEnvKeys.length > 0) {
    resolved.workspaceEnvKeys = workspaceEnvKeys;
  }
  if (ignoredWorkspaceKeys.length > 0) {
    resolved.ignoredWorkspaceKeys = ignoredWorkspaceKeys;
  }
  return resolved;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function pickStringRecord(
  value: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') {
      out[key] = item;
    }
  }
  return out;
}

function unique(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}
