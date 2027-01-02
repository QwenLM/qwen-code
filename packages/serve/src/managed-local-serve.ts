/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getServeHost } from './host.js';
import {
  isFixedLauncher,
  resolveManagedUpdate,
} from './managed-local-update.js';
import {
  appendFileSync,
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { translateWindowsWorkspaceForPosixSandbox } from '@qwen-code/acp-bridge/workspacePaths';
import {
  DELEGATION_ENV,
  WORKTREE_DELEGATION_ENV,
  isDelegationFileSourced,
  scrubFileSourcedDelegation,
} from './managed-local-delegation-env.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
  writeStdoutLine,
} from './support/utils/stdioHelpers.js';
import {
  createPrimaryRuntimeCredentialGate,
  parseAllowOriginPatterns,
} from './auth.js';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import {
  isManagedLocalDatabaseEnvKey,
  isManagedLocalDatabaseSecretEnv,
  MANAGED_LOCAL_MYSQL_DRIVER,
  managedLocalDatabaseEnvExclusionSpec,
  resolveManagedLocalDatabaseConfig,
  type ManagedLocalDatabaseConfig,
} from './managed-local-database.js';
import type {
  ManagedLocalChannelSupervisorHandle,
  ManagedLocalWorkspaceBinding,
  ResolvedManagedLocalChannel,
} from './managed-local-channels.js';
import {
  MANAGED_LOCAL_ENV_EXCLUSIONS_ENV,
  serializeManagedLocalEnvExclusions,
} from '@qwen-code/settings/config/managed-env-exclusions.js';
import {
  buildFrontDoorRunQwenServeOptions,
  MANAGED_SECURITY_PROFILE_KEY,
  parseManagedLocalApprovalMode,
  resolveManagedLocalFrontDoorToken,
  resolveManagedLocalSecurityProfile,
  validateManagedLocalFrontDoorConfig,
  type ManagedLocalApprovalMode,
  type ManagedLocalServeOptions,
} from './managed-local-frontdoor-options.js';
import { startManagedLocalGateway } from './managed-local-gateway.js';
import { removeDaemonToken } from './daemon-discovery.js';
import { consumeExecveProcessStartedAt } from './daemon-identity.js';
import { buildManagedLocalExternalShellSpringProperties } from './managed-local-external-shell.js';
import {
  assertWorkerGatewaySpawnPortsAvailable,
  buildManagedLocalWorkerGatewayJavaEnv,
  describeDisabledDefaultWorkerGatewayNotice,
  inspectManagedLocalDataDirectoryPreflight,
  isManagedWorkerGatewayEntry,
  ownsBundledGatewayPairing,
  resolveManagedLocalWorkerGatewayConfig,
  startManagedLocalWorkerGateway,
  type ManagedLocalWorkerGatewayHandle,
} from './managed-local-worker-gateway.js';
import {
  ManagedLocalPersonalWorker,
  readCliEntryPackageVersion,
} from './managed-local-personal-worker.js';
import { isManagedLocalWorkerManagementUrl } from './managed-local-worker-management.js';
import {
  readManagedLocalRuntimeMetadata,
  resolveManagedLocalRuntime,
  type ManagedLocalRuntime,
  type ManagedLocalRuntimeMetadata,
  type ManagedLocalRuntimeSource,
} from './managed-local-runtime.js';
import {
  invalidateManagedLocalRuntimeCache,
  isManagedLocalRuntimeCacheEnabled,
  JVM_LAUNCH_ENV_KEYS,
  prepareManagedLocalJavaLaunch,
  startManagedLocalCdsTraining,
  type ManagedLocalCdsTrainingHandle,
} from './managed-local-runtime-cache.js';
import {
  openManagedLocalState,
  readManagedLocalStateFile,
  resolveManagedLocalStateDirectory,
  resetManagedLocalStorageBeforeStartup,
  type ManagedLocalState,
} from './managed-local-state.js';
import { captureLogOffset } from './managed-local-storage-doctor.js';
import { signedManagedHeaders } from './managed-local-web.js';
import { isWorktreeRetentionFlushError } from './server/workspace-shutdown.js';
import type { RunHandle } from './run-qwen-serve.js';
import {
  createRestartWorkspaceValidator,
  validateAndCanonicalizeWorkspaceInput,
  validateDistinctNonNestedWorkspaces,
} from './serve-option-validation.js';
import { loadServingTlsFiles } from './serving-tls-options.js';
import { resolveWebShellDir } from './web-shell-resolver.js';
import {
  loadManagedLocalModels,
  type ManagedLocalModel,
} from './managed-local-models.js';
import {
  MANAGED_LOCAL_TELEMETRY_DIR_ENV,
  resolveManagedLocalTelemetryDir,
} from './managed-local-telemetry.js';
import {
  ensureManagedLocalAssetManifestPaths,
  readManagedLocalAssetManifestActivity,
} from './managed-local-assets-bridge.js';
import { shouldEnableManagedLocalAot } from './managed-local-aot.js';

export type { ManagedLocalApprovalMode, ManagedLocalServeOptions };

const DELEGATION_PROPERTY =
  'qwen.managed-agent.harness.cross-workspace-delegation-enabled';
const WORKTREE_DELEGATION_PROPERTY =
  'qwen.managed-agent.harness.same-workspace-worktree-delegation-enabled';
const DELEGATION_PROPERTIES_COMPACT = new Set(
  [DELEGATION_PROPERTY, WORKTREE_DELEGATION_PROPERTY].map((property) =>
    property.replace(/[.-]/g, '').toUpperCase(),
  ),
);
const HARNESS_RESTART_WINDOW_MS = 60_000;
const HARNESS_MAX_RESTARTS_IN_WINDOW = 3;
const HARNESS_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000] as const;

function appendLifecycleLog(logPath: string, message: string): void {
  try {
    appendFileSync(
      logPath,
      `${new Date().toISOString()} [managed-local] ${message}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Best-effort diagnostics; stderr already carries the event.
  }
}

function reapProcessGroup(pid: number | undefined): void {
  if (!pid || process.platform === 'win32') return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') {
      writeStderrLine(
        `qwen serve --managed: failed to clean up harness process group ${pid}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function waitForBackoff(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Java TenantContextFilter, BrokerValues.requireTenantId, and ma_*.tenant_id
// all enforce a 36-character tenant budget; bare UUID v4 installationId fits.
export function resolveManagedLocalTenantId(
  state: Pick<ManagedLocalState, 'installationId'>,
): string {
  return state.installationId;
}

function withGitCeilingDirectories(
  existing: string | undefined,
  ...directories: string[]
): string | undefined {
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!value || seen.has(value)) {
      return;
    }
    seen.add(value);
    entries.push(value);
  };
  if (existing) {
    for (const entry of existing.split(path.delimiter)) {
      if (entry) add(entry);
      else entries.push('');
    }
  }
  for (const directory of directories) {
    if (directory.includes(path.delimiter)) {
      throw new Error(
        `Managed data directory "${directory}" cannot contain "${path.delimiter}" because GIT_CEILING_DIRECTORIES uses it as the path list separator. Use a different --managed-data-dir.`,
      );
    }
    add(directory);
  }
  return entries.length > 0 ? entries.join(path.delimiter) : undefined;
}

const WORKER_GATEWAY_CONFIG_ENV_PREFIX = 'QWEN_MANAGED_LOCAL_WORKER_GATEWAY';
const WORKER_GATEWAY_RUNTIME_ENV_PREFIX = 'QWEN_MANAGED_WORKER_GATEWAY';

function isManagedLocalWorkerGatewayConfigEnvKey(name: string): boolean {
  const normalized = name.replace(/\./g, '_').toUpperCase();
  return (
    normalized === WORKER_GATEWAY_CONFIG_ENV_PREFIX ||
    normalized.startsWith(`${WORKER_GATEWAY_CONFIG_ENV_PREFIX}_`)
  );
}

function isManagedLocalWorkerGatewayEnvKey(name: string): boolean {
  const normalized = name.replace(/\./g, '_').toUpperCase();
  return (
    isManagedLocalWorkerGatewayConfigEnvKey(name) ||
    normalized.startsWith(`${WORKER_GATEWAY_RUNTIME_ENV_PREFIX}_`)
  );
}

const MAX_HOST_VERSION_LENGTH = 64;
const DISALLOWED_HOST_VERSION_CHAR_RE =
  /[\p{Cc}\p{Cf}\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u2028\u2029]/gu;
const PLACEHOLDER_HOST_VERSIONS = new Set(['unknown', 'dev', 'test']);

function normalizeHostVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(DISALLOWED_HOST_VERSION_CHAR_RE, '')
    .trim()
    .slice(0, MAX_HOST_VERSION_LENGTH);
  if (!cleaned) return undefined;
  const stripped = /^[vV]\d/.test(cleaned) ? cleaned.slice(1) : cleaned;
  if (PLACEHOLDER_HOST_VERSIONS.has(stripped.toLowerCase())) return undefined;
  return stripped;
}

export function managedLocalJavaEnvironment(
  state: ManagedLocalState,
  directory: string,
  runtime: ManagedLocalRuntime,
  models: readonly ManagedLocalModel[] = [],
  approvalMode: ManagedLocalApprovalMode = 'default',
  assetManifestPaths?: { mcpManifestPath: string; hookManifestPath: string },
  database: ManagedLocalDatabaseConfig = { engine: 'h2' },
  options?: {
    internalPort?: number;
    externalWorkspaceCompanionEnabled?: boolean;
    externalWorkspaceShellEnabled?: boolean;
  },
  crossWorkspaceDelegationEnabled?: boolean,
  worktreeDelegationEnabled?: boolean,
): NodeJS.ProcessEnv {
  const resolvedApprovalMode = parseManagedLocalApprovalMode(approvalMode);
  const internalPort = options?.internalPort;
  const externalWorkspaceCompanionEnabled =
    options?.externalWorkspaceCompanionEnabled === true;
  const externalWorkspaceShellEnabled =
    options?.externalWorkspaceShellEnabled === true;
  if (externalWorkspaceShellEnabled) {
    if (!externalWorkspaceCompanionEnabled) {
      throw new Error(
        'External workspace Shell requires external workspace companion to be enabled.',
      );
    }
  }
  const sessionStoreBaseUrl =
    internalPort !== undefined
      ? `http://127.0.0.1:${internalPort}`
      : `http://127.0.0.1:${state.javaPort}`;
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      // Spring Boot's SystemEnvironmentPropertySource resolves relaxed names
      // (lowercase, dotted) ahead of the canonical uppercase form, so scrub on
      // the normalized name: an ambient `spring.application.json` or
      // `MANAGEMENT_SERVER_PORT` would otherwise override the loopback and
      // approval-mode pins or move actuator off the probed main port.
      const normalized = name.replace(/\./g, '_').toUpperCase();
      const canonical = normalized.replace(/[-_]/g, '');
      return (
        !JVM_LAUNCH_ENV_KEYS.has(normalized) &&
        canonical !== 'QWENMANAGEDLOCALLOOPBACKADMISSION' &&
        canonical !== 'QWENMANAGEDAGENTRUNTIMEBROKEREXTERNALUSERSHELL' &&
        canonical !== 'QWENMANAGEDAGENTRUNTIMEBROKEREXTERNALWEBTERMINAL' &&
        !normalized.startsWith('SPRING_') &&
        !normalized.startsWith('SERVER_') &&
        !normalized.startsWith('MANAGEMENT_') &&
        !normalized.startsWith('QWEN_MANAGED_LOCAL_DB_') &&
        normalized !== DELEGATION_ENV &&
        normalized !== WORKTREE_DELEGATION_ENV &&
        !DELEGATION_PROPERTIES_COMPACT.has(canonical) &&
        !isManagedLocalWorkerGatewayEnvKey(name) &&
        (!normalized.startsWith('QWEN_MANAGED_AGENT_') ||
          normalized.startsWith('QWEN_MANAGED_AGENT_TELEMETRY_')) &&
        !normalized.startsWith('QWEN_HOSTED_') &&
        normalized !== 'QWEN_SERVER_TOKEN' &&
        !isManagedLocalDatabaseSecretEnv(name, database)
      );
    }),
  );
  const hasExplicitComponentTimingsEnv = Object.entries(environment).some(
    ([key, value]) =>
      key.replace(/[.-]/g, '_').toUpperCase() ===
        'QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED' &&
      typeof value === 'string' &&
      value.trim().length > 0,
  );
  const gitCeilingDirectories = withGitCeilingDirectories(
    environment['GIT_CEILING_DIRECTORIES'],
    directory,
  );
  return {
    ...environment,
    ...(gitCeilingDirectories
      ? { GIT_CEILING_DIRECTORIES: gitCeilingDirectories }
      : {}),
    ...(database.engine === 'mysql'
      ? {
          QWEN_MANAGED_LOCAL_SCHEMA_PREFLIGHT: '1',
          SPRING_DATASOURCE_URL: database.url,
          SPRING_DATASOURCE_DRIVER_CLASS_NAME: MANAGED_LOCAL_MYSQL_DRIVER,
          SPRING_DATASOURCE_USERNAME: database.username,
          SPRING_DATASOURCE_PASSWORD: database.password,
        }
      : {}),
    SPRING_APPLICATION_JSON: JSON.stringify({
      'server.address': '127.0.0.1',
      'server.port': String(state.javaPort),
      'qwen.managed-agent.harness.approval-mode': resolvedApprovalMode,
      [DELEGATION_PROPERTY]:
        typeof crossWorkspaceDelegationEnabled === 'boolean'
          ? crossWorkspaceDelegationEnabled
          : undefined,
      [WORKTREE_DELEGATION_PROPERTY]:
        typeof worktreeDelegationEnabled === 'boolean'
          ? worktreeDelegationEnabled
          : undefined,
      'qwen.managed-agent.runtime-broker.session-worktrees-enabled':
        process.platform !== 'win32',
      'qwen.managed-agent.runtime-broker.local-github-auth-enabled': true,
      'qwen.managed-agent.runtime-broker.tool-measurements': true,
      'qwen.managed-agent.runtime-broker.web-terminal': true,
      'qwen.managed-agent.runtime-broker.external-user-shell': false,
      'qwen.managed-agent.runtime-broker.external-web-terminal': false,
      ...(hasExplicitComponentTimingsEnv
        ? {}
        : {
            'qwen.managed-agent.telemetry.session-component-timings-enabled': true,
          }),
      'qwen.managed-agent.model-catalog': models,
      'qwen.managed-agent.definition-models': models.map(
        (model) => model.modelId,
      ),
      'qwen.managed-agent.definition-tool-profiles': [
        'hosted-workspace-shell/1',
      ],
      ...(internalPort !== undefined
        ? {
            'qwen.managed-agent.channels.enabled': true,
            'qwen.managed-agent.internal-server.address': '127.0.0.1',
            'qwen.managed-agent.internal-server.port': String(internalPort),
          }
        : {}),
      ...(externalWorkspaceCompanionEnabled
        ? {
            'qwen.managed-agent.runtime-broker.external-workspace-companion-enabled': true,
            'qwen.managed-agent.runtime-broker.external-owner-recovery-enabled': true,
          }
        : {}),
      ...(externalWorkspaceShellEnabled
        ? buildManagedLocalExternalShellSpringProperties(sessionStoreBaseUrl)
        : {}),
    }),
    SPRING_PROFILES_ACTIVE: 'managed-local',
    SERVER_ADDRESS: '127.0.0.1',
    SERVER_PORT: String(state.javaPort),
    QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY: directory,
    QWEN_MANAGED_AGENT_LOCAL_TENANT_ID: resolveManagedLocalTenantId(state),
    QWEN_MANAGED_AGENT_AUTH_MODE: 'signed',
    QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY: state.signingKey,
    QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: '',
    QWEN_MANAGED_AGENT_LOCAL_DIRECTORY_IMPORT_ENABLED: 'true',
    QWEN_MANAGED_AGENT_SERVER_ADDRESS: '127.0.0.1',
    QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED: 'true',
    QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL: sessionStoreBaseUrl,
    ...(internalPort !== undefined
      ? {
          QWEN_MANAGED_AGENT_CHANNELS_ENABLED: 'true',
          QWEN_MANAGED_AGENT_INTERNAL_SERVER_ADDRESS: '127.0.0.1',
          QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT: String(internalPort),
        }
      : {}),
    QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY: state.writerBindingKey,
    QWEN_MANAGED_AGENT_WORKSPACE_ID: createHash('sha256')
      .update(path.join(directory, 'legacy'))
      .digest('hex')
      .slice(0, 16),
    QWEN_MANAGED_AGENT_WORKSPACE_CWD: path.join(directory, 'legacy'),
    QWEN_MANAGED_AGENT_WORKSPACE_CREATION_ROOT: path.join(
      directory,
      'workspaces',
    ),
    QWEN_MANAGED_AGENT_HARNESS_ENABLED: 'true',
    QWEN_MANAGED_AGENT_HARNESS_TOKEN: state.harnessToken,
    QWEN_MANAGED_AGENT_CAPABILITY_DIGEST: state.capabilityDigest,
    QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED: 'true',
    QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED: 'true',
    QWEN_MANAGED_AGENT_APPROVAL_MODE: resolvedApprovalMode,
    // Relaxed-binding property override ensures cached runtime JARs whose
    // application-managed-local.yml predates the placeholder also honor it.
    QWEN_MANAGED_AGENT_HARNESS_APPROVAL_MODE: resolvedApprovalMode,
    QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN: state.brokerToken,
    QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER: 'local-process',
    ...(externalWorkspaceCompanionEnabled
      ? {
          QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED: 'true',
          QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED: 'true',
        }
      : {}),
    QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY: 'false',
    QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID: 'managed-local-v1',
    QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY: state.runtimeCredentialKey,
    QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY: path.join(directory, 'runtime'),
    QWEN_MANAGED_AGENT_NODE_EXECUTABLE: process.execPath,
    QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY: runtime.cliEntry,
    QWEN_HOME: path.join(directory, 'worker-home'),
    ...(assetManifestPaths
      ? {
          QWEN_MANAGED_MCP_CONFIG: assetManifestPaths.mcpManifestPath,
          QWEN_MANAGED_HOOK_CONFIG: assetManifestPaths.hookManifestPath,
        }
      : {}),
  };
}

export const MANAGED_CHILD_STOP_GRACE_MS = 35_000;

async function stopChild(
  child: ChildProcess,
  processGroup: boolean,
): Promise<void> {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    if (processGroup) reapProcessGroup(child.pid);
    return;
  }
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );
  child.kill('SIGTERM');
  const stopped = await Promise.race([
    exited.then(() => true),
    delay(MANAGED_CHILD_STOP_GRACE_MS, false, { ref: false }),
  ]);
  if (!stopped) {
    // The Harness owns its ACP children. Java workers retain SQL ownership
    // across a control-plane exit and must not be killed as a process group.
    try {
      if (processGroup) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    await exited;
  }
}

export interface ManagedLocalServeDeps {
  backupConfigFile?: string;
  /** Only CLI entrypoints opt into replacing their own process on update. */
  updateRestartArgv?: readonly string[];
}

export function managedLocalStandaloneArtifactName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `qwen-code-managed-local-${platform}-${arch}.tar.gz`;
}

function buildManagedLocalManualUpdateInstructions(
  source: ManagedLocalRuntimeSource | undefined,
  { team, managedOnly }: ManagedLocalServeOptions,
  javaSource: 'bundled' | 'system' | undefined,
  cliEntry: string,
  bootstrap: string | undefined,
): ((latestVersion: string) => readonly string[]) | undefined {
  if (isFixedLauncher(cliEntry, bootstrap)) {
    return (version) => [
      `External launcher points to a fixed CLI version. Update the startup script to use the stable qwen launcher and a matching Managed runtime for v${version}, then restart manually.`,
    ];
  }
  const restartCmd = team
    ? 'qwen serve --managed --team with the original arguments, including any --managed-data-dir'
    : managedOnly
      ? 'qwen serve --managed --managed-only'
      : 'qwen serve --managed';
  if (source === 'colocated') {
    return (latestVersion: string) => [
      `Download and extract ${managedLocalStandaloneArtifactName()} (v${latestVersion}), then restart ${restartCmd}.`,
    ];
  }
  if (source === 'explicit') {
    return (latestVersion: string) => [
      `Update Qwen Code to v${latestVersion}, point QWEN_MANAGED_LOCAL_RUNTIME_DIR at a matching runtime build, then restart ${restartCmd}.`,
    ];
  }
  // Non-one-click installation shapes (Homebrew, npx, local clones, or a
  // launcher validation failure) with a bundled-JRE installed runtime still
  // need explicit guidance because the new CLI may have no system Java 21.
  if (source === 'installed' && javaSource !== 'system') {
    return (latestVersion: string) => [
      `This instance relies on a bundled Java runtime. Install Java 21 or preinstall the matching Managed runtime for v${latestVersion}, then update Qwen Code and restart ${restartCmd}.`,
    ];
  }
  if (source === 'installed' || source === 'fallback') {
    return (latestVersion: string) => [
      `Update Qwen Code to v${latestVersion} using your installation method, then restart ${restartCmd}. If the new release pins a different Managed runtime version, install Java 21 or preinstall that runtime first.`,
    ];
  }
  return undefined;
}

export function validateManagedWorkspace(
  entry: string,
  managedOnly: boolean,
): string {
  const cwd = validateAndCanonicalizeWorkspaceInput(entry);
  if (!managedOnly) return cwd;
  // A trailing separator can hide whitespace until the child trims the canonical path.
  if (cwd !== cwd.trim()) {
    throw new Error(
      '--workspace must not have leading or trailing whitespace.',
    );
  }
  const input = translateWindowsWorkspaceForPosixSandbox(entry);
  const resolved = path.resolve(input);
  // The legacy canonicalizer collapses '..' before following symlinks.
  if (input !== resolved && realpathSync.native(input) !== cwd) {
    throw new Error(
      `Invalid --workspace "${entry}": ambiguous directory. Use the real path.`,
    );
  }
  // lstat follows a trailing slash. Keep POSIX parent traversal for the leaf check.
  let leaf = process.platform === 'win32' ? resolved : input;
  while (process.platform !== 'win32' && leaf.length > 1) {
    if (leaf.endsWith('/')) leaf = leaf.slice(0, -1);
    else if (leaf.endsWith('/.')) leaf = leaf.slice(0, -2) || '/';
    else break;
  }
  if (
    lstatSync(resolved).isSymbolicLink() ||
    (leaf !== resolved && lstatSync(leaf).isSymbolicLink())
  ) {
    throw new Error(`Invalid --workspace "${entry}": symbolic link.`);
  }
  return cwd;
}

export function validateManagedWorkspaces(
  entries: readonly string[],
  managedOnly: boolean,
): string[] {
  const canonical = entries.map((entry) =>
    validateManagedWorkspace(entry, managedOnly),
  );
  const workspaces = managedOnly ? [...new Set(canonical)] : canonical;
  validateDistinctNonNestedWorkspaces(workspaces);
  return workspaces;
}

export async function runManagedLocalServe(
  options: ManagedLocalServeOptions,
  deps: ManagedLocalServeDeps = {},
): Promise<{
  url: string;
  resolvedToken: string;
  webShellMounted: true;
  finished: Promise<number>;
  close(): Promise<void>;
}> {
  const recoveryStamp = process.env['QWEN_MANAGED_UPDATE_RECOVERY'];
  delete process.env['QWEN_MANAGED_UPDATE_RECOVERY'];
  const inheritedProcessStartedAt = consumeExecveProcessStartedAt();
  const legacy = options.managedOnly
    ? undefined
    : await import('./run-qwen-serve.js');
  const processStartedAt =
    inheritedProcessStartedAt ??
    new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
  if (
    !Number.isInteger(options.port) ||
    options.port < 0 ||
    options.port > 65535
  ) {
    throw new Error('--port must be an integer from 0 to 65535.');
  }
  const fallbackCwd = process.cwd();
  const validated = validateManagedLocalFrontDoorConfig(options, fallbackCwd);
  const { approvalMode } = validated;
  const teamModels = options.team
    ? await (async () => {
        const { parseTeamModels } = await import('./managed-team-catalog.js');
        try {
          return parseTeamModels(
            process.env['QWEN_TEAM_CHAT_MODELS'],
            process.env['QWEN_TEAM_CHAT_PORT'],
            process.env['QWEN_TEAM_CHAT_MODEL'],
          );
        } catch (error) {
          throw new Error(
            'Invalid team chat configuration: check QWEN_TEAM_CHAT_MODELS JSON (unique IDs) or the legacy QWEN_TEAM_CHAT_PORT and QWEN_TEAM_CHAT_MODEL pair without mixing modes.',
            { cause: error },
          );
        }
      })()
    : undefined;
  // Pin this decision across execve: channel loading can later populate
  // process.env from a workspace file, and execve loses that provenance.
  const deploymentEnv = process.env;
  const workerGatewayOperatorEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(deploymentEnv)) {
    if (
      isManagedLocalWorkerGatewayConfigEnvKey(name) &&
      value !== undefined &&
      !isDelegationFileSourced(name)
    ) {
      // On Windows, process.env is case-insensitive while a plain object is
      // not; normalize config keys to uppercase so lookups match win32 env.
      const key = process.platform === 'win32' ? name.toUpperCase() : name;
      workerGatewayOperatorEnv[key] = value;
    }
  }
  const crossWorkspaceDelegationEnabled =
    deploymentEnv[DELEGATION_ENV] === 'true' &&
    !isDelegationFileSourced(DELEGATION_ENV);
  const worktreeDelegationEnabled =
    deploymentEnv[WORKTREE_DELEGATION_ENV] === 'true' &&
    !isDelegationFileSourced(WORKTREE_DELEGATION_ENV);
  let profile = resolveManagedLocalSecurityProfile(
    deploymentEnv,
    validated.hostname,
    options.team,
    options.channelSelection !== undefined,
  );
  let expectedLoopbackAddress =
    profile === undefined
      ? undefined
      : validated.hostname === '[::1]'
        ? '::1'
        : validated.hostname;
  if (options.allowOrigins && options.allowOrigins.length > 0) {
    parseAllowOriginPatterns(options.allowOrigins);
  }
  const tlsFiles = loadServingTlsFiles(validated.tlsCert, validated.tlsKey);
  const workspaceEntries = Array.isArray(validated.workspace)
    ? validated.workspace
    : [validated.workspace];
  const validateWorkspace = (entry: string) =>
    validateManagedWorkspace(entry, options.managedOnly === true);
  const canonicalWorkspaces = workspaceEntries.map(validateWorkspace);
  const imports = options.managedOnly ? [...new Set(canonicalWorkspaces)] : [];
  validateDistinctNonNestedWorkspaces(
    options.managedOnly ? imports : canonicalWorkspaces,
  );
  const channelConfigCwd = options.managedOnly
    ? fallbackCwd
    : (canonicalWorkspaces[0] ?? fallbackCwd);
  const channelsRequested = options.channelSelection !== undefined;
  let managedChannelsModule:
    | typeof import('./managed-local-channels.js')
    | undefined;
  let resolvedChannels: ResolvedManagedLocalChannel[] = [];
  if (channelsRequested) {
    managedChannelsModule = await import('./managed-local-channels.js');
    resolvedChannels = await managedChannelsModule.resolveManagedLocalChannels(
      options.channelSelection!,
      channelConfigCwd,
    );
  }
  const database = await resolveManagedLocalDatabaseConfig({
    databaseUrl: options.databaseUrl,
    databaseUsername: options.databaseUsername,
    databasePassword: options.databasePassword,
    databasePasswordFile: options.databasePasswordFile,
  });
  if (options.resetLocalStorage && database.engine === 'mysql') {
    throw new Error(
      '--reset-local-storage only applies to the embedded local H2 database and cannot reset an external MySQL database.',
    );
  }
  // Only recover before opening state: Java may migrate the database afterwards.
  let runtime: ManagedLocalRuntime;
  let webShellDir: string;
  try {
    runtime = await resolveManagedLocalRuntime();
    const assets = resolveWebShellDir();
    if (!assets)
      throw new Error(
        'The Managed distribution requires built WebShell assets.',
      );
    webShellDir = assets;
  } catch (error) {
    const recover = getServeHost().selfUpdate?.recoverManagedUpdate;
    if (
      !recoveryStamp ||
      !inheritedProcessStartedAt ||
      !recover ||
      !process.execve ||
      !deps.updateRestartArgv ||
      options.resetLocalStorage
    )
      throw error;
    writeStderrLineSafe(
      `Managed runtime preflight error: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    const recovered = await recover(recoveryStamp);
    writeStderrLineSafe(
      'Managed runtime preflight failed; restarting the previous installation.',
    );
    const recoveryEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_SERVE_PROCESS_STARTED_AT: `${process.pid}:${inheritedProcessStartedAt}`,
    };
    scrubFileSourcedDelegation(recoveryEnv);
    for (const key of Object.keys(recoveryEnv)) {
      if (isManagedLocalWorkerGatewayEnvKey(key)) delete recoveryEnv[key];
    }
    Object.assign(recoveryEnv, workerGatewayOperatorEnv);
    recoveryEnv[DELEGATION_ENV] = String(crossWorkspaceDelegationEnabled);
    recoveryEnv[WORKTREE_DELEGATION_ENV] = String(worktreeDelegationEnabled);
    for (const key of [
      'QWEN_CODE_MANAGED_NPM_PIN',
      'QWEN_CODE_STARTUP_VERSION',
      'QWEN_CODE_RELAUNCH_ARGS',
      'QWEN_CODE_MANAGED_NPM_UPDATE_VERSION',
      'QWEN_CODE_LAUNCHER_PATH',
      'CLI_VERSION',
    ]) {
      delete recoveryEnv[key];
    }
    process.execve(
      recovered.file,
      [...recovered.args, ...deps.updateRestartArgv],
      recoveryEnv,
    );
    throw error;
  }
  if (
    database.engine === 'mysql' &&
    runtime.requiresIsolatedDatabase &&
    /\/qwen_managed_agent$/iu.test(database.displayTarget) &&
    process.env['QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB'] !== '1'
  ) {
    throw new Error(
      'A development or unpinned custom Managed runtime may migrate qwen_managed_agent. Use --managed-db-url with a separate database and --managed-data-dir, or explicitly accept this risk with QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB=1.',
    );
  }
  // Validate opt-in worker-gateway config and spawn port collisions before
  // any destructive reset or state initialization. The final config is
  // resolved again after opening state so its dbPath uses the canonical data
  // directory.
  const dataDirectoryForPreflight = resolveManagedLocalStateDirectory(
    validated.dataDirectory,
    options.team,
  );
  const preflightDirInvalid = Boolean(
    inspectManagedLocalDataDirectoryPreflight(dataDirectoryForPreflight),
  );
  // Restoring the persisted profile before the preflight keeps the implied
  // default off for this directory and re-applies the admission rules that a
  // restart from an environment without the variable would otherwise skip.
  const preflightState = preflightDirInvalid
    ? undefined
    : await readManagedLocalStateFile(dataDirectoryForPreflight);
  const persistedProfile = preflightState?.securityProfile;
  if (profile === undefined && persistedProfile === 'trusted-local') {
    const literalLoopback =
      validated.hostname === '127.0.0.1' ||
      validated.hostname === '::1' ||
      validated.hostname === '[::1]';
    if (!literalLoopback || channelsRequested) {
      throw new Error(
        'trusted-local requires a literal loopback front door without Channels.',
      );
    }
    profile = 'trusted-local';
    expectedLoopbackAddress =
      validated.hostname === '[::1]' ? '::1' : validated.hostname;
  }
  const workerGatewayPreflight = resolveManagedLocalWorkerGatewayConfig(
    {
      dataDirectory: dataDirectoryForPreflight,
      defaultEnabled: profile === undefined,
      ...(preflightDirInvalid ? { dbPath: ':memory:' } : {}),
    },
    workerGatewayOperatorEnv,
  );
  if (profile && workerGatewayPreflight.mode !== 'disabled') {
    throw new Error('trusted-local does not support Worker Gateway.');
  }
  if (
    workerGatewayPreflight.mode === 'spawn' &&
    !preflightDirInvalid &&
    (workerGatewayPreflight.publicPort > 0 ||
      workerGatewayPreflight.providerPort > 0 ||
      workerGatewayPreflight.proxyPort > 0)
  ) {
    const reservedPorts = new Map<number, string>([
      [options.port, 'Managed local public port'],
    ]);
    if (preflightState) {
      reservedPorts.set(
        preflightState.javaPort,
        'Managed local Java control plane port',
      );
      if (channelsRequested && preflightState.internalPort !== undefined) {
        reservedPorts.set(
          preflightState.internalPort,
          'Managed local channel internal port',
        );
      }
    }
    assertWorkerGatewaySpawnPortsAvailable(
      workerGatewayPreflight,
      reservedPorts,
    );
  }
  if (options.resetLocalStorage) {
    const resetResult = await resetManagedLocalStorageBeforeStartup(
      validated.dataDirectory,
    );
    if (resetResult.archivePath) {
      const archivedParts = [
        ...(resetResult.databaseReset ? ['database'] : []),
        ...(resetResult.workspacesReset ? ['workspaces'] : []),
      ];
      const archivedLabel =
        archivedParts.length > 0
          ? archivedParts.join(' and ')
          : 'storage metadata';
      writeStdoutLine(
        `Archived local ${archivedLabel} to ${resetResult.archivePath} (preserved state.json); initializing fresh local storage.`,
      );
    } else {
      writeStdoutLine(
        `No existing local database or workspaces found under ${resetResult.directory}; initializing fresh local storage.`,
      );
    }
  }
  const databaseSecrets =
    database.engine === 'mysql' && database.password.length > 0
      ? [database.password]
      : [];
  const managedLocalEnvExclusions = serializeManagedLocalEnvExclusions(
    managedLocalDatabaseEnvExclusionSpec(database),
  );
  const local = await openManagedLocalState(validated.dataDirectory, {
    ...(options.team ? { team: true } : {}),
    ...(profile === 'trusted-local'
      ? { securityProfile: 'trusted-local' as const }
      : {}),
    serverJarPath: runtime.serverJar,
    ...(options.port > 0 ? { frontDoorPort: options.port } : {}),
    ...(workerGatewayPreflight.mode === 'spawn'
      ? {
          gatewayPorts: {
            publicPort: workerGatewayPreflight.publicPort,
            providerPort: workerGatewayPreflight.providerPort,
            proxyPort: workerGatewayPreflight.proxyPort,
          },
        }
      : {}),
    ...(channelsRequested ? { requireInternalPort: true } : {}),
    ...(database.engine === 'mysql'
      ? { database, redactedSecrets: databaseSecrets }
      : {}),
    ...(runtime.serverSha256
      ? { runtimeFingerprint: `sha256:${runtime.serverSha256}` }
      : {}),
  });
  const { state, directory } = local;
  // The preflight restore covers the normal path; this covers a state file that
  // was written by a concurrent instance between preflight and open.
  if (profile === undefined && state.securityProfile === 'trusted-local') {
    const literalLoopback =
      validated.hostname === '127.0.0.1' ||
      validated.hostname === '::1' ||
      validated.hostname === '[::1]';
    if (!literalLoopback || channelsRequested) {
      // This branch can only fire when a concurrent writer replaced state.json
      // between preflight and open; release the launcher lock before failing.
      await local.release();
      throw new Error(
        'trusted-local requires a literal loopback front door without Channels.',
      );
    }
    profile = 'trusted-local';
    expectedLoopbackAddress =
      validated.hostname === '[::1]' ? '::1' : validated.hostname;
  }
  const channelInternalPort = channelsRequested
    ? state.internalPort
    : undefined;
  if (channelsRequested && channelInternalPort === undefined) {
    await local.release();
    throw new Error(
      'Managed local channels require a persisted internal listener port in state.json.',
    );
  }
  const scrubbedDatabaseEnv = new Map<string, string>();
  for (const name of Object.keys(process.env)) {
    if (!isManagedLocalDatabaseEnvKey(name, database)) continue;
    const value = process.env[name];
    if (value !== undefined) scrubbedDatabaseEnv.set(name, value);
    delete process.env[name];
  }
  const children: Array<{
    process: ChildProcess;
    group: boolean;
  }> = [];
  let harnessEntry: { process: ChildProcess; group: boolean } | undefined;
  let serverEntry: { process: ChildProcess; group: boolean } | undefined;
  let javaLaunchPreparation: Promise<unknown> | undefined;
  let pendingFallbackCleanup: Promise<void> | undefined;
  let pendingStartupMetaWrite: Promise<void> | undefined;
  let pendingChannelStartup: Promise<unknown> | undefined;
  let pendingWorkerGatewayStartup: Promise<unknown> | undefined;
  let cdsTraining: ManagedLocalCdsTrainingHandle | undefined;
  let managedChannels: ManagedLocalChannelSupervisorHandle | undefined;
  let personalWorker: ManagedLocalPersonalWorker | undefined;
  let workerGateway: ManagedLocalWorkerGatewayHandle | undefined;
  let frontDoor:
    | Pick<
        RunHandle,
        | 'url'
        | 'server'
        | 'close'
        | 'getStartupWorkspaces'
        | 'getConversationsRootPath'
      >
    | undefined;
  let ready = false;
  let failure: Error | undefined;
  let harnessStartupFailure: Error | undefined;
  let closing: Promise<void> | undefined;
  const shutdownAbort = new AbortController();
  const harnessRestartTimestamps: number[] = [];
  let finish: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const shutdown = (
    code: number,
    shutdownOptions: {
      finishProcess?: boolean;
      abortOnFrontDoorCloseError?: boolean;
      preserveDaemonToken?: boolean;
    } = {},
  ): Promise<void> => {
    const finishProcess = shutdownOptions.finishProcess ?? true;
    const abortOnFrontDoorCloseError =
      shutdownOptions.abortOnFrontDoorCloseError ?? false;
    closing ??= (async () => {
      if (!abortOnFrontDoorCloseError) shutdownAbort.abort();
      let exitCode = code;
      const cleanup = async (action: () => Promise<unknown>) => {
        try {
          await action();
        } catch (error) {
          exitCode = 1;
          writeStderrLine(
            `Managed shutdown: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      let frontDoorError: unknown;
      try {
        await frontDoor?.close(
          shutdownOptions.preserveDaemonToken
            ? { preserveDaemonToken: true }
            : undefined,
        );
      } catch (error) {
        frontDoorError = error;
        exitCode = 1;
        writeStderrLine(
          `Managed shutdown: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (abortOnFrontDoorCloseError && frontDoorError !== undefined) {
        const listenerStillOpen = frontDoor?.server?.listening === true;
        if (
          isWorktreeRetentionFlushError(frontDoorError) ||
          listenerStillOpen
        ) {
          closing = undefined;
          throw frontDoorError;
        }
      }
      shutdownAbort.abort();
      // Wait for any in-flight channel startup to finish stopping its partial
      // children, then stop running managed channel adapters while the Java
      // control plane is still serving /internal/managed-channels/v1 so each
      // adapter cleanly deregisters its channel row on SIGTERM.
      await cleanup(async () => pendingChannelStartup);
      await cleanup(async () => managedChannels?.stopAll());
      // Let any in-flight startup metadata write (such as syncBundledGateway)
      // settle before closing personalWorker or stopping the gateway.
      await cleanup(async () => pendingStartupMetaWrite);
      await cleanup(async () => personalWorker?.close());
      await cleanup(async () => pendingWorkerGatewayStartup);
      await cleanup(async () => workerGateway?.stop());
      // Wait for any in-flight extraction, cache-fallback cleanup, or
      // background CDS training to finish before releasing the lock.
      await cleanup(async () => javaLaunchPreparation);
      await cleanup(async () => pendingFallbackCleanup);
      await cleanup(async () => cdsTraining?.cancel());
      // Stop the Hosted Harness before the Java control plane so open work
      // long-poll requests close immediately instead of stalling Tomcat
      // graceful shutdown.
      for (const child of children) {
        await cleanup(() => stopChild(child.process, child.group));
      }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
      await cleanup(local.release);
      for (const [name, value] of scrubbedDatabaseEnv) {
        process.env[name] = value;
      }
      if (finishProcess) {
        finish(exitCode);
      }
    })();
    return closing;
  };
  const onSignal = () => {
    void shutdown(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);

  const spawnLoggedChild = (
    name: string,
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): { child: ChildProcess; logPath: string } => {
    if (closing) throw new Error('Managed startup interrupted.');
    const logPath = path.join(directory, 'logs', `${name}.log`);
    const fd = openSync(logPath, 'a', 0o600);
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: directory,
        env,
        stdio: ['ignore', fd, fd],
        // Terminal SIGINT belongs to the launcher. Durable workers must not
        // receive it through Java's inherited foreground process group.
        detached: true,
      });
    } finally {
      closeSync(fd);
    }
    return { child, logPath };
  };

  const start = (
    name: string,
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    group: boolean,
  ) => {
    const { child, logPath } = spawnLoggedChild(name, command, args, env);
    const entry = { process: child, group };
    children.push(entry);
    let handled = false;
    let superseded = false;
    let ownFailure: Error | undefined;
    const failed = (reason: string) => {
      if (handled || superseded) return;
      handled = true;
      if (closing) return;
      const detail = `${name} ${reason} (pid=${child.pid ?? 'unknown'}). See ${logPath}`;
      ownFailure = new Error(`${name} ${reason}. See ${logPath}`);
      failure ??= ownFailure;
      appendLifecycleLog(logPath, detail);
      if (ready) {
        writeStderrLine(`qwen serve --managed: ${failure.message}`);
        void shutdown(1);
      }
    };
    child.once('error', (error) => failed(error.message));
    child.once('exit', (code, signal) => failed(`exited (${signal ?? code})`));
    return {
      child,
      entry,
      isOwnFailure: () => ownFailure !== undefined && failure === ownFailure,
      supersede: () => {
        superseded = true;
        const idx = children.indexOf(entry);
        if (idx >= 0) children.splice(idx, 1);
        if (ownFailure !== undefined && failure === ownFailure) {
          failure = harnessStartupFailure;
        }
      },
    };
  };
  const waitFor = async (name: string, probe: () => Promise<boolean>) => {
    const startedAt = Date.now();
    const deadline = startedAt + 120_000;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      if (closing) throw new Error('Managed startup interrupted.');
      try {
        if (await probe()) {
          if (failure) throw failure;
          if (closing) throw new Error('Managed startup interrupted.');
          return;
        }
      } catch (probeError) {
        if (failure) throw failure;
        if (closing) throw new Error('Managed startup interrupted.');
        /* process is still starting */
        void probeError;
      }
      await delay(Date.now() - startedAt < 10_000 ? 50 : 200);
    }
    throw new Error(
      `${name} did not become ready. See ${path.join(directory, 'logs')}`,
    );
  };

  try {
    const launcherBaseEnv: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (!isManagedLocalWorkerGatewayEnvKey(name)) {
        launcherBaseEnv[name] = value;
      }
    }
    const workerGatewayConfig = resolveManagedLocalWorkerGatewayConfig(
      {
        dataDirectory: directory,
        defaultEnabled: profile === undefined,
        defaultPorts: state.workerGatewayPorts,
      },
      workerGatewayOperatorEnv,
    );
    if (profile && workerGatewayConfig.mode !== 'disabled') {
      throw new Error('trusted-local does not support Worker Gateway.');
    }
    if (profile === undefined) {
      const notice = describeDisabledDefaultWorkerGatewayNotice(
        workerGatewayConfig,
        workerGatewayOperatorEnv,
      );
      if (notice) writeStderrLine(notice);
    }
    if (workerGatewayConfig.mode === 'spawn') {
      const reservedPorts = new Map<number, string>([
        [options.port, 'Managed local public port'],
        [state.javaPort, 'Managed local Java control plane port'],
      ]);
      if (channelInternalPort !== undefined) {
        reservedPorts.set(
          channelInternalPort,
          'Managed local channel internal port',
        );
      }
      assertWorkerGatewaySpawnPortsAvailable(
        workerGatewayConfig,
        reservedPorts,
      );
    }
    const { models, defaultModelId } = loadManagedLocalModels();
    if (
      state.javaPort === options.port ||
      (channelInternalPort !== undefined &&
        channelInternalPort === options.port)
    ) {
      throw new Error(
        'Public --port conflicts with a persisted private service port. Choose another public port.',
      );
    }
    const launchPrepPromise = prepareManagedLocalJavaLaunch({
      dataDirectory: directory,
      runtime,
      env: launcherBaseEnv,
      enabled: isManagedLocalRuntimeCacheEnabled(
        launcherBaseEnv['QWEN_MANAGED_LOCAL_RUNTIME_CACHE'],
      ),
      signal: shutdownAbort.signal,
    });
    javaLaunchPreparation = launchPrepPromise.catch(() => {});
    const [assetManifestPaths, preparedJavaLaunch] = await Promise.all([
      ensureManagedLocalAssetManifestPaths(directory),
      launchPrepPromise,
    ]);
    let javaLaunch = preparedJavaLaunch;
    if (closing) throw new Error('Managed startup interrupted.');
    writeStdoutLine(
      database.engine === 'mysql'
        ? `Starting Managed local services. Data: ${directory} (MySQL: ${database.displayTarget})`
        : `Starting Managed local services. Data: ${directory}`,
    );
    if (local.ambientGitAncestors?.length) {
      writeStdoutLine(
        `Detected ambient Git metadata at ${local.ambientGitAncestors.map((root) => path.join(root, '.git')).join(', ')}; isolated Managed data with .gitignore and GIT_CEILING_DIRECTORIES.`,
      );
    }
    if (local.storageBackup?.backupCreated && local.storageBackup.backupPath) {
      writeStdoutLine(
        `Created pre-upgrade H2 backup: ${local.storageBackup.backupPath}`,
      );
    }
    if (local.storageBackup?.prunedBackups?.length) {
      writeStdoutLine(
        `Pruned old pre-upgrade H2 backup(s): ${local.storageBackup.prunedBackups.join(', ')}`,
      );
    }
    const javaUrl = `http://127.0.0.1:${state.javaPort}`;
    const internalUrl =
      channelInternalPort !== undefined
        ? `http://127.0.0.1:${channelInternalPort}`
        : javaUrl;
    const harnessDir = path.join(directory, 'harness');
    const harnessHealthFile = path.join(
      harnessDir,
      HOSTED_HARNESS_HEALTH_FILENAME,
    );
    const harnessBaseEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(launcherBaseEnv).filter(
        ([name]) =>
          name.toUpperCase() !== DELEGATION_ENV &&
          name.toUpperCase() !== WORKTREE_DELEGATION_ENV &&
          !isManagedLocalDatabaseEnvKey(name, database),
      ),
    );
    const harnessGitCeilingDirectories = withGitCeilingDirectories(
      launcherBaseEnv['GIT_CEILING_DIRECTORIES'],
      directory,
    );
    const harnessArgs = [
      runtime.cliEntry,
      'serve',
      '--profile',
      'hosted-harness',
      '--require-auth',
      '--no-web',
      '--workspace',
      harnessDir,
    ];
    const harnessEnv: NodeJS.ProcessEnv = {
      ...harnessBaseEnv,
      ...(harnessGitCeilingDirectories
        ? { GIT_CEILING_DIRECTORIES: harnessGitCeilingDirectories }
        : {}),
      OTEL_SERVICE_NAME:
        process.env['QWEN_HOSTED_HARNESS_OTEL_SERVICE_NAME'] ??
        (process.env['OTEL_SERVICE_NAME']
          ? `${process.env['OTEL_SERVICE_NAME']}-harness`
          : 'qwen-hosted-harness'),
      QWEN_SERVER_TOKEN: state.harnessToken,
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: state.capabilityDigest,
      QWEN_HOSTED_HARNESS_INSTANCE_ID: 'managed-local',
      QWEN_MANAGED_HARNESS_WORK_URL: internalUrl,
      QWEN_MANAGED_RUNTIME_BROKER_URL: internalUrl,
      QWEN_MANAGED_RUNTIME_BROKER_TOKEN: state.brokerToken,
      QWEN_RUNTIME_DIR: harnessDir,
      [MANAGED_LOCAL_TELEMETRY_DIR_ENV]:
        resolveManagedLocalTelemetryDir(directory),
      [MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]: managedLocalEnvExclusions,
    };
    const startHarness = (isRestart: boolean): ChildProcess => {
      rmSync(harnessHealthFile, { force: true });
      const { child, logPath } = spawnLoggedChild(
        'harness',
        process.execPath,
        harnessArgs,
        harnessEnv,
      );
      if (harnessEntry) {
        harnessEntry.process = child;
      } else {
        harnessEntry = { process: child, group: true };
        children.push(harnessEntry);
      }
      if (isRestart) {
        const restartedMsg = `harness restarted (pid=${child.pid ?? 'unknown'})`;
        appendLifecycleLog(logPath, restartedMsg);
        writeStderrLine(`qwen serve --managed: ${restartedMsg}`);
      }
      let handled = false;
      const onHarnessExit = (reason: string, shouldReapGroup: boolean) => {
        if (handled) return;
        handled = true;
        if (closing) return;
        if (!ready) {
          const detail = `harness ${reason} (pid=${child.pid ?? 'unknown'}). See ${logPath}`;
          appendLifecycleLog(logPath, detail);
          const harnessError = new Error(`harness ${reason}. See ${logPath}`);
          harnessStartupFailure ??= harnessError;
          failure ??= harnessError;
          return;
        }
        if (shouldReapGroup) {
          reapProcessGroup(child.pid);
        }
        rmSync(harnessHealthFile, { force: true });
        const now = Date.now();
        while (
          harnessRestartTimestamps.length > 0 &&
          now - harnessRestartTimestamps[0]! > HARNESS_RESTART_WINDOW_MS
        ) {
          harnessRestartTimestamps.shift();
        }
        if (harnessRestartTimestamps.length >= HARNESS_MAX_RESTARTS_IN_WINDOW) {
          const exhaustedMsg =
            `harness ${reason} (pid=${child.pid ?? 'unknown'}); ` +
            `restart limit reached (${HARNESS_MAX_RESTARTS_IN_WINDOW} restarts in ${HARNESS_RESTART_WINDOW_MS / 1000}s), shutting down. See ${logPath}`;
          appendLifecycleLog(logPath, exhaustedMsg);
          writeStderrLine(`qwen serve --managed: ${exhaustedMsg}`);
          failure ??= new Error(exhaustedMsg);
          void shutdown(1);
          return;
        }
        const attemptIndex = harnessRestartTimestamps.length;
        harnessRestartTimestamps.push(now);
        const backoffMs =
          HARNESS_RESTART_BACKOFF_MS[
            Math.min(attemptIndex, HARNESS_RESTART_BACKOFF_MS.length - 1)
          ]!;
        const restartMsg =
          `harness ${reason} (pid=${child.pid ?? 'unknown'}); ` +
          `restarting in ${backoffMs}ms (attempt ${attemptIndex + 1}/${HARNESS_MAX_RESTARTS_IN_WINDOW}).`;
        appendLifecycleLog(logPath, restartMsg);
        writeStderrLine(`qwen serve --managed: ${restartMsg}`);
        void waitForBackoff(backoffMs, shutdownAbort.signal).then(
          (shouldRestart) => {
            if (!shouldRestart || closing) return;
            try {
              startHarness(true);
            } catch (error) {
              const spawnErr = `harness restart failed: ${
                error instanceof Error ? error.message : String(error)
              }. See ${logPath}`;
              appendLifecycleLog(logPath, spawnErr);
              writeStderrLine(`qwen serve --managed: ${spawnErr}`);
              failure ??= new Error(spawnErr);
              void shutdown(1);
            }
          },
        );
      };
      child.once('error', (error) => onHarnessExit(error.message, false));
      child.once('exit', (code, signal) =>
        onHarnessExit(`exited (${signal ?? code})`, true),
      );
      return child;
    };
    const harnessChild = startHarness(false);
    const serverLogPath = path.join(directory, 'logs', 'server.log');
    const startedAt = new Date().toISOString();
    const workerGatewayLogPath = path.join(
      directory,
      'logs',
      'worker-gateway.log',
    );
    const managedSpawn =
      workerGatewayConfig.mode === 'spawn' &&
      workerGatewayConfig.managementToken &&
      isManagedWorkerGatewayEntry(workerGatewayConfig)
        ? {
            ...workerGatewayConfig,
            args: [path.resolve(workerGatewayConfig.args[0])],
            javaApiUrl: internalUrl,
            javaOperatorToken: state.brokerToken,
          }
        : undefined;
    const spawnedGatewayOrigins = (): string[] => {
      if (workerGatewayConfig.mode !== 'spawn') return [];
      const origins = [new URL(workerGatewayConfig.publicUrl).origin];
      const host = workerGatewayConfig.publicHost
        .replace(/^\[|\]$/g, '')
        .toLowerCase();
      if (host === '::' || host === '::0' || host === '0:0:0:0:0:0:0:0') {
        const ipv6Origin = new URL(
          `http://[::1]:${workerGatewayConfig.publicPort}`,
        ).origin;
        if (!origins.includes(ipv6Origin)) origins.push(ipv6Origin);
      }
      return origins;
    };
    const workerGatewayStartupPromise = startManagedLocalWorkerGateway(
      managedSpawn ?? workerGatewayConfig,
      {
        baseEnv: managedSpawn
          ? {
              SystemRoot: (() => {
                const key = Object.keys(launcherBaseEnv).find(
                  (candidate) => candidate.toLowerCase() === 'systemroot',
                );
                return key ? launcherBaseEnv[key] : undefined;
              })(),
            }
          : harnessBaseEnv,
        signal: shutdownAbort.signal,
        onOutput: (_stream, chunk) => {
          try {
            appendFileSync(workerGatewayLogPath, chunk, {
              encoding: 'utf8',
              mode: 0o600,
            });
          } catch {
            // Best-effort log capture for opt-in worker-gateway child output.
          }
        },
        onUnexpectedExit: (code, sig) => {
          if (closing) return;
          const detail = `worker-gateway exited unexpectedly (${sig ?? code}). See ${workerGatewayLogPath}`;
          appendLifecycleLog(workerGatewayLogPath, detail);
          writeStderrLine(`qwen serve --managed: ${detail}`);
          for (const origin of spawnedGatewayOrigins()) {
            void personalWorker?.stopIfPairedTo(origin).catch(() => {});
          }
        },
      },
    );
    const trackedWorkerGatewayStartup = workerGatewayStartupPromise
      .then((handle) => {
        workerGateway = handle;
      })
      .finally(() => {
        if (pendingWorkerGatewayStartup === trackedWorkerGatewayStartup) {
          pendingWorkerGatewayStartup = undefined;
        }
      })
      .catch(() => {});
    pendingWorkerGatewayStartup = trackedWorkerGatewayStartup;
    workerGateway = await workerGatewayStartupPromise;
    const externalWorkspaceShellEnabled =
      workerGateway.enabled &&
      workerGateway.config.mode !== 'disabled' &&
      workerGateway.config.externalShell === true;
    const workerGatewayJavaEnv = buildManagedLocalWorkerGatewayJavaEnv(
      workerGateway,
      externalWorkspaceShellEnabled
        ? { approvalMode, publicationServiceBaseUrl: internalUrl }
        : undefined,
    );
    const externalWorkspaceCompanionEnabled =
      workerGatewayJavaEnv[
        'QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED'
      ] === 'true';
    const javaEnv = managedLocalJavaEnvironment(
      state,
      directory,
      runtime,
      models,
      approvalMode,
      assetManifestPaths,
      database,
      channelInternalPort !== undefined ||
        externalWorkspaceCompanionEnabled ||
        externalWorkspaceShellEnabled
        ? {
            ...(channelInternalPort !== undefined
              ? { internalPort: channelInternalPort }
              : {}),
            ...(externalWorkspaceCompanionEnabled
              ? { externalWorkspaceCompanionEnabled: true }
              : {}),
            ...(externalWorkspaceShellEnabled
              ? { externalWorkspaceShellEnabled: true }
              : {}),
          }
        : undefined,
      crossWorkspaceDelegationEnabled,
      worktreeDelegationEnabled,
    );
    Object.assign(javaEnv, workerGatewayJavaEnv);
    if (profile) {
      // A mandatory import also refuses cached servers predating admission.
      javaEnv['SPRING_CONFIG_IMPORT'] =
        'classpath:managed-s1-admission.properties';
      javaEnv[MANAGED_SECURITY_PROFILE_KEY] = profile;
      if (options.team && state.schemaVersion === 2) {
        javaEnv['QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED'] = 'true';
        javaEnv['QWEN_MANAGED_AGENT_LOCAL_ADMIN_ACTOR_ID'] =
          state.team.adminActorId;
      }
      javaEnv['QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION'] = 'v1';
    }
    const aotEnabled = shouldEnableManagedLocalAot(
      runtime.serverJar,
      javaEnv,
      launcherBaseEnv,
    );
    const withManagedLocalAotFlag = (args: string[]): string[] =>
      aotEnabled ? ['-Dspring.aot.enabled=true', ...args] : args;
    const waitForJavaReadiness = () =>
      waitFor('Java control plane', async () => {
        const response = await fetch(`${javaUrl}/actuator/health/readiness`, {
          signal: AbortSignal.timeout(3000),
        });
        const ok = response.ok;
        await response.body?.cancel();
        return ok;
      });
    const diagnoseOrThrowJavaFailure = async (
      error: unknown,
      logOffset: number,
    ): Promise<never> => {
      const originalError =
        error instanceof Error ? error.message : String(error);
      let diagnosis;
      try {
        diagnosis = await local.diagnoseJavaFailure?.(
          serverLogPath,
          logOffset,
          originalError,
        );
      } catch {
        diagnosis = undefined;
      }
      if (diagnosis) {
        throw new Error(diagnosis.formattedMessage);
      }
      throw error;
    };

    let serverLogOffset = await captureLogOffset(serverLogPath);
    if (closing) throw new Error('Managed startup interrupted.');
    if (harnessStartupFailure) throw harnessStartupFailure;
    const serverLaunchArgs = withManagedLocalAotFlag(javaLaunch.args);
    let activeServer = start(
      'server',
      runtime.java,
      serverLaunchArgs,
      javaEnv,
      false,
    );
    serverEntry = activeServer.entry;
    // Warm lazy front-door serve modules while waiting for the Java control plane.
    legacy?.prewarmServeRuntimeModules();
    const runtimeMetadataPromise = readManagedLocalRuntimeMetadata(
      runtime,
    ).catch((): Partial<ManagedLocalRuntimeMetadata> => ({}));
    try {
      await waitForJavaReadiness();
    } catch (error) {
      const originalError =
        error instanceof Error ? error.message : String(error);
      let diagnosis;
      try {
        diagnosis = await local.diagnoseJavaFailure?.(
          serverLogPath,
          serverLogOffset,
          originalError,
        );
      } catch {
        diagnosis = undefined;
      }
      if (diagnosis) {
        throw new Error(diagnosis.formattedMessage);
      }
      if (harnessStartupFailure) {
        throw harnessStartupFailure;
      }
      const canFallbackToFatJar =
        javaLaunch.mode !== 'fat-jar' &&
        !closing &&
        (failure === undefined || activeServer.isOwnFailure());
      if (!canFallbackToFatJar) {
        throw error;
      }
      writeStderrLine(
        'Warning: Managed local cached runtime failed during startup; invalidating cache and retrying with verified server.jar.',
      );
      const cacheDirToInvalidate = javaLaunch.cacheDir;
      const supersededServer = activeServer;
      supersededServer.supersede();
      serverEntry = undefined;
      const fallbackCleanup = (async () => {
        await stopChild(supersededServer.child, false).catch(() => {});
        await invalidateManagedLocalRuntimeCache(cacheDirToInvalidate);
      })();
      pendingFallbackCleanup = fallbackCleanup;
      try {
        await fallbackCleanup;
      } finally {
        if (pendingFallbackCleanup === fallbackCleanup) {
          pendingFallbackCleanup = undefined;
        }
      }
      javaLaunch = {
        args: ['-jar', runtime.serverJar],
        mode: 'fat-jar',
        needsCdsTraining: false,
      };
      serverLogOffset = await captureLogOffset(serverLogPath);
      if (closing) throw new Error('Managed startup interrupted.');
      if (harnessStartupFailure) throw harnessStartupFailure;
      activeServer = start(
        'server',
        runtime.java,
        withManagedLocalAotFlag(javaLaunch.args),
        javaEnv,
        false,
      );
      serverEntry = activeServer.entry;
      try {
        await waitForJavaReadiness();
      } catch (retryError) {
        if (harnessStartupFailure) throw harnessStartupFailure;
        await diagnoseOrThrowJavaFailure(retryError, serverLogOffset);
      }
    }
    const tenantId = resolveManagedLocalTenantId(state);
    const actorId =
      state.schemaVersion === 2 ? state.team.adminActorId : 'local-user';
    const modelPresets: Array<{
      agentId: string;
      label: string;
      modelId?: string;
    }> = models.map(({ modelId, label }) => ({
      agentId: 'qwen-code',
      modelId,
      label,
    }));
    if (models.length && !defaultModelId) {
      modelPresets.unshift({
        agentId: 'qwen-code',
        label: 'Server default model',
      });
    }
    const route = '/api/agent/web-shell/v1/workspaces/create';
    const body = Buffer.from(
      JSON.stringify({
        displayName: 'Local workspace',
        idempotencyKey: 'managed-local-default-workspace-v1',
      }),
    );
    const markReadyPromise = (async () => {
      try {
        await local.markStartupReady?.();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (database.engine === 'mysql') {
          throw new Error(
            `Failed to persist Managed local MySQL startup metadata: ${detail}`,
          );
        }
        writeStderrLine(
          `Warning: failed to persist Managed local startup metadata: ${detail}`,
        );
      }
    })();
    const trackedMarkReady = markReadyPromise
      .finally(() => {
        if (pendingStartupMetaWrite === trackedMarkReady) {
          pendingStartupMetaWrite = undefined;
        }
      })
      .catch(() => {});
    pendingStartupMetaWrite = trackedMarkReady;
    const harnessReadyPromise = waitFor('Hosted Harness', async () => {
      const healthBody: unknown = JSON.parse(
        readFileSync(harnessHealthFile, 'utf8'),
      );
      return Boolean(
        healthBody &&
          typeof healthBody === 'object' &&
          'format' in healthBody &&
          healthBody.format === HOSTED_HARNESS_HEALTH_FORMAT &&
          'pid' in healthBody &&
          healthBody.pid === harnessChild.pid &&
          'instanceId' in healthBody &&
          healthBody.instanceId === 'managed-local' &&
          'state' in healthBody &&
          healthBody.state === 'ACCEPTING' &&
          'pollStatus' in healthBody &&
          healthBody.pollStatus === 'ok',
      );
    });
    const workspaceBootstrapPromise = (async (): Promise<
      ManagedLocalWorkspaceBinding | undefined
    > => {
      const bootstrap = await fetch(`${javaUrl}${route}`, {
        method: 'POST',
        headers: {
          ...signedManagedHeaders({
            method: 'POST',
            path: route,
            body,
            signingKey: state.signingKey,
            tenantId,
            actorId,
          }),
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      if (!bootstrap.ok) {
        const message = (await bootstrap.text()).slice(0, 2000);
        await diagnoseOrThrowJavaFailure(
          new Error(
            `Local Workspace admission failed (${bootstrap.status}): ${message}`,
          ),
          serverLogOffset,
        );
      }
      if (!channelsRequested || !managedChannelsModule) {
        await bootstrap.body?.cancel();
        return undefined;
      }
      const rawText = (await bootstrap.text()).slice(0, 16_384);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('Local Workspace admission returned invalid JSON.');
      }
      return managedChannelsModule.parseManagedLocalWorkspaceSummary(parsed);
    })();
    const [, , defaultWorkspaceBinding, runtimeMetadata] = await Promise.all([
      markReadyPromise,
      harnessReadyPromise,
      workspaceBootstrapPromise,
      runtimeMetadataPromise,
    ]);
    if (failure) throw failure;
    if (closing) throw new Error('Managed startup interrupted.');
    if (imports.length > 0) {
      const { admitManagedLocalWorkspace } = await import(
        './managed-local-channels.js'
      );
      if (failure) throw failure;
      if (closing) throw new Error('Managed startup interrupted.');
      for (const cwd of imports) {
        await admitManagedLocalWorkspace(
          { javaUrl, signingKey: state.signingKey, tenantId, actorId },
          cwd,
        );
        if (failure) throw failure;
        if (closing) throw new Error('Managed startup interrupted.');
      }
    }
    if (channelsRequested && managedChannelsModule) {
      if (!defaultWorkspaceBinding) {
        throw new Error(
          'Local Workspace admission did not return a default Workspace binding for managed channels.',
        );
      }
      const bindings =
        await managedChannelsModule.bindManagedLocalChannelWorkspaces({
          javaUrl,
          signingKey: state.signingKey,
          tenantId,
          actorId,
          defaultWorkspace: defaultWorkspaceBinding,
          channels: resolvedChannels,
          managedOnly: options.managedOnly === true,
          explicitServeWorkspace:
            !options.managedOnly && options.workspace !== undefined,
        });
      const channelStartupPromise =
        managedChannelsModule.startManagedLocalChannelChildren({
          channels: resolvedChannels,
          bindings,
          cliEntry: runtime.cliEntry,
          internalUrl,
          tenantId,
          actorId,
          configCwd: channelConfigCwd,
          baseEnv: launcherBaseEnv,
          database,
          logsDirectory: path.join(directory, 'logs'),
          shutdownSignal: shutdownAbort.signal,
          getStartupFailure: () => failure,
          spawnLoggedChild,
          stopChild,
        });
      const trackedChannelStartup = channelStartupPromise
        .finally(() => {
          if (pendingChannelStartup === trackedChannelStartup) {
            pendingChannelStartup = undefined;
          }
        })
        .catch(() => {});
      pendingChannelStartup = trackedChannelStartup;
      managedChannels = await channelStartupPromise;
    }
    const { token: frontDoorToken } = resolveManagedLocalFrontDoorToken(
      options.token,
      process.env['QWEN_SERVER_TOKEN'],
      state.publicToken,
    );
    const workerGatewaySecrets: string[] = [];
    if (workerGateway.config.mode !== 'disabled') {
      if (workerGateway.config.providerToken) {
        workerGatewaySecrets.push(workerGateway.config.providerToken);
      }
      if (workerGateway.config.managementToken) {
        workerGatewaySecrets.push(workerGateway.config.managementToken);
      }
    }
    const redactedSecrets = [
      ...new Set([
        frontDoorToken,
        state.publicToken,
        state.signingKey,
        state.harnessToken,
        state.brokerToken,
        state.writerBindingKey,
        state.runtimeCredentialKey,
        ...databaseSecrets,
        ...workerGatewaySecrets,
      ]),
    ];
    const hostCliVersion = await getServeHost()
      .getVersion()
      .catch(() => undefined);
    if (closing) throw new Error('Managed startup interrupted.');
    const normalizedHostCliVersion = normalizeHostVersion(hostCliVersion);
    const resolveHostCliVersion = () =>
      readCliEntryPackageVersion(runtime.cliEntry) ??
      normalizedHostCliVersion ??
      normalizeHostVersion(runtimeMetadata.cliVersion);
    const isBundledGatewayAlive = () =>
      workerGateway?.isProcessAlive() === true;
    const getActiveGatewayOrigin = (): string | null => {
      const spawnedAlive =
        workerGatewayConfig.mode !== 'spawn' || isBundledGatewayAlive();
      if (workerGatewayConfig.mode === 'disabled' || !spawnedAlive) return null;
      return new URL(workerGatewayConfig.publicUrl).origin;
    };
    const getInactiveGatewayOrigins = (): string[] => {
      const activeOrigin = getActiveGatewayOrigin();
      const spawnedAlive =
        workerGatewayConfig.mode !== 'spawn' || isBundledGatewayAlive();
      return [
        state.bundledGateway?.origin,
        state.bundledGateway?.previousOrigin,
        ...(!state.bundledGateway && state.workerGatewayPorts?.publicPort
          ? [`http://127.0.0.1:${state.workerGatewayPorts.publicPort}`]
          : []),
        ...(!spawnedAlive ? spawnedGatewayOrigins() : []),
      ].filter(
        (origin): origin is string => !!origin && origin !== activeOrigin,
      );
    };
    personalWorker = new ManagedLocalPersonalWorker(
      directory,
      runtime.cliEntry,
      launcherBaseEnv,
      managedSpawn
        ? {
            internalUrl,
            harnessToken: state.harnessToken,
            isAlive: () =>
              serverEntry?.process.exitCode === null &&
              serverEntry.process.signalCode === null,
          }
        : undefined,
      resolveHostCliVersion,
      {
        origins: spawnedGatewayOrigins(),
        isAlive: isBundledGatewayAlive,
        getActiveOrigin: getActiveGatewayOrigin,
        getInactiveOrigins: getInactiveGatewayOrigins,
      },
    );
    if (managedSpawn) {
      if (!isBundledGatewayAlive()) {
        writeStderrLine(
          'qwen serve --managed: bundled Worker Gateway exited before pairing sync. Its origins stay paused.',
        );
      } else {
        const activeWorker = personalWorker;
        const ownsPairing = managedSpawn.managementToken
          ? async (nodeId: string) => {
              if (!isBundledGatewayAlive()) {
                throw new Error(
                  'Bundled Worker Gateway exited before node lookup.',
                );
              }
              const owned = await ownsBundledGatewayPairing(
                {
                  publicUrl: managedSpawn.publicUrl,
                  managementToken: managedSpawn.managementToken!,
                  tenantId,
                  actorId,
                },
                nodeId,
              );
              if (!isBundledGatewayAlive()) {
                throw new Error(
                  'Bundled Worker Gateway exited during node lookup.',
                );
              }
              return owned;
            }
          : undefined;
        const trackedSync = Promise.resolve().then(() =>
          local.syncBundledGateway?.(
            managedSpawn.publicUrl,
            activeWorker,
            ownsPairing,
          ),
        );
        pendingStartupMetaWrite = trackedSync.catch(() => {});
        try {
          await trackedSync;
        } catch {
          // The unmigrated origin stays recorded, so inactiveOrigins pauses the
          // stale pairing while pairings to independent gateways still resume.
          writeStderrLine(
            'qwen serve --managed: could not update personal worker gateway address. Its old origin stays paused.',
          );
        } finally {
          pendingStartupMetaWrite = undefined;
        }
        if (closing) throw new Error('Managed startup interrupted.');
      }
    }
    const management =
      workerGatewayConfig.mode === 'external'
        ? workerGatewayConfig
        : managedSpawn && isBundledGatewayAlive()
          ? managedSpawn
          : undefined;
    const managementSupported = Boolean(
      management?.managementToken &&
        management.publicUrl &&
        isManagedLocalWorkerManagementUrl(management.publicUrl) &&
        state.brokerToken,
    );
    const managementTokenRequested =
      workerGatewayConfig.mode !== 'disabled' &&
      Boolean(workerGatewayConfig.managementTokenExplicit);
    if (managementTokenRequested && !managementSupported) {
      writeStderrLine(
        'qwen serve --managed: same-origin Worker management is disabled because the configured Gateway is unsupported for same-origin management.',
      );
    }
    const managedLocalWeb = {
      ...(managementSupported
        ? {
            workerManagement: {
              publicUrl: management!.publicUrl,
              managementToken: management!.managementToken,
              ...(managedSpawn && management === managedSpawn
                ? {
                    isAlive: isBundledGatewayAlive,
                  }
                : {}),
              ...(workerGatewayConfig.mode === 'external' &&
              externalWorkspaceShellEnabled
                ? { capabilitySyncSignal: shutdownAbort.signal }
                : {}),
              tenantId,
              actorId,
              authorized: createPrimaryRuntimeCredentialGate(frontDoorToken),
              java: {
                url: javaUrl,
                internalUrl,
                signingKey: state.signingKey,
                operatorToken: state.brokerToken,
              },
            },
          }
        : {}),
      personalWorker: {
        controller: personalWorker,
        authorized: createPrimaryRuntimeCredentialGate(frontDoorToken),
      },
      javaUrl,
      signingKey: state.signingKey,
      tenantId,
      actorId,
      productScope: `local:${state.installationId}`,
      agentId: 'qwen-code',
      approvalMode,
      dataDirectory: directory,
      modelPresets,
      localOps: {
        startedAt,
        get javaPid() {
          return serverEntry?.process.pid;
        },
        get harnessPid() {
          return harnessEntry?.process.pid;
        },
        ...(channelInternalPort !== undefined ? { internalUrl } : {}),
        databaseEngine: database.engine,
        ...(database.engine === 'mysql'
          ? {
              databaseTarget: database.displayTarget,
              ...(database.password.length > 0
                ? { databasePasswordProtected: true }
                : {}),
            }
          : {}),
        harnessToken: state.harnessToken,
        redactedSecrets,
        ...(workerGateway.enabled
          ? {
              probeWorkerGatewayStatus: async () => {
                const active = workerGateway;
                if (!active || !active.enabled) return undefined;
                await active.probeHealth();
                return active.getStatus();
              },
            }
          : {}),
        runtimeInfo: {
          ...runtimeMetadata,
          ...(normalizedHostCliVersion
            ? { hostCliVersion: normalizedHostCliVersion }
            : {}),
          resolveHostCliVersion,
          approvalMode,
          modelCount: models.length,
          ...(defaultModelId ? { defaultModelId } : {}),
          ...readManagedLocalAssetManifestActivity(assetManifestPaths),
        },
      },
    };
    let resolvedFrontDoorPort = options.port;
    const managedUpdate = await resolveManagedUpdate(
      runtime,
      runtimeMetadata.javaSource,
      directory,
      launcherBaseEnv['QWEN_CODE_CLI'],
    );
    const daemonUpdateManualOnlyInstructions =
      buildManagedLocalManualUpdateInstructions(
        runtime.source,
        options,
        runtimeMetadata.javaSource,
        runtime.cliEntry,
        launcherBaseEnv['QWEN_CODE_CLI'],
      );
    let restartForUpdate:
      | ((launcher: string, recoveryStamp?: string) => Promise<void>)
      | undefined;
    if (deps.updateRestartArgv) {
      const { createDaemonUpdateRestarter } = await import(
        './daemon-update-restart.js'
      );
      const restartEnv: NodeJS.ProcessEnv = {
        ...launcherBaseEnv,
        ...workerGatewayOperatorEnv,
        ...Object.fromEntries(scrubbedDatabaseEnv),
      };
      scrubFileSourcedDelegation(restartEnv);
      restartEnv[DELEGATION_ENV] = String(crossWorkspaceDelegationEnabled);
      restartEnv[WORKTREE_DELEGATION_ENV] = String(worktreeDelegationEnabled);
      let updateTeardownStarted = false;
      const baseRestarter = createDaemonUpdateRestarter({
        argv: deps.updateRestartArgv,
        env: restartEnv,
        token: frontDoorToken,
        managedLocalDbPassword: options.databasePassword,
        processStartedAt,
        getPort: () => resolvedFrontDoorPort,
        ...(!options.managedOnly
          ? {
              getStartupWorkspaces: () => {
                const live = frontDoor?.getStartupWorkspaces?.();
                if (live && live.length > 0) return live;
                return Array.isArray(validated.workspace)
                  ? validated.workspace
                  : [validated.workspace];
              },
              validateWorkspace: (raw) => {
                const conversationsRootPath =
                  frontDoor?.getConversationsRootPath?.();
                return conversationsRootPath === undefined
                  ? validateAndCanonicalizeWorkspaceInput(raw)
                  : createRestartWorkspaceValidator(
                      validateAndCanonicalizeWorkspaceInput,
                      conversationsRootPath,
                    )(raw);
              },
              logWarning: writeStderrLine,
            }
          : {}),
        close: async () => {
          if (closing) {
            throw new Error('Managed server is already shutting down');
          }
          // Compare before deduplication: a parent symlink can switch between two registered projects.
          if (options.managedOnly) {
            for (const [index, entry] of workspaceEntries.entries()) {
              if (validateWorkspace(entry) !== canonicalWorkspaces[index]) {
                throw new Error(
                  `Invalid --workspace "${entry}": directory target changed since startup.`,
                );
              }
            }
          }
          await shutdown(0, {
            finishProcess: false,
            abortOnFrontDoorCloseError: true,
            preserveDaemonToken: true,
          });
          updateTeardownStarted = true;
        },
      });
      if (baseRestarter) {
        restartForUpdate = async (launcher: string, stamp?: string) => {
          if (closing) {
            throw new Error('Managed server is already shutting down');
          }
          try {
            await baseRestarter(launcher, stamp);
          } catch (error) {
            // If this update restart already tore down the front door and
            // children before execve() threw, resolve `finished` so the CLI
            // exits instead of hanging. An aborted teardown keeps the server
            // alive so the update route can report the failure.
            if (updateTeardownStarted) {
              try {
                removeDaemonToken(resolvedFrontDoorPort, process.pid);
              } catch {
                // Best-effort cleanup; the process exits after teardown.
              }
              // Defer the exit one turn so the update route can roll back the
              // activated pair and record the failure before process.exit().
              setImmediate(() => finish(1));
            }
            throw error;
          }
        };
      }
    }
    let teamAuth;
    if (options.team) {
      const { createTeamUsers } = await import('./managed-team-users.js');
      const { createTeamAuth } = await import('./managed-team-auth.js');
      teamAuth = createTeamAuth(
        createTeamUsers(directory, state),
        frontDoorToken,
        managedLocalWeb,
        { directory, models: teamModels! },
      );
    }
    frontDoor = !legacy
      ? await startManagedLocalGateway({
          ...(teamAuth ? { teamAuth } : {}),
          managedOnlyWorkspaces: imports,
          team: state.schemaVersion === 2,
          port: options.port,
          hostname: validated.hostname,
          token: frontDoorToken,
          dataDirectory: directory,
          managedLocalWeb,
          ...(expectedLoopbackAddress
            ? { expectedBoundAddress: expectedLoopbackAddress }
            : {}),
          ...(tlsFiles ? { tlsFiles } : {}),
          ...(options.allowOrigins && options.allowOrigins.length > 0
            ? { allowOrigins: options.allowOrigins }
            : {}),
          ...(options.tokenQr !== undefined
            ? { tokenQr: options.tokenQr }
            : {}),
          webShellDir,
          ...(inheritedProcessStartedAt
            ? { processStartedAt: inheritedProcessStartedAt }
            : {}),
          restartForUpdate,
          managedUpdate,
          daemonUpdateManualOnlyInstructions,
        })
      : await legacy.runQwenServe(
          buildFrontDoorRunQwenServeOptions(
            options,
            frontDoorToken,
            fallbackCwd,
            validated,
          ),
          {
            installSignalHandlers: false,
            preheatBridge: false,
            backupConfigFile: deps.backupConfigFile,
            managedLocalWeb,
            disableChannels: profile !== undefined,
            ...(expectedLoopbackAddress
              ? { expectedBoundAddress: expectedLoopbackAddress }
              : {}),
            excludeChildEnvKey: (name) =>
              isManagedLocalDatabaseEnvKey(name, database),
            managedLocalEnvExclusions,
            ...(inheritedProcessStartedAt
              ? { processStartedAt: inheritedProcessStartedAt }
              : {}),
            restartForUpdate,
            managedUpdate,
            daemonUpdateManualOnlyInstructions,
          },
        );
    const address =
      typeof frontDoor.server.address === 'function'
        ? frontDoor.server.address()
        : null;
    if (
      expectedLoopbackAddress &&
      (!address ||
        typeof address !== 'object' ||
        address.address !== expectedLoopbackAddress)
    ) {
      throw new Error(
        'trusted-local could not confirm the bound loopback address.',
      );
    }
    if (address && typeof address === 'object' && address.port > 0) {
      resolvedFrontDoorPort = address.port;
    } else {
      const parsedFrontDoorPort = Number(new URL(frontDoor.url).port);
      if (Number.isInteger(parsedFrontDoorPort) && parsedFrontDoorPort > 0) {
        resolvedFrontDoorPort = parsedFrontDoorPort;
      }
    }
    frontDoor.server.once('close', () => {
      if (!closing) {
        writeStderrLine(
          options.managedOnly
            ? 'qwen serve --managed --managed-only: gateway listener closed.'
            : 'qwen serve --managed: daemon listener closed.',
        );
        void shutdown(1);
      }
    });
    ready = true;
    if (failure || closing) {
      await frontDoor.close();
      throw failure ?? new Error('Managed startup interrupted.');
    }
    // null indicates no live gateway is active: recorded inactiveOrigins stay
    // paused while pairings to operator-managed gateways can still resume.
    const activeOrigin = getActiveGatewayOrigin();
    const inactiveOrigins = getInactiveGatewayOrigins();
    void personalWorker.resume(inactiveOrigins, activeOrigin).catch(() => {
      writeStderrLine(
        'qwen serve --managed: could not resume personal worker.',
      );
    });
    if (javaLaunch.needsCdsTraining) {
      cdsTraining = startManagedLocalCdsTraining({
        dataDirectory: directory,
        plan: javaLaunch,
        env: launcherBaseEnv,
        aotEnabled,
      });
    }
    if (options.managedOnly) {
      writeStdoutLine('Mode: managed-only (no legacy local daemon)');
    }
    if (managedChannels && managedChannels.names.length > 0) {
      writeStdoutLine(`Managed channels: ${managedChannels.names.join(', ')}`);
    }
    writeStdoutLine(
      `Managed workspaces: ${path.join(directory, 'workspaces')}`,
    );
    if (options.team) {
      writeStdoutLine(
        'Team preview: members can discover assigned workspaces. Do not share the setup token.',
      );
      writeStdoutLine(
        `WebShell: ${frontDoor.url} (use --open-with-auth for initial setup)`,
      );
    } else {
      writeStdoutLine(
        `WebShell: ${frontDoor.url}/#token=${encodeURIComponent(frontDoorToken)}`,
      );
    }
    return {
      url: frontDoor.url,
      resolvedToken: frontDoorToken,
      webShellMounted: true,
      finished,
      close: () => shutdown(0),
    };
  } catch (error) {
    await shutdown(1);
    throw error;
  }
}
