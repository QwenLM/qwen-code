/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  writeStderrLine,
  writeStdoutLine,
} from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { parseAllowOriginPatterns } from './auth.js';
import {
  isManagedLocalDatabaseEnvKey,
  isManagedLocalDatabaseSecretEnv,
  MANAGED_LOCAL_MYSQL_DRIVER,
  managedLocalDatabaseEnvExclusionSpec,
  resolveManagedLocalDatabaseConfig,
  type ManagedLocalDatabaseConfig,
} from './managed-local-database.js';
import {
  MANAGED_LOCAL_ENV_EXCLUSIONS_ENV,
  serializeManagedLocalEnvExclusions,
} from '@qwen-code/settings/config/managed-env-exclusions.js';
import {
  buildFrontDoorRunQwenServeOptions,
  parseManagedLocalApprovalMode,
  resolveManagedLocalFrontDoorToken,
  validateManagedLocalFrontDoorConfig,
  type ManagedLocalApprovalMode,
  type ManagedLocalServeOptions,
} from './managed-local-frontdoor-options.js';
import { startManagedLocalGateway } from './managed-local-gateway.js';
import {
  buildManagedLocalHarnessWorkerSpecs,
  createManagedLocalHarnessPool,
} from './managed/local-harness-pool.js';
import {
  readManagedLocalRuntimeMetadata,
  resolveManagedLocalRuntime,
  type ManagedLocalRuntime,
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
  type ManagedLocalState,
} from './managed-local-state.js';
import { captureLogOffset } from './managed-local-storage-doctor.js';
import { signedManagedHeaders } from './managed-local-web.js';
import {
  prewarmServeRuntimeModules,
  runQwenServe,
  validateAndCanonicalizeWorkspaceInput,
  type RunHandle,
} from './run-qwen-serve.js';
import { validateDistinctNonNestedWorkspaces } from './serve-option-validation.js';
import { loadServingTlsFiles } from './serving-tls-options.js';
import { resolveWebShellDir } from './web-shell-resolver.js';
import {
  loadManagedLocalModels,
  type ManagedLocalModel,
} from './managed-local-models.js';
import {
  ensureManagedLocalAssetManifestPaths,
  readManagedLocalAssetManifestActivity,
} from './managed-local-assets-bridge.js';
import { shouldEnableManagedLocalAot } from './managed-local-aot.js';

export type { ManagedLocalApprovalMode, ManagedLocalServeOptions };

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

export function managedLocalJavaEnvironment(
  state: ManagedLocalState,
  directory: string,
  runtime: ManagedLocalRuntime,
  models: readonly ManagedLocalModel[] = [],
  approvalMode: ManagedLocalApprovalMode = 'default',
  assetManifestPaths?: { mcpManifestPath: string; hookManifestPath: string },
  database: ManagedLocalDatabaseConfig = { engine: 'h2' },
  remoteNodes = false,
): NodeJS.ProcessEnv {
  const resolvedApprovalMode = parseManagedLocalApprovalMode(approvalMode);
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      // Spring Boot's SystemEnvironmentPropertySource resolves relaxed names
      // (lowercase, dotted) ahead of the canonical uppercase form, so scrub on
      // the normalized name: an ambient `spring.application.json` or
      // `MANAGEMENT_SERVER_PORT` would otherwise override the loopback and
      // approval-mode pins or move actuator off the probed main port.
      const normalized = name.replace(/\./g, '_').toUpperCase();
      return (
        !JVM_LAUNCH_ENV_KEYS.has(normalized) &&
        !normalized.startsWith('SPRING_') &&
        !normalized.startsWith('SERVER_') &&
        !normalized.startsWith('MANAGEMENT_') &&
        !normalized.startsWith('QWEN_MANAGED_LOCAL_DB_') &&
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
      'qwen.managed-agent.runtime-broker.session-worktrees-enabled':
        process.platform !== 'win32',
      'qwen.managed-agent.runtime-broker.tool-measurements': true,
      'qwen.managed-agent.runtime-broker.web-terminal': true,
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
    }),
    SPRING_PROFILES_ACTIVE: 'managed-local',
    SERVER_ADDRESS: '127.0.0.1',
    SERVER_PORT: String(state.javaPort),
    QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY: directory,
    QWEN_MANAGED_AGENT_AUTH_MODE: 'signed',
    QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY: state.signingKey,
    QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: '',
    QWEN_MANAGED_AGENT_LOCAL_DIRECTORY_IMPORT_ENABLED: 'true',
    QWEN_MANAGED_AGENT_SERVER_ADDRESS: '127.0.0.1',
    QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED: 'true',
    QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL: `http://127.0.0.1:${state.javaPort}`,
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
    QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY: 'false',
    QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID: 'managed-local-v1',
    QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY: state.runtimeCredentialKey,
    QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY: path.join(directory, 'runtime'),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_SERVICE_BASE_URL: `http://127.0.0.1:${state.javaPort}`,
    ...(remoteNodes
      ? {
          QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_ENABLED: 'true',
          QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_DYNAMIC_NODES_ENABLED: 'true',
        }
      : {}),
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

export async function runManagedLocalServe(
  options: ManagedLocalServeOptions,
): Promise<{
  url: string;
  resolvedToken: string;
  webShellMounted: true;
  finished: Promise<number>;
  close(): Promise<void>;
}> {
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
  if (options.allowOrigins && options.allowOrigins.length > 0) {
    parseAllowOriginPatterns(options.allowOrigins);
  }
  const tlsFiles = loadServingTlsFiles(validated.tlsCert, validated.tlsKey);
  // Fail fast on relative, nonexistent, duplicate, or nested workspaces before
  // paying a full private stack boot (runtime resolution, state open,
  // Java+Harness spawn, readiness). Skipped in --managed-only mode because no
  // legacy Local Daemon is started.
  if (!options.managedOnly) {
    const workspaceEntries = Array.isArray(validated.workspace)
      ? validated.workspace
      : [validated.workspace];
    const canonicalWorkspaces = workspaceEntries.map((entry) =>
      validateAndCanonicalizeWorkspaceInput(entry),
    );
    validateDistinctNonNestedWorkspaces(canonicalWorkspaces);
  }
  const database = await resolveManagedLocalDatabaseConfig({
    databaseUrl: options.databaseUrl,
    databaseUsername: options.databaseUsername,
    databasePassword: options.databasePassword,
    databasePasswordFile: options.databasePasswordFile,
  });
  const runtime = await resolveManagedLocalRuntime();
  const webShellDir = resolveWebShellDir();
  if (!webShellDir)
    throw new Error('The Managed distribution requires built WebShell assets.');
  const databaseSecrets =
    database.engine === 'mysql' && database.password.length > 0
      ? [database.password]
      : [];
  const managedLocalEnvExclusions = serializeManagedLocalEnvExclusions(
    managedLocalDatabaseEnvExclusionSpec(database),
  );
  const local = await openManagedLocalState(validated.dataDirectory, {
    serverJarPath: runtime.serverJar,
    ...(database.engine === 'mysql'
      ? { database, redactedSecrets: databaseSecrets }
      : {}),
    ...(runtime.serverSha256
      ? { runtimeFingerprint: `sha256:${runtime.serverSha256}` }
      : {}),
  });
  const { state, directory } = local;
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
  let serverEntry: { process: ChildProcess; group: boolean } | undefined;
  let javaLaunchPreparation: Promise<unknown> | undefined;
  let pendingFallbackCleanup: Promise<void> | undefined;
  let pendingStartupMetaWrite: Promise<void> | undefined;
  let cdsTraining: ManagedLocalCdsTrainingHandle | undefined;
  let frontDoor: Pick<RunHandle, 'url' | 'server' | 'close'> | undefined;
  let ready = false;
  let failure: Error | undefined;
  let harnessStartupFailure: Error | undefined;
  let closing: Promise<void> | undefined;
  const shutdownAbort = new AbortController();
  let finish: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const shutdown = (code: number): Promise<void> => {
    closing ??= (async () => {
      shutdownAbort.abort();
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
      await cleanup(async () => frontDoor?.close());
      // Wait for any in-flight extraction, cache-fallback cleanup, startup
      // metadata write, or background CDS training to finish before releasing
      // the data-directory lock.
      await cleanup(async () => javaLaunchPreparation);
      await cleanup(async () => pendingFallbackCleanup);
      await cleanup(async () => pendingStartupMetaWrite);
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
      finish(exitCode);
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
    const launcherBaseEnv: NodeJS.ProcessEnv = { ...process.env };
    const { models, defaultModelId } = loadManagedLocalModels();
    if (state.javaPort === options.port) {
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
    const harnessBaseEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(launcherBaseEnv).filter(
        ([name]) => !isManagedLocalDatabaseEnvKey(name, database),
      ),
    );
    const harnessGitCeilingDirectories = withGitCeilingDirectories(
      harnessBaseEnv['GIT_CEILING_DIRECTORIES'],
      directory,
    );
    const harnessSpecs = buildManagedLocalHarnessWorkerSpecs({
      directory,
      cliEntry: runtime.cliEntry,
      javaUrl,
      harnessToken: state.harnessToken,
      brokerToken: state.brokerToken,
      capabilityDigest: state.capabilityDigest,
      workerCount: validated.harnessWorkers,
      baseEnv: harnessBaseEnv,
      gitCeilingDirectories: harnessGitCeilingDirectories,
      extraEnv: {
        [MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]: managedLocalEnvExclusions,
      },
    });
    const harnessPool = createManagedLocalHarnessPool({
      specs: harnessSpecs,
      spawnLoggedChild,
      registerChild: (entry) => children.push(entry),
      appendLifecycleLog,
      writeStderr: writeStderrLine,
      reapGroup: reapProcessGroup,
      waitForBackoff,
      shutdownSignal: shutdownAbort.signal,
      isClosing: () => Boolean(closing),
      isReady: () => ready,
      onStartupFailure: (error) => {
        harnessStartupFailure ??= error;
        failure ??= error;
      },
      onFatal: (error) => {
        failure ??= error;
        void shutdown(1);
      },
    });
    harnessPool.startAll();
    if (harnessSpecs.length > 1) {
      writeStdoutLine(
        `Hosted Harness workers: ${harnessSpecs.length} (${harnessSpecs.map((s) => s.instanceId).join(', ')})`,
      );
    }
    const serverLogPath = path.join(directory, 'logs', 'server.log');
    const startedAt = new Date().toISOString();
    const javaEnv = managedLocalJavaEnvironment(
      state,
      directory,
      runtime,
      models,
      approvalMode,
      assetManifestPaths,
      database,
      options.remoteNodes === true,
    );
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
    if (!options.managedOnly) {
      prewarmServeRuntimeModules?.();
    }
    const runtimeMetadataPromise = readManagedLocalRuntimeMetadata(
      runtime,
    ).catch(() => ({}));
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
    const actorId = 'local-user';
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
    const harnessReadyPromise = harnessPool.waitAllReady(waitFor);
    const workspaceBootstrapPromise = (async () => {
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
        throw new Error(
          `Local Workspace admission failed (${bootstrap.status}): ${message}`,
        );
      }
      await bootstrap.body?.cancel();
    })();
    const [, , , runtimeMetadata] = await Promise.all([
      markReadyPromise,
      harnessReadyPromise,
      workspaceBootstrapPromise,
      runtimeMetadataPromise,
    ]);
    if (failure) throw failure;
    if (closing) throw new Error('Managed startup interrupted.');
    const { token: frontDoorToken } = resolveManagedLocalFrontDoorToken(
      options.token,
      process.env['QWEN_SERVER_TOKEN'],
      state.publicToken,
    );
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
      ]),
    ];
    const managedLocalWeb = {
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
          return harnessPool.primaryPid();
        },
        databaseEngine: database.engine,
        ...(database.engine === 'mysql'
          ? { databaseTarget: database.displayTarget }
          : {}),
        harnessToken: state.harnessToken,
        redactedSecrets,
        runtimeInfo: {
          ...runtimeMetadata,
          approvalMode,
          modelCount: models.length,
          ...(defaultModelId ? { defaultModelId } : {}),
          ...readManagedLocalAssetManifestActivity(assetManifestPaths),
        },
      },
    };
    frontDoor = options.managedOnly
      ? await startManagedLocalGateway({
          port: options.port,
          hostname: validated.hostname,
          token: frontDoorToken,
          dataDirectory: directory,
          managedLocalWeb,
          ...(tlsFiles ? { tlsFiles } : {}),
          ...(options.allowOrigins && options.allowOrigins.length > 0
            ? { allowOrigins: options.allowOrigins }
            : {}),
          ...(options.tokenQr !== undefined
            ? { tokenQr: options.tokenQr }
            : {}),
          webShellDir,
        })
      : await runQwenServe(
          buildFrontDoorRunQwenServeOptions(
            options,
            frontDoorToken,
            fallbackCwd,
            validated,
          ),
          {
            installSignalHandlers: false,
            preheatBridge: false,
            managedLocalWeb,
            excludeChildEnvKey: (name) =>
              isManagedLocalDatabaseEnvKey(name, database),
            managedLocalEnvExclusions,
          },
        );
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
    writeStdoutLine(
      `Managed workspaces: ${path.join(directory, 'workspaces')}`,
    );
    writeStdoutLine(
      `WebShell: ${frontDoor.url}/#token=${encodeURIComponent(frontDoorToken)}`,
    );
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
