/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  createWriteStream,
  type Dirent,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import type { Application, Request, Response } from 'express';
import {
  QWEN_DIR,
  SKILL_PROVIDER_CONFIG_DIRS,
  Storage,
} from '@qwen-code/qwen-code-core/config/storage.js';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
} from '@qwen-code/qwen-code-core/extension/archive-safety.js';
import { parseManagedSkillContent } from '@qwen-code/qwen-code-core/extension/managed-skill-content.js';
import {
  loadManagedHookManifest,
  type ManagedHookDefinition,
  type ManagedHookManifest,
} from './managed-hook-runtime.js';
import {
  loadManagedMcpManifest,
  type ManagedMcpDefinition,
  type ManagedMcpManifest,
} from './managed-mcp-runtime.js';
import {
  LOCAL_USER_HOOK_CATALOG_ID,
  discoverUserHooks,
  discoverUserMcpServers,
  isPlainObject,
  sha256Json,
  type InternalHookCandidate,
  type InternalMcpCandidate,
  type ManagedLocalAssetSyncStatus,
  type ManagedLocalHookAsset,
  type ManagedLocalMcpAsset,
} from './managed-local-assets-discovery.js';

export {
  LOCAL_USER_HOOK_CATALOG_ID,
  type ManagedLocalAssetSyncStatus,
  type ManagedLocalHookAsset,
  type ManagedLocalMcpAsset,
};

export const MANAGED_LOCAL_ASSETS_DIRNAME = 'local-assets';
export const MANAGED_LOCAL_MCP_MANIFEST_FILENAME = 'managed-mcp-manifest.json';
export const MANAGED_LOCAL_HOOK_MANIFEST_FILENAME =
  'managed-hook-manifest.json';
export const BRIDGE_SKILL_MARKER_FILENAME = '.qwen-local-asset-bridge.json';

const IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const HEX_64_RE = /^[a-f0-9]{64}$/u;
const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_MANIFEST_BYTES = 1024 * 1024;
const MAX_SKILLS_PER_SCAN = 256;
const MAX_ENTRIES_PER_DIR = 1024;
const MAX_HOOKS_PER_CATALOG = 128;

const SKIPPED_SKILL_FILENAMES = new Set([
  '.git',
  '.env',
  '.qwen-extension-settings.json',
  '.qwen-extension-git-credentials.json',
  '.qwen-extension-install.json',
  '.qwen-managed-skill-origin.json',
  BRIDGE_SKILL_MARKER_FILENAME,
]);

export type ManagedLocalSkillTarget = 'worker-home' | 'workspace';

export interface ManagedLocalSkillAsset {
  name: string;
  dirName: string;
  description: string;
  sourcePath: string;
  digest: string;
  risk: 'instruction';
  compatible: boolean;
  error?: string;
  syncStatus: ManagedLocalAssetSyncStatus;
  syncedDigest?: string;
}

export interface ManagedLocalAssetsSnapshot {
  v: 1;
  workspaceId: string;
  skillTarget: ManagedLocalSkillTarget;
  targetWorkspaceCwd?: string;
  skills: ManagedLocalSkillAsset[];
  mcpServers: ManagedLocalMcpAsset[];
  hooks: ManagedLocalHookAsset[];
  manifestPaths: {
    mcpManifestPath: string;
    hookManifestPath: string;
  };
  workerRestartNote: string;
}

export interface ManagedLocalAssetsSyncRequest {
  workspaceId: string;
  skillTarget?: ManagedLocalSkillTarget;
  targetWorkspaceCwd?: string;
  confirmExecutable?: boolean;
  skills?: Array<{ name: string; digest: string; overwrite?: boolean }>;
  mcpServers?: Array<{ name: string; digest: string }>;
  hooks?: Array<{ hookId: string; digest: string }>;
}

export interface ManagedLocalAssetsSyncResult {
  v: 1;
  workspaceId: string;
  skillTarget: ManagedLocalSkillTarget;
  skills: {
    synced: string[];
    unchanged: string[];
    conflicts: string[];
  };
  mcpServers: {
    synced: Array<{ name: string; serverId: string; revision: number }>;
    unchanged: string[];
    manifestPath?: string;
  };
  hooks: {
    synced: string[];
    unchanged: string[];
    catalogRevision?: number;
    manifestPath?: string;
  };
  workerRestartNote?: string;
}

export interface ManagedLocalAssetsBridgeOptions {
  dataDirectory: string;
  tenantId: string;
  userQwenDir?: string;
  userSkillsDirs?: readonly string[];
  resolveTrustedWorkspaceCwd?: (cwd: string) => string | null;
}

export class ManagedLocalAssetsBridgeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ManagedLocalAssetsBridgeError';
  }
}

interface InternalSkillCandidate {
  asset: ManagedLocalSkillAsset;
  sourceRoot: string;
  sourceDir: string;
  dirName: string;
}

interface SkillBridgeMarker {
  version: 1;
  sourceName: string;
  sourceDigest: string;
  syncedAt: string;
}

function containsPath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

function resolveUserQwenDir(options: ManagedLocalAssetsBridgeOptions): string {
  return path.resolve(options.userQwenDir ?? Storage.getGlobalQwenDir());
}

function resolveUserSkillsDirs(
  options: ManagedLocalAssetsBridgeOptions,
): string[] {
  if (options.userSkillsDirs) {
    return options.userSkillsDirs.map((dir) => path.resolve(dir));
  }
  const userQwenDir = resolveUserQwenDir(options);
  const homeDir = os.homedir() || os.tmpdir();
  const dirs = SKILL_PROVIDER_CONFIG_DIRS.map((dir) =>
    dir === QWEN_DIR
      ? path.join(userQwenDir, 'skills')
      : path.join(homeDir, dir, 'skills'),
  );
  return [...new Set(dirs.map((dir) => path.resolve(dir)))];
}

export function managedLocalAssetManifestPaths(dataDirectory: string): {
  directory: string;
  mcpManifestPath: string;
  hookManifestPath: string;
} {
  const root = path.resolve(dataDirectory);
  const directory = path.join(root, MANAGED_LOCAL_ASSETS_DIRNAME);
  return {
    directory,
    mcpManifestPath: path.join(directory, MANAGED_LOCAL_MCP_MANIFEST_FILENAME),
    hookManifestPath: path.join(
      directory,
      MANAGED_LOCAL_HOOK_MANIFEST_FILENAME,
    ),
  };
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new ManagedLocalAssetsBridgeError(
      500,
      'managed_local_assets_dir_invalid',
      `Managed local assets path is not a private directory: ${directory}`,
    );
  }
  await fs.chmod(directory, 0o700);
}

async function createEmptyManifestIfMissing(
  filePath: string,
  emptyPayload: unknown,
): Promise<void> {
  try {
    await fs.writeFile(filePath, `${JSON.stringify(emptyPayload, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ManagedLocalAssetsBridgeError(
        500,
        'managed_local_assets_manifest_invalid',
        `Managed manifest path must be a regular file: ${filePath}`,
      );
    }
  }
}

export async function ensureManagedLocalAssetManifestPaths(
  dataDirectory: string,
): Promise<{
  directory: string;
  mcpManifestPath: string;
  hookManifestPath: string;
}> {
  const paths = managedLocalAssetManifestPaths(dataDirectory);
  await ensurePrivateDirectory(paths.directory);
  await createEmptyManifestIfMissing(paths.mcpManifestPath, {
    version: 1,
    servers: [],
  });
  await createEmptyManifestIfMissing(paths.hookManifestPath, {
    version: 1,
    catalogs: [],
  });
  return paths;
}

async function readRegularFileUtf8(
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_source_invalid',
        `Refusing oversized or non-regular file: ${filePath}`,
      );
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(
        buf,
        offset,
        buf.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(
      buf.subarray(0, offset),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readHostUserSettings(
  userQwenDir: string,
): Promise<Record<string, unknown>> {
  const settingsPath = path.join(userQwenDir, 'settings.json');
  try {
    const raw = await readRegularFileUtf8(settingsPath, MAX_SETTINGS_BYTES);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function assertNoSymlinkPath(
  root: string,
  target: string,
): Promise<void> {
  if (!containsPath(root, target)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_path_escape',
      'Asset path escapes its root directory.',
    );
  }
  const rel = path.relative(root, target);
  let cursor = root;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_symlink_rejected',
        'Symbolic links and special files are not allowed in local asset sync.',
      );
    }
  }
  const realRoot = await fs.realpath(root);
  const realTarget = await fs.realpath(target);
  if (!containsPath(realRoot, realTarget)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_path_escape',
      'Resolved asset path escapes its root directory.',
    );
  }
}

async function listBoundedDir(directory: string): Promise<Dirent[]> {
  const entries: Dirent[] = [];
  for await (const entry of await fs.opendir(directory)) {
    if (entries.length >= MAX_ENTRIES_PER_DIR) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_source_limit',
        'Directory exceeds entry limit.',
      );
    }
    entries.push(entry);
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

async function scanAndOptionallyCopySkillDir(
  root: string,
  skillDir: string,
  destination?: string,
): Promise<{ digest: string; files: string[] }> {
  const hash = createHash('sha256');
  const files: string[] = [];
  const budget = { bytes: 0, entries: 0 };

  await assertNoSymlinkPath(root, skillDir);

  const visit = async (relative: string): Promise<void> => {
    const current = relative ? path.join(skillDir, relative) : skillDir;
    const entries = await listBoundedDir(current);
    for (const entry of entries) {
      if (
        SKIPPED_SKILL_FILENAMES.has(entry.name) ||
        entry.name.startsWith('.env.')
      ) {
        continue;
      }
      budget.entries += 1;
      if (budget.entries > MAX_ARCHIVE_ENTRIES) {
        throw new ManagedLocalAssetsBridgeError(
          400,
          'asset_source_limit',
          'Skill exceeds file count limit.',
        );
      }
      const relFile = relative ? `${relative}/${entry.name}` : entry.name;
      const fullPath = path.join(skillDir, relFile);
      await assertNoSymlinkPath(root, fullPath);
      if (entry.isDirectory()) {
        await visit(relFile);
        continue;
      }
      if (!entry.isFile()) {
        throw new ManagedLocalAssetsBridgeError(
          400,
          'asset_symlink_rejected',
          'Non-regular file inside skill directory.',
        );
      }
      const handle = await fs.open(
        fullPath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw new ManagedLocalAssetsBridgeError(
            400,
            'asset_symlink_rejected',
            'Non-regular file inside skill directory.',
          );
        }
        budget.bytes += stat.size;
        if (budget.bytes > MAX_ARCHIVE_EXPANDED_BYTES) {
          throw new ManagedLocalAssetsBridgeError(
            400,
            'asset_source_limit',
            'Skill exceeds byte size limit.',
          );
        }
        const mode = stat.mode & 0o111 ? 0o755 : 0o644;
        hash.update(JSON.stringify([relFile, stat.size, mode]));
        const content = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < content.length) {
          const { bytesRead } = await handle.read(
            content,
            offset,
            content.length - offset,
            offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const slice = content.subarray(0, offset);
        hash.update(slice);
        if (destination) {
          const destFile = path.join(destination, relFile);
          await fs.mkdir(path.dirname(destFile), { recursive: true });
          const stream = createWriteStream(destFile, { mode, flags: 'wx' });
          await pipeline(
            (async function* () {
              yield slice;
            })(),
            stream,
          );
          await fs.chmod(destFile, mode);
        }
        files.push(relFile);
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
  };

  await visit('');
  return { digest: hash.digest('hex'), files };
}

interface SkillDestinationRoot {
  destRoot: string;
  baseReal: string;
}

async function resolveSafeSkillDestinationRoot(
  options: ManagedLocalAssetsBridgeOptions,
  skillTarget: ManagedLocalSkillTarget,
  targetWorkspaceCwd?: string,
): Promise<SkillDestinationRoot> {
  if (skillTarget === 'workspace' && !targetWorkspaceCwd) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'target_workspace_required',
      'targetWorkspaceCwd is required when skillTarget is "workspace".',
    );
  }
  const baseRoot = path.resolve(
    skillTarget === 'workspace' ? targetWorkspaceCwd! : options.dataDirectory,
  );
  const destRoot =
    skillTarget === 'workspace'
      ? path.join(baseRoot, QWEN_DIR, 'skills')
      : path.join(baseRoot, 'worker-home', 'skills');
  let baseStat;
  try {
    baseStat = await fs.lstat(baseRoot);
  } catch {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_target_invalid',
      'Skill destination root does not exist.',
    );
  }
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_symlink_rejected',
      'Symbolic links are not allowed in skill destination roots.',
    );
  }
  const baseReal = await fs.realpath(baseRoot);
  let cursor = baseRoot;
  for (const segment of path
    .relative(baseRoot, destRoot)
    .split(path.sep)
    .filter(Boolean)) {
    cursor = path.join(cursor, segment);
    let cursorStat;
    try {
      cursorStat = await fs.lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
    if (cursorStat.isSymbolicLink() || !cursorStat.isDirectory()) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_symlink_rejected',
        'Symbolic links are not allowed in skill destination paths.',
      );
    }
    const cursorReal = await fs.realpath(cursor);
    if (!containsPath(baseReal, cursorReal)) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_path_escape',
        'Skill destination escapes its target directory.',
      );
    }
  }
  return { destRoot, baseReal };
}

async function inspectSkillDestinationStatus(
  destDir: string,
  sourceDigest: string,
): Promise<{ status: ManagedLocalAssetSyncStatus; syncedDigest?: string }> {
  let stat;
  try {
    stat = await fs.lstat(destDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'not_synced' };
    }
    return { status: 'conflict' };
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { status: 'conflict' };
  }
  const markerRaw = await readRegularFileUtf8(
    path.join(destDir, BRIDGE_SKILL_MARKER_FILENAME),
    16 * 1024,
  ).catch(() => undefined);
  if (!markerRaw) {
    return { status: 'conflict' };
  }
  try {
    const marker = JSON.parse(markerRaw) as Partial<SkillBridgeMarker>;
    if (
      marker.version !== 1 ||
      typeof marker.sourceDigest !== 'string' ||
      !HEX_64_RE.test(marker.sourceDigest)
    ) {
      return { status: 'conflict' };
    }
    return marker.sourceDigest === sourceDigest
      ? { status: 'synced', syncedDigest: marker.sourceDigest }
      : { status: 'outdated', syncedDigest: marker.sourceDigest };
  } catch {
    return { status: 'conflict' };
  }
}

async function discoverUserSkills(
  options: ManagedLocalAssetsBridgeOptions,
  destRoot: string,
): Promise<InternalSkillCandidate[]> {
  const roots = resolveUserSkillsDirs(options);
  const results: InternalSkillCandidate[] = [];
  const seenNames = new Set<string>();

  for (const root of roots) {
    let rootStat;
    try {
      rootStat = await fs.lstat(root);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) continue;
    const entries = await listBoundedDir(root).catch(() => []);
    for (const entry of entries) {
      if (results.length >= MAX_SKILLS_PER_SCAN) break;
      const skillDir = path.join(root, entry.name);
      if (entry.isSymbolicLink()) {
        if (seenNames.has(entry.name)) continue;
        seenNames.add(entry.name);
        results.push({
          asset: {
            name: entry.name,
            dirName: entry.name,
            description: '',
            sourcePath: skillDir,
            digest: sha256Json(['symlink', skillDir]),
            risk: 'instruction',
            compatible: false,
            error: 'Symbolic link skill directories are not supported.',
            syncStatus: 'not_synced',
          },
          sourceRoot: root,
          sourceDir: skillDir,
          dirName: entry.name,
        });
        continue;
      }
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(skillDir, 'SKILL.md');
      try {
        await assertNoSymlinkPath(root, manifestPath);
        const rawManifest = await readRegularFileUtf8(
          manifestPath,
          MAX_SKILL_MANIFEST_BYTES,
        );
        if (rawManifest === undefined) continue;
        const parsed = parseManagedSkillContent(rawManifest, manifestPath);
        if (seenNames.has(parsed.name)) continue;
        const scanned = await scanAndOptionallyCopySkillDir(root, skillDir);
        const destStatus = await inspectSkillDestinationStatus(
          path.join(destRoot, entry.name),
          scanned.digest,
        );
        seenNames.add(parsed.name);
        results.push({
          asset: {
            name: parsed.name,
            dirName: entry.name,
            description: parsed.description,
            sourcePath: skillDir,
            digest: scanned.digest,
            risk: 'instruction',
            compatible: true,
            syncStatus: destStatus.status,
            ...(destStatus.syncedDigest
              ? { syncedDigest: destStatus.syncedDigest }
              : {}),
          },
          sourceRoot: root,
          sourceDir: skillDir,
          dirName: entry.name,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        if (seenNames.has(entry.name)) continue;
        seenNames.add(entry.name);
        results.push({
          asset: {
            name: entry.name,
            dirName: entry.name,
            description: '',
            sourcePath: skillDir,
            digest: sha256Json(['invalid-skill', skillDir]),
            risk: 'instruction',
            compatible: false,
            error:
              error instanceof Error
                ? error.message
                : 'Unsupported or invalid SKILL.md content.',
            syncStatus: 'not_synced',
          },
          sourceRoot: root,
          sourceDir: skillDir,
          dirName: entry.name,
        });
      }
    }
  }
  return results;
}

function readExistingMcpManifest(filePath: string): ManagedMcpManifest {
  try {
    return loadManagedMcpManifest(filePath);
  } catch {
    return { version: 1, servers: [] };
  }
}

function readExistingHookManifest(filePath: string): ManagedHookManifest {
  try {
    return loadManagedHookManifest(filePath);
  } catch {
    return { version: 1, catalogs: [] };
  }
}

/**
 * Ensured manifests always exist as files, so path presence says nothing about
 * whether a bridge actually carries entries. Report content-based activation as
 * a snapshot; later bridge syncs are reflected on the next serve start.
 */
export function readManagedLocalAssetManifestActivity(paths: {
  mcpManifestPath: string;
  hookManifestPath: string;
}): { mcpManifestActive: boolean; hookManifestActive: boolean } {
  return {
    mcpManifestActive:
      readExistingMcpManifest(paths.mcpManifestPath).servers.length > 0,
    hookManifestActive:
      readExistingHookManifest(paths.hookManifestPath).catalogs.length > 0,
  };
}

export async function inspectManagedLocalAssets(
  options: ManagedLocalAssetsBridgeOptions,
  query: {
    workspaceId?: string;
    skillTarget?: ManagedLocalSkillTarget;
    targetWorkspaceCwd?: string;
  } = {},
): Promise<ManagedLocalAssetsSnapshot> {
  const workspaceId = query.workspaceId?.trim() || 'default';
  if (!IDENTIFIER_RE.test(workspaceId)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'invalid_workspace_id',
      'workspaceId must be a valid Managed workspace identifier.',
    );
  }
  const skillTarget: ManagedLocalSkillTarget =
    query.skillTarget === 'workspace' ? 'workspace' : 'worker-home';
  const manifestPaths = managedLocalAssetManifestPaths(options.dataDirectory);
  const userQwenDir = resolveUserQwenDir(options);
  const destination = await resolveSafeSkillDestinationRoot(
    options,
    skillTarget,
    query.targetWorkspaceCwd,
  );
  const [settings, skillCandidates] = await Promise.all([
    readHostUserSettings(userQwenDir),
    discoverUserSkills(options, destination.destRoot),
  ]);
  const existingMcp = readExistingMcpManifest(manifestPaths.mcpManifestPath);
  const existingHooks = readExistingHookManifest(
    manifestPaths.hookManifestPath,
  );
  const mcpCandidates = discoverUserMcpServers(
    settings,
    options.tenantId,
    workspaceId,
    existingMcp,
  );
  const hookCandidates = discoverUserHooks(
    settings,
    options.tenantId,
    workspaceId,
    existingHooks,
  );

  return {
    v: 1,
    workspaceId,
    skillTarget,
    ...(query.targetWorkspaceCwd
      ? { targetWorkspaceCwd: query.targetWorkspaceCwd }
      : {}),
    skills: skillCandidates.map((item) => item.asset),
    mcpServers: mcpCandidates.map((item) => item.asset),
    hooks: hookCandidates.map((item) => item.asset),
    manifestPaths: {
      mcpManifestPath: manifestPaths.mcpManifestPath,
      hookManifestPath: manifestPaths.hookManifestPath,
    },
    workerRestartNote:
      'MCP and hook manifest updates apply to newly started Managed Runtime workers.',
  };
}

async function atomicWritePrivateJson(
  filePath: string,
  payload: unknown,
  validate: (tempFilePath: string) => void,
): Promise<void> {
  const directory = path.dirname(filePath);
  await ensurePrivateDirectory(directory);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    await fs.chmod(tempPath, 0o600);
    validate(tempPath);
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function validateManifestPayloadForWrite(
  filePath: string,
  payload: unknown,
  validate: (tempFilePath: string) => void,
): Promise<void> {
  const directory = path.dirname(filePath);
  await ensurePrivateDirectory(directory);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${randomUUID()}.validate.tmp`,
  );
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    validate(tempPath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

const syncLocksByDataDir = new Map<string, Promise<void>>();

async function withDataDirSyncLock<T>(
  dataDirectory: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(dataDirectory);
  const prior = syncLocksByDataDir.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prior.then(() => gate);
  syncLocksByDataDir.set(key, next);
  await prior;
  try {
    return await fn();
  } finally {
    release();
    if (syncLocksByDataDir.get(key) === next) {
      syncLocksByDataDir.delete(key);
    }
  }
}

function deduplicateItems<T extends { digest: string }>(
  items: readonly T[],
  keyOf: (item: T) => string,
  label: string,
): T[] {
  const seen = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    const existing = seen.get(key);
    if (existing) {
      if (existing.digest !== item.digest) {
        throw new ManagedLocalAssetsBridgeError(
          400,
          'duplicate_asset_in_request',
          `Conflicting digests for duplicate ${label} "${key}".`,
        );
      }
      continue;
    }
    seen.set(key, item);
  }
  return [...seen.values()];
}

async function copySkillAtomically(
  candidate: InternalSkillCandidate,
  destination: SkillDestinationRoot,
  overwrite: boolean,
): Promise<'synced' | 'unchanged' | 'conflict'> {
  if (
    !candidate.dirName ||
    candidate.dirName === '.' ||
    candidate.dirName === '..' ||
    candidate.dirName.includes('/') ||
    candidate.dirName.includes('\\')
  ) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_path_escape',
      'Invalid skill directory name.',
    );
  }
  const destRoot = destination.destRoot;
  const destDir = path.join(destRoot, candidate.dirName);
  if (!containsPath(destRoot, destDir)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_path_escape',
      'Skill destination escapes its target directory.',
    );
  }
  const existing = await inspectSkillDestinationStatus(
    destDir,
    candidate.asset.digest,
  );
  if (existing.status === 'synced') {
    return 'unchanged';
  }
  if (existing.status === 'conflict' && !overwrite) {
    return 'conflict';
  }

  await fs.mkdir(destRoot, { recursive: true, mode: 0o700 });
  const destRootStat = await fs.lstat(destRoot);
  if (!destRootStat.isDirectory() || destRootStat.isSymbolicLink()) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_symlink_rejected',
      'Skill destination root must be a real directory.',
    );
  }
  const destRootReal = await fs.realpath(destRoot);
  if (!containsPath(destination.baseReal, destRootReal)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_path_escape',
      'Skill destination escapes its target directory.',
    );
  }
  const stagingDir = await fs.mkdtemp(
    path.join(destRoot, `.bridge-skill-${randomUUID().slice(0, 8)}-`),
  );
  let backupDir: string | undefined;
  try {
    const copied = await scanAndOptionallyCopySkillDir(
      candidate.sourceRoot,
      candidate.sourceDir,
      stagingDir,
    );
    if (copied.digest !== candidate.asset.digest) {
      throw new ManagedLocalAssetsBridgeError(
        409,
        'asset_digest_mismatch',
        `Skill "${candidate.asset.name}" changed during synchronization.`,
      );
    }
    const marker: SkillBridgeMarker = {
      version: 1,
      sourceName: candidate.asset.name,
      sourceDigest: copied.digest,
      syncedAt: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(stagingDir, BRIDGE_SKILL_MARKER_FILENAME),
      `${JSON.stringify(marker, null, 2)}\n`,
      { mode: 0o644 },
    );

    const destExists = await fs
      .lstat(destDir)
      .then(() => true)
      .catch(() => false);
    if (destExists) {
      backupDir = path.join(
        destRoot,
        `.bridge-backup-${randomUUID().slice(0, 8)}`,
      );
      await fs.rename(destDir, backupDir);
    }
    await fs.rename(stagingDir, destDir);
    if (backupDir) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
    return 'synced';
  } catch (error) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (backupDir) {
      await fs.rename(backupDir, destDir).catch(() => {});
    }
    throw error;
  }
}

export async function syncManagedLocalAssets(
  options: ManagedLocalAssetsBridgeOptions,
  request: ManagedLocalAssetsSyncRequest,
): Promise<ManagedLocalAssetsSyncResult> {
  return withDataDirSyncLock(options.dataDirectory, () =>
    runSyncManagedLocalAssets(options, request),
  );
}

async function runSyncManagedLocalAssets(
  options: ManagedLocalAssetsBridgeOptions,
  request: ManagedLocalAssetsSyncRequest,
): Promise<ManagedLocalAssetsSyncResult> {
  if (!request || !IDENTIFIER_RE.test(request.workspaceId ?? '')) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'invalid_workspace_id',
      'workspaceId must be a valid Managed workspace identifier.',
    );
  }
  const skillTarget: ManagedLocalSkillTarget =
    request.skillTarget === 'workspace' ? 'workspace' : 'worker-home';
  const requestedSkills = deduplicateItems(
    request.skills ?? [],
    (item) => item.name,
    'skill',
  );
  const requestedMcp = deduplicateItems(
    request.mcpServers ?? [],
    (item) => item.name,
    'MCP server',
  );
  const requestedHooks = deduplicateItems(
    request.hooks ?? [],
    (item) => item.hookId,
    'hook',
  );

  if (
    (requestedMcp.length > 0 || requestedHooks.length > 0) &&
    request.confirmExecutable !== true
  ) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'executable_confirmation_required',
      'Syncing MCP servers or hooks requires explicit confirmExecutable: true confirmation.',
    );
  }

  const manifestPaths = await ensureManagedLocalAssetManifestPaths(
    options.dataDirectory,
  );
  const userQwenDir = resolveUserQwenDir(options);
  const destination = await resolveSafeSkillDestinationRoot(
    options,
    skillTarget,
    request.targetWorkspaceCwd,
  );
  const [settings, skillCandidates] = await Promise.all([
    readHostUserSettings(userQwenDir),
    discoverUserSkills(options, destination.destRoot),
  ]);
  const existingMcp = readExistingMcpManifest(manifestPaths.mcpManifestPath);
  const existingHooks = readExistingHookManifest(
    manifestPaths.hookManifestPath,
  );
  const mcpCandidates = discoverUserMcpServers(
    settings,
    options.tenantId,
    request.workspaceId,
    existingMcp,
  );
  const hookCandidates = discoverUserHooks(
    settings,
    options.tenantId,
    request.workspaceId,
    existingHooks,
  );

  // Pre-validate every requested item and digest before writing anything.
  const skillsByName = new Map(
    skillCandidates.map((item) => [item.asset.name, item]),
  );
  const validatedSkills: Array<{
    candidate: InternalSkillCandidate;
    overwrite: boolean;
  }> = [];
  for (const item of requestedSkills) {
    const found = skillsByName.get(item.name);
    if (!found) {
      throw new ManagedLocalAssetsBridgeError(
        404,
        'asset_not_found',
        `User skill "${item.name}" was not found.`,
      );
    }
    if (!found.asset.compatible) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_incompatible',
        found.asset.error ?? `User skill "${item.name}" is not compatible.`,
      );
    }
    if (found.asset.digest !== item.digest) {
      throw new ManagedLocalAssetsBridgeError(
        409,
        'asset_digest_mismatch',
        `User skill "${item.name}" changed since preview; refresh before syncing.`,
      );
    }
    validatedSkills.push({
      candidate: found,
      overwrite: item.overwrite === true,
    });
  }

  const mcpByName = new Map(
    mcpCandidates.map((item) => [item.asset.name, item]),
  );
  const validatedMcp: InternalMcpCandidate[] = [];
  for (const item of requestedMcp) {
    const found = mcpByName.get(item.name);
    if (!found) {
      throw new ManagedLocalAssetsBridgeError(
        404,
        'asset_not_found',
        `User MCP server "${item.name}" was not found.`,
      );
    }
    if (!found.asset.compatible || !found.definitionInput) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_incompatible',
        found.asset.error ??
          `User MCP server "${item.name}" is not compatible.`,
      );
    }
    if (found.asset.digest !== item.digest) {
      throw new ManagedLocalAssetsBridgeError(
        409,
        'asset_digest_mismatch',
        `User MCP server "${item.name}" changed since preview; refresh before syncing.`,
      );
    }
    validatedMcp.push(found);
  }

  const hooksById = new Map(
    hookCandidates.map((item) => [item.asset.hookId, item]),
  );
  const validatedHooks: InternalHookCandidate[] = [];
  for (const item of requestedHooks) {
    const found = hooksById.get(item.hookId);
    if (!found) {
      throw new ManagedLocalAssetsBridgeError(
        404,
        'asset_not_found',
        `User hook "${item.hookId}" was not found.`,
      );
    }
    if (!found.asset.compatible || !found.hookDefinition) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_incompatible',
        found.asset.error ?? `User hook "${item.hookId}" is not compatible.`,
      );
    }
    if (found.asset.digest !== item.digest) {
      throw new ManagedLocalAssetsBridgeError(
        409,
        'asset_digest_mismatch',
        `User hook "${item.hookId}" changed since preview; refresh before syncing.`,
      );
    }
    validatedHooks.push(found);
  }

  if (validatedHooks.length > MAX_HOOKS_PER_CATALOG) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'asset_source_limit',
      `At most ${MAX_HOOKS_PER_CATALOG} hooks can be synced to a catalog.`,
    );
  }

  // Plan and validate both manifests before writing anything, so a hook
  // catalog limit or manifest validation failure cannot leave partial side effects.
  const mcpSynced: Array<{ name: string; serverId: string; revision: number }> =
    [];
  const mcpUnchanged: string[] = [];
  let nextMcpManifest: ManagedMcpManifest | undefined;
  if (validatedMcp.length > 0) {
    const nextServers: ManagedMcpDefinition[] = [...existingMcp.servers];
    for (const candidate of validatedMcp) {
      const defInput = candidate.definitionInput!;
      const matchingHistory = nextServers
        .filter(
          (entry) =>
            entry.tenantId === options.tenantId &&
            entry.workspaceId === request.workspaceId &&
            entry.serverId === defInput.serverId,
        )
        .sort((a, b) => b.serverRevision - a.serverRevision);
      const latest = matchingHistory[0];
      if (latest && latest.definitionDigest === defInput.definitionDigest) {
        mcpUnchanged.push(candidate.asset.name);
        continue;
      }
      const nextRevision = (latest?.serverRevision ?? 0) + 1;
      nextServers.push({
        tenantId: options.tenantId,
        workspaceId: request.workspaceId,
        ...defInput,
        serverRevision: nextRevision,
      });
      mcpSynced.push({
        name: candidate.asset.name,
        serverId: defInput.serverId,
        revision: nextRevision,
      });
    }
    if (mcpSynced.length > 0) {
      nextMcpManifest = { version: 1, servers: nextServers };
      await validateManifestPayloadForWrite(
        manifestPaths.mcpManifestPath,
        nextMcpManifest,
        (tempFile) => {
          loadManagedMcpManifest(tempFile);
        },
      );
    }
  }

  const hooksSynced: string[] = [];
  const hooksUnchanged: string[] = [];
  let hookCatalogRevision: number | undefined;
  let nextHookManifest: ManagedHookManifest | undefined;
  if (validatedHooks.length > 0) {
    const latestCatalog = existingHooks.catalogs
      .filter(
        (entry) =>
          entry.tenantId === options.tenantId &&
          entry.workspaceId === request.workspaceId &&
          entry.catalogId === LOCAL_USER_HOOK_CATALOG_ID,
      )
      .sort((a, b) => b.catalogRevision - a.catalogRevision)[0];
    const mergedHooksById = new Map<string, ManagedHookDefinition>(
      (latestCatalog?.hooks ?? []).map((hook) => [hook.hookId, hook]),
    );
    for (const candidate of validatedHooks) {
      const def = candidate.hookDefinition!;
      const prior = mergedHooksById.get(def.hookId);
      if (prior && sha256Json(prior) === candidate.asset.digest) {
        hooksUnchanged.push(def.hookId);
      } else {
        mergedHooksById.set(def.hookId, def);
        hooksSynced.push(def.hookId);
      }
    }
    if (mergedHooksById.size > MAX_HOOKS_PER_CATALOG) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'asset_source_limit',
        `Combined hooks exceed the ${MAX_HOOKS_PER_CATALOG}-hook catalog limit.`,
      );
    }
    if (hooksSynced.length > 0) {
      const hooksList = [...mergedHooksById.values()].sort((a, b) =>
        a.hookId.localeCompare(b.hookId),
      );
      const nextRevision = (latestCatalog?.catalogRevision ?? 0) + 1;
      const nextCatalog: ManagedHookManifest['catalogs'][number] = {
        tenantId: options.tenantId,
        workspaceId: request.workspaceId,
        catalogId: LOCAL_USER_HOOK_CATALOG_ID,
        catalogRevision: nextRevision,
        definitionDigest: sha256Json(hooksList),
        hooks: hooksList,
      };
      nextHookManifest = {
        version: 1,
        catalogs: [...existingHooks.catalogs, nextCatalog],
      };
      hookCatalogRevision = nextRevision;
      await validateManifestPayloadForWrite(
        manifestPaths.hookManifestPath,
        nextHookManifest,
        (tempFile) => {
          loadManagedHookManifest(tempFile);
        },
      );
    } else if (latestCatalog) {
      hookCatalogRevision = latestCatalog.catalogRevision;
    }
  }

  // 1. Sync Skills
  const skillSynced: string[] = [];
  const skillUnchanged: string[] = [];
  const skillConflicts: string[] = [];
  for (const { candidate, overwrite } of validatedSkills) {
    const outcome = await copySkillAtomically(
      candidate,
      destination,
      overwrite,
    );
    if (outcome === 'synced') skillSynced.push(candidate.asset.name);
    else if (outcome === 'unchanged') skillUnchanged.push(candidate.asset.name);
    else skillConflicts.push(candidate.asset.name);
  }

  // 2. Commit MCP manifest
  let wroteMcpManifest = false;
  if (nextMcpManifest) {
    await atomicWritePrivateJson(
      manifestPaths.mcpManifestPath,
      nextMcpManifest,
      (tempFile) => {
        loadManagedMcpManifest(tempFile);
      },
    );
    wroteMcpManifest = true;
  }

  // 3. Commit hook manifest
  let wroteHookManifest = false;
  if (nextHookManifest) {
    await atomicWritePrivateJson(
      manifestPaths.hookManifestPath,
      nextHookManifest,
      (tempFile) => {
        loadManagedHookManifest(tempFile);
      },
    );
    wroteHookManifest = true;
  }

  return {
    v: 1,
    workspaceId: request.workspaceId,
    skillTarget,
    skills: {
      synced: skillSynced,
      unchanged: skillUnchanged,
      conflicts: skillConflicts,
    },
    mcpServers: {
      synced: mcpSynced,
      unchanged: mcpUnchanged,
      ...(wroteMcpManifest
        ? { manifestPath: manifestPaths.mcpManifestPath }
        : {}),
    },
    hooks: {
      synced: hooksSynced,
      unchanged: hooksUnchanged,
      ...(hookCatalogRevision !== undefined
        ? { catalogRevision: hookCatalogRevision }
        : {}),
      ...(wroteHookManifest
        ? { manifestPath: manifestPaths.hookManifestPath }
        : {}),
    },
    ...(wroteMcpManifest || wroteHookManifest
      ? {
          workerRestartNote:
            'Updated MCP/hook manifests will be loaded by newly started Managed Runtime workers.',
        }
      : {}),
  };
}

function sendBridgeError(res: Response, error: unknown): void {
  if (error instanceof ManagedLocalAssetsBridgeError) {
    res
      .status(error.status)
      .set('Cache-Control', 'no-store')
      .json({ error: error.code, message: error.message });
    return;
  }
  res
    .status(500)
    .set('Cache-Control', 'no-store')
    .json({ error: 'local_assets_bridge_failed' });
}

function resolveRequestedTrustedWorkspaceCwd(
  rawCwd: unknown,
  options: ManagedLocalAssetsBridgeOptions,
): string | undefined {
  if (rawCwd === undefined || rawCwd === '') return undefined;
  if (typeof rawCwd !== 'string' || !path.isAbsolute(rawCwd)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'invalid_target_workspace',
      'targetWorkspaceCwd must be an absolute path.',
    );
  }
  if (!options.resolveTrustedWorkspaceCwd) {
    throw new ManagedLocalAssetsBridgeError(
      403,
      'untrusted_workspace',
      'Workspace-scoped skill sync requires a trusted daemon workspace.',
    );
  }
  const trusted = options.resolveTrustedWorkspaceCwd(rawCwd);
  if (!trusted) {
    throw new ManagedLocalAssetsBridgeError(
      403,
      'untrusted_workspace',
      'The target workspace is not registered and trusted in the local daemon.',
    );
  }
  return trusted;
}

function parseSyncRequestBody(
  body: unknown,
  options: ManagedLocalAssetsBridgeOptions,
): ManagedLocalAssetsSyncRequest {
  if (!isPlainObject(body)) {
    throw new ManagedLocalAssetsBridgeError(
      400,
      'invalid_request',
      'Request body must be a JSON object.',
    );
  }
  const workspaceId =
    typeof body['workspaceId'] === 'string' ? body['workspaceId'].trim() : '';
  const skillTarget: ManagedLocalSkillTarget =
    body['skillTarget'] === 'workspace' ? 'workspace' : 'worker-home';
  const targetWorkspaceCwd =
    skillTarget === 'workspace'
      ? resolveRequestedTrustedWorkspaceCwd(body['targetWorkspaceCwd'], options)
      : undefined;
  const confirmExecutable = body['confirmExecutable'] === true;

  const parseArray = <T>(
    raw: unknown,
    field: string,
    parseItem: (item: Record<string, unknown>) => T,
  ): T[] => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'invalid_request',
        `${field} must be an array.`,
      );
    }
    return raw.map((entry) => {
      if (!isPlainObject(entry)) {
        throw new ManagedLocalAssetsBridgeError(
          400,
          'invalid_request',
          `Each ${field} entry must be an object.`,
        );
      }
      return parseItem(entry);
    });
  };

  const skills = parseArray(body['skills'], 'skills', (entry) => {
    if (
      typeof entry['name'] !== 'string' ||
      !entry['name'].trim() ||
      typeof entry['digest'] !== 'string' ||
      !HEX_64_RE.test(entry['digest'])
    ) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'invalid_request',
        'Each skill entry requires name and 64-hex digest.',
      );
    }
    return {
      name: entry['name'],
      digest: entry['digest'],
      overwrite: entry['overwrite'] === true,
    };
  });

  const mcpServers = parseArray(body['mcpServers'], 'mcpServers', (entry) => {
    if (
      typeof entry['name'] !== 'string' ||
      !entry['name'].trim() ||
      typeof entry['digest'] !== 'string' ||
      !HEX_64_RE.test(entry['digest'])
    ) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'invalid_request',
        'Each mcpServers entry requires name and 64-hex digest.',
      );
    }
    return { name: entry['name'], digest: entry['digest'] };
  });

  const hooks = parseArray(body['hooks'], 'hooks', (entry) => {
    if (
      typeof entry['hookId'] !== 'string' ||
      !entry['hookId'].trim() ||
      typeof entry['digest'] !== 'string' ||
      !HEX_64_RE.test(entry['digest'])
    ) {
      throw new ManagedLocalAssetsBridgeError(
        400,
        'invalid_request',
        'Each hooks entry requires hookId and 64-hex digest.',
      );
    }
    return { hookId: entry['hookId'], digest: entry['digest'] };
  });

  return {
    workspaceId,
    skillTarget,
    ...(targetWorkspaceCwd ? { targetWorkspaceCwd } : {}),
    confirmExecutable,
    skills,
    mcpServers,
    hooks,
  };
}

export function mountManagedLocalAssetsBridgeRoutes(
  app: Application,
  options: ManagedLocalAssetsBridgeOptions,
): void {
  const jsonParser = express.json({ limit: '512kb', strict: true });

  app.get('/managed/local-assets', async (req: Request, res: Response) => {
    try {
      const workspaceId =
        typeof req.query['workspaceId'] === 'string'
          ? req.query['workspaceId']
          : undefined;
      const skillTarget =
        req.query['skillTarget'] === 'workspace' ? 'workspace' : 'worker-home';
      const targetWorkspaceCwd =
        skillTarget === 'workspace'
          ? resolveRequestedTrustedWorkspaceCwd(
              req.query['targetWorkspaceCwd'],
              options,
            )
          : undefined;
      const snapshot = await inspectManagedLocalAssets(options, {
        workspaceId,
        skillTarget,
        targetWorkspaceCwd,
      });
      res.set('Cache-Control', 'no-store').json(snapshot);
    } catch (error) {
      sendBridgeError(res, error);
    }
  });

  app.post(
    '/managed/local-assets/sync',
    (req, res, next) => {
      if (!req.is('application/json')) {
        res
          .status(415)
          .set('Cache-Control', 'no-store')
          .json({ error: 'json_content_type_required' });
        return;
      }
      jsonParser(req, res, (error) => {
        if (error) {
          res
            .status(error?.type === 'entity.too.large' ? 413 : 400)
            .set('Cache-Control', 'no-store')
            .json({ error: 'invalid_request' });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      try {
        const parsed = parseSyncRequestBody(req.body, options);
        const result = await syncManagedLocalAssets(options, parsed);
        res.set('Cache-Control', 'no-store').json(result);
      } catch (error) {
        sendBridgeError(res, error);
      }
    },
  );
}
