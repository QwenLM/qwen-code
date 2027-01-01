/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

import type { Config } from '@qwen-code/qwen-code-core';
import type { SkillLevel } from '@qwen-code/qwen-code-core/skills/types.js';
import { SkillManager } from '@qwen-code/qwen-code-core/skills/skill-manager.js';
import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { hasSuspiciousPathPattern } from './fs/paths.js';
import {
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
} from './skill-archive-limits.js';
import {
  SKILL_SOURCE_METADATA_FILE,
  WorkspaceSkillManagementError,
  ensureDirectoryWithoutSymlinks,
  readSkillSourceMetadata,
  rejectInstallArtifactSkillName,
  resolveGitHubSkill,
  validateWorkspaceSkillName,
  workspaceSkillBaseDir,
  type WorkspaceSkillInstallRequest,
  type WorkspaceSkillMutationResult,
  type WorkspaceSkillScope,
  type WorkspaceSkillSourceMetadata,
} from './workspace-skill-management.js';

export const MAX_EDITABLE_SKILL_FILE_BYTES = 1024 * 1024;
export const MAX_EDITABLE_SKILL_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_SKILL_TREE_FILES = MAX_SKILL_ARCHIVE_ENTRIES;
export const MAX_SKILL_TREE_DEPTH = 16;
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const MAX_SKILL_RELATIVE_PATH_LENGTH = 512;
const BINARY_PROBE_BYTES = 512;
const TEMP_EDIT_PREFIX = '.qwen-edit-';

export interface WorkspaceSkillDescriptor {
  name: string;
  level: SkillLevel;
  installedPath?: string;
}

export interface WorkspaceSkillFileEntry {
  path: string;
  size: number;
  binary?: boolean;
}

export interface WorkspaceSkillFilesResult {
  skillName: string;
  level: SkillLevel;
  scope?: WorkspaceSkillScope;
  writable: boolean;
  files: WorkspaceSkillFileEntry[];
  source?: WorkspaceSkillSourceMetadata;
}

export interface WorkspaceSkillFileContent {
  skillName: string;
  path: string;
  content: string;
  size: number;
  writable: boolean;
}

export interface WorkspaceSkillCreateRequest {
  name: string;
  description: string;
  scope: WorkspaceSkillScope;
  body?: string;
}

export interface WorkspaceSkillFileWriteResult {
  skillName: string;
  scope: WorkspaceSkillScope;
  path: string;
  size: number;
  created: boolean;
}

export interface WorkspaceSkillFileDeleteResult {
  skillName: string;
  scope: WorkspaceSkillScope;
  path: string;
  deleted: true;
}

export interface WorkspaceSkillRefreshSummary {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: number;
}

export interface WorkspaceSkillSourceRefreshResult
  extends WorkspaceSkillMutationResult {
  source: WorkspaceSkillSourceMetadata;
  changes: WorkspaceSkillRefreshSummary;
}

interface ResolvedSkillRoot {
  skillName: string;
  level: SkillLevel;
  scope?: WorkspaceSkillScope;
  skillDir: string;
  realRoot: string;
  writable: boolean;
}

function fileError(code: string, message: string, statusCode = 400): never {
  throw new WorkspaceSkillManagementError(code, message, statusCode);
}

function isWithinRoot(
  rootRealPath: string,
  candidateRealPath: string,
): boolean {
  return (
    candidateRealPath === rootRealPath ||
    candidateRealPath.startsWith(`${rootRealPath}${path.sep}`)
  );
}

function isHiddenOrIgnoredSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower === '.git' ||
    lower === '__macosx' ||
    lower === '.ds_store' ||
    lower.startsWith('._') ||
    lower.startsWith(TEMP_EDIT_PREFIX)
  );
}

function hasControlChars(value: string, allowTabAndNewline = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      allowTabAndNewline &&
      (code === 0x09 || code === 0x0a || code === 0x0d)
    ) {
      continue;
    }
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeSkillFilePath(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    fileError('invalid_skill_file_path', 'Skill file path is required');
  }
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed !== rawPath ||
    trimmed.length > MAX_SKILL_RELATIVE_PATH_LENGTH ||
    hasControlChars(trimmed) ||
    hasSuspiciousPathPattern(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    fileError('invalid_skill_file_path', `Invalid skill file path: ${rawPath}`);
  }
  const segments = trimmed.split('/');
  if (
    segments.length > MAX_SKILL_TREE_DEPTH ||
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment.toLowerCase() === SKILL_SOURCE_METADATA_FILE.toLowerCase() ||
        isHiddenOrIgnoredSegment(segment),
    )
  ) {
    fileError('invalid_skill_file_path', `Invalid skill file path: ${rawPath}`);
  }
  return segments.join('/');
}

function scopeForLevel(level: SkillLevel): WorkspaceSkillScope | undefined {
  if (level === 'project') return 'workspace';
  if (level === 'user') return 'global';
  return undefined;
}

function isBuiltinSkillLevel(level: SkillLevel): boolean {
  return level === 'bundled' || level === 'extension';
}

async function isCanonicalManagedSkillRoot(
  workspaceCwd: string,
  root: ResolvedSkillRoot,
  scope: WorkspaceSkillScope,
): Promise<boolean> {
  const managedBaseReal = await fs
    .realpath(workspaceSkillBaseDir(workspaceCwd, scope))
    .catch(() => undefined);
  return (
    Boolean(managedBaseReal) && path.dirname(root.realRoot) === managedBaseReal
  );
}

function customSkillDirsForWorkspace(workspaceCwd: string): readonly string[] {
  try {
    const dirs = loadSettings(workspaceCwd, {
      skipLoadEnvironment: true,
      preserveInvalidWorkspaceSettings: true,
    }).merged.skills?.directories;
    return Array.isArray(dirs)
      ? dirs
          .filter(
            (dir): dir is string =>
              typeof dir === 'string' && dir.trim().length > 0,
          )
          .map((dir) => dir.trim())
      : [];
  } catch {
    return [];
  }
}

function skillBaseDirsForLevel(
  workspaceCwd: string,
  level: 'project' | 'user',
): string[] {
  return new SkillManager({
    getProjectRoot: () => workspaceCwd,
    getCustomSkillDirs: () => customSkillDirsForWorkspace(workspaceCwd),
  } as Config)
    .getSkillsBaseDirs(level)
    .map((dir) => path.resolve(dir));
}

async function collectExistingSkillNames(
  workspaceCwd: string,
  level: 'project' | 'user',
): Promise<Set<string>> {
  const names = new Set<string>();
  const parser = new SkillManager({} as Config);
  for (const directory of skillBaseDirsForLevel(workspaceCwd, level)) {
    const entries = await fs
      .readdir(directory, { withFileTypes: true })
      .catch((error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code === 'ENOENT' ||
          code === 'ENOTDIR' ||
          code === 'EACCES' ||
          code === 'ELOOP'
        ) {
          return [];
        }
        throw error;
      });
    for (const entry of entries) {
      names.add(entry.name.toLowerCase());
      const entryPath = path.join(directory, entry.name);
      const isDirectory = entry.isDirectory()
        ? true
        : entry.isSymbolicLink()
          ? (await fs.stat(entryPath).catch(() => undefined))?.isDirectory() ===
            true
          : false;
      if (!isDirectory) continue;
      const manifestPath = path.join(entryPath, 'SKILL.md');
      const content = await fs
        .readFile(manifestPath, 'utf8')
        .catch(() => undefined);
      if (content === undefined) continue;
      try {
        const parsed = parser.parseSkillContent(content, manifestPath, level);
        names.add(parsed.name.trim().toLowerCase());
      } catch {
        // Invalid manifests are ignored by SkillManager discovery as well.
      }
    }
  }
  return names;
}

export async function findManagedWorkspaceSkillByLevel(
  workspaceCwd: string,
  level: 'project' | 'user',
  skillName: string,
): Promise<WorkspaceSkillDescriptor | undefined> {
  const exact = skillName.trim();
  const normalized = exact.toLowerCase();
  const parser = new SkillManager({} as Config);
  for (const directory of skillBaseDirsForLevel(workspaceCwd, level)) {
    const entries = await fs
      .readdir(directory, { withFileTypes: true })
      .catch((error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code === 'ENOENT' ||
          code === 'ENOTDIR' ||
          code === 'EACCES' ||
          code === 'ELOOP'
        ) {
          return [];
        }
        throw error;
      });
    let fallback: WorkspaceSkillDescriptor | undefined;
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      const isDirectory = entry.isDirectory()
        ? true
        : entry.isSymbolicLink()
          ? (await fs.stat(entryPath).catch(() => undefined))?.isDirectory() ===
            true
          : false;
      if (!isDirectory) continue;
      const manifestPath = path.join(entryPath, 'SKILL.md');
      const content = await fs
        .readFile(manifestPath, 'utf8')
        .catch(() => undefined);
      if (content === undefined) continue;
      try {
        const parsed = parser.parseSkillContent(content, manifestPath, level);
        if (parsed.name.trim().toLowerCase() !== normalized) continue;
        const descriptor: WorkspaceSkillDescriptor = {
          name: parsed.name,
          level,
          installedPath: manifestPath,
        };
        if (parsed.name === exact) return descriptor;
        fallback ??= descriptor;
      } catch {
        // Ignore manifests that SkillManager would not load.
      }
    }
    if (fallback) return fallback;
  }
  return undefined;
}

async function pathWithoutSymlinksBelow(
  directory: string,
  ancestor: string,
): Promise<boolean> {
  let current = path.resolve(directory);
  const stop = path.resolve(ancestor);
  if (current === stop || !isWithinRoot(stop, current)) return false;
  while (current !== stop) {
    const stats = await fs.lstat(current).catch(() => undefined);
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return false;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return true;
}

async function resolveSkillRoot(
  workspaceCwd: string,
  skill: WorkspaceSkillDescriptor,
): Promise<ResolvedSkillRoot> {
  if (!skill.installedPath) {
    fileError('skill_not_found', `Skill not found: ${skill.name}`, 404);
  }
  const skillFile = path.resolve(skill.installedPath);
  const skillDir = path.resolve(path.dirname(skillFile));
  if (path.basename(skillFile) !== 'SKILL.md') {
    fileError('unsafe_skill_path', 'Skill manifest path is invalid', 400);
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(skillDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      fileError('skill_not_found', `Skill not found: ${skill.name}`, 404);
    }
    throw error;
  }
  const rootStat = await fs.stat(realRoot);
  if (!rootStat.isDirectory()) {
    fileError('unsafe_skill_path', 'Skill path does not point to a directory');
  }

  const scope = scopeForLevel(skill.level);
  let writable = false;
  if (scope !== undefined) {
    const allowedBaseDirs = skillBaseDirsForLevel(
      workspaceCwd,
      scope === 'workspace' ? 'project' : 'user',
    );
    const parentDir = path.dirname(skillDir);
    if (
      allowedBaseDirs.includes(parentDir) &&
      path.basename(skillDir).toLowerCase() === skill.name.toLowerCase()
    ) {
      const ancestor =
        scope === 'workspace' ? workspaceCwd : path.dirname(parentDir);
      const [dirLstat, fileLstat, baseReal, noSymlinkComponents] =
        await Promise.all([
          fs.lstat(skillDir).catch(() => undefined),
          fs.lstat(skillFile).catch(() => undefined),
          fs.realpath(parentDir).catch(() => undefined),
          pathWithoutSymlinksBelow(parentDir, ancestor),
        ]);
      if (
        dirLstat &&
        !dirLstat.isSymbolicLink() &&
        dirLstat.isDirectory() &&
        fileLstat &&
        !fileLstat.isSymbolicLink() &&
        fileLstat.isFile() &&
        fileLstat.nlink === 1 &&
        baseReal &&
        noSymlinkComponents &&
        path.dirname(realRoot) === baseReal
      ) {
        writable = true;
      }
    }
  }

  return {
    skillName: skill.name,
    level: skill.level,
    scope,
    skillDir,
    realRoot,
    writable,
  };
}

function assertWritableSkillRoot(
  root: ResolvedSkillRoot,
  expectedScope: WorkspaceSkillScope,
): void {
  if (root.level === 'bundled' || root.level === 'extension') {
    fileError(
      'skill_read_only',
      'Built-in and extension skills are read-only',
      403,
    );
  }
  const expectedLevel: SkillLevel =
    expectedScope === 'workspace' ? 'project' : 'user';
  if (root.level !== expectedLevel) {
    fileError(
      'skill_not_managed',
      'Skill is not managed in the requested scope',
      409,
    );
  }
  if (!root.writable) {
    fileError(
      'unsafe_skill_path',
      'Refusing to modify an unmanaged or symlinked skill directory',
      403,
    );
  }
}

async function resolveContainedFilePath(
  rootRealPath: string,
  relativePath: string,
  options: { requireExists: boolean; allowHardLinks?: boolean },
): Promise<{ targetPath: string; existingStats?: Stats }> {
  const segments = relativePath.split('/');
  let current = rootRealPath;

  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]!);
    let stats: Stats | undefined;
    try {
      stats = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (options.requireExists) {
          fileError(
            'skill_file_not_found',
            `Skill file not found: ${relativePath}`,
            404,
          );
        }
        break;
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      fileError(
        'unsafe_skill_path',
        `Refusing to traverse symbolic link: ${relativePath}`,
      );
    }
    if (!stats.isDirectory()) {
      fileError(
        'invalid_skill_file_path',
        `Parent path is not a directory: ${relativePath}`,
        409,
      );
    }
    const realDir = await fs.realpath(current);
    if (!isWithinRoot(rootRealPath, realDir)) {
      fileError(
        'unsafe_skill_path',
        `Skill file path escapes skill directory: ${relativePath}`,
      );
    }
  }

  const targetPath = path.join(rootRealPath, ...segments);
  let leafStats: Stats | undefined;
  try {
    leafStats = await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (options.requireExists) {
        fileError(
          'skill_file_not_found',
          `Skill file not found: ${relativePath}`,
          404,
        );
      }
      return { targetPath };
    }
    throw error;
  }

  if (leafStats.isSymbolicLink()) {
    fileError(
      'unsafe_skill_path',
      `Refusing to access symbolic link: ${relativePath}`,
    );
  }
  if (!leafStats.isFile()) {
    fileError(
      'invalid_skill_file_path',
      `Skill path is not a regular file: ${relativePath}`,
      409,
    );
  }
  if (!options.allowHardLinks && leafStats.nlink !== 1) {
    fileError(
      'unsafe_skill_path',
      `Refusing to access hard-linked skill file: ${relativePath}`,
    );
  }
  const leafReal = await fs.realpath(targetPath);
  if (!isWithinRoot(rootRealPath, leafReal)) {
    fileError(
      'unsafe_skill_path',
      `Skill file path escapes skill directory: ${relativePath}`,
    );
  }
  return { targetPath: leafReal, existingStats: leafStats };
}

const FD_ANCHOR_ROOT =
  process.platform === 'linux' ? '/proc/self/fd' : undefined;
const FD_ANCHOR_SUPPORTED = FD_ANCHOR_ROOT !== undefined;
const USE_DARWIN_DELETE = process.platform === 'darwin';

// Darwin has no /proc/self/fd directory paths. A private working directory
// pins the parent through removal without changing the daemon's cwd.
const REMOVE_DARWIN_ENTRY = `
  const fs = require('node:fs');
  const [parent, name, dev, ino] = process.argv.slice(-4);
  process.chdir(parent);
  if (process.cwd() !== parent) process.exit(1);
  const entry = fs.lstatSync(name);
  if (entry.dev !== Number(dev) || entry.ino !== Number(ino)) process.exit(1);
  if (entry.isDirectory()) fs.rmdirSync(name);
  else if (entry.isFile() && entry.nlink === 1) fs.unlinkSync(name);
  else process.exit(1);
`;

async function removeDarwinEntry(
  entryPath: string,
  stats: Stats,
): Promise<void> {
  const { command } = getJsInterpreterCommand(import.meta.url);
  await promisify(execFile)(
    command,
    [
      '-e',
      REMOVE_DARWIN_ENTRY,
      '--',
      path.dirname(entryPath),
      path.basename(entryPath),
      String(stats.dev),
      String(stats.ino),
    ],
    { cwd: '/', env: {}, timeout: 5000 },
  );
}

interface AnchoredDirectory {
  handle?: FileHandle;
  expectedPath: string;
}

function anchoredEntryPath(directory: AnchoredDirectory, name: string): string {
  return directory.handle
    ? `${FD_ANCHOR_ROOT}/${directory.handle.fd}/${name}`
    : path.join(directory.expectedPath, name);
}

async function openedPathForHandle(
  handle: FileHandle,
  fallbackPath: string,
): Promise<string> {
  if (!FD_ANCHOR_ROOT) return fallbackPath;
  const linked = await fs
    .readlink(`${FD_ANCHOR_ROOT}/${handle.fd}`)
    .catch(() => undefined);
  return linked?.replace(/ \(deleted\)$/, '') ?? fallbackPath;
}

async function assertDirectoryWithinRoot(
  rootRealPath: string,
  directory: AnchoredDirectory,
): Promise<void> {
  if (!directory.handle) {
    const realDirectory = await fs
      .realpath(directory.expectedPath)
      .catch(() => undefined);
    if (!realDirectory || !isWithinRoot(rootRealPath, realDirectory)) {
      fileError(
        'unsafe_skill_path',
        'Target directory escapes skill directory',
      );
    }
    return;
  }
  const openedDirectory = await openedPathForHandle(
    directory.handle,
    directory.expectedPath,
  );
  if (!isWithinRoot(rootRealPath, openedDirectory)) {
    fileError('unsafe_skill_path', 'Target directory escapes skill directory');
  }
  const visibleDirectory = await fs
    .realpath(directory.expectedPath)
    .catch(() => undefined);
  if (!visibleDirectory || visibleDirectory !== openedDirectory) {
    fileError('unsafe_skill_path', 'Target directory changed during operation');
  }
}

async function assertOpenedFileWithinRoot(
  rootRealPath: string,
  handle: FileHandle,
  relativePath: string,
  fallbackPath: string,
): Promise<void> {
  const stats = await handle.stat();
  let openedPath: string | undefined;
  if (FD_ANCHOR_SUPPORTED) {
    openedPath = await openedPathForHandle(handle, fallbackPath);
  } else {
    const visibleStats = await fs.lstat(fallbackPath).catch(() => undefined);
    openedPath = await fs.realpath(fallbackPath).catch(() => undefined);
    if (
      !visibleStats ||
      visibleStats.dev !== stats.dev ||
      visibleStats.ino !== stats.ino
    ) {
      fileError(
        'unsafe_skill_path',
        `Skill file changed during operation: ${relativePath}`,
      );
    }
  }
  if (!openedPath || !isWithinRoot(rootRealPath, openedPath)) {
    fileError(
      'unsafe_skill_path',
      `Skill file path escapes skill directory: ${relativePath}`,
    );
  }
}

async function assertVisiblePathWithinRoot(
  rootRealPath: string,
  filePath: string,
  relativePath: string,
): Promise<void> {
  const visiblePath = await fs.realpath(filePath).catch(() => undefined);
  if (!visiblePath || !isWithinRoot(rootRealPath, visiblePath)) {
    fileError(
      'unsafe_skill_path',
      `Skill file path escapes skill directory: ${relativePath}`,
    );
  }
}

async function discardFileHandle(
  handle: FileHandle | undefined,
  filePath: string,
): Promise<void> {
  if (!handle) return;
  const stats = await handle.stat().catch(() => undefined);
  await handle.close().catch(() => undefined);
  await removeEntryIfIdentityMatches(filePath, stats);
}

async function removeEntryIfIdentityMatches(
  filePath: string,
  stats: Stats | undefined,
): Promise<void> {
  if (!stats) return;
  if (USE_DARWIN_DELETE) {
    const parent = await fs
      .realpath(path.dirname(filePath))
      .catch(() => undefined);
    if (parent) {
      await removeDarwinEntry(
        path.join(parent, path.basename(filePath)),
        stats,
      ).catch(() => undefined);
    }
    return;
  }
  const visibleStats = await fs.lstat(filePath).catch(() => undefined);
  if (
    visibleStats &&
    visibleStats.dev === stats.dev &&
    visibleStats.ino === stats.ino
  ) {
    if (stats.isDirectory()) await fs.rmdir(filePath).catch(() => undefined);
    else await fs.unlink(filePath).catch(() => undefined);
  }
}

async function openContainedParentDirectory(
  rootRealPath: string,
  parentSegments: string[],
  relativePath: string,
  options: { allowCreate: boolean; assertGenerationOpen?: () => void },
): Promise<AnchoredDirectory> {
  let current: AnchoredDirectory;
  if (FD_ANCHOR_SUPPORTED) {
    const handle = await fs.open(
      rootRealPath,
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0),
    );
    current = { handle, expectedPath: rootRealPath };
  } else {
    current = { expectedPath: rootRealPath };
  }
  try {
    await assertDirectoryWithinRoot(rootRealPath, current);
    for (const segment of parentSegments) {
      const entryPath = anchoredEntryPath(current, segment);
      let stats: Stats;
      try {
        stats = await fs.lstat(entryPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          if (code === 'ENOTDIR') {
            fileError(
              'invalid_skill_file_path',
              `Parent path is not a directory: ${relativePath}`,
              409,
            );
          }
          throw error;
        }
        if (!options.allowCreate) {
          fileError(
            'skill_file_not_found',
            `Skill file not found: ${relativePath}`,
            404,
          );
        }
        options.assertGenerationOpen?.();
        await fs.mkdir(entryPath).catch((mkdirError) => {
          if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw mkdirError;
          }
        });
        stats = await fs.lstat(entryPath);
      }
      if (stats.isSymbolicLink()) {
        fileError(
          'unsafe_skill_path',
          `Refusing to traverse symbolic link: ${relativePath}`,
        );
      }
      if (!stats.isDirectory()) {
        fileError(
          'invalid_skill_file_path',
          `Parent path is not a directory: ${relativePath}`,
          409,
        );
      }
      let nextHandle: FileHandle | undefined;
      if (FD_ANCHOR_SUPPORTED) {
        try {
          nextHandle = await fs.open(
            entryPath,
            fsConstants.O_RDONLY |
              (fsConstants.O_DIRECTORY ?? 0) |
              (fsConstants.O_NOFOLLOW ?? 0),
          );
          if (!(await nextHandle.stat()).isDirectory()) {
            fileError(
              'invalid_skill_file_path',
              `Parent path is not a directory: ${relativePath}`,
              409,
            );
          }
        } catch (error) {
          await nextHandle?.close().catch(() => undefined);
          if (error instanceof WorkspaceSkillManagementError) throw error;
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ELOOP' || code === 'ENOTDIR') {
            fileError(
              'unsafe_skill_path',
              `Refusing to traverse symbolic link: ${relativePath}`,
            );
          }
          if (code === 'ENOENT') {
            fileError(
              'skill_file_not_found',
              `Skill file not found: ${relativePath}`,
              404,
            );
          }
          throw error;
        }
      }
      const previous = current;
      current = {
        ...(nextHandle ? { handle: nextHandle } : {}),
        expectedPath: path.join(previous.expectedPath, segment),
      };
      if (previous.handle) {
        await previous.handle.close().catch(() => undefined);
      }
      await assertDirectoryWithinRoot(rootRealPath, current);
    }
    return current;
  } catch (error) {
    await current.handle?.close().catch(() => undefined);
    throw error;
  }
}

async function openExistingLeafAtParent(
  rootRealPath: string,
  parent: AnchoredDirectory,
  relativePath: string,
  leafName: string,
  existingStats: Stats,
  options: { flags: number; allowHardLinks?: boolean },
): Promise<{ handle: FileHandle; stats: Stats; leafPath: string }> {
  const leafPath = anchoredEntryPath(parent, leafName);
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(leafPath, options.flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      fileError(
        'skill_file_not_found',
        `Skill file not found: ${relativePath}`,
        404,
      );
    }
    if (code === 'ELOOP') {
      fileError(
        'unsafe_skill_path',
        `Refusing to access symbolic link: ${relativePath}`,
      );
    }
    if (code === 'EISDIR' || code === 'ENOTDIR') {
      fileError(
        'invalid_skill_file_path',
        `Skill path is not a regular file: ${relativePath}`,
        409,
      );
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      fileError(
        'invalid_skill_file_path',
        `Skill path is not a regular file: ${relativePath}`,
        409,
      );
    }
    if (!options.allowHardLinks && stats.nlink !== 1) {
      fileError(
        'unsafe_skill_path',
        `Refusing to access hard-linked skill file: ${relativePath}`,
      );
    }
    if (stats.dev !== existingStats.dev || stats.ino !== existingStats.ino) {
      fileError(
        'unsafe_skill_path',
        `Skill file changed during operation: ${relativePath}`,
      );
    }
    await assertOpenedFileWithinRoot(
      rootRealPath,
      handle,
      relativePath,
      leafPath,
    );
    return { handle, stats, leafPath };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function isBinaryFile(filePath: string, size: number): Promise<boolean> {
  if (size === 0) return false;
  const handle = await fs.open(filePath, 'r');
  try {
    const probeLength = Math.min(size, BINARY_PROBE_BYTES);
    const buffer = Buffer.allocUnsafe(probeLength);
    const { bytesRead } = await handle.read(buffer, 0, probeLength, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

interface ScannedSkillFiles {
  entries: WorkspaceSkillFileEntry[];
  totalBytes: number;
}

async function scanSkillFiles(
  rootRealPath: string,
  options: {
    probeBinary: boolean;
    allowHardLinks?: boolean;
    rejectUnsafe?: boolean;
  },
): Promise<ScannedSkillFiles> {
  const entries: WorkspaceSkillFileEntry[] = [];
  let totalBytes = 0;

  const walk = async (
    directory: string,
    relativePrefix: string,
    depth: number,
  ): Promise<void> => {
    if (depth >= MAX_SKILL_TREE_DEPTH) return;
    const dirEntries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (isHiddenOrIgnoredSegment(entry.name)) continue;
      if (
        depth === 0 &&
        entry.isFile() &&
        entry.name.toLowerCase() === SKILL_SOURCE_METADATA_FILE.toLowerCase()
      ) {
        continue;
      }
      const relativePath = relativePrefix
        ? `${relativePrefix}/${entry.name}`
        : entry.name;
      if (entry.isSymbolicLink()) {
        if (options.rejectUnsafe) {
          fileError(
            'unsafe_skill_path',
            `Refusing to access symbolic link: ${relativePath}`,
          );
        }
        continue;
      }
      try {
        if (normalizeSkillFilePath(relativePath) !== relativePath) continue;
      } catch {
        continue;
      }
      const absolutePath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        const realDir = await fs.realpath(absolutePath).catch(() => undefined);
        if (!realDir || !isWithinRoot(rootRealPath, realDir)) {
          if (options.rejectUnsafe) {
            fileError(
              'unsafe_skill_path',
              `Skill directory escapes skill root: ${relativePath}`,
            );
          }
          continue;
        }
        await walk(realDir, relativePath, depth + 1);
        continue;
      }

      if (!entry.isFile()) {
        if (options.rejectUnsafe) {
          fileError(
            'unsafe_skill_path',
            `Refusing to access non-regular skill entry: ${relativePath}`,
          );
        }
        continue;
      }
      const stats = await fs.lstat(absolutePath).catch(() => undefined);
      if (!stats) continue;
      if (
        stats.isSymbolicLink() ||
        !stats.isFile() ||
        (!options.allowHardLinks && stats.nlink !== 1)
      ) {
        if (options.rejectUnsafe) {
          fileError(
            'unsafe_skill_path',
            `Refusing to access unsafe skill file: ${relativePath}`,
          );
        }
        continue;
      }
      const realFile = await fs.realpath(absolutePath).catch(() => undefined);
      if (!realFile || !isWithinRoot(rootRealPath, realFile)) {
        if (options.rejectUnsafe) {
          fileError(
            'unsafe_skill_path',
            `Skill file path escapes skill directory: ${relativePath}`,
          );
        }
        continue;
      }
      if (entries.length >= MAX_SKILL_TREE_FILES) {
        fileError(
          'skill_too_many_files',
          `Skill has too many files (max ${MAX_SKILL_TREE_FILES})`,
        );
      }

      totalBytes += stats.size;
      const binary =
        options.probeBinary && stats.size <= MAX_EDITABLE_SKILL_FILE_BYTES
          ? await isBinaryFile(realFile, stats.size).catch(() => false)
          : undefined;
      entries.push({
        path: relativePath,
        size: stats.size,
        ...(binary ? { binary: true } : {}),
      });
    }
  };

  await walk(rootRealPath, '', 0);
  entries.sort((a, b) => {
    if (a.path === 'SKILL.md') return -1;
    if (b.path === 'SKILL.md') return 1;
    return a.path.localeCompare(b.path);
  });

  return { entries, totalBytes };
}

async function hashFileHandle(
  handle: FileHandle,
  maxBytes: number,
): Promise<{ digest: string; bytesRead: number }> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      fileError(
        'skill_package_too_large',
        `Skill exceeds the ${MAX_SKILL_ARCHIVE_EXPANDED_BYTES}-byte expanded size limit`,
        413,
      );
    }
    hash.update(buffer.subarray(0, bytesRead));
  }
  return { digest: hash.digest('hex'), bytesRead: total };
}

async function hashSkillFiles(
  rootRealPath: string,
): Promise<Map<string, string>> {
  const { entries } = await scanSkillFiles(rootRealPath, {
    probeBinary: false,
    rejectUnsafe: true,
  });
  const hashes = new Map<string, string>();
  let totalBytes = 0;
  for (const entry of entries) {
    const segments = entry.path.split('/');
    const leafName = segments[segments.length - 1]!;
    const parent = await openContainedParentDirectory(
      rootRealPath,
      segments.slice(0, -1),
      entry.path,
      { allowCreate: false },
    );
    try {
      await assertDirectoryWithinRoot(rootRealPath, parent);
      const leafPath = anchoredEntryPath(parent, leafName);
      const existingStats = await fs.lstat(leafPath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          fileError(
            'skill_file_not_found',
            `Skill file not found: ${entry.path}`,
            404,
          );
        }
        throw error;
      });
      if (!existingStats.isFile()) {
        fileError(
          'unsafe_skill_path',
          `Skill file changed during operation: ${entry.path}`,
        );
      }
      const { handle } = await openExistingLeafAtParent(
        rootRealPath,
        parent,
        entry.path,
        leafName,
        existingStats,
        { flags: fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) },
      );
      try {
        const { digest, bytesRead } = await hashFileHandle(
          handle,
          MAX_SKILL_ARCHIVE_EXPANDED_BYTES - totalBytes,
        );
        totalBytes += bytesRead;
        hashes.set(entry.path, digest);
      } finally {
        await handle.close().catch(() => undefined);
      }
    } finally {
      await parent.handle?.close().catch(() => undefined);
    }
  }
  return hashes;
}

export async function listWorkspaceSkillFiles(
  workspaceCwd: string,
  skill: WorkspaceSkillDescriptor,
): Promise<WorkspaceSkillFilesResult> {
  const root = await resolveSkillRoot(workspaceCwd, skill);
  const { entries } = await scanSkillFiles(root.realRoot, {
    probeBinary: true,
    allowHardLinks: isBuiltinSkillLevel(root.level),
  });
  const source =
    root.writable &&
    root.scope &&
    (await isCanonicalManagedSkillRoot(workspaceCwd, root, root.scope))
      ? await readSkillSourceMetadata(root.realRoot)
      : undefined;
  return {
    skillName: root.skillName,
    level: root.level,
    ...(root.scope ? { scope: root.scope } : {}),
    writable: root.writable,
    files: entries,
    ...(source ? { source } : {}),
  };
}

export async function readWorkspaceSkillFile(
  workspaceCwd: string,
  skill: WorkspaceSkillDescriptor,
  rawFilePath: string,
): Promise<WorkspaceSkillFileContent> {
  const normalizedPath = normalizeSkillFilePath(rawFilePath);
  const root = await resolveSkillRoot(workspaceCwd, skill);
  const { existingStats } = await resolveContainedFilePath(
    root.realRoot,
    normalizedPath,
    {
      requireExists: true,
      allowHardLinks: isBuiltinSkillLevel(root.level),
    },
  );
  const segments = normalizedPath.split('/');
  const leafName = segments[segments.length - 1]!;
  const parent = await openContainedParentDirectory(
    root.realRoot,
    segments.slice(0, -1),
    normalizedPath,
    { allowCreate: false },
  );
  try {
    await assertDirectoryWithinRoot(root.realRoot, parent);
    const { handle, stats } = await openExistingLeafAtParent(
      root.realRoot,
      parent,
      normalizedPath,
      leafName,
      existingStats!,
      {
        flags: fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
        allowHardLinks: isBuiltinSkillLevel(root.level),
      },
    );
    try {
      if (stats.size > MAX_EDITABLE_SKILL_FILE_BYTES) {
        fileError(
          'skill_file_too_large',
          `Skill file exceeds the ${MAX_EDITABLE_SKILL_FILE_BYTES}-byte editor limit`,
          413,
        );
      }
      const buffer = await handle.readFile();
      if (buffer.byteLength > MAX_EDITABLE_SKILL_FILE_BYTES) {
        fileError(
          'skill_file_too_large',
          `Skill file exceeds the ${MAX_EDITABLE_SKILL_FILE_BYTES}-byte editor limit`,
          413,
        );
      }
      if (buffer.includes(0)) {
        fileError(
          'skill_file_binary',
          'Binary skill files cannot be opened in the text editor',
          415,
        );
      }
      let content: string;
      try {
        content = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(buffer);
      } catch {
        fileError(
          'skill_file_binary',
          'Non-UTF-8 skill files cannot be opened in the text editor',
          415,
        );
      }
      return {
        skillName: root.skillName,
        path: normalizedPath,
        content,
        size: buffer.byteLength,
        writable: root.writable,
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } finally {
    await parent.handle?.close().catch(() => undefined);
  }
}

function validateManifestContent(
  content: string,
  manifestPath: string,
  level: SkillLevel,
  expectedSkillName: string,
): void {
  let parsed: ReturnType<SkillManager['parseSkillContent']>;
  try {
    parsed = new SkillManager({} as Config).parseSkillContent(
      content,
      manifestPath,
      level,
    );
  } catch (error) {
    fileError(
      'invalid_skill_manifest',
      error instanceof Error ? error.message : String(error),
      400,
    );
  }
  if (parsed.name !== expectedSkillName) {
    fileError(
      'skill_name_mismatch',
      `Skill frontmatter name "${parsed.name}" must match "${expectedSkillName}"`,
      400,
    );
  }
}

export async function writeWorkspaceSkillFile(
  workspaceCwd: string,
  skill: WorkspaceSkillDescriptor,
  scope: WorkspaceSkillScope,
  rawFilePath: string,
  content: string,
  assertGenerationOpen?: () => void,
  options?: { createOnly?: boolean },
): Promise<WorkspaceSkillFileWriteResult> {
  assertGenerationOpen?.();
  const normalizedPath = normalizeSkillFilePath(rawFilePath);
  if (typeof content !== 'string') {
    fileError('invalid_skill_file_content', 'File content must be a string');
  }
  const contentBuffer = Buffer.from(content, 'utf8');
  if (contentBuffer.byteLength > MAX_EDITABLE_SKILL_FILE_BYTES) {
    fileError(
      'skill_file_too_large',
      `Skill file exceeds the ${MAX_EDITABLE_SKILL_FILE_BYTES}-byte editor limit`,
      413,
    );
  }
  if (contentBuffer.includes(0)) {
    fileError(
      'skill_file_binary',
      'Binary content is not allowed in the text editor',
      415,
    );
  }

  const root = await resolveSkillRoot(workspaceCwd, skill);
  assertWritableSkillRoot(root, scope);

  const { targetPath, existingStats } = await resolveContainedFilePath(
    root.realRoot,
    normalizedPath,
    { requireExists: false },
  );
  if (options?.createOnly && existingStats) {
    fileError(
      'skill_file_exists',
      `Skill file already exists: ${normalizedPath}`,
      409,
    );
  }

  if (normalizedPath.toLowerCase() === 'skill.md') {
    if (normalizedPath !== 'SKILL.md') {
      fileError(
        'invalid_skill_file_path',
        'Skill manifest must be named SKILL.md',
        400,
      );
    }
    validateManifestContent(content, targetPath, root.level, root.skillName);
  }

  const { entries, totalBytes } = await scanSkillFiles(root.realRoot, {
    probeBinary: false,
  });
  const created = existingStats === undefined;
  if (created && entries.length >= MAX_SKILL_TREE_FILES) {
    fileError(
      'skill_too_many_files',
      `Skill has too many files (max ${MAX_SKILL_TREE_FILES})`,
    );
  }
  const projectedBytes =
    totalBytes - (existingStats?.size ?? 0) + contentBuffer.byteLength;
  if (projectedBytes > MAX_EDITABLE_SKILL_TOTAL_BYTES) {
    fileError(
      'skill_package_too_large',
      `Skill exceeds the ${MAX_EDITABLE_SKILL_TOTAL_BYTES}-byte total size limit`,
      413,
    );
  }

  const segments = normalizedPath.split('/');
  const leafName = segments[segments.length - 1]!;
  const parent = await openContainedParentDirectory(
    root.realRoot,
    segments.slice(0, -1),
    normalizedPath,
    { allowCreate: true, assertGenerationOpen },
  );
  try {
    await assertDirectoryWithinRoot(root.realRoot, parent);
    const leafPath = anchoredEntryPath(parent, leafName);
    if (existingStats) {
      const existing = await openExistingLeafAtParent(
        root.realRoot,
        parent,
        normalizedPath,
        leafName,
        existingStats,
        {
          flags: fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
        },
      );
      await existing.handle.close().catch(() => undefined);
      const tempPath = anchoredEntryPath(
        parent,
        `${TEMP_EDIT_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}.tmp`,
      );
      let tempHandle: FileHandle | undefined;
      let tempStats: Stats | undefined;
      try {
        assertGenerationOpen?.();
        tempHandle = await fs.open(
          tempPath,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            (fsConstants.O_NOFOLLOW ?? 0),
          existingStats.mode & 0o777,
        );
        await assertOpenedFileWithinRoot(
          root.realRoot,
          tempHandle,
          normalizedPath,
          tempPath,
        );
        await tempHandle.chmod(existingStats.mode & 0o777);
        await tempHandle.writeFile(contentBuffer);
        await tempHandle.sync();
        tempStats = await tempHandle.stat();
        await tempHandle.close();
        tempHandle = undefined;
        assertGenerationOpen?.();
        await assertDirectoryWithinRoot(root.realRoot, parent);
        await assertVisiblePathWithinRoot(
          root.realRoot,
          tempPath,
          normalizedPath,
        );
        await fs.rename(tempPath, leafPath);
      } catch (error) {
        if (tempHandle) {
          await discardFileHandle(tempHandle, tempPath);
        } else {
          await removeEntryIfIdentityMatches(tempPath, tempStats);
        }
        throw error;
      }
    } else {
      let handle: FileHandle | undefined;
      try {
        try {
          handle = await fs.open(
            leafPath,
            fsConstants.O_WRONLY |
              fsConstants.O_CREAT |
              fsConstants.O_EXCL |
              (fsConstants.O_NOFOLLOW ?? 0),
            0o666,
          );
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') {
            fileError(
              'skill_file_exists',
              `Skill file already exists: ${normalizedPath}`,
              409,
            );
          }
          if (code === 'ELOOP') {
            fileError(
              'unsafe_skill_path',
              `Refusing to access symbolic link: ${normalizedPath}`,
            );
          }
          throw error;
        }
        const stats = await handle.stat();
        if (!stats.isFile()) {
          fileError(
            'invalid_skill_file_path',
            `Skill path is not a regular file: ${normalizedPath}`,
            409,
          );
        }
        await assertOpenedFileWithinRoot(
          root.realRoot,
          handle,
          normalizedPath,
          leafPath,
        );
        assertGenerationOpen?.();
        await handle.writeFile(contentBuffer);
      } catch (error) {
        if (handle) await discardFileHandle(handle, leafPath);
        throw error;
      }
      if (handle) await handle.close().catch(() => undefined);
    }
  } finally {
    await parent.handle?.close().catch(() => undefined);
  }

  return {
    skillName: root.skillName,
    scope,
    path: normalizedPath,
    size: contentBuffer.byteLength,
    created,
  };
}

export async function deleteWorkspaceSkillFile(
  workspaceCwd: string,
  skill: WorkspaceSkillDescriptor,
  scope: WorkspaceSkillScope,
  rawFilePath: string,
  assertGenerationOpen?: () => void,
): Promise<WorkspaceSkillFileDeleteResult> {
  assertGenerationOpen?.();
  const normalizedPath = normalizeSkillFilePath(rawFilePath);
  if (normalizedPath.toLowerCase() === 'skill.md') {
    fileError(
      'cannot_delete_skill_manifest',
      'SKILL.md cannot be deleted from a skill',
      400,
    );
  }

  const root = await resolveSkillRoot(workspaceCwd, skill);
  assertWritableSkillRoot(root, scope);
  if (!FD_ANCHOR_SUPPORTED && !USE_DARWIN_DELETE) {
    fileError(
      'unsafe_skill_path',
      'Skill file deletion requires a filesystem with directory handle anchors',
      400,
    );
  }

  const { existingStats } = await resolveContainedFilePath(
    root.realRoot,
    normalizedPath,
    { requireExists: true },
  );
  const segments = normalizedPath.split('/');
  const leafName = segments[segments.length - 1]!;
  const parent = await openContainedParentDirectory(
    root.realRoot,
    segments.slice(0, -1),
    normalizedPath,
    { allowCreate: false },
  );
  try {
    await assertDirectoryWithinRoot(root.realRoot, parent);
    const { handle, stats, leafPath } = await openExistingLeafAtParent(
      root.realRoot,
      parent,
      normalizedPath,
      leafName,
      existingStats!,
      {
        flags: fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      },
    );
    try {
      assertGenerationOpen?.();
      await assertDirectoryWithinRoot(root.realRoot, parent);
      if (FD_ANCHOR_SUPPORTED) {
        await assertVisiblePathWithinRoot(
          root.realRoot,
          leafPath,
          normalizedPath,
        );
        await fs.unlink(leafPath);
      } else {
        try {
          await removeDarwinEntry(leafPath, stats);
        } catch {
          fileError(
            'unsafe_skill_path',
            `Could not safely delete skill file: ${normalizedPath}`,
          );
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  } finally {
    await parent.handle?.close().catch(() => undefined);
  }

  let pruneSegments = segments.slice(0, -1);
  while (pruneSegments.length > 0) {
    let grandparent: AnchoredDirectory | undefined;
    try {
      grandparent = await openContainedParentDirectory(
        root.realRoot,
        pruneSegments.slice(0, -1),
        normalizedPath,
        { allowCreate: false },
      );
      await assertDirectoryWithinRoot(root.realRoot, grandparent);
      const dirPath = anchoredEntryPath(
        grandparent,
        pruneSegments[pruneSegments.length - 1]!,
      );
      const dirStats = await fs.lstat(dirPath).catch(() => undefined);
      if (!dirStats || dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
        break;
      }
      const remaining = await fs.readdir(dirPath).catch(() => undefined);
      if (!remaining || remaining.length > 0) break;
      try {
        if (USE_DARWIN_DELETE) await removeDarwinEntry(dirPath, dirStats);
        else await fs.rmdir(dirPath);
      } catch {
        break;
      }
      pruneSegments = pruneSegments.slice(0, -1);
    } catch {
      break;
    } finally {
      await grandparent?.handle?.close().catch(() => undefined);
    }
  }

  return {
    skillName: root.skillName,
    scope,
    path: normalizedPath,
    deleted: true,
  };
}

function buildSkillManifestTemplate(
  name: string,
  description: string,
  body?: string,
): string {
  const trimmedBody = body?.trim();
  const effectiveBody =
    trimmedBody && trimmedBody.length > 0
      ? trimmedBody
      : `# ${name}\n\n${description}\n`;
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${effectiveBody}\n`;
}

export async function createWorkspaceSkill(
  workspaceCwd: string,
  request: WorkspaceSkillCreateRequest,
  assertGenerationOpen?: () => void,
): Promise<WorkspaceSkillMutationResult> {
  assertGenerationOpen?.();
  const skillName = validateWorkspaceSkillName(request.name);
  rejectInstallArtifactSkillName(skillName);

  if (typeof request.description !== 'string') {
    fileError('invalid_skill_description', 'Skill description is required');
  }
  const description = request.description.trim();
  if (!description || description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    fileError(
      'invalid_skill_description',
      `Skill description must be 1 to ${MAX_SKILL_DESCRIPTION_LENGTH} characters`,
    );
  }
  if (hasControlChars(description, true)) {
    fileError(
      'invalid_skill_description',
      'Skill description contains invalid control characters',
    );
  }
  if (request.body !== undefined) {
    if (typeof request.body !== 'string') {
      fileError('invalid_skill_file_content', 'Skill body must be a string');
    }
    if (request.body.includes('\0')) {
      fileError(
        'skill_file_binary',
        'Skill body cannot contain binary content',
        415,
      );
    }
  }

  const manifestContent = buildSkillManifestTemplate(
    skillName,
    description,
    request.body,
  );
  const manifestBytes = Buffer.byteLength(manifestContent, 'utf8');
  if (manifestBytes > MAX_EDITABLE_SKILL_FILE_BYTES) {
    fileError(
      'skill_file_too_large',
      `SKILL.md exceeds the ${MAX_EDITABLE_SKILL_FILE_BYTES}-byte limit`,
      413,
    );
  }
  const level: SkillLevel = request.scope === 'workspace' ? 'project' : 'user';
  validateManifestContent(
    manifestContent,
    path.join(
      workspaceSkillBaseDir(workspaceCwd, request.scope),
      skillName,
      'SKILL.md',
    ),
    level,
    skillName,
  );

  const baseDir = workspaceSkillBaseDir(workspaceCwd, request.scope);
  await ensureDirectoryWithoutSymlinks(baseDir, assertGenerationOpen);
  if (
    request.scope === 'workspace' &&
    !(await pathWithoutSymlinksBelow(baseDir, workspaceCwd))
  ) {
    fileError(
      'unsafe_skill_path',
      'Refusing to create a skill through a symbolic link in the workspace',
      403,
    );
  }

  const lowerName = skillName.toLowerCase();
  const existingNames = await collectExistingSkillNames(workspaceCwd, level);
  if (existingNames.has(lowerName)) {
    fileError(
      'skill_already_exists',
      `Skill "${skillName}" already exists in this scope`,
      409,
    );
  }

  const destination = path.join(baseDir, skillName);
  const existing = await fs.lstat(destination).catch(() => undefined);
  if (existing) {
    fileError(
      'skill_already_exists',
      `Skill "${skillName}" already exists in this scope`,
      409,
    );
  }

  const workDir = path.dirname(baseDir);
  const staging = path.join(
    workDir,
    `.${path.basename(baseDir)}-${skillName}.installing-${process.pid}-${randomUUID().replaceAll('-', '').slice(0, 8)}`,
  );
  assertGenerationOpen?.();
  await fs.mkdir(staging, { mode: 0o700 });
  let publishedDestination: string | undefined;
  try {
    assertGenerationOpen?.();
    await fs.writeFile(path.join(staging, 'SKILL.md'), manifestContent, 'utf8');
    const stagedDirectory = await fs.lstat(staging);
    const stagedManifest = await fs.lstat(path.join(staging, 'SKILL.md'));
    assertGenerationOpen?.();
    const anchorRoot =
      request.scope === 'workspace'
        ? await fs.realpath(workspaceCwd)
        : await fs.realpath(path.dirname(baseDir));
    const anchoredBase = await openContainedParentDirectory(
      anchorRoot,
      request.scope === 'workspace'
        ? ['.qwen', 'skills']
        : [path.basename(baseDir)],
      'SKILL.md',
      { allowCreate: true, assertGenerationOpen },
    );
    try {
      await assertDirectoryWithinRoot(anchorRoot, anchoredBase);
      const anchoredDestination = anchoredEntryPath(anchoredBase, skillName);
      if (await fs.lstat(anchoredDestination).catch(() => undefined)) {
        fileError(
          'skill_already_exists',
          `Skill "${skillName}" already exists in this scope`,
          409,
        );
      }
      await fs.rename(staging, anchoredDestination);
      publishedDestination = anchoredDestination;
      await assertDirectoryWithinRoot(anchorRoot, anchoredBase);
      const landed = await fs
        .realpath(anchoredDestination)
        .catch(() => undefined);
      const openedBase = anchoredBase.handle
        ? await openedPathForHandle(
            anchoredBase.handle,
            anchoredBase.expectedPath,
          )
        : await fs.realpath(anchoredBase.expectedPath).catch(() => undefined);
      if (
        !landed ||
        !openedBase ||
        landed !== path.join(openedBase, skillName) ||
        !isWithinRoot(anchorRoot, landed)
      ) {
        fileError(
          'unsafe_skill_path',
          'Skill directory changed during creation',
          403,
        );
      }
    } catch (error) {
      // A failed post-publish check can mean the path now names another
      // skill. Roll back only the two entries we staged, never a whole tree.
      if (publishedDestination) {
        await removeEntryIfIdentityMatches(
          path.join(publishedDestination, 'SKILL.md'),
          stagedManifest,
        );
        await removeEntryIfIdentityMatches(
          publishedDestination,
          stagedDirectory,
        );
      }
      throw error;
    } finally {
      await anchoredBase.handle?.close().catch(() => undefined);
    }
  } catch (error) {
    if (!publishedDestination) {
      await fs
        .rm(staging, { recursive: true, force: true })
        .catch(() => undefined);
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      fileError(
        'skill_already_exists',
        `Skill "${skillName}" already exists in this scope`,
        409,
      );
    }
    throw error;
  }

  return {
    skillName,
    scope: request.scope,
    installedPath: path.join(destination, 'SKILL.md'),
  };
}

export async function refreshWorkspaceSkillFromSource(
  workspaceCwd: string,
  skill: WorkspaceSkillDescriptor,
  scope: WorkspaceSkillScope,
  install: (
    request: WorkspaceSkillInstallRequest,
  ) => Promise<WorkspaceSkillMutationResult>,
  assertGenerationOpen?: () => void,
): Promise<WorkspaceSkillSourceRefreshResult> {
  assertGenerationOpen?.();
  const root = await resolveSkillRoot(workspaceCwd, skill);
  assertWritableSkillRoot(root, scope);

  if (
    path.basename(root.realRoot) !== root.skillName ||
    !(await isCanonicalManagedSkillRoot(workspaceCwd, root, scope))
  ) {
    fileError(
      'skill_not_refreshable',
      'This skill is not installed in the managed Qwen skill directory',
      409,
    );
  }

  const existingSource = await readSkillSourceMetadata(root.realRoot);
  if (!existingSource) {
    fileError(
      'skill_source_not_refreshable',
      'This skill does not have a refreshable GitHub source',
      409,
    );
  }
  resolveGitHubSkill(existingSource.url);

  const beforeHashes = await hashSkillFiles(root.realRoot);
  const installResult = await install({
    name: root.skillName,
    scope,
    source: { type: 'github', url: existingSource.url },
  });
  assertGenerationOpen?.();

  const refreshedDir = installResult.installedPath
    ? path.dirname(installResult.installedPath)
    : root.skillDir;
  const refreshedRealRoot = await fs.realpath(refreshedDir);
  if (refreshedRealRoot !== root.realRoot) {
    fileError(
      'skill_not_refreshable',
      'This skill was not refreshed in place',
      409,
    );
  }
  const afterHashes = await hashSkillFiles(refreshedRealRoot);

  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  let unchanged = 0;

  for (const [filePath, hash] of afterHashes) {
    const previous = beforeHashes.get(filePath);
    if (previous === undefined) {
      added.push(filePath);
    } else if (previous !== hash) {
      updated.push(filePath);
    } else {
      unchanged += 1;
    }
  }
  for (const filePath of beforeHashes.keys()) {
    if (!afterHashes.has(filePath)) {
      removed.push(filePath);
    }
  }

  added.sort((a, b) => a.localeCompare(b));
  updated.sort((a, b) => a.localeCompare(b));
  removed.sort((a, b) => a.localeCompare(b));

  const updatedSource = (await readSkillSourceMetadata(refreshedRealRoot)) ?? {
    ...existingSource,
    refreshedAt: new Date().toISOString(),
  };

  return {
    ...installResult,
    source: updatedSource,
    changes: {
      added,
      updated,
      removed,
      unchanged,
    },
  };
}
