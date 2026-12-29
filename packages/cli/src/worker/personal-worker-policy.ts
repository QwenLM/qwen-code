/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  constants,
  promises as fs,
  lstatSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';

export interface PersonalWorkerConfig {
  version: 1;
  serverUrl: string;
  nodeId: string;
  deviceToken: string;
  displayName: string;
  allowedRoots: string[];
  allowShell: boolean;
  allowInsecureHttp?: boolean;
}

export interface DirectoryAccessResult {
  exists: boolean;
  isDirectory: boolean;
  allowed: boolean;
  canonicalPath?: string;
  reason?: string;
}

export function defaultPersonalWorkerConfigPath(
  homedir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env['QWEN_PERSONAL_WORKER_CONFIG']?.trim();
  if (override) {
    return override;
  }
  return path.join(homedir, '.qwen', 'personal-worker.json');
}

export function resolveExplicitConfigPath(
  configPath?: string,
): string | undefined {
  if (configPath === undefined) {
    return undefined;
  }
  const trimmed = configPath.trim();
  if (!trimmed) {
    throw new Error('--config path must be non-empty.');
  }
  if (hasControlChars(trimmed)) {
    throw new Error('--config path contains invalid control characters.');
  }
  return trimmed;
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '[::1]' ||
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      lower,
    )
  );
}

export function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return true;
    }
  }
  return false;
}

export function hasParentTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((segment) => segment === '..');
}

export function normalizeServerUrl(
  raw: string,
  allowInsecureHttp = false,
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Server URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid server URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Server URL must use http:// or https://: ${raw}`);
  }
  if (
    parsed.protocol === 'http:' &&
    !allowInsecureHttp &&
    !isLoopbackHost(parsed.hostname)
  ) {
    throw new Error(
      `Refusing plaintext http:// for non-loopback host "${parsed.hostname}" to protect device credentials. Use https:// or pass --allow-insecure-http.`,
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      'Server URL must not contain credentials, query parameters, or fragments.',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function assertPersonalWorkerShellTransportSecure(
  serverUrl: string,
  allowShell: boolean,
): void {
  if (!allowShell) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    return;
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Shell execution requires HTTPS (or loopback http://) because remote shell publications carry device credentials; refusing non-loopback http://${parsed.hostname}. Use https:// or connect/start with --no-shell for file-only mode.`,
    );
  }
}

function normalizeForComparison(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

export function resolveCanonicalMaybe(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    // Walk up to the deepest existing ancestor so symlinked prefixes (such as
    // macOS /tmp -> /private/tmp) canonicalize even before the target exists.
    const suffix: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      suffix.push(path.basename(current));
      current = parent;
      try {
        return path.join(realpathSync(current), ...suffix.reverse());
      } catch {
        // Keep walking upward.
      }
    }
  }
}

/**
 * Resolves a config file path via kernel realpath WITHOUT pre-collapsing `link/..`
 * lexically, so load/save/lock/containment all agree on the physical file target.
 */
export function resolvePhysicalConfigPath(rawPath: string): string {
  let current = path.isAbsolute(rawPath)
    ? rawPath
    : `${process.cwd()}${path.sep}${rawPath}`;
  const suffix: string[] = [];
  let links = 0;
  for (;;) {
    try {
      const resolved = path.join(
        realpathSync.native(current),
        ...suffix.reverse(),
      );
      if (!suffix.includes('..')) return resolved;
      // Normalizing a missing/../ prefix can expose another existing link.
      current = resolved;
      suffix.length = 0;
    } catch (error) {
      const parent = path.dirname(current);
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        parent === current
      ) {
        throw error;
      }
      // A disconnect can leave an alias pointing at a missing config file.
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        if (++links > 40) throw new Error('Too many config symlinks.');
        const link = readlinkSync(current);
        current = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`;
        continue;
      }
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

// Pre-physical explicit-or-default decision, shared by the physical resolver
// and callers that need the raw spelling for config containment checks.
export function resolveRawConfigPath(
  configPath?: string,
  homedir?: string,
  env?: NodeJS.ProcessEnv,
): string {
  return (
    resolveExplicitConfigPath(configPath) ??
    defaultPersonalWorkerConfigPath(homedir, env)
  );
}

export function resolvePersonalWorkerConfigPath(
  configPath?: string,
  homedir?: string,
  env?: NodeJS.ProcessEnv,
): string {
  return resolvePhysicalConfigPath(
    resolveRawConfigPath(configPath, homedir, env),
  );
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  const mode = 0o600;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await fs.writeFile(tempPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') {
      await fs.chmod(tempPath, mode);
    }
    signal?.throwIfAborted();
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function getHomeCandidates(): string[] {
  try {
    const resolved = path.resolve(os.homedir());
    const real = resolveCanonicalMaybe(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [];
  }
}

function getQwenStateDirs(): string[] {
  const qwenDirs = new Set<string>();
  for (const home of getHomeCandidates()) {
    const qwenDir = path.join(home, '.qwen');
    qwenDirs.add(qwenDir);
    qwenDirs.add(resolveCanonicalMaybe(qwenDir));
  }
  const globalDir = getGlobalQwenDirLite();
  qwenDirs.add(globalDir);
  qwenDirs.add(resolveCanonicalMaybe(globalDir));
  return [...qwenDirs];
}

function isBroadRoot(canonicalPath: string): boolean {
  const parsed = path.parse(canonicalPath);
  if (
    normalizeForComparison(canonicalPath) ===
    normalizeForComparison(parsed.root)
  ) {
    return true;
  }
  return getHomeCandidates().some((home) =>
    isPathWithinRoots(home, [canonicalPath]),
  );
}

export function isPrivateQwenStatePath(canonicalPath: string): boolean {
  const qwenDirs = getQwenStateDirs();
  if (qwenDirs.length === 0) {
    return false;
  }
  return (
    isPathWithinRoots(canonicalPath, qwenDirs) ||
    qwenDirs.some((dir) => isPathWithinRoots(dir, [canonicalPath]))
  );
}

export function isUnsafeRoot(canonicalPath: string): boolean {
  return isBroadRoot(canonicalPath) || isPrivateQwenStatePath(canonicalPath);
}

export interface CanonicalizeAllowedRootsOptions {
  allowUnsafeRoot?: boolean;
  requireAbsolute?: boolean;
  configPath?: string;
}

export async function canonicalizeAllowedRoots(
  rawRoots: readonly string[],
  allowUnsafeRootOrOptions: boolean | CanonicalizeAllowedRootsOptions = false,
): Promise<string[]> {
  const options: CanonicalizeAllowedRootsOptions =
    typeof allowUnsafeRootOrOptions === 'boolean'
      ? { allowUnsafeRoot: allowUnsafeRootOrOptions }
      : allowUnsafeRootOrOptions;
  const allowUnsafeRoot = options.allowUnsafeRoot === true;
  const requireAbsolute = options.requireAbsolute === true;
  const resolvedConfigPath = options.configPath
    ? path.resolve(options.configPath)
    : undefined;
  const protectedConfigPaths = options.configPath
    ? [
        resolvedConfigPath!,
        // The directory entry and the file it links to can have different parents.
        path.join(
          resolvePhysicalConfigPath(path.dirname(options.configPath)),
          path.basename(options.configPath),
        ),
        resolvePhysicalConfigPath(options.configPath),
      ]
    : [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawRoots) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (hasControlChars(trimmed)) {
      throw new Error(`Allowed root contains invalid control characters.`);
    }
    if (requireAbsolute && !path.isAbsolute(trimmed)) {
      throw new Error(`Allowed root must be an absolute path: ${raw}`);
    }
    const resolved = path.resolve(trimmed);
    let canonical: string;
    try {
      canonical = await fs.realpath(resolved);
    } catch {
      throw new Error(`Allowed root does not exist or is unreadable: ${raw}`);
    }
    const stat = await fs.stat(canonical);
    if (!stat.isDirectory()) {
      throw new Error(`Allowed root must be a directory: ${raw}`);
    }
    if (!allowUnsafeRoot && isUnsafeRoot(canonical)) {
      if (isBroadRoot(canonical)) {
        throw new Error(
          `Refusing to authorize broad root "${canonical}". Choose a project subdirectory or pass --allow-unsafe-root.`,
        );
      }
      throw new Error(
        `Refusing to authorize private Qwen state directory "${canonical}". Choose a project subdirectory or pass --allow-unsafe-root.`,
      );
    }
    if (
      !allowUnsafeRoot &&
      protectedConfigPaths.some((configFile) =>
        isPathWithinRoots(configFile, [canonical]),
      )
    ) {
      throw new Error(
        `Refusing to authorize directory containing the personal worker config file "${resolvedConfigPath}". Choose a project subdirectory or pass --allow-unsafe-root.`,
      );
    }
    const key = normalizeForComparison(canonical);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(canonical);
    }
  }
  return result;
}

export function isPathWithinRoots(
  canonicalTarget: string,
  canonicalRoots: readonly string[],
): boolean {
  const win = process.platform === 'win32';
  const compareTarget = win ? canonicalTarget.toLowerCase() : canonicalTarget;
  for (const root of canonicalRoots) {
    const compareRoot = win ? root.toLowerCase() : root;
    const rel = path.relative(compareRoot, compareTarget);
    if (
      rel === '' ||
      (rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !rel.startsWith('../') &&
        !path.isAbsolute(rel))
    ) {
      return true;
    }
  }
  return false;
}

export async function evaluateDirectoryAccess(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<DirectoryAccessResult> {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : '';
  if (
    !trimmed ||
    hasControlChars(trimmed) ||
    !path.isAbsolute(trimmed) ||
    hasParentTraversalSegment(trimmed)
  ) {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'invalid_path',
    };
  }
  const canonicalRoots: string[] = [];
  for (const root of allowedRoots) {
    try {
      canonicalRoots.push(await fs.realpath(root));
    } catch {
      // Skip roots that disappeared locally; fail-closed below.
    }
  }
  if (canonicalRoots.length === 0) {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'no_allowed_roots_configured',
    };
  }
  let canonical: string;
  try {
    canonical = await fs.realpath(trimmed);
  } catch {
    const insideMissing = await isNonSymlinkMissingWithinRoots(
      trimmed,
      canonicalRoots,
    );
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: insideMissing ? 'path_not_found' : 'outside_allowed_roots',
    };
  }
  if (!isPathWithinRoots(canonical, canonicalRoots)) {
    // Do not disclose host filesystem existence outside allowedRoots.
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'outside_allowed_roots',
    };
  }
  let stat;
  try {
    stat = await fs.stat(canonical);
  } catch {
    return {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'path_unreadable',
    };
  }
  if (!stat.isDirectory()) {
    return {
      exists: true,
      isDirectory: false,
      allowed: false,
      canonicalPath: canonical,
      reason: 'not_a_directory',
    };
  }
  try {
    await fs.access(canonical, constants.R_OK | constants.X_OK);
  } catch {
    return {
      exists: true,
      isDirectory: true,
      allowed: false,
      canonicalPath: canonical,
      reason: 'directory_unreadable',
    };
  }
  return {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: canonical,
  };
}

async function isNonSymlinkMissingWithinRoots(
  absolutePath: string,
  canonicalRoots: readonly string[],
): Promise<boolean> {
  // Collapse dangling symlinks and unreadable entries to the opaque
  // outside_allowed_roots reason so symlink target existence outside
  // allowedRoots is never disclosed.
  try {
    await fs.lstat(absolutePath);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return false;
    }
  }
  let current = path.dirname(absolutePath);
  for (;;) {
    try {
      await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return false;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return false;
      }
      current = parent;
      continue;
    }
    try {
      const realAncestor = await fs.realpath(current);
      return isPathWithinRoots(realAncestor, canonicalRoots);
    } catch {
      // Existing ancestor failed realpath (e.g., dangling symlink in ancestor
      // chain or unreadable directory); never traverse past it.
      return false;
    }
  }
}

export async function verifyContainedDirectory(
  candidatePath: string,
  canonicalRoot: string,
): Promise<string | null> {
  const trimmed = typeof candidatePath === 'string' ? candidatePath.trim() : '';
  if (
    !trimmed ||
    hasControlChars(trimmed) ||
    !path.isAbsolute(trimmed) ||
    hasParentTraversalSegment(trimmed)
  ) {
    return null;
  }
  try {
    const [realRoot, realCandidate] = await Promise.all([
      fs.realpath(canonicalRoot),
      fs.realpath(trimmed),
    ]);
    if (!isPathWithinRoots(realCandidate, [realRoot])) {
      return null;
    }
    const stat = await fs.stat(realCandidate);
    if (!stat.isDirectory()) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

export async function loadPersonalWorkerConfig(
  configPath = defaultPersonalWorkerConfigPath(),
): Promise<PersonalWorkerConfig | null> {
  let raw: string;
  try {
    raw = await fs.readFile(resolvePhysicalConfigPath(configPath), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<PersonalWorkerConfig>;
  if (
    parsed.version !== 1 ||
    typeof parsed.serverUrl !== 'string' ||
    typeof parsed.nodeId !== 'string' ||
    typeof parsed.deviceToken !== 'string' ||
    !parsed.nodeId.trim() ||
    !parsed.deviceToken.trim()
  ) {
    throw new Error(`Invalid personal worker config at ${configPath}`);
  }
  const allowInsecureHttp = parsed.allowInsecureHttp === true;
  return {
    version: 1,
    serverUrl: normalizeServerUrl(parsed.serverUrl, allowInsecureHttp),
    nodeId: parsed.nodeId.trim(),
    deviceToken: parsed.deviceToken.trim(),
    displayName:
      typeof parsed.displayName === 'string' && parsed.displayName.trim()
        ? parsed.displayName.trim()
        : os.hostname(),
    allowedRoots: Array.isArray(parsed.allowedRoots)
      ? parsed.allowedRoots.filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : [],
    allowShell: parsed.allowShell !== false,
    ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
  };
}

type CheckWorkerRoots = (
  configPath: string,
  roots: readonly string[],
) => Promise<void>;

export async function savePersonalWorkerConfig(
  config: PersonalWorkerConfig,
  configPath = defaultPersonalWorkerConfigPath(),
  signal?: AbortSignal,
  beforeSave?: CheckWorkerRoots,
): Promise<void> {
  const target = resolvePhysicalConfigPath(configPath);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await withPersonalWorkerLock(target, 'config', async (lockSignal) => {
    signal?.throwIfAborted();
    await beforeSave?.(target, config.allowedRoots);
    return writeWorkerConfig(
      config,
      target,
      signal ? AbortSignal.any([signal, lockSignal]) : lockSignal,
    );
  });
}

function writeWorkerConfig(
  config: PersonalWorkerConfig,
  configPath: string,
  signal: AbortSignal,
): Promise<void> {
  return writeFileAtomic(
    configPath,
    `${JSON.stringify(config, null, 2)}\n`,
    signal,
  );
}

export async function deletePersonalWorkerConfig(
  configPath = defaultPersonalWorkerConfigPath(),
  beforeDelete?: () => Promise<void>,
): Promise<boolean> {
  const target = resolvePhysicalConfigPath(configPath);
  try {
    await fs.access(path.dirname(target));
    await withPersonalWorkerLock(target, 'config', async (signal) => {
      await beforeDelete?.();
      signal.throwIfAborted();
      await fs.unlink(target);
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export interface AddPersonalWorkerRootsResult {
  configPath: string;
  added: string[];
  alreadyPresent: string[];
  allowedRoots: string[];
}

export interface RemovePersonalWorkerRootsResult {
  configPath: string;
  removed: string[];
  notFound: string[];
  allowedRoots: string[];
}

async function resolveRootMatchInfo(
  rawPath: string,
): Promise<{ display: string; keys: string[] }> {
  const resolved = path.resolve(rawPath);
  const keys = [normalizeForComparison(resolved)];
  let display = resolved;
  try {
    const canonical = await fs.realpath(resolved);
    display = canonical;
    const canonicalKey = normalizeForComparison(canonical);
    if (!keys.includes(canonicalKey)) {
      keys.push(canonicalKey);
    }
  } catch {
    // Allow matching roots whose directory was removed from disk.
  }
  return { display, keys };
}

export async function addPersonalWorkerRoots(
  rawDirs: readonly string[],
  options?: {
    configPath?: string;
    allowUnsafeRoot?: boolean;
    beforeAdd?: CheckWorkerRoots;
  },
): Promise<AddPersonalWorkerRootsResult> {
  const rawConfigPath = resolveRawConfigPath(options?.configPath);
  const configPath = resolvePhysicalConfigPath(rawConfigPath);
  return withExistingWorkerConfig(configPath, async (loaded, signal) => {
    const canonicalInputs = await canonicalizeAllowedRoots(rawDirs, {
      allowUnsafeRoot: options?.allowUnsafeRoot === true,
      requireAbsolute: true,
      configPath: rawConfigPath,
    });
    if (canonicalInputs.length === 0) {
      throw new Error('At least one directory path is required.');
    }
    const existingKeys = new Set<string>();
    for (const existing of loaded.allowedRoots) {
      for (const key of (await resolveRootMatchInfo(existing)).keys) {
        existingKeys.add(key);
      }
    }
    const added: string[] = [];
    const alreadyPresent: string[] = [];
    for (const root of canonicalInputs) {
      const key = normalizeForComparison(root);
      if (existingKeys.has(key)) {
        alreadyPresent.push(root);
      } else {
        existingKeys.add(key);
        added.push(root);
      }
    }
    const allowedRoots =
      added.length > 0
        ? [...loaded.allowedRoots, ...added]
        : loaded.allowedRoots;
    if (added.length > 0) {
      await options?.beforeAdd?.(configPath, added);
      await writeWorkerConfig({ ...loaded, allowedRoots }, configPath, signal);
    }
    return {
      configPath,
      added,
      alreadyPresent,
      allowedRoots,
    };
  });
}

export async function removePersonalWorkerRoots(
  rawDirs: readonly string[],
  options?: {
    configPath?: string;
  },
): Promise<RemovePersonalWorkerRootsResult> {
  const configPath = resolvePersonalWorkerConfigPath(options?.configPath);
  return withExistingWorkerConfig(configPath, async (loaded, signal) => {
    const parsedTargets: Array<{ display: string; keys: string[] }> = [];
    const seenTargets = new Set<string>();
    for (const raw of rawDirs) {
      const trimmed = raw.trim();
      if (!trimmed) {
        continue;
      }
      if (hasControlChars(trimmed)) {
        throw new Error('Allowed root contains invalid control characters.');
      }
      if (!path.isAbsolute(trimmed)) {
        throw new Error(`Allowed root must be an absolute path: ${raw}`);
      }
      const { display, keys } = await resolveRootMatchInfo(trimmed);
      const dedupeKey = keys[keys.length - 1] ?? keys[0];
      if (seenTargets.has(dedupeKey)) {
        continue;
      }
      seenTargets.add(dedupeKey);
      parsedTargets.push({ display, keys });
    }
    if (parsedTargets.length === 0) {
      throw new Error('At least one directory path is required.');
    }

    const existingEntries = await Promise.all(
      loaded.allowedRoots.map(async (root) => ({
        root,
        keys: new Set((await resolveRootMatchInfo(root)).keys),
      })),
    );

    const removedIndices = new Set<number>();
    const notFound: string[] = [];
    for (const target of parsedTargets) {
      let matched = false;
      for (let i = 0; i < existingEntries.length; i++) {
        if (target.keys.some((key) => existingEntries[i].keys.has(key))) {
          removedIndices.add(i);
          matched = true;
        }
      }
      if (!matched) {
        notFound.push(target.display);
      }
    }

    const removed: string[] = [];
    const remaining: string[] = [];
    for (let i = 0; i < existingEntries.length; i++) {
      if (removedIndices.has(i)) {
        removed.push(existingEntries[i].root);
      } else {
        remaining.push(existingEntries[i].root);
      }
    }

    if (removed.length > 0 && remaining.length === 0) {
      throw new Error(
        'Refusing to remove the last allowed root. A personal worker requires at least one allowed root. Add another root first or run "qwen worker disconnect".',
      );
    }

    if (removed.length > 0) {
      await writeWorkerConfig(
        { ...loaded, allowedRoots: remaining },
        configPath,
        signal,
      );
    }

    return {
      configPath,
      removed,
      notFound,
      allowedRoots: remaining,
    };
  });
}

export async function withExistingWorkerConfig<T>(
  configPath: string,
  fn: (config: PersonalWorkerConfig, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const missing = () =>
    new Error(
      `No personal worker configuration found at ${configPath}. Run "qwen worker connect --server <url>" first.`,
    );
  // A lock next to a missing parent would retry ENOENT until the timeout.
  await fs
    .access(path.dirname(configPath))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw missing();
      throw error;
    });
  return withPersonalWorkerLock(configPath, 'config', async (signal) => {
    const config = await loadPersonalWorkerConfig(configPath);
    if (!config) throw missing();
    return fn(config, signal);
  });
}

export async function withPersonalWorkerLock<T>(
  filePath: string,
  kind: 'config' | 'service',
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let release: Awaited<ReturnType<typeof lockfile.lock>>;
  try {
    release = await lockfile.lock(filePath, {
      realpath: false,
      stale: 10_000,
      retries: { retries: 60, minTimeout: 40, maxTimeout: 200 },
      onCompromised: (error) => controller.abort(error),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new Error(
        `Personal worker ${kind} at ${filePath} is locked by another process. Wait for other qwen worker commands to finish and try again.`,
      );
    }
    throw error;
  }
  try {
    const result = await fn(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    await release().catch(() => {});
  }
}
