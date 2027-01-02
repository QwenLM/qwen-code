/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Argv } from 'yargs';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import {
  getGlobalQwenDirLite,
  isFullyQualifiedPath,
  resolveConfigPathLite,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  currentPidNamespace,
  isProcessAlive,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryManagedLocalApprovalMode,
  type DaemonDiscoveryManagedLocalDatabaseEngine,
  type DaemonDiscoveryRecord,
} from '../../daemon-discovery.js';
import {
  listenerIdentityVerified,
  pidResolvableHere,
  processStartMatchesRecord,
  processStartTime,
} from '../../daemon-identity.js';
import {
  formatHostForAuthority,
  isLoopbackBind,
} from '../../loopback-binds.js';
import { openNoFollowRegularFileForRead } from '../../no-follow-open.js';
import {
  checkManagedLocalMySqlRestartCompatibility,
  inspectManagedLocalStorageState,
  type ManagedLocalStorageState,
} from '../../managed-local-storage-doctor.js';
import {
  isDelegationFileSourced,
  scrubFileSourcedDelegation,
} from '../../managed-local-delegation-env.js';
import {
  MANAGED_SECURITY_PROFILE_KEY,
  resolveManagedLocalSecurityProfile,
} from '../../managed-local-frontdoor-options.js';
import {
  canonicalizeManagedLocalDataDirectory,
  readManagedLocalStateFile,
} from '../../managed-local-state.js';
import {
  assertWorkerGatewaySpawnPortsAvailable,
  inspectManagedLocalDataDirectoryPreflight,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  resolveManagedLocalWorkerGatewayConfig,
  scrubFileSourcedWorkerGatewayEnv,
  validateManagedLocalWorkerGatewayUrl,
  type ManagedLocalWorkerGatewayStatus,
} from '../../managed-local-worker-gateway.js';
import {
  MANAGED_LOCAL_DB_PASSWORD_ENV,
  MANAGED_LOCAL_DB_PASSWORD_FILE_ENV,
  MANAGED_LOCAL_DB_URL_ENV,
  MANAGED_LOCAL_DB_USERNAME_ENV,
  resolveManagedLocalDatabaseConfig,
  validateAndFormatMySqlJdbcUrl,
  type ManagedLocalDatabaseCliInput,
  type ResolveManagedLocalDatabaseDeps,
} from '../../managed-local-database.js';

export const MANAGED_START_TIMEOUT_MS = 120_000;
export const MANAGED_START_READY_TIMEOUT_MS = 120_000;
// Covers front-door close, managed channel shutdown, pending worker-gateway
// startup, the optional worker-gateway stop (up to 5s), and 2 sequential
// children (Hosted Harness + Java/H2) each with a 35s stopChild grace period,
// plus margin.
export const MANAGED_STOP_TIMEOUT_MS = 90_000;
export const DAEMON_DETAIL_AUTH_REQUIRED =
  'auth required; set QWEN_SERVER_TOKEN';
export const DAEMON_DETAIL_INVALID_TOKEN =
  'invalid bearer token; cannot be sent as an HTTP header';

export function buildDaemonDetailHeaders(
  token: string | undefined,
): Record<string, string> | string | undefined {
  if (!token) return undefined;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    // Validate with the implementation fetch uses; its error message echoes
    // the header value, which would leak a malformed token into CLI output.
    new Headers(headers);
  } catch {
    return DAEMON_DETAIL_INVALID_TOKEN;
  }
  return headers;
}

export type DaemonLogSource = 'daemon' | 'server' | 'harness';
export type ManagedDaemonLogSource = Exclude<DaemonLogSource, 'daemon'>;

const MANAGED_LOG_FILENAMES: Readonly<Record<ManagedDaemonLogSource, string>> =
  {
    server: 'server.log',
    harness: 'harness.log',
  };

export const MANAGED_DB_PASSWORD_ARGV_WARNING =
  '--managed-db-password is visible in this shell process list; prefer QWEN_MANAGED_LOCAL_DB_PASSWORD or --managed-db-password-file.';

export interface ManagedDatabaseCliOptionInput {
  'managed-db-url'?: string | string[];
  'managed-db-username'?: string | string[];
  'managed-db-password'?: string | string[];
  'managed-db-password-file'?: string | string[];
}

export interface ValidatedManagedDatabaseCliOptions {
  databaseUrl?: string;
  databaseUsername?: string;
  databasePassword?: string;
  databasePasswordFile?: string;
  databaseDisplayTarget?: string;
}

export interface ManagedStartOptionInput extends ManagedDatabaseCliOptionInput {
  managed?: boolean;
  'managed-data-dir'?: string | string[];
  'managed-approval-mode'?: string | string[];
  'managed-only'?: boolean;
  team?: boolean;
  web: boolean;
  workspace?: string | string[];
  'conversations-dir'?: string | string[];
  token?: string;
}

export type ManagedStartOptionValidation =
  | { managed: false }
  | {
      managed: true;
      managedOnly: boolean;
      team?: boolean;
      managedDataDir?: string;
      effectiveDataDir: string;
      managedApprovalMode?: DaemonDiscoveryManagedLocalApprovalMode;
      databaseUrl?: string;
      databaseUsername?: string;
      databasePassword?: string;
      databasePasswordFile?: string;
      databaseDisplayTarget?: string;
    }
  | { error: string };

export interface ManagedRestartPlanResult {
  error?: string;
  notices?: string[];
  command?: string;
  stopArgs?: string[];
  startArgs?: string[];
  workspaces?: string[];
  env?: NodeJS.ProcessEnv;
  managedDatabaseCli?: ManagedLocalDatabaseCliInput;
}

export type ManagedLogResolution =
  | { ok: true; file: string; logsDir: string }
  | { ok: false; error: string };

export function parseDaemonManagedApprovalMode(
  raw: string,
): DaemonDiscoveryManagedLocalApprovalMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'default' || normalized === 'auto-edit') {
    return normalized;
  }
  if (normalized === 'yolo') {
    throw new Error(
      '--managed-approval-mode=yolo is not supported with --managed: Hosted Workspace Shell requires a deployment default of "default" or "auto-edit". Start with "default" or "auto-edit" and select Full Access (yolo) per session in WebShell.',
    );
  }
  throw new Error(
    `Invalid --managed-approval-mode "${raw}": expected "default" or "auto-edit".`,
  );
}

export function resolveDefaultManagedDataDir(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  return path.join(getGlobalQwenDirLite(env), 'managed-local');
}

export function resolveDaemonManagedDataDir(
  raw: string | undefined,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): { explicit?: string; effective: string } {
  if (raw === undefined) {
    return { effective: resolveDefaultManagedDataDir(env) };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--managed-data-dir must not be empty.');
  }
  if (trimmed.includes('\0')) {
    throw new Error('--managed-data-dir must not contain NUL bytes.');
  }
  if (trimmed.includes(path.delimiter)) {
    throw new Error(`--managed-data-dir must not contain "${path.delimiter}".`);
  }
  const explicit = resolveConfigPathLite(trimmed, cwd);
  return { explicit, effective: explicit };
}

/**
 * Canonicalize an existing ancestor prefix via realpath while keeping trailing
 * non-existent segments so conflict matching handles platform symlinks (such as
 * macOS `/var` -> `/private/var`) even before the directory is created.
 */
export function canonicalizeManagedDataDirForMatch(directory: string): string {
  const resolved = path.resolve(directory);
  const missing: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

const MANAGED_DB_FLAGS = [
  ['managed-db-url', '--managed-db-url'],
  ['managed-db-username', '--managed-db-username'],
  ['managed-db-password', '--managed-db-password'],
  ['managed-db-password-file', '--managed-db-password-file'],
] as const;

export function hasAnyManagedDatabaseCliOption(
  input: ManagedDatabaseCliOptionInput,
): string | undefined {
  for (const [key, flag] of MANAGED_DB_FLAGS) {
    if (input[key] !== undefined) return flag;
  }
  return undefined;
}

export function validateManagedDatabaseCliOptions(
  argv: ManagedDatabaseCliOptionInput,
  options: {
    requireManaged: boolean;
    cwd?: string;
  },
): { ok: true; value: ValidatedManagedDatabaseCliOptions } | { error: string } {
  for (const [key, flag] of MANAGED_DB_FLAGS) {
    if (Array.isArray(argv[key])) {
      return { error: `pass ${flag} once.` };
    }
  }
  const rawUrl = argv['managed-db-url'] as string | undefined;
  const rawUsername = argv['managed-db-username'] as string | undefined;
  const rawPassword = argv['managed-db-password'] as string | undefined;
  const rawPasswordFile = argv['managed-db-password-file'] as
    | string
    | undefined;

  if (!options.requireManaged) {
    const firstFlag = hasAnyManagedDatabaseCliOption(argv);
    if (firstFlag) {
      return { error: `${firstFlag} requires --managed.` };
    }
    return { ok: true, value: {} };
  }

  for (const [raw, flag] of [
    [rawUrl, '--managed-db-url'],
    [rawUsername, '--managed-db-username'],
    [rawPassword, '--managed-db-password'],
    [rawPasswordFile, '--managed-db-password-file'],
  ] as const) {
    if (raw !== undefined && raw.includes('\0')) {
      return { error: `${flag} must not contain NUL bytes.` };
    }
  }
  if (rawUrl !== undefined && rawUrl.trim().length === 0) {
    return { error: '--managed-db-url must not be empty.' };
  }
  if (rawUsername !== undefined && rawUsername.trim().length === 0) {
    return { error: '--managed-db-username must not be empty.' };
  }
  if (rawPasswordFile !== undefined && rawPasswordFile.trim().length === 0) {
    return { error: '--managed-db-password-file must not be empty.' };
  }
  if (rawPassword !== undefined && rawPasswordFile !== undefined) {
    return {
      error:
        '--managed-db-password and --managed-db-password-file cannot be used together.',
    };
  }

  let databaseUrl: string | undefined;
  let databaseDisplayTarget: string | undefined;
  if (rawUrl !== undefined) {
    try {
      const validated = validateAndFormatMySqlJdbcUrl(rawUrl.trim());
      databaseUrl = validated.url;
      databaseDisplayTarget = validated.displayTarget;
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const cwd = options.cwd ?? process.cwd();
  const databaseUsername =
    rawUsername !== undefined ? rawUsername.trim() : undefined;
  const databasePasswordFile =
    rawPasswordFile !== undefined
      ? resolveConfigPathLite(rawPasswordFile.trim(), cwd)
      : undefined;

  return {
    ok: true,
    value: {
      ...(databaseUrl !== undefined ? { databaseUrl } : {}),
      ...(databaseUsername !== undefined ? { databaseUsername } : {}),
      ...(rawPassword !== undefined ? { databasePassword: rawPassword } : {}),
      ...(databasePasswordFile !== undefined ? { databasePasswordFile } : {}),
      ...(databaseDisplayTarget !== undefined ? { databaseDisplayTarget } : {}),
    },
  };
}

export function resolveManagedDatabaseEnvPasswordFile(
  value: string | undefined,
  cwd: string = process.cwd(),
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  if (
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\')
  ) {
    return trimmed;
  }
  return isFullyQualifiedPath(trimmed) ? trimmed : path.resolve(cwd, trimmed);
}

/**
 * Prepares `env` for a detached managed-local child: resolves relative
 * `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE` against the caller's cwd, passes any
 * CLI `--managed-db-password` through `QWEN_MANAGED_LOCAL_DB_PASSWORD` instead
 * of child argv, and drops superseded env password sources.
 */
export function applyManagedDatabaseChildEnv(
  env: NodeJS.ProcessEnv,
  cli: ManagedLocalDatabaseCliInput,
  cwd: string = process.cwd(),
): void {
  const envFile = resolveManagedDatabaseEnvPasswordFile(
    env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV],
    cwd,
  );
  if (envFile !== undefined) {
    env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV] = envFile;
  }
  if (cli.databasePassword !== undefined) {
    env[MANAGED_LOCAL_DB_PASSWORD_ENV] = cli.databasePassword;
    delete env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV];
  } else if (cli.databasePasswordFile !== undefined) {
    delete env[MANAGED_LOCAL_DB_PASSWORD_ENV];
    delete env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV];
  }
}

export function addManagedDatabaseOptions<T>(yargs: Argv<T>): Argv<T> {
  return yargs
    .option('managed-db-url', {
      type: 'string',
      requiresArg: true,
      describe:
        'MySQL JDBC URL for --managed (for example jdbc:mysql://127.0.0.1:3306/qwen_managed_agent)',
    })
    .option('managed-db-username', {
      type: 'string',
      requiresArg: true,
      describe: 'MySQL username for --managed when a MySQL URL is configured',
    })
    .option('managed-db-password', {
      type: 'string',
      requiresArg: true,
      describe:
        'MySQL password for --managed; prefer QWEN_MANAGED_LOCAL_DB_PASSWORD or --managed-db-password-file',
    })
    .option('managed-db-password-file', {
      type: 'string',
      requiresArg: true,
      describe:
        'Path to an owner-only file containing the MySQL password for --managed',
    }) as Argv<T>;
}

function appendReplayOptionValue(
  args: string[],
  flag: string,
  value: string | undefined,
): void {
  if (value === undefined) return;
  if (value.startsWith('-')) {
    args.push(`${flag}=${value}`);
  } else {
    args.push(flag, value);
  }
}

export function appendManagedDatabaseStartArgs(
  childArgs: string[],
  options: {
    managedDbUrl?: string;
    managedDbUsername?: string;
    managedDbPasswordFile?: string;
  },
): void {
  appendReplayOptionValue(childArgs, '--managed-db-url', options.managedDbUrl);
  appendReplayOptionValue(
    childArgs,
    '--managed-db-username',
    options.managedDbUsername,
  );
  appendReplayOptionValue(
    childArgs,
    '--managed-db-password-file',
    options.managedDbPasswordFile,
  );
}

function hasManagedSecurityProfileEnv(env: NodeJS.ProcessEnv): boolean {
  const normalizedTarget = MANAGED_SECURITY_PROFILE_KEY.replace(/_/g, '');
  return Object.keys(env).some(
    (key) => key.replace(/[._-]/g, '').toUpperCase() === normalizedTarget,
  );
}

// `serve --managed` rejects these spellings itself; refusing here keeps the
// launcher from reporting success for a child that cannot start.
function assertCanonicalManagedSecurityProfileKey(
  env: NodeJS.ProcessEnv,
): void {
  const key = Object.keys(env).find(
    (name) =>
      name !== MANAGED_SECURITY_PROFILE_KEY &&
      name.replace(/[._-]/g, '').toUpperCase() ===
        MANAGED_SECURITY_PROFILE_KEY.replace(/_/g, ''),
  );
  if (key !== undefined) {
    throw new Error(
      'Use only QWEN_MANAGED_AGENT_SECURITY_PROFILE for Managed startup.',
    );
  }
}

export async function prepareManagedStartChildEnv(
  env: NodeJS.ProcessEnv,
  managedConfig: Extract<ManagedStartOptionValidation, { managed: true }>,
  token: string | undefined,
  childCwd: string = process.cwd(),
  deps: ResolveManagedLocalDatabaseDeps = {},
): Promise<void> {
  scrubFileSourcedDelegation(env);
  scrubFileSourcedWorkerGatewayEnv(env);
  assertCanonicalManagedSecurityProfileKey(env);
  const profileConfigured =
    Boolean(managedConfig.team) || hasManagedSecurityProfileEnv(env);
  if (token === undefined) {
    // An inherited empty/whitespace QWEN_SERVER_TOKEN would make
    // `serve --managed` fail explicit-token validation instead of reusing
    // `state.json`'s persisted loopback publicToken.
    delete env['QWEN_SERVER_TOKEN'];
  }
  applyManagedDatabaseChildEnv(env, managedConfig);
  await canonicalizeManagedLocalDataDirectory(managedConfig.effectiveDataDir);
  if (
    profileConfigured &&
    resolveManagedLocalWorkerGatewayConfig(
      {
        dataDirectory: managedConfig.effectiveDataDir,
        defaultEnabled: false,
        // Skip the real dbPath check so a profile rejection is not masked by
        // a directory error the child would report later anyway.
        dbPath: ':memory:',
      },
      env,
      childCwd,
    ).mode !== 'disabled'
  ) {
    throw new Error('trusted-local does not support Worker Gateway.');
  }
  Object.assign(
    env,
    buildManagedLocalWorkerGatewayChildEnv(
      env,
      childCwd,
      managedConfig.effectiveDataDir,
      !profileConfigured,
    ),
  );
  await resolveManagedLocalDatabaseConfig(managedConfig, {
    ...deps,
    env,
    cwd: childCwd,
  });
}

/** `qwen serve --managed` refuses Bun, too, but only after it has started. */
function managedRuntimeError(): string | undefined {
  return 'bun' in process.versions
    ? '--managed requires Node.js; it is not supported on Bun or in the single-file executable.'
    : undefined;
}

export function validateManagedStartOptions(
  argv: ManagedStartOptionInput,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): ManagedStartOptionValidation {
  const rawDataDir = argv['managed-data-dir'];
  if (argv.team && (!argv.managed || !argv['managed-only'] || !rawDataDir)) {
    return {
      error:
        '--team restart requires --managed --managed-only and --managed-data-dir.',
    };
  }
  if (Array.isArray(rawDataDir)) {
    return { error: 'pass --managed-data-dir once.' };
  }
  const rawApprovalMode = argv['managed-approval-mode'];
  if (Array.isArray(rawApprovalMode)) {
    return { error: 'pass --managed-approval-mode once.' };
  }
  const dbCheck = validateManagedDatabaseCliOptions(argv, {
    requireManaged: argv.managed === true,
    cwd,
  });
  if (!argv.managed) {
    if (rawDataDir !== undefined) {
      return { error: '--managed-data-dir requires --managed.' };
    }
    if (rawApprovalMode !== undefined) {
      return { error: '--managed-approval-mode requires --managed.' };
    }
    if (argv['managed-only'] === true) {
      return { error: '--managed-only requires --managed.' };
    }
    if ('error' in dbCheck) {
      return dbCheck;
    }
    return { managed: false };
  }
  const runtimeError = managedRuntimeError();
  if (runtimeError) return { error: runtimeError };
  if ('error' in dbCheck) {
    return dbCheck;
  }

  if (!argv.web) {
    return {
      error:
        '--no-web is not supported with --managed; --managed always serves the fused WebShell.',
    };
  }
  if (argv.token !== undefined && argv.token.trim().length === 0) {
    return { error: '--token must not be empty.' };
  }

  const managedOnly = argv['managed-only'] === true;
  if (managedOnly) {
    if (argv['conversations-dir'] !== undefined) {
      return {
        error: '--managed-only cannot be combined with --conversations-dir.',
      };
    }
  }

  try {
    const managedApprovalMode =
      rawApprovalMode !== undefined
        ? parseDaemonManagedApprovalMode(rawApprovalMode)
        : undefined;
    const { explicit, effective } = resolveDaemonManagedDataDir(
      rawDataDir,
      env,
      cwd,
    );
    return {
      managed: true,
      managedOnly,
      ...(argv.team ? { team: true } : {}),
      ...(explicit !== undefined ? { managedDataDir: explicit } : {}),
      effectiveDataDir: effective,
      ...(managedApprovalMode !== undefined ? { managedApprovalMode } : {}),
      ...dbCheck.value,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function findConflictingManagedDaemon(
  entries: readonly DaemonDiscoveryEntry[],
  effectiveDataDir: string,
  options: {
    env?: Readonly<NodeJS.ProcessEnv>;
    isLive?: (record: DaemonDiscoveryRecord) => boolean;
  } = {},
): DaemonDiscoveryEntry | undefined {
  const defaultDataDir = resolveDefaultManagedDataDir(options.env);
  const targetCanonical = canonicalizeManagedDataDirForMatch(effectiveDataDir);
  const isLive =
    options.isLive ??
    ((record: DaemonDiscoveryRecord) =>
      pidResolvableHere(record, currentPidNamespace()) &&
      isProcessAlive(record.pid) &&
      processStartMatchesRecord(
        record.startedAt,
        processStartTime(record.pid),
      ));
  return entries.find((candidate) => {
    if (!candidate.record.managedLocal?.enabled) return false;
    const candidateDataDir =
      candidate.record.managedLocal.dataDirectory ?? defaultDataDir;
    if (
      canonicalizeManagedDataDirForMatch(candidateDataDir) !== targetCanonical
    ) {
      return false;
    }
    return isLive(candidate.record);
  });
}

export function resolveManagedLocalLogFile(
  record: DaemonDiscoveryRecord,
  source: ManagedDaemonLogSource,
): ManagedLogResolution {
  if (!record.managedLocal?.enabled) {
    return {
      ok: false,
      error: `--source ${source} is only supported for managed-local daemons (port ${record.port}).`,
    };
  }
  const dataDir = record.managedLocal.dataDirectory;
  if (!dataDir || dataDir.includes('\0') || !isFullyQualifiedPath(dataDir)) {
    return {
      ok: false,
      error: `cannot locate ${source} log for port ${record.port}: the discovery record has no valid managedLocal.dataDirectory.`,
    };
  }

  let dataStat: fs.Stats;
  try {
    dataStat = fs.lstatSync(dataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: false,
        error: `managed-local data directory not found: ${dataDir}`,
      };
    }
    return {
      ok: false,
      error: `cannot inspect managed-local data directory ${dataDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) {
    return {
      ok: false,
      error: `refusing to read ${source} log: managed-local data directory must be a non-symlink directory (${dataDir}).`,
    };
  }

  let realDataDir: string;
  try {
    realDataDir = fs.realpathSync(dataDir);
  } catch (error) {
    return {
      ok: false,
      error: `cannot resolve managed-local data directory ${dataDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  const logsDir = path.join(realDataDir, 'logs');
  let realLogsDir = logsDir;
  try {
    const logsStat = fs.lstatSync(logsDir);
    if (logsStat.isSymbolicLink() || !logsStat.isDirectory()) {
      return {
        ok: false,
        error: `refusing to read ${source} log: logs directory must be a non-symlink directory (${logsDir}).`,
      };
    }
    realLogsDir = fs.realpathSync(logsDir);
    if (realLogsDir !== logsDir || path.dirname(realLogsDir) !== realDataDir) {
      return {
        ok: false,
        error: `refusing to read ${source} log: logs directory resolves outside ${realDataDir}.`,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        ok: false,
        error: `cannot inspect managed-local logs directory ${logsDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  const filename = MANAGED_LOG_FILENAMES[source];
  const file = path.join(realLogsDir, filename);
  if (path.dirname(file) !== realLogsDir || path.basename(file) !== filename) {
    return {
      ok: false,
      error: `refusing to read ${source} log outside ${realLogsDir}.`,
    };
  }

  try {
    const fileStat = fs.lstatSync(file);
    if (fileStat.isSymbolicLink()) {
      return {
        ok: false,
        error: `refusing to read symlinked ${source} log: ${file}`,
      };
    }
    if (!fileStat.isFile()) {
      return {
        ok: false,
        error: `refusing to read non-regular ${source} log: ${file}`,
      };
    }
    const realFile = fs.realpathSync(file);
    if (path.dirname(realFile) !== realLogsDir) {
      return {
        ok: false,
        error: `refusing to read ${source} log outside ${realLogsDir}.`,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        ok: false,
        error: `cannot inspect ${source} log ${file}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  return { ok: true, file, logsDir: realLogsDir };
}

/**
 * Team restarts require a live, initialized account gateway, not just static HTML.
 * Otherwise probe the pre-auth WebShell root (`GET /`) for a managed-local front door
 * started on loopback without an explicit bearer token. While `bootstrapApp`
 * is still starting `runtimeApp`, `GET /` hits `bearerAuth` and answers 401;
 * once `runtimeApp` mounts (after Java readiness, Hosted Harness readiness,
 * and default workspace creation already succeeded), `GET /` answers 200.
 */
export async function probeManagedLocalFrontDoorReady(
  record: DaemonDiscoveryRecord,
  timeoutMs: number = 1_500,
  requireInitializedSetup: boolean = true,
): Promise<boolean> {
  try {
    if (record.managedLocal?.team) {
      if (
        !record.managedLocal.managedOnly ||
        !record.managedLocal.dataDirectory ||
        !record.managedOnlyWorkspaces ||
        record.auth !== 'bearer' ||
        !record.requireAuth ||
        !['127.0.0.1', '::1', '[::1]'].includes(record.hostname) ||
        !record.url.startsWith('http://') ||
        record.url !==
          `http://${formatHostForAuthority(record.hostname)}:${record.port}` ||
        !listenerIdentityVerified(record)
      )
        return false;
      const status = await fetch(new URL('/team/auth/status', record.url), {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      const body = await status.json();
      return (
        status.status === 200 &&
        typeof body.needsSetup === 'boolean' &&
        (!requireInitializedSetup || body.needsSetup === false) &&
        listenerIdentityVerified(record)
      );
    }
    const response = await fetch(new URL('/', record.url), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    const ok = response.ok;
    await response.body?.cancel();
    return ok;
  } catch {
    return false;
  }
}

export type NoFollowLogOpenResult =
  | { ok: true; handle: fsp.FileHandle; stat: fs.Stats }
  | { ok: false; kind: 'missing' }
  | { ok: false; kind: 'refused'; error: string };

export async function openNoFollowRegularFile(
  file: string,
): Promise<NoFollowLogOpenResult> {
  const opened = await openNoFollowRegularFileForRead(file);
  if (opened.ok) {
    return opened;
  }
  if (opened.kind === 'missing') {
    return { ok: false, kind: 'missing' };
  }
  if (opened.kind === 'symlink') {
    return {
      ok: false,
      kind: 'refused',
      error: `refusing to read symlinked log file: ${file}`,
    };
  }
  if (opened.kind === 'unverifiable') {
    return {
      ok: false,
      kind: 'refused',
      error: `refusing to read log file whose identity cannot be verified: ${file}`,
    };
  }
  return {
    ok: false,
    kind: 'refused',
    error: `refusing to read non-regular log file: ${file}`,
  };
}

export function formatManagedStartSummary(
  record: DaemonDiscoveryRecord,
  logPath: string,
): string {
  const managedLocal = record.managedLocal!;
  const modeLabel = managedLocal.managedOnly
    ? 'managed-local (managed-only)'
    : 'managed-local';
  const dbDetail =
    managedLocal.databaseEngine === 'mysql'
      ? managedLocal.databaseTarget
        ? `db=mysql(${managedLocal.databaseTarget})`
        : 'db=mysql'
      : managedLocal.databaseEngine === 'h2'
        ? 'db=h2'
        : undefined;
  const modeDetails = [
    modeLabel,
    ...(managedLocal.approvalMode
      ? [`approval=${managedLocal.approvalMode}`]
      : []),
    ...(dbDetail ? [dbDetail] : []),
    ...(managedLocal.dataDirectory
      ? [`data=${managedLocal.dataDirectory}`]
      : []),
  ].join(', ');
  const lines = [
    `qwen daemon: started pid ${record.pid} on ${record.url}`,
    `qwen daemon: mode ${modeDetails}`,
    ...(!managedLocal.managedOnly
      ? [`qwen daemon: workspace ${record.primaryWorkspace}`]
      : []),
    `qwen daemon: logs ${logPath}`,
    `qwen daemon: managed logs \`qwen daemon logs --port ${record.port} --source server|harness\``,
    `qwen daemon: stop with \`qwen daemon stop --port ${record.port}\``,
  ];
  return lines.join('\n');
}

export function buildManagedLocalRestartPlan(
  record: DaemonDiscoveryRecord,
  options: ManagedDatabaseCliOptionInput & {
    token?: string;
    web?: boolean;
    requireAuth?: boolean;
    force?: boolean;
  },
  command: string,
  prefix: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): ManagedRestartPlanResult {
  const runtimeError = managedRuntimeError();
  if (runtimeError) return { error: runtimeError };
  if (options.web === false) {
    return {
      error:
        '--no-web is not supported when restarting a managed-local daemon; --managed always serves the fused WebShell.',
    };
  }
  if (options.requireAuth === false) {
    return {
      error:
        '--no-require-auth is not supported when restarting a managed-local daemon; the fused front door always requires bearer authentication.',
    };
  }
  if (options.token !== undefined && options.token.trim().length === 0) {
    return { error: '--token must not be empty.' };
  }

  const dbCheck = validateManagedDatabaseCliOptions(options, {
    requireManaged: true,
    cwd,
  });
  if ('error' in dbCheck) {
    return { error: dbCheck.error };
  }
  const dbCli = dbCheck.value;
  const managedLocal = record.managedLocal!;
  if (
    managedLocal.databaseEngine === 'h2' &&
    hasAnyManagedDatabaseCliOption(options) !== undefined
  ) {
    return {
      error:
        `port ${record.port} is bound to embedded H2 storage and cannot restart with --managed-db-*; ` +
        'stop it and start a dedicated --managed-data-dir for MySQL.',
    };
  }
  if (
    managedLocal.databaseEngine === 'mysql' &&
    managedLocal.databaseTarget &&
    dbCli.databaseDisplayTarget &&
    dbCli.databaseDisplayTarget !== managedLocal.databaseTarget
  ) {
    return {
      error:
        `--managed-db-url targets "${dbCli.databaseDisplayTarget}", ` +
        `but port ${record.port} is bound to "${managedLocal.databaseTarget}".`,
    };
  }

  const managedOnly = managedLocal.managedOnly === true;
  if (managedLocal.team && (!managedOnly || !managedLocal.dataDirectory)) {
    return {
      error:
        'Cannot replay --team without Managed-only mode and a data directory.',
    };
  }
  let workspaces: string[] | undefined;
  if (managedOnly) {
    workspaces = record.managedOnlyWorkspaces;
  } else {
    workspaces = record.startupWorkspaces?.length
      ? record.startupWorkspaces
      : record.workspaces.length <= 1
        ? [record.primaryWorkspace]
        : undefined;
    if (!workspaces) {
      return {
        error:
          `the daemon on port ${record.port} was started by an older qwen that did not record its startup workspaces; ` +
          `stop it and start it again with \`qwen daemon start --managed --port ${record.port} --workspace <path>\`.`,
      };
    }
  }

  if (managedLocal.team && options.token !== undefined) {
    return {
      error: 'After team setup, run `qwen daemon restart` without --token.',
    };
  }
  // Neither the stop preflight nor the replacement's --wait can use a setup bearer.
  const token = managedLocal.team
    ? undefined
    : options.token?.trim() ||
      baseEnv['QWEN_SERVER_TOKEN']?.trim() ||
      undefined;
  if (!isLoopbackBind(record.hostname) && !token) {
    return {
      error:
        'restarting a non-loopback managed-local daemon requires --token or QWEN_SERVER_TOKEN.',
    };
  }

  const notices: string[] = [];
  if (managedOnly && record.managedOnlyWorkspaces === undefined) {
    notices.push(
      'restarting a managed-only daemon started by an older qwen that did not record its explicit Managed workspaces; no --workspace directories will be replayed. Start a replacement with `qwen daemon start --managed --managed-only --workspace <path>` if needed.',
    );
  }
  if (options.token) {
    notices.push(
      '--token is visible in this shell process list; prefer QWEN_SERVER_TOKEN.',
    );
  }
  if (dbCli.databasePassword !== undefined) {
    notices.push(MANAGED_DB_PASSWORD_ARGV_WARNING);
  }
  notices.push(
    'restarting a managed-local daemon: continuing an active Managed Session may wait for its previous SQL writer lease to expire (60s default).',
  );
  notices.push(
    'restarting a managed-local daemon does not replay --allow-origin or --channel (the discovery record does not carry them, and `qwen daemon start` does not support --channel); ' +
      'if this instance was started with cross-origin embeds or --channel, stop it and start it again with the original flags.',
  );

  const env = { ...baseEnv };
  scrubFileSourcedDelegation(env);
  scrubFileSourcedWorkerGatewayEnv(env);
  if (token) {
    env['QWEN_SERVER_TOKEN'] = token;
  } else {
    delete env['QWEN_SERVER_TOKEN'];
  }
  applyManagedDatabaseChildEnv(env, dbCli, cwd);
  // The replacement `qwen daemon start` runs in this CLI cwd and spawns
  // `qwen serve --managed` inside the first workspace unless --managed-only.
  const workerGatewayCwd = managedOnly ? cwd : (workspaces?.[0] ?? cwd);
  const workerGatewayDataDirectory =
    managedLocal.dataDirectory ?? resolveDefaultManagedDataDir(env);
  try {
    const profile = resolveManagedLocalSecurityProfile(
      env,
      record.hostname,
      managedLocal.team,
    );
    const { env: gatewayEnv, explicitlyDisabled } =
      extractManagedLocalWorkerGatewayChildEnv(
        env,
        workerGatewayCwd,
        workerGatewayDataDirectory,
      );
    Object.assign(env, gatewayEnv);
    const preflightDirInvalid = inspectManagedLocalDataDirectoryPreflight(
      workerGatewayDataDirectory,
    );
    if (
      managedLocal.dataDirectory === undefined &&
      preflightDirInvalid &&
      preflightDirInvalid !== 'invalid'
    ) {
      throw new Error(
        preflightDirInvalid === 'symlink'
          ? 'Managed data directory cannot be a symbolic link.'
          : 'Managed data directory must be a directory.',
      );
    }
    if (!explicitlyDisabled) {
      const hasExplicitGatewayTarget = Boolean(
        gatewayEnv[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled] ||
          gatewayEnv[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url] ||
          gatewayEnv[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.dbPath],
      );
      // Defer unverified dataDirectory dbPath checks to
      // validateManagedLocalRestartDatabase, which runs lstat(dataDirectory)
      // first so symlink/file data-dir refusals keep their specific error.
      const deferDefaultDbPath =
        managedLocal.dataDirectory !== undefined &&
        (!hasExplicitGatewayTarget ||
          (preflightDirInvalid !== undefined &&
            !gatewayEnv[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.dbPath]));
      const workerGatewayConfig = resolveManagedLocalWorkerGatewayConfig(
        {
          dataDirectory: workerGatewayDataDirectory,
          defaultEnabled: profile === undefined,
          ...(deferDefaultDbPath ? { dbPath: ':memory:' } : {}),
        },
        gatewayEnv,
        workerGatewayCwd,
      );
      if (profile && workerGatewayConfig.mode !== 'disabled') {
        return {
          error: managedLocal.team
            ? '--team cannot restart with Worker Gateway enabled.'
            : 'trusted-local does not support Worker Gateway.',
        };
      }
      if (workerGatewayConfig.mode === 'spawn') {
        assertWorkerGatewaySpawnPortsAvailable(
          workerGatewayConfig,
          new Map([[record.port, 'daemon port']]),
        );
      }
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const stopArgs = [...prefix, 'daemon', 'stop', '--port', String(record.port)];
  if (options.force) stopArgs.push('--force');

  const startArgs = [
    ...prefix,
    'daemon',
    'start',
    '--managed',
    '--port',
    String(record.port),
    '--hostname',
    record.hostname,
    '--wait',
  ];
  if (managedLocal.dataDirectory !== undefined) {
    startArgs.push('--managed-data-dir', managedLocal.dataDirectory);
  }
  if (managedLocal.approvalMode !== undefined) {
    startArgs.push('--managed-approval-mode', managedLocal.approvalMode);
  }
  appendManagedDatabaseStartArgs(startArgs, {
    managedDbUrl: dbCli.databaseUrl,
    managedDbUsername: dbCli.databaseUsername,
    managedDbPasswordFile: dbCli.databasePasswordFile,
  });
  if (managedOnly) {
    startArgs.push('--managed-only');
    if (managedLocal.team) startArgs.push('--team');
  } else if (record.conversationsDir !== undefined) {
    startArgs.push('--conversations-dir', record.conversationsDir);
  }
  for (const workspace of workspaces ?? []) {
    startArgs.push('--workspace', workspace);
  }

  const managedDatabaseCli: ManagedLocalDatabaseCliInput = {
    ...(dbCli.databaseUrl !== undefined
      ? { databaseUrl: dbCli.databaseUrl }
      : {}),
    ...(dbCli.databaseUsername !== undefined
      ? { databaseUsername: dbCli.databaseUsername }
      : {}),
    ...(dbCli.databasePassword !== undefined
      ? { databasePassword: dbCli.databasePassword }
      : {}),
    ...(dbCli.databasePasswordFile !== undefined
      ? { databasePasswordFile: dbCli.databasePasswordFile }
      : {}),
  };

  return {
    notices,
    command,
    stopArgs,
    startArgs,
    ...(workspaces !== undefined ? { workspaces } : {}),
    env,
    ...(Object.keys(managedDatabaseCli).length > 0
      ? { managedDatabaseCli }
      : {}),
  };
}

interface ExpectedManagedDatabaseBinding {
  engine: DaemonDiscoveryManagedLocalDatabaseEngine;
  target?: string;
  passwordProtected?: boolean;
}

function hasAnyManagedDatabaseEnvVar(
  env: Readonly<NodeJS.ProcessEnv> | undefined,
): boolean {
  if (!env) return false;
  return (
    (env[MANAGED_LOCAL_DB_URL_ENV]?.trim().length ?? 0) > 0 ||
    (env[MANAGED_LOCAL_DB_USERNAME_ENV]?.trim().length ?? 0) > 0 ||
    (env[MANAGED_LOCAL_DB_PASSWORD_ENV]?.length ?? 0) > 0 ||
    (env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV]?.trim().length ?? 0) > 0
  );
}

/**
 * Validates that a `qwen daemon restart` against a managed-local daemon has
 * compatible database configuration before stopping the live daemon.
 */
export async function validateManagedLocalRestartDatabase(
  record: DaemonDiscoveryRecord,
  plan: ManagedRestartPlanResult,
  deps: ResolveManagedLocalDatabaseDeps = {},
): Promise<void> {
  const managedLocal = record.managedLocal;
  if (!managedLocal?.enabled) return;

  const liveExpected: ExpectedManagedDatabaseBinding | undefined =
    managedLocal.databaseEngine !== undefined
      ? {
          engine: managedLocal.databaseEngine,
          ...(managedLocal.databaseTarget
            ? { target: managedLocal.databaseTarget }
            : {}),
          ...(managedLocal.databasePasswordProtected === true
            ? { passwordProtected: true }
            : {}),
        }
      : undefined;
  const dataDirectory = managedLocal.dataDirectory;
  let storageState: ManagedLocalStorageState | undefined;
  if (dataDirectory !== undefined) {
    if (
      !dataDirectory ||
      dataDirectory.includes('\0') ||
      !isFullyQualifiedPath(dataDirectory)
    ) {
      throw new Error(
        `managed-local daemon on port ${record.port} records an invalid data directory ${JSON.stringify(dataDirectory)}; inspect the daemon discovery record before restarting.`,
      );
    }
    try {
      storageState = await inspectManagedLocalStorageState(dataDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        throw new Error('Managed data directory must be a directory.');
      }
      throw error;
    }
    if (!storageState) {
      const invalid = inspectManagedLocalDataDirectoryPreflight(dataDirectory);
      if (invalid && invalid !== 'invalid') {
        throw new Error(
          invalid === 'symlink'
            ? 'Managed data directory cannot be a symbolic link.'
            : 'Managed data directory must be a directory.',
        );
      }
    }
  }
  const childCwd =
    managedLocal.managedOnly === true
      ? process.cwd()
      : (plan.workspaces?.[0] ?? process.cwd());
  if (managedLocal.team && (!storageState || !plan.env)) {
    throw new Error(
      'Cannot verify the original team data directory. Check it and restart manually with the original `qwen serve --managed --team` arguments.',
    );
  }
  let persistedState:
    | Awaited<ReturnType<typeof readManagedLocalStateFile>>
    | undefined;
  if (storageState && plan.env) {
    persistedState = await readManagedLocalStateFile(
      storageState.canonicalDataDirectory,
    );
    if (
      (persistedState?.schemaVersion === 2) !==
      (managedLocal.team === true)
    ) {
      throw new Error(
        'Team mode does not match the recorded state. Restart manually with the original serve arguments.',
      );
    }
    if (persistedState?.team) {
      const { adminActorId, users } = persistedState.team;
      if (
        !users.find((user) => user.actorId === adminActorId)?.passwordDigest
      ) {
        throw new Error(
          'Finish team administrator setup before running `qwen daemon restart`.',
        );
      }
      if (
        storageState.canonicalDataDirectory !== dataDirectory ||
        !(await probeManagedLocalFrontDoorReady(record))
      ) {
        throw new Error(
          'Cannot verify the initialized team daemon. Check the original directory and restart manually with the original `qwen serve --managed --team` arguments.',
        );
      }
    }
  }
  if (plan.env && (storageState || dataDirectory === undefined)) {
    const gatewayDataDirectory =
      storageState?.canonicalDataDirectory ??
      resolveDefaultManagedDataDir(plan.env);
    if (persistedState === undefined && dataDirectory === undefined) {
      persistedState = await readManagedLocalStateFile(gatewayDataDirectory);
    }
    const profile = resolveManagedLocalSecurityProfile(
      plan.env,
      record.hostname,
      managedLocal.team,
    );
    // A restart from an environment without the variable must keep the
    // posture the data directory was created under.
    const effectiveProfile =
      profile ??
      (persistedState?.securityProfile === 'trusted-local'
        ? 'trusted-local'
        : undefined);
    const workerGatewayConfig = resolveManagedLocalWorkerGatewayConfig(
      {
        dataDirectory: gatewayDataDirectory,
        defaultEnabled: effectiveProfile === undefined,
      },
      plan.env,
      childCwd,
    );
    if (effectiveProfile && workerGatewayConfig.mode !== 'disabled') {
      throw new Error('trusted-local does not support Worker Gateway.');
    }
    if (workerGatewayConfig.mode === 'spawn') {
      const reservedPorts = new Map<number, string>([
        [record.port, 'daemon port'],
        ...(persistedState
          ? ([[persistedState.javaPort, 'Java control plane port']] as const)
          : []),
      ]);
      assertWorkerGatewaySpawnPortsAvailable(
        workerGatewayConfig,
        reservedPorts,
      );
    }
  }
  const diskExpected = storageState?.binding;
  if (liveExpected && diskExpected) {
    if (liveExpected.engine !== diskExpected.engine) {
      throw new Error(
        `managed-local discovery for port ${record.port} records ${liveExpected.engine} storage but data directory ${managedLocal.dataDirectory} records ${diskExpected.engine}; inspect the data directory before restarting.`,
      );
    }
    if (liveExpected.engine === 'mysql') {
      if (!diskExpected.target) {
        throw new Error(
          `managed-local storage metadata for port ${record.port} records databaseEngine "mysql" without a databaseTarget; inspect or choose a fresh --managed-data-dir.`,
        );
      }
      if (liveExpected.target && diskExpected.target !== liveExpected.target) {
        throw new Error(
          `managed-local data directory (${managedLocal.dataDirectory}) is bound to MySQL database ${diskExpected.target}, not ${liveExpected.target}; inspect or choose a fresh --managed-data-dir.`,
        );
      }
    }
  }
  const expected = liveExpected ?? diskExpected;
  const mysqlInferredOnlyFromDisk =
    liveExpected === undefined && diskExpected?.engine === 'mysql';

  const cli = plan.managedDatabaseCli ?? {};
  const hasCli = Object.keys(cli).length > 0;
  const env = deps.env ?? plan.env ?? {};
  if (!expected && !hasCli && !hasAnyManagedDatabaseEnvVar(env)) {
    return;
  }

  const resolved = await resolveManagedLocalDatabaseConfig(cli, {
    ...deps,
    env,
    cwd: childCwd,
  });

  if (expected?.engine === 'mysql') {
    if (!expected.target) {
      throw new Error(
        `managed-local storage metadata for port ${record.port} records databaseEngine "mysql" without a databaseTarget; inspect or choose a fresh --managed-data-dir.`,
      );
    }
    if (resolved.engine !== 'mysql') {
      throw new Error(
        `restarting MySQL-backed managed-local daemon on port ${record.port} (${expected.target}) requires MySQL configuration via --managed-db-url, ${MANAGED_LOCAL_DB_URL_ENV}, or managed.database settings.`,
      );
    }
    if (resolved.displayTarget !== expected.target) {
      throw new Error(
        `configured MySQL target "${resolved.displayTarget}" does not match port ${record.port}'s bound target "${expected.target}".`,
      );
    }
    if (liveExpected?.passwordProtected && resolved.password.length === 0) {
      throw new Error(
        `managed-local daemon on port ${record.port} is password-protected; restarting requires a non-empty MySQL password via --managed-db-password, --managed-db-password-file, ${MANAGED_LOCAL_DB_PASSWORD_ENV}, ${MANAGED_LOCAL_DB_PASSWORD_FILE_ENV}, or managed.database settings.`,
      );
    }
    if (
      mysqlInferredOnlyFromDisk &&
      resolved.password.length === 0 &&
      !resolved.passwordSourceConfigured
    ) {
      throw new Error(
        `managed-local daemon on port ${record.port} is recorded as MySQL-backed (${expected.target}) only on disk, with no record of whether it used a password, and no MySQL password was configured for this restart. Provide the password via --managed-db-password, --managed-db-password-file, ${MANAGED_LOCAL_DB_PASSWORD_ENV}, ${MANAGED_LOCAL_DB_PASSWORD_FILE_ENV}, or managed.database settings; if the MySQL account intentionally has no password, pass an explicit empty password source such as --managed-db-password "" or ${MANAGED_LOCAL_DB_PASSWORD_ENV}="".`,
      );
    }
    if (storageState) {
      checkManagedLocalMySqlRestartCompatibility(storageState, expected.target);
    }
    return;
  }

  if (expected?.engine === 'h2' && resolved.engine === 'mysql') {
    throw new Error(
      `port ${record.port} is bound to embedded H2 storage and cannot restart into MySQL (${resolved.displayTarget}); stop it and start a dedicated --managed-data-dir for MySQL.`,
    );
  }
}

const MANAGED_OPS_DETAIL_TIMEOUT_MS = 2_500;
const MAX_MANAGED_OPS_DETAIL_BYTES = 128 * 1024;

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0B';
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(kib >= 100 ? 0 : 1)}KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(mib >= 100 ? 0 : 1)}MiB`;
  return `${(mib / 1024).toFixed(1)}GiB`;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return {
        ok: false,
        error: `managed ops response exceeded ${Math.round(maxBytes / 1024)} KiB limit`,
      };
    }
    return { ok: true, text };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          error: `managed ops response exceeded ${Math.round(maxBytes / 1024)} KiB limit`,
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function hasFiniteNumbers(value: unknown, fields: readonly string[]): boolean {
  return (
    isRecord(value) && fields.every((field) => isFiniteNumber(value[field]))
  );
}

function isOptionalRecord(
  value: unknown,
): value is Record<string, unknown> | undefined {
  return value === undefined || isRecord(value);
}

function isManagedLocalOpsStatus(
  value: unknown,
): value is ManagedLocalOpsStatusResponse {
  if (!isRecord(value)) return false;
  if (value['schemaVersion'] !== 1) return false;
  if (
    value['overallStatus'] !== 'ok' &&
    value['overallStatus'] !== 'degraded' &&
    value['overallStatus'] !== 'error'
  ) {
    return false;
  }
  const java = value['java'];
  const harness = value['harness'];
  if (
    !isRecord(java) ||
    typeof java['status'] !== 'string' ||
    !isRecord(harness) ||
    typeof harness['status'] !== 'string'
  ) {
    return false;
  }

  const runtime = value['runtime'];
  if (!isOptionalRecord(runtime)) return false;
  if (runtime && !isOptionalFiniteNumber(runtime['totalManagedRssBytes'])) {
    return false;
  }

  const controlPlane = value['controlPlane'];
  if (!isOptionalRecord(controlPlane)) return false;
  if (controlPlane) {
    if (
      controlPlane['workloadUnavailable'] !== undefined &&
      typeof controlPlane['workloadUnavailable'] !== 'boolean'
    ) {
      return false;
    }
    if (
      controlPlane['sessions'] !== undefined &&
      !hasFiniteNumbers(controlPlane['sessions'], ['active', 'harnessPlaced'])
    ) {
      return false;
    }
    if (
      controlPlane['turns'] !== undefined &&
      !hasFiniteNumbers(controlPlane['turns'], [
        'active',
        'actionParked',
        'recoveryBlocked',
      ])
    ) {
      return false;
    }
    if (
      !isOptionalFiniteNumber(controlPlane['pendingActions']) ||
      !isOptionalFiniteNumber(controlPlane['recoveryBlockedHeads'])
    ) {
      return false;
    }
    if (
      controlPlane['claimBacklog'] !== undefined &&
      !hasFiniteNumbers(controlPlane['claimBacklog'], ['count', 'oldestAgeMs'])
    ) {
      return false;
    }
    if (controlPlane['jvm'] !== undefined) {
      const jvm = controlPlane['jvm'];
      if (
        !isRecord(jvm) ||
        !isFiniteNumber(jvm['heapUsedBytes']) ||
        !(jvm['heapMaxBytes'] === null || isFiniteNumber(jvm['heapMaxBytes']))
      ) {
        return false;
      }
    }
    if (
      controlPlane['dataSource'] !== undefined &&
      !hasFiniteNumbers(controlPlane['dataSource'], [
        'active',
        'maxActive',
        'waitThreads',
        'connectErrors',
      ])
    ) {
      return false;
    }
  }

  const storage = value['storage'];
  if (!isOptionalRecord(storage)) return false;
  if (storage) {
    if (
      storage['databaseEngine'] !== undefined &&
      storage['databaseEngine'] !== 'h2' &&
      storage['databaseEngine'] !== 'mysql'
    ) {
      return false;
    }
    if (
      storage['databaseTarget'] !== undefined &&
      typeof storage['databaseTarget'] !== 'string'
    ) {
      return false;
    }
  }

  const workers = value['workers'];
  if (
    workers !== undefined &&
    !hasFiniteNumbers(workers, ['total', 'alive', 'stale'])
  ) {
    return false;
  }

  const takeover = value['takeover'];
  if (takeover !== undefined) {
    if (
      !isRecord(takeover) ||
      (takeover['phase'] !== 'settling' && takeover['phase'] !== 'steady') ||
      typeof takeover['leaseTakeoverActive'] !== 'boolean' ||
      !isFiniteNumber(takeover['leaseTakeoverRemainingMs'])
    ) {
      return false;
    }
  }

  const workerGateway = value['workerGateway'];
  if (workerGateway !== undefined) {
    if (
      !isRecord(workerGateway) ||
      typeof workerGateway['enabled'] !== 'boolean' ||
      (workerGateway['mode'] !== 'disabled' &&
        workerGateway['mode'] !== 'external' &&
        workerGateway['mode'] !== 'spawn') ||
      typeof workerGateway['healthy'] !== 'boolean' ||
      (workerGateway['externalShellEnabled'] !== undefined &&
        typeof workerGateway['externalShellEnabled'] !== 'boolean') ||
      (workerGateway['publicUrl'] !== undefined &&
        typeof workerGateway['publicUrl'] !== 'string')
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Fetches `/managed/local/ops/status` for a running managed-local daemon.
 * Returns `undefined` on 404 (older runtime without the route), the parsed
 * snapshot on 200, or a short error string on auth/transport/schema failure.
 */
export async function fetchManagedLocalOpsDetail(
  record: DaemonDiscoveryRecord,
  allowToken: boolean,
  tokenOverride?: string,
  timeoutMs: number = MANAGED_OPS_DETAIL_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<ManagedLocalOpsStatusResponse | string | undefined> {
  const token =
    record.auth === 'bearer'
      ? tokenOverride?.trim() || process.env['QWEN_SERVER_TOKEN']?.trim()
      : undefined;
  if (token && !allowToken) {
    return 'listener identity unverified; not sending QWEN_SERVER_TOKEN';
  }
  const headers = buildDaemonDetailHeaders(token);
  if (typeof headers === 'string') return headers;
  try {
    const response = await fetchImpl(
      new URL('/managed/local/ops/status', record.url),
      {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
        ...(headers ? { headers } : {}),
      },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return DAEMON_DETAIL_AUTH_REQUIRED;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return `managed ops endpoint returned HTTP ${response.status}`;
    }
    const body = await readBoundedText(response, MAX_MANAGED_OPS_DETAIL_BYTES);
    if (!body.ok) return body.error;
    const parsed: unknown = JSON.parse(body.text);
    return isManagedLocalOpsStatus(parsed)
      ? parsed
      : 'invalid managed ops status response';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function formatManagedLocalOpsDetail(
  record: DaemonDiscoveryRecord,
  ops: ManagedLocalOpsStatusResponse | string,
  sanitize: (value: string) => string,
): string {
  if (typeof ops === 'string') {
    return `qwen daemon: port ${record.port}: managed detail unavailable: ${sanitize(ops)}`;
  }
  const parts: string[] = [
    `managed=${sanitize(ops.overallStatus)}`,
    typeof ops.java.actuatorStatus === 'string' && ops.java.actuatorStatus
      ? `java=${sanitize(ops.java.status)}(${sanitize(ops.java.actuatorStatus)})`
      : `java=${sanitize(ops.java.status)}`,
    typeof ops.harness.state === 'string' && ops.harness.state
      ? `harness=${sanitize(ops.harness.status)}(${sanitize(ops.harness.state)})`
      : `harness=${sanitize(ops.harness.status)}`,
  ];
  if (ops.storage?.databaseEngine === 'mysql') {
    const target = ops.storage.databaseTarget
      ? sanitize(ops.storage.databaseTarget).trim()
      : '';
    parts.push(target ? `db=mysql(${target})` : 'db=mysql');
  } else if (ops.storage?.databaseEngine === 'h2') {
    parts.push('db=h2');
  }

  const cp = ops.controlPlane;
  if (cp) {
    if (cp.workloadUnavailable) {
      parts.push('workload=unavailable');
    } else {
      if (cp.sessions) {
        parts.push(
          `sessions=${cp.sessions.active}(${cp.sessions.harnessPlaced}placed)`,
        );
      }
      if (cp.turns) {
        const flags: string[] = [];
        if (cp.turns.actionParked > 0) {
          flags.push(`parked=${cp.turns.actionParked}`);
        }
        if (cp.turns.recoveryBlocked > 0) {
          flags.push(`blocked=${cp.turns.recoveryBlocked}`);
        }
        parts.push(
          flags.length > 0
            ? `turns=${cp.turns.active}(${flags.join(',')})`
            : `turns=${cp.turns.active}`,
        );
      }
      if ((cp.pendingActions ?? 0) > 0) {
        parts.push(`pendingActions=${cp.pendingActions}`);
      }
      if ((cp.recoveryBlockedHeads ?? 0) > 0) {
        parts.push(`blockedHeads=${cp.recoveryBlockedHeads}`);
      }
      if (cp.claimBacklog && cp.claimBacklog.count > 0) {
        const oldestSec = Math.max(
          0,
          Math.round(cp.claimBacklog.oldestAgeMs / 1_000),
        );
        parts.push(`claimQueue=${cp.claimBacklog.count}(${oldestSec}s)`);
      }
    }
    if (cp.jvm) {
      const maxStr =
        cp.jvm.heapMaxBytes !== null
          ? formatCompactBytes(cp.jvm.heapMaxBytes)
          : 'unbounded';
      parts.push(`jvm=${formatCompactBytes(cp.jvm.heapUsedBytes)}/${maxStr}`);
    }
    if (cp.dataSource) {
      const dsFlags: string[] = [];
      if (cp.dataSource.waitThreads > 0) {
        dsFlags.push(`wait=${cp.dataSource.waitThreads}`);
      }
      if (cp.dataSource.connectErrors > 0) {
        dsFlags.push(`err=${cp.dataSource.connectErrors}`);
      }
      parts.push(
        dsFlags.length > 0
          ? `pool=${cp.dataSource.active}/${cp.dataSource.maxActive}(${dsFlags.join(',')})`
          : `pool=${cp.dataSource.active}/${cp.dataSource.maxActive}`,
      );
    }
  }

  if (ops.runtime?.totalManagedRssBytes !== undefined) {
    parts.push(`rss=${formatCompactBytes(ops.runtime.totalManagedRssBytes)}`);
  }
  if (ops.workers && ops.workers.total > 0) {
    parts.push(
      ops.workers.stale > 0
        ? `workers=${ops.workers.alive}/${ops.workers.total}(stale=${ops.workers.stale})`
        : `workers=${ops.workers.alive}/${ops.workers.total}`,
    );
  }
  if (
    ops.takeover &&
    ops.takeover.phase === 'settling' &&
    ops.takeover.leaseTakeoverActive
  ) {
    const remainingSec = Math.max(
      1,
      Math.ceil(ops.takeover.leaseTakeoverRemainingMs / 1_000),
    );
    parts.push(`takeover=${remainingSec}s`);
  }

  const workerGateway = extractOptionalWorkerGatewayStatus(ops);
  if (workerGateway?.enabled) {
    const healthLabel = workerGateway.healthy ? 'healthy' : 'unhealthy';
    const modePrefix =
      workerGateway.mode && workerGateway.mode !== 'disabled'
        ? `${workerGateway.mode}:`
        : '';
    const target = workerGateway.publicUrl
      ? sanitize(workerGateway.publicUrl).trim()
      : '';
    parts.push(
      target
        ? `workerGateway=${modePrefix}${healthLabel}(${target})`
        : `workerGateway=${modePrefix}${healthLabel}`,
    );
    if (workerGateway.externalShellEnabled === true) {
      parts.push('externalShell=on');
    }
  }

  return `qwen daemon: port ${record.port}: ${parts.join(' ')}`;
}

function extractManagedLocalWorkerGatewayChildEnv(
  env: NodeJS.ProcessEnv = {},
  cwd: string = process.cwd(),
  dataDirectory?: string,
): { env: Record<string, string>; explicitlyDisabled: boolean } {
  const normalizedEnv: NodeJS.ProcessEnv =
    process.platform === 'win32'
      ? Object.fromEntries(
          Object.entries(env).map(([k, v]) => [k.toUpperCase(), v]),
        )
      : env;
  const rawEnvEnabled = isDelegationFileSourced(
    MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled,
  )
    ? undefined
    : normalizedEnv[MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]?.trim();
  const rawExternalShell = isDelegationFileSourced(
    MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell,
  )
    ? undefined
    : normalizedEnv[
        MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell
      ]?.trim();
  if (
    rawEnvEnabled &&
    ['0', 'false', 'no', 'off'].includes(rawEnvEnabled.toLowerCase())
  ) {
    if (rawExternalShell) {
      resolveManagedLocalWorkerGatewayConfig(
        dataDirectory !== undefined ? { dataDirectory } : {},
        {
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: rawEnvEnabled,
          [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.externalShell]:
            rawExternalShell,
        },
        cwd,
      );
    }
    return {
      env: { [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: rawEnvEnabled },
      explicitlyDisabled: true,
    };
  }
  const result: Record<string, string> = {};
  for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
    if (isDelegationFileSourced(key)) continue;
    const val = normalizedEnv[key]?.trim();
    if (!val) continue;
    if (
      key === MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url ||
      key === MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerUrl
    ) {
      result[key] = validateManagedLocalWorkerGatewayUrl(val, key);
    } else {
      result[key] = val;
    }
  }
  return { env: result, explicitlyDisabled: false };
}

/**
 * Builds minimal opt-in environment overrides to pass optional worker-gateway
 * settings to a managed-local `qwen serve --managed` child process. Returns an
 * empty object by default when env does not opt in.
 */
export function buildManagedLocalWorkerGatewayChildEnv(
  env: NodeJS.ProcessEnv = {},
  cwd: string = process.cwd(),
  dataDirectory?: string,
  defaultEnabled = false,
): Record<string, string> {
  const { env: result, explicitlyDisabled } =
    extractManagedLocalWorkerGatewayChildEnv(env, cwd, dataDirectory);
  if (explicitlyDisabled) return result;
  // Validate the complete config (boolean flags, host/port range, collisions,
  // entry file against the actual child cwd, token constraints and gateway
  // management/origin rules) before a caller ever stops a running daemon or
  // spawns a replacement child process.
  resolveManagedLocalWorkerGatewayConfig(
    { dataDirectory, defaultEnabled },
    result,
    cwd,
  );
  return result;
}

function extractOptionalWorkerGatewayStatus(
  ops: ManagedLocalOpsStatusResponse,
): Partial<ManagedLocalWorkerGatewayStatus> | undefined {
  const candidate = (ops as unknown as Record<string, unknown>)[
    'workerGateway'
  ];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined;
  }
  const record = candidate as Record<string, unknown>;
  if (record['enabled'] !== true) {
    return undefined;
  }
  const mode = record['mode'];
  return {
    enabled: true,
    ...(mode === 'external' || mode === 'spawn' || mode === 'disabled'
      ? { mode }
      : {}),
    healthy: record['healthy'] === true,
    ...(typeof record['externalShellEnabled'] === 'boolean'
      ? { externalShellEnabled: record['externalShellEnabled'] }
      : {}),
    ...(typeof record['publicUrl'] === 'string'
      ? { publicUrl: record['publicUrl'] }
      : {}),
  };
}
