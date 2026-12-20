/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { ManagedLocalRuntime } from './managed-local-runtime.js';

const CACHE_DIR_NAME = 'runtime-cache';
const CACHE_SCHEMA_VERSION = 1;
const CACHE_META_FILENAME = 'cache-meta.json';
const CDS_ARCHIVE_FILENAME = 'application.jsa';
const OWNER_DIRECTORY_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;
const EXTRACT_TIMEOUT_MS = 30_000;
const CDS_TRAINING_TIMEOUT_MS = 60_000;
const CANCEL_KILL_GRACE_MS = 2_000;

export const JVM_LAUNCH_ENV_KEYS = new Set([
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  '_JAVA_OPTIONS',
]);

interface ManagedLocalRuntimeCacheMeta {
  schemaVersion: 1;
  cacheKey: string;
  serverSha256: string;
  javaPath: string;
  javaSize: number;
  javaMtimeMs: number;
  cdsReady: boolean;
}

export interface ManagedLocalJavaLaunchPlan {
  args: string[];
  mode: 'fat-jar' | 'extracted' | 'cds';
  needsCdsTraining: boolean;
  cacheDir?: string;
  extractedJar?: string;
  jsaPath?: string;
  meta?: ManagedLocalRuntimeCacheMeta;
}

export interface PrepareManagedLocalJavaLaunchOptions {
  dataDirectory: string;
  runtime: Pick<ManagedLocalRuntime, 'java' | 'serverJar' | 'serverSha256'>;
  env?: NodeJS.ProcessEnv;
  enabled?: boolean;
  extractTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface ManagedLocalCdsTrainingHandle {
  done: Promise<boolean>;
  cancel(): Promise<void>;
}

export interface StartManagedLocalCdsTrainingOptions {
  dataDirectory: string;
  plan: ManagedLocalJavaLaunchPlan;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export function isManagedLocalRuntimeCacheEnabled(
  rawValue: string | undefined,
): boolean {
  if (rawValue === undefined) return true;
  const normalized = rawValue.trim().toLowerCase();
  return (
    normalized !== '0' &&
    normalized !== 'false' &&
    normalized !== 'off' &&
    normalized !== 'no'
  );
}

export function scrubJvmLaunchEnv(
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !JVM_LAUNCH_ENV_KEYS.has(key)) {
      scrubbed[key] = value;
    }
  }
  return scrubbed;
}

function scrubManagedTrainingBaseEnv(
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || JVM_LAUNCH_ENV_KEYS.has(key)) continue;
    const normalized = key.replace(/[.-]/g, '_').toUpperCase();
    if (
      normalized.startsWith('SPRING_') ||
      normalized.startsWith('SERVER_') ||
      normalized.startsWith('MANAGEMENT_') ||
      normalized.startsWith('QWEN_MANAGED_') ||
      normalized.startsWith('QWEN_HOSTED_') ||
      normalized === 'QWEN_SERVER_TOKEN'
    ) {
      continue;
    }
    scrubbed[key] = value;
  }
  return scrubbed;
}

function deriveCacheKey(
  serverSha256: string,
  javaPath: string,
  javaSize: number,
  javaMtimeMs: number,
): string {
  return createHash('sha256')
    .update(
      [
        `v${CACHE_SCHEMA_VERSION}`,
        serverSha256,
        javaPath,
        String(javaSize),
        String(Math.trunc(javaMtimeMs)),
      ].join('\0'),
    )
    .digest('hex')
    .slice(0, 24);
}

async function isRegularNonSymlinkFile(
  filePath: string,
  requireNonEmpty = false,
): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    return !requireNonEmpty || info.size > 0;
  } catch {
    return false;
  }
}

async function isNonSymlinkDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await lstat(dirPath);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

async function ensurePrivateDirectory(dirPath: string): Promise<boolean> {
  await mkdir(dirPath, { recursive: true, mode: OWNER_DIRECTORY_MODE });
  const info = await lstat(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return false;
  }
  await chmod(dirPath, OWNER_DIRECTORY_MODE);
  return true;
}

async function writeMetaAtomically(
  cacheDir: string,
  meta: ManagedLocalRuntimeCacheMeta,
): Promise<void> {
  const metaPath = path.join(cacheDir, CACHE_META_FILENAME);
  const tmpPath = path.join(
    cacheDir,
    `.${CACHE_META_FILENAME}.${randomUUID()}`,
  );
  try {
    await writeFile(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, {
      mode: OWNER_FILE_MODE,
      flag: 'wx',
    });
    await rename(tmpPath, metaPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function readValidMeta(
  cacheDir: string,
  expected: Omit<ManagedLocalRuntimeCacheMeta, 'cdsReady'>,
): Promise<ManagedLocalRuntimeCacheMeta | undefined> {
  const metaPath = path.join(cacheDir, CACHE_META_FILENAME);
  if (!(await isRegularNonSymlinkFile(metaPath))) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const candidate = parsed as Partial<ManagedLocalRuntimeCacheMeta>;
    if (
      candidate.schemaVersion !== CACHE_SCHEMA_VERSION ||
      candidate.cacheKey !== expected.cacheKey ||
      candidate.serverSha256 !== expected.serverSha256 ||
      candidate.javaPath !== expected.javaPath ||
      candidate.javaSize !== expected.javaSize ||
      candidate.javaMtimeMs !== expected.javaMtimeMs ||
      typeof candidate.cdsReady !== 'boolean'
    ) {
      return undefined;
    }
    return candidate as ManagedLocalRuntimeCacheMeta;
  } catch {
    return undefined;
  }
}

async function pruneStaleCacheEntries(
  cacheRoot: string,
  activeCacheKey: string,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(cacheRoot);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry !== activeCacheKey)
      .map((entry) =>
        rm(path.join(cacheRoot, entry), { recursive: true, force: true }).catch(
          () => {},
        ),
      ),
  );
  // Also clear any leftover temporary CDS archive files from an interrupted run.
  const activeDir = path.join(cacheRoot, activeCacheKey);
  try {
    const activeEntries = await readdir(activeDir);
    await Promise.all(
      activeEntries
        .filter(
          (entry) =>
            entry.startsWith(`${CDS_ARCHIVE_FILENAME}.tmp-`) ||
            entry.startsWith(`.${CACHE_META_FILENAME}.`),
        )
        .map((entry) =>
          rm(path.join(activeDir, entry), { force: true }).catch(() => {}),
        ),
    );
  } catch {
    // Active cache dir does not exist yet on cold start.
  }
}

function waitForSpawnedCommand(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    detached?: boolean;
  },
): {
  child: ChildProcess;
  done: Promise<boolean>;
  cancel: () => Promise<void>;
} {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: 'ignore',
    ...(options.detached ? { detached: true } : {}),
  });
  let exited = false;
  let cancelled = false;
  let timedOut = false;
  let terminating = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const terminateChild = () => {
    if (exited || terminating) return;
    terminating = true;
    try {
      if (options.detached && child.pid && process.platform !== 'win32') {
        process.kill(-child.pid, 'SIGTERM');
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // Process may have already exited.
    }
    forceKillTimer ??= setTimeout(() => {
      if (exited) return;
      try {
        if (options.detached && child.pid && process.platform !== 'win32') {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // Already exited.
      }
    }, CANCEL_KILL_GRACE_MS);
    forceKillTimer.unref?.();
  };

  const done = new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      if (exited) return;
      exited = true;
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve(ok);
    };
    timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, options.timeoutMs);
    timer.unref?.();

    child.once('error', () => finish(false));
    child.once('exit', (code, signal) => {
      finish(!cancelled && !timedOut && code === 0 && signal === null);
    });
  });

  const cancel = async (): Promise<void> => {
    cancelled = true;
    terminateChild();
    await done;
  };

  return { child, done, cancel };
}

function fatJarPlan(serverJar: string): ManagedLocalJavaLaunchPlan {
  return {
    args: ['-jar', serverJar],
    mode: 'fat-jar',
    needsCdsTraining: false,
  };
}

/**
 * Prepares an extracted Spring Boot layout and optional JDK 21 AppCDS archive
 * inside the private Managed local data directory so subsequent starts avoid
 * nested fat-JAR scanning and class verification overhead. Any failure falls
 * back cleanly to launching the verified fat JAR directly.
 */
export async function prepareManagedLocalJavaLaunch(
  options: PrepareManagedLocalJavaLaunchOptions,
): Promise<ManagedLocalJavaLaunchPlan> {
  const { dataDirectory, runtime } = options;
  if (
    options.enabled === false ||
    !runtime.serverSha256 ||
    !/^[a-f0-9]{64}$/u.test(runtime.serverSha256)
  ) {
    return fatJarPlan(runtime.serverJar);
  }

  let javaRealPath: string;
  let javaStat;
  try {
    javaRealPath = await realpath(runtime.java);
    const [jStat, jarStat] = await Promise.all([
      stat(javaRealPath),
      stat(runtime.serverJar),
    ]);
    if (!jStat.isFile() || !jarStat.isFile()) {
      return fatJarPlan(runtime.serverJar);
    }
    javaStat = jStat;
  } catch {
    return fatJarPlan(runtime.serverJar);
  }

  const rawCacheRoot = path.join(dataDirectory, CACHE_DIR_NAME);
  let cacheRoot: string;
  try {
    if (!(await ensurePrivateDirectory(rawCacheRoot))) {
      return fatJarPlan(runtime.serverJar);
    }
    cacheRoot = await realpath(rawCacheRoot);
  } catch {
    return fatJarPlan(runtime.serverJar);
  }

  const javaMtimeMs = Math.trunc(javaStat.mtimeMs);
  const cacheKey = deriveCacheKey(
    runtime.serverSha256,
    javaRealPath,
    javaStat.size,
    javaMtimeMs,
  );
  const expectedMeta: Omit<ManagedLocalRuntimeCacheMeta, 'cdsReady'> = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    cacheKey,
    serverSha256: runtime.serverSha256,
    javaPath: javaRealPath,
    javaSize: javaStat.size,
    javaMtimeMs,
  };

  await pruneStaleCacheEntries(cacheRoot, cacheKey);

  const cacheDir = path.join(cacheRoot, cacheKey);
  const appDir = path.join(cacheDir, 'app');
  const extractedJar = path.join(appDir, 'server.jar');
  const extractedLibDir = path.join(appDir, 'lib');
  const jsaPath = path.join(cacheDir, CDS_ARCHIVE_FILENAME);

  const existingMeta = await readValidMeta(cacheDir, expectedMeta);
  if (
    existingMeta &&
    (await isNonSymlinkDirectory(cacheDir)) &&
    (await isNonSymlinkDirectory(appDir)) &&
    (await isRegularNonSymlinkFile(extractedJar, true)) &&
    (await isNonSymlinkDirectory(extractedLibDir))
  ) {
    if (
      existingMeta.cdsReady &&
      (await isRegularNonSymlinkFile(jsaPath, true))
    ) {
      return {
        args: [
          '-Xshare:auto',
          `-XX:SharedArchiveFile=${jsaPath}`,
          '-jar',
          extractedJar,
        ],
        mode: 'cds',
        needsCdsTraining: false,
        cacheDir,
        extractedJar,
        jsaPath,
        meta: existingMeta,
      };
    }
    return {
      args: ['-jar', extractedJar],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
      extractedJar,
      jsaPath,
      meta: { ...expectedMeta, cdsReady: false },
    };
  }

  // Cold miss or damaged cache entry: rebuild atomically from the verified fat JAR.
  if (options.signal?.aborted) {
    return fatJarPlan(runtime.serverJar);
  }
  await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
  const tmpExtractDir = path.join(cacheRoot, `.extract-${randomUUID()}`);
  try {
    if (!(await ensurePrivateDirectory(tmpExtractDir))) {
      return fatJarPlan(runtime.serverJar);
    }
    const scrubbedEnv = scrubJvmLaunchEnv(options.env ?? {});
    const extractRun = waitForSpawnedCommand(
      javaRealPath,
      [
        '-Djarmode=tools',
        '-jar',
        runtime.serverJar,
        'extract',
        '--destination',
        tmpExtractDir,
      ],
      {
        cwd: dataDirectory,
        env: scrubbedEnv,
        timeoutMs: options.extractTimeoutMs ?? EXTRACT_TIMEOUT_MS,
      },
    );
    const onAbort = () => {
      void extractRun.cancel();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    let extracted = false;
    try {
      if (options.signal?.aborted) {
        await extractRun.cancel();
      } else {
        extracted = await extractRun.done;
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
    if (
      options.signal?.aborted ||
      !extracted ||
      !(await isRegularNonSymlinkFile(
        path.join(tmpExtractDir, 'server.jar'),
        true,
      )) ||
      !(await isNonSymlinkDirectory(path.join(tmpExtractDir, 'lib')))
    ) {
      await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
      return fatJarPlan(runtime.serverJar);
    }

    if (!(await ensurePrivateDirectory(cacheDir))) {
      await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
      return fatJarPlan(runtime.serverJar);
    }
    await rename(tmpExtractDir, appDir);
    const meta: ManagedLocalRuntimeCacheMeta = {
      ...expectedMeta,
      cdsReady: false,
    };
    await writeMetaAtomically(cacheDir, meta);
    return {
      args: ['-jar', extractedJar],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
      extractedJar,
      jsaPath,
      meta,
    };
  } catch {
    await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
    await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
    return fatJarPlan(runtime.serverJar);
  }
}

function buildCdsTrainingEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  trainDir: string,
  placeholderWorkerEntry: string,
): NodeJS.ProcessEnv {
  const legacyDir = path.join(trainDir, 'legacy');
  const workspaceId = createHash('sha256')
    .update(legacyDir)
    .digest('hex')
    .slice(0, 16);
  // Use fresh ephemeral secrets and port 0 inside an isolated throwaway data
  // directory so background CDS training never touches real local state or DBs.
  return {
    ...scrubManagedTrainingBaseEnv(baseEnv),
    SPRING_PROFILES_ACTIVE: 'managed-local',
    SPRING_APPLICATION_JSON: JSON.stringify({
      'server.address': '127.0.0.1',
      'server.port': '0',
    }),
    QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY: trainDir,
    QWEN_MANAGED_AGENT_AUTH_MODE: 'signed',
    QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY: randomBytes(32).toString('hex'),
    QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY:
      randomBytes(32).toString('hex'),
    // ManagedLocalConfiguration validates port >= 1 on the loopback base URL;
    // onRefresh exits before any outbound store call is ever made.
    QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL: 'http://127.0.0.1:1',
    QWEN_MANAGED_AGENT_WORKSPACE_ID: workspaceId,
    QWEN_MANAGED_AGENT_WORKSPACE_CWD: legacyDir,
    QWEN_MANAGED_AGENT_WORKSPACE_CREATION_ROOT: path.join(
      trainDir,
      'workspaces',
    ),
    QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN: randomBytes(32).toString('hex'),
    QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID: 'managed-local-cds-v1',
    QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY:
      randomBytes(32).toString('base64'),
    QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY: path.join(trainDir, 'runtime'),
    QWEN_MANAGED_AGENT_HARNESS_TOKEN: randomBytes(32).toString('hex'),
    QWEN_MANAGED_AGENT_CAPABILITY_DIGEST: `sha256:${randomBytes(32).toString('hex')}`,
    QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY: 'false',
    QWEN_MANAGED_AGENT_NODE_EXECUTABLE: process.execPath,
    QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY: placeholderWorkerEntry,
    QWEN_HOME: path.join(trainDir, 'worker-home'),
  };
}

/**
 * Runs a single background Spring Boot CDS training run (`exit=onRefresh`) in a
 * throwaway directory after the main control plane is ready, populating
 * `application.jsa` for subsequent starts without adding latency to the current
 * launch.
 */
export function startManagedLocalCdsTraining(
  options: StartManagedLocalCdsTrainingOptions,
): ManagedLocalCdsTrainingHandle {
  const { plan } = options;
  if (
    !plan.needsCdsTraining ||
    !plan.cacheDir ||
    !plan.extractedJar ||
    !plan.jsaPath ||
    !plan.meta
  ) {
    return {
      done: Promise.resolve(false),
      cancel: async () => {},
    };
  }

  const cacheRoot = path.join(options.dataDirectory, CACHE_DIR_NAME);
  const trainDir = path.join(cacheRoot, `.train-${randomUUID()}`);
  const tmpJsaPath = path.join(
    plan.cacheDir,
    `${CDS_ARCHIVE_FILENAME}.tmp-${randomUUID()}`,
  );
  let cancelled = false;
  let cancelChild: (() => Promise<void>) | undefined;

  const done = (async (): Promise<boolean> => {
    try {
      if (cancelled) return false;
      if (!(await ensurePrivateDirectory(trainDir))) return false;
      const canonicalTrainDir = await realpath(trainDir);
      const placeholderEntry = path.join(canonicalTrainDir, 'cli.js');
      await writeFile(placeholderEntry, '', {
        mode: OWNER_FILE_MODE,
        flag: 'wx',
      });
      if (cancelled) return false;

      const trainingEnv = buildCdsTrainingEnvironment(
        options.env ?? {},
        canonicalTrainDir,
        placeholderEntry,
      );
      const spawned = waitForSpawnedCommand(
        plan.meta!.javaPath,
        [
          `-XX:ArchiveClassesAtExit=${tmpJsaPath}`,
          '-Dspring.context.exit=onRefresh',
          '-jar',
          plan.extractedJar!,
        ],
        {
          cwd: canonicalTrainDir,
          env: trainingEnv,
          timeoutMs: options.timeoutMs ?? CDS_TRAINING_TIMEOUT_MS,
          detached: true,
        },
      );
      // Do not keep the parent event loop alive solely for optional training.
      spawned.child.unref();
      cancelChild = spawned.cancel;
      if (cancelled) {
        await spawned.cancel();
        return false;
      }

      const ok = await spawned.done;
      if (
        cancelled ||
        !ok ||
        !(await isRegularNonSymlinkFile(tmpJsaPath, true))
      ) {
        return false;
      }
      await chmod(tmpJsaPath, OWNER_FILE_MODE);
      await rename(tmpJsaPath, plan.jsaPath!);
      await writeMetaAtomically(plan.cacheDir!, {
        ...plan.meta!,
        cdsReady: true,
      });
      return true;
    } catch {
      return false;
    } finally {
      await rm(tmpJsaPath, { force: true }).catch(() => {});
      await rm(trainDir, { recursive: true, force: true }).catch(() => {});
    }
  })();

  return {
    done,
    cancel: async () => {
      cancelled = true;
      await cancelChild?.();
      await done;
    },
  };
}
