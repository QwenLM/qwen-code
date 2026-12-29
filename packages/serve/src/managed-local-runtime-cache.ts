/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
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
const CACHE_SCHEMA_VERSION = 2;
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

interface ExtractedInventory {
  extractedJarSha256: string;
  extractedJarSize: number;
  libFiles: Record<string, number>;
}

interface ManagedLocalRuntimeCacheMeta extends ExtractedInventory {
  schemaVersion: 2;
  cacheKey: string;
  serverSha256: string;
  javaPath: string;
  javaSize: number;
  javaMtimeMs: number;
  cdsReady: boolean;
  jsaSize?: number;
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
  aotEnabled?: boolean;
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

async function hashFileSha256(filePath: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    digest.update(chunk);
  }
  return digest.digest('hex');
}

async function lstatIfExists(targetPath: string): Promise<Stats | undefined> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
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
  // Check lstat before mkdir/chmod so a symlink at dirPath is never followed.
  const existing = await lstatIfExists(dirPath);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      return false;
    }
    await chmod(dirPath, OWNER_DIRECTORY_MODE);
    return true;
  }
  await mkdir(dirPath, { mode: OWNER_DIRECTORY_MODE });
  const created = await lstat(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    return false;
  }
  await chmod(dirPath, OWNER_DIRECTORY_MODE);
  return true;
}

async function collectExtractedInventory(
  appDir: string,
): Promise<ExtractedInventory | undefined> {
  if (!(await isNonSymlinkDirectory(appDir))) return undefined;
  const extractedJar = path.join(appDir, 'server.jar');
  const libDir = path.join(appDir, 'lib');
  if (!(await isNonSymlinkDirectory(libDir))) return undefined;
  let jarInfo;
  try {
    jarInfo = await lstat(extractedJar);
    if (jarInfo.isSymbolicLink() || !jarInfo.isFile() || jarInfo.size <= 0) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  let libEntries: string[];
  try {
    libEntries = (await readdir(libDir)).sort();
  } catch {
    return undefined;
  }
  if (libEntries.length === 0) return undefined;

  const libFiles: Record<string, number> = {};
  const stats = await Promise.all(
    libEntries.map(async (name) => {
      try {
        const info = await lstat(path.join(libDir, name));
        if (info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
          return undefined;
        }
        return [name, info.size] as const;
      } catch {
        return undefined;
      }
    }),
  );
  for (const entry of stats) {
    if (!entry) return undefined;
    libFiles[entry[0]] = entry[1];
  }

  try {
    const extractedJarSha256 = await hashFileSha256(extractedJar);
    return {
      extractedJarSha256,
      extractedJarSize: jarInfo.size,
      libFiles,
    };
  } catch {
    return undefined;
  }
}

async function verifyExtractedInventory(
  appDir: string,
  meta: ManagedLocalRuntimeCacheMeta,
): Promise<boolean> {
  if (!(await isNonSymlinkDirectory(appDir))) return false;
  const extractedJar = path.join(appDir, 'server.jar');
  const libDir = path.join(appDir, 'lib');
  if (!(await isNonSymlinkDirectory(libDir))) return false;
  try {
    const jarInfo = await lstat(extractedJar);
    if (
      jarInfo.isSymbolicLink() ||
      !jarInfo.isFile() ||
      jarInfo.size !== meta.extractedJarSize
    ) {
      return false;
    }
    const entries = await readdir(libDir);
    const expectedNames = Object.keys(meta.libFiles);
    if (entries.length !== expectedNames.length) return false;
    const libChecks = await Promise.all(
      entries.map(async (name) => {
        if (!Object.hasOwn(meta.libFiles, name)) return false;
        const expectedSize = meta.libFiles[name];
        if (typeof expectedSize !== 'number') return false;
        const info = await lstat(path.join(libDir, name));
        return (
          !info.isSymbolicLink() && info.isFile() && info.size === expectedSize
        );
      }),
    );
    if (!libChecks.every(Boolean)) return false;
    const actualSha = await hashFileSha256(extractedJar);
    return actualSha === meta.extractedJarSha256;
  } catch {
    return false;
  }
}

async function writeMetaAtomically(
  cacheDir: string,
  meta: ManagedLocalRuntimeCacheMeta,
): Promise<void> {
  if (!(await isNonSymlinkDirectory(cacheDir))) {
    throw new Error('Managed local cache directory is invalid.');
  }
  const metaPath = path.join(cacheDir, CACHE_META_FILENAME);
  const existingMeta = await lstatIfExists(metaPath);
  if (existingMeta?.isSymbolicLink()) {
    throw new Error('Managed local cache metadata cannot be a symbolic link.');
  }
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
  expected: Pick<
    ManagedLocalRuntimeCacheMeta,
    | 'schemaVersion'
    | 'cacheKey'
    | 'serverSha256'
    | 'javaPath'
    | 'javaSize'
    | 'javaMtimeMs'
  >,
): Promise<ManagedLocalRuntimeCacheMeta | undefined> {
  if (!(await isNonSymlinkDirectory(cacheDir))) return undefined;
  const metaPath = path.join(cacheDir, CACHE_META_FILENAME);
  if (!(await isRegularNonSymlinkFile(metaPath))) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const candidate = parsed as Partial<ManagedLocalRuntimeCacheMeta>;
    if (
      candidate.schemaVersion !== expected.schemaVersion ||
      candidate.cacheKey !== expected.cacheKey ||
      candidate.serverSha256 !== expected.serverSha256 ||
      candidate.javaPath !== expected.javaPath ||
      candidate.javaSize !== expected.javaSize ||
      candidate.javaMtimeMs !== expected.javaMtimeMs ||
      typeof candidate.cdsReady !== 'boolean' ||
      typeof candidate.extractedJarSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(candidate.extractedJarSha256) ||
      typeof candidate.extractedJarSize !== 'number' ||
      !Number.isInteger(candidate.extractedJarSize) ||
      candidate.extractedJarSize <= 0 ||
      !candidate.libFiles ||
      typeof candidate.libFiles !== 'object' ||
      Array.isArray(candidate.libFiles)
    ) {
      return undefined;
    }
    if (
      candidate.jsaSize !== undefined &&
      (!Number.isInteger(candidate.jsaSize) || candidate.jsaSize <= 0)
    ) {
      return undefined;
    }
    const libEntries = Object.entries(candidate.libFiles);
    if (libEntries.length === 0) return undefined;
    for (const [name, size] of libEntries) {
      if (
        !name ||
        name !== path.basename(name) ||
        typeof size !== 'number' ||
        !Number.isInteger(size) ||
        size <= 0
      ) {
        return undefined;
      }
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
  if (!(await isNonSymlinkDirectory(cacheRoot))) return;
  let entries: string[];
  try {
    entries = await readdir(cacheRoot);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry !== activeCacheKey)
      .map(async (entry) => {
        const entryPath = path.join(cacheRoot, entry);
        try {
          const info = await lstat(entryPath);
          // Never follow or delete unexpected symlinks placed inside cacheRoot.
          if (info.isSymbolicLink()) return;
          await rm(entryPath, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of stale cache entries.
        }
      }),
  );
  // Check that the active cache entry is a real directory before traversing it
  // so a symlinked <key> directory can never cause deletions outside cacheRoot.
  const activeDir = path.join(cacheRoot, activeCacheKey);
  if (!(await isNonSymlinkDirectory(activeDir))) return;
  try {
    const activeEntries = await readdir(activeDir);
    await Promise.all(
      activeEntries
        .filter(
          (entry) =>
            entry.startsWith(`${CDS_ARCHIVE_FILENAME}.tmp-`) ||
            entry.startsWith(`.${CACHE_META_FILENAME}.`),
        )
        .map(async (entry) => {
          const filePath = path.join(activeDir, entry);
          if (!(await isRegularNonSymlinkFile(filePath))) return;
          await rm(filePath, { force: true }).catch(() => {});
        }),
    );
  } catch {
    // Active cache dir disappeared concurrently.
  }
}

/**
 * Safely deletes a cached runtime entry after verifying it is a real directory
 * (never following or removing symlinks).
 */
export async function invalidateManagedLocalRuntimeCache(
  cacheDir: string | undefined,
): Promise<void> {
  if (!cacheDir) return;
  if (!(await isNonSymlinkDirectory(cacheDir))) return;
  await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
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
 * nested fat-JAR scanning and class verification overhead. Any failure,
 * integrity mismatch, or symlink anomaly falls back cleanly to launching the
 * verified fat JAR directly.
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
  const expectedMetaHeader = {
    schemaVersion: CACHE_SCHEMA_VERSION as 2,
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
  const jsaPath = path.join(cacheDir, CDS_ARCHIVE_FILENAME);

  // If <key> or <key>/app already exists and is a symlink or non-directory,
  // leave it and its target untouched and fall back immediately to the fat JAR.
  try {
    const existingCacheDirInfo = await lstatIfExists(cacheDir);
    if (
      existingCacheDirInfo &&
      (existingCacheDirInfo.isSymbolicLink() ||
        !existingCacheDirInfo.isDirectory())
    ) {
      return fatJarPlan(runtime.serverJar);
    }
    if (existingCacheDirInfo) {
      const existingAppDirInfo = await lstatIfExists(appDir);
      if (
        existingAppDirInfo &&
        (existingAppDirInfo.isSymbolicLink() ||
          !existingAppDirInfo.isDirectory())
      ) {
        return fatJarPlan(runtime.serverJar);
      }
    }
  } catch {
    return fatJarPlan(runtime.serverJar);
  }

  const existingMeta = await readValidMeta(cacheDir, expectedMetaHeader);
  if (existingMeta && (await verifyExtractedInventory(appDir, existingMeta))) {
    const jsaInfo = await lstatIfExists(jsaPath).catch(() => undefined);
    if (jsaInfo?.isSymbolicLink()) {
      return fatJarPlan(runtime.serverJar);
    }
    const jsaValid = Boolean(
      existingMeta.cdsReady &&
        jsaInfo &&
        jsaInfo.isFile() &&
        jsaInfo.size > 0 &&
        (existingMeta.jsaSize === undefined ||
          jsaInfo.size === existingMeta.jsaSize),
    );
    if (jsaValid) {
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
    if (jsaInfo && jsaInfo.isFile()) {
      await rm(jsaPath, { force: true }).catch(() => {});
    }
    return {
      args: ['-jar', extractedJar],
      mode: 'extracted',
      needsCdsTraining: true,
      cacheDir,
      extractedJar,
      jsaPath,
      meta: {
        ...existingMeta,
        cdsReady: false,
        jsaSize: undefined,
      },
    };
  }

  // Cold miss or damaged cache entry: rebuild atomically from the verified fat JAR.
  if (options.signal?.aborted) {
    return fatJarPlan(runtime.serverJar);
  }
  await invalidateManagedLocalRuntimeCache(cacheDir);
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
        detached: true,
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
    if (options.signal?.aborted || !extracted) {
      await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
      return fatJarPlan(runtime.serverJar);
    }

    const inventory = await collectExtractedInventory(tmpExtractDir);
    if (!inventory) {
      await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
      return fatJarPlan(runtime.serverJar);
    }

    if (!(await ensurePrivateDirectory(cacheDir))) {
      await rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
      return fatJarPlan(runtime.serverJar);
    }
    await rename(tmpExtractDir, appDir);
    const meta: ManagedLocalRuntimeCacheMeta = {
      ...expectedMetaHeader,
      ...inventory,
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
    await invalidateManagedLocalRuntimeCache(cacheDir);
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
      if (!(await isNonSymlinkDirectory(cacheRoot))) return false;
      if (!(await isNonSymlinkDirectory(plan.cacheDir!))) return false;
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
          ...(options.aotEnabled ? ['-Dspring.aot.enabled=true'] : []),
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
      if (cancelled || !ok) return false;
      if (!(await isNonSymlinkDirectory(plan.cacheDir!))) return false;
      const existingJsa = await lstatIfExists(plan.jsaPath!);
      if (existingJsa?.isSymbolicLink()) return false;
      const tmpJsaInfo = await lstatIfExists(tmpJsaPath);
      if (
        !tmpJsaInfo ||
        tmpJsaInfo.isSymbolicLink() ||
        !tmpJsaInfo.isFile() ||
        tmpJsaInfo.size <= 0
      ) {
        return false;
      }
      await chmod(tmpJsaPath, OWNER_FILE_MODE);
      await rename(tmpJsaPath, plan.jsaPath!);
      await writeMetaAtomically(plan.cacheDir!, {
        ...plan.meta!,
        cdsReady: true,
        jsaSize: tmpJsaInfo.size,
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
