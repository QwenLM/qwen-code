/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs, type Stats } from 'node:fs';
import * as path from 'node:path';

import type { Config } from '@qwen-code/qwen-code-core';
import type { SkillLevel } from '@qwen-code/qwen-code-core/skills/types.js';
import { SkillManager } from '@qwen-code/qwen-code-core/skills/skill-manager.js';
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
export const MAX_SKILL_TREE_FILES = 2000;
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
    trimmed.length > MAX_SKILL_RELATIVE_PATH_LENGTH ||
    hasControlChars(trimmed) ||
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
        isHiddenOrIgnoredSegment(segment),
    )
  ) {
    fileError('invalid_skill_file_path', `Invalid skill file path: ${rawPath}`);
  }
  const normalized = segments.join('/');
  if (normalized.toLowerCase() === SKILL_SOURCE_METADATA_FILE.toLowerCase()) {
    fileError(
      'invalid_skill_file_path',
      'Skill source metadata file is managed automatically',
      403,
    );
  }
  return normalized;
}

function scopeForLevel(level: SkillLevel): WorkspaceSkillScope | undefined {
  if (level === 'project') return 'workspace';
  if (level === 'user') return 'global';
  return undefined;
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
    const allowedBaseDirs = new SkillManager({
      getProjectRoot: () => workspaceCwd,
    } as Config)
      .getSkillsBaseDirs(skill.level)
      .map((dir) => path.resolve(dir));
    const parentDir = path.dirname(skillDir);
    if (
      allowedBaseDirs.includes(parentDir) &&
      path.basename(skillDir) === skill.name
    ) {
      const [dirLstat, fileLstat, baseReal] = await Promise.all([
        fs.lstat(skillDir).catch(() => undefined),
        fs.lstat(skillFile).catch(() => undefined),
        fs.realpath(parentDir).catch(() => undefined),
      ]);
      if (
        dirLstat &&
        !dirLstat.isSymbolicLink() &&
        dirLstat.isDirectory() &&
        fileLstat &&
        !fileLstat.isSymbolicLink() &&
        fileLstat.isFile() &&
        baseReal &&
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
  options: { requireExists: boolean },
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
  const leafReal = await fs.realpath(targetPath);
  if (!isWithinRoot(rootRealPath, leafReal)) {
    fileError(
      'unsafe_skill_path',
      `Skill file path escapes skill directory: ${relativePath}`,
    );
  }
  return { targetPath: leafReal, existingStats: leafStats };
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
  options: { probeBinary: boolean },
): Promise<ScannedSkillFiles> {
  const entries: WorkspaceSkillFileEntry[] = [];
  let totalBytes = 0;

  const walk = async (
    directory: string,
    relativePrefix: string,
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_SKILL_TREE_DEPTH) return;
    const dirEntries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (isHiddenOrIgnoredSegment(entry.name)) continue;
      if (depth === 0 && entry.name === SKILL_SOURCE_METADATA_FILE) continue;
      if (entry.isSymbolicLink()) continue;

      const relativePath = relativePrefix
        ? `${relativePrefix}/${entry.name}`
        : entry.name;
      const absolutePath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        const realDir = await fs.realpath(absolutePath).catch(() => undefined);
        if (!realDir || !isWithinRoot(rootRealPath, realDir)) continue;
        await walk(realDir, relativePath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;
      if (entries.length >= MAX_SKILL_TREE_FILES) {
        fileError(
          'skill_too_many_files',
          `Skill has too many files (max ${MAX_SKILL_TREE_FILES})`,
        );
      }
      const stats = await fs.lstat(absolutePath).catch(() => undefined);
      if (!stats || stats.isSymbolicLink() || !stats.isFile()) continue;
      const realFile = await fs.realpath(absolutePath).catch(() => undefined);
      if (!realFile || !isWithinRoot(rootRealPath, realFile)) continue;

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

async function hashFileStreaming(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

async function hashSkillFiles(
  rootRealPath: string,
): Promise<Map<string, string>> {
  const { entries } = await scanSkillFiles(rootRealPath, {
    probeBinary: false,
  });
  const hashes = new Map<string, string>();
  for (const entry of entries) {
    const filePath = path.join(rootRealPath, ...entry.path.split('/'));
    hashes.set(entry.path, await hashFileStreaming(filePath));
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
  });
  const source = root.writable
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
  const { targetPath, existingStats } = await resolveContainedFilePath(
    root.realRoot,
    normalizedPath,
    { requireExists: true },
  );
  const size = existingStats!.size;
  if (size > MAX_EDITABLE_SKILL_FILE_BYTES) {
    fileError(
      'skill_file_too_large',
      `Skill file exceeds the ${MAX_EDITABLE_SKILL_FILE_BYTES}-byte editor limit`,
      413,
    );
  }
  const buffer = await fs.readFile(targetPath);
  if (buffer.includes(0)) {
    fileError(
      'skill_file_binary',
      'Binary skill files cannot be opened in the text editor',
      415,
    );
  }
  return {
    skillName: root.skillName,
    path: normalizedPath,
    content: buffer.toString('utf8'),
    size: buffer.byteLength,
    writable: root.writable,
  };
}

async function ensureChildDirectoriesWithoutSymlinks(
  rootRealPath: string,
  relativeDirSegments: string[],
  assertGenerationOpen?: () => void,
): Promise<void> {
  let current = rootRealPath;
  for (const segment of relativeDirSegments) {
    current = path.join(current, segment);
    try {
      const stats = await fs.lstat(current);
      if (stats.isSymbolicLink()) {
        fileError(
          'unsafe_skill_path',
          'Refusing to write through a symbolic link directory',
        );
      }
      if (!stats.isDirectory()) {
        fileError(
          'invalid_skill_file_path',
          'Parent path is occupied by a file',
          409,
        );
      }
      const realCurrent = await fs.realpath(current);
      if (!isWithinRoot(rootRealPath, realCurrent)) {
        fileError(
          'unsafe_skill_path',
          'Target directory escapes skill directory',
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      assertGenerationOpen?.();
      await fs.mkdir(current);
    }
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
  await ensureChildDirectoriesWithoutSymlinks(
    root.realRoot,
    segments.slice(0, -1),
    assertGenerationOpen,
  );

  const parentDir = path.dirname(targetPath);
  const tempPath = path.join(
    parentDir,
    `${TEMP_EDIT_PREFIX}${process.pid}-${randomUUID().slice(0, 8)}.tmp`,
  );
  try {
    assertGenerationOpen?.();
    await fs.writeFile(tempPath, contentBuffer, { flag: 'wx' });
    assertGenerationOpen?.();
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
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

  const { targetPath } = await resolveContainedFilePath(
    root.realRoot,
    normalizedPath,
    { requireExists: true },
  );

  assertGenerationOpen?.();
  await fs.unlink(targetPath);

  let parentDir = path.dirname(targetPath);
  while (
    parentDir !== root.realRoot &&
    isWithinRoot(root.realRoot, parentDir)
  ) {
    const remaining = await fs.readdir(parentDir).catch(() => undefined);
    if (!remaining || remaining.length > 0) break;
    await fs.rmdir(parentDir).catch(() => undefined);
    parentDir = path.dirname(parentDir);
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
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${effectiveBody}\n`;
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
  if (request.body !== undefined && typeof request.body !== 'string') {
    fileError('invalid_skill_file_content', 'Skill body must be a string');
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

  const existingEntries = await fs.readdir(baseDir).catch(() => []);
  const lowerName = skillName.toLowerCase();
  if (existingEntries.some((entry) => entry.toLowerCase() === lowerName)) {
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
  try {
    assertGenerationOpen?.();
    await fs.writeFile(path.join(staging, 'SKILL.md'), manifestContent, 'utf8');
    assertGenerationOpen?.();
    await fs.rename(staging, destination);
  } catch (error) {
    await fs
      .rm(staging, { recursive: true, force: true })
      .catch(() => undefined);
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

  const refreshedDir = installResult.installedPath
    ? path.dirname(installResult.installedPath)
    : root.skillDir;
  const refreshedRealRoot = await fs.realpath(refreshedDir);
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
