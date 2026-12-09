/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { QWEN_DIR } from '../utils/paths.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { realPathWithin } from './gemini-converter.js';
import { canonicalizeWorkspacePath } from './extension-store.js';
import { computeVersionKey } from './extension-version-key.js';

export const WORKSPACE_EXTENSIONS_FILENAME = 'extensions.json';
export const WORKSPACE_EXTENSIONS_SCHEMA_VERSION = 1;

const ALLOWED_SOURCE_TYPES = new Set([
  'npm',
  'github-release',
  'git',
  'archive-url',
  'local',
  'link',
] as const);

const VALID_EXTENSION_NAME = /^[a-zA-Z0-9-_.]+$/;

export type WorkspaceExtensionSourceType =
  | 'npm'
  | 'github-release'
  | 'git'
  | 'archive-url'
  | 'local'
  | 'link';

export interface WorkspaceExtensionDeclaredSource {
  type: WorkspaceExtensionSourceType;
  source: string;
  ref?: string;
  gitCommit?: string;
  releaseTag?: string;
  registryUrl?: string;
  pluginName?: string;
}

export interface WorkspaceExtensionDeclaration {
  source: WorkspaceExtensionDeclaredSource;
  versionKey: string;
  enabled?: boolean;
  settings?: Record<string, string>;
}

export interface WorkspaceExtensionsManifest {
  version: 1;
  extensions: Record<string, WorkspaceExtensionDeclaration>;
}

export interface WorkspaceExtensionDiagnostic {
  kind: 'missing' | 'invalid_manifest';
  name?: string;
  expectedExtensionId?: string;
  source?: WorkspaceExtensionDeclaredSource;
  versionKey?: string;
  message: string;
}

export interface ReadWorkspaceManifestResult {
  manifest: WorkspaceExtensionsManifest | null;
  error?: string;
  filePath: string;
}

export function getWorkspaceExtensionsManifestPath(
  workspaceDir: string,
): string {
  return path.join(workspaceDir, QWEN_DIR, WORKSPACE_EXTENSIONS_FILENAME);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasEmbeddedUrlCredentials(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

function readOptionalString(
  record: Record<string, unknown>,
  field: string,
  context: string,
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${context}.${field} must be a non-empty string.`);
  }
  return value.trim();
}

function parseDeclaredSource(
  raw: unknown,
  extName: string,
): WorkspaceExtensionDeclaredSource {
  if (!isPlainRecord(raw)) {
    throw new Error(`extensions["${extName}"].source must be an object.`);
  }
  if (
    raw['credentialPersistence'] !== undefined ||
    raw['installId'] !== undefined
  ) {
    throw new Error(
      `extensions["${extName}"].source must not include credential or host-local install fields.`,
    );
  }
  const type = raw['type'];
  if (
    typeof type !== 'string' ||
    !ALLOWED_SOURCE_TYPES.has(type as WorkspaceExtensionSourceType)
  ) {
    throw new Error(
      `extensions["${extName}"].source.type "${String(type)}" is not supported in workspace declarations.`,
    );
  }
  const source = raw['source'];
  if (typeof source !== 'string' || source.trim().length === 0) {
    throw new Error(
      `extensions["${extName}"].source.source must be a non-empty string.`,
    );
  }
  const trimmedSource = source.trim();
  if (hasEmbeddedUrlCredentials(trimmedSource)) {
    throw new Error(
      `extensions["${extName}"].source.source must not contain embedded URL credentials.`,
    );
  }
  const registryUrl = readOptionalString(
    raw,
    'registryUrl',
    `extensions["${extName}"].source`,
  );
  if (registryUrl && hasEmbeddedUrlCredentials(registryUrl)) {
    throw new Error(
      `extensions["${extName}"].source.registryUrl must not contain embedded URL credentials.`,
    );
  }
  const ref = readOptionalString(raw, 'ref', `extensions["${extName}"].source`);
  const gitCommit = readOptionalString(
    raw,
    'gitCommit',
    `extensions["${extName}"].source`,
  );
  const releaseTag = readOptionalString(
    raw,
    'releaseTag',
    `extensions["${extName}"].source`,
  );
  const pluginName = readOptionalString(
    raw,
    'pluginName',
    `extensions["${extName}"].source`,
  );
  return {
    type: type as WorkspaceExtensionSourceType,
    source: trimmedSource,
    ...(ref ? { ref } : {}),
    ...(gitCommit ? { gitCommit } : {}),
    ...(releaseTag ? { releaseTag } : {}),
    ...(registryUrl ? { registryUrl } : {}),
    ...(pluginName ? { pluginName } : {}),
  };
}

function parseNonSensitiveSettings(
  raw: unknown,
  extName: string,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new Error(`extensions["${extName}"].settings must be an object.`);
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') {
      throw new Error(
        `extensions["${extName}"].settings["${key}"] must be a string.`,
      );
    }
    result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function validateWorkspaceExtensionsManifest(
  raw: unknown,
): WorkspaceExtensionsManifest {
  if (!isPlainRecord(raw)) {
    throw new Error('Workspace extensions manifest must be a JSON object.');
  }
  if (raw['version'] !== WORKSPACE_EXTENSIONS_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported workspace extensions manifest version: ${String(raw['version'])} (expected ${WORKSPACE_EXTENSIONS_SCHEMA_VERSION}).`,
    );
  }
  const rawExtensions = raw['extensions'];
  if (!isPlainRecord(rawExtensions)) {
    throw new Error(
      'Workspace extensions manifest "extensions" field must be an object.',
    );
  }
  const seenLower = new Set<string>();
  const extensions: Record<string, WorkspaceExtensionDeclaration> = {};
  for (const [name, entry] of Object.entries(rawExtensions)) {
    if (!VALID_EXTENSION_NAME.test(name)) {
      throw new Error(
        `Invalid extension name "${name}" in workspace manifest.`,
      );
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(
        `Duplicate extension declaration "${name}" (case-insensitive) in workspace manifest.`,
      );
    }
    seenLower.add(lower);
    if (!isPlainRecord(entry)) {
      throw new Error(`extensions["${name}"] must be an object.`);
    }
    const versionKey = entry['versionKey'];
    if (typeof versionKey !== 'string' || versionKey.trim().length === 0) {
      throw new Error(
        `extensions["${name}"].versionKey must be a non-empty string.`,
      );
    }
    const enabled = entry['enabled'];
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error(`extensions["${name}"].enabled must be a boolean.`);
    }
    const source = parseDeclaredSource(entry['source'], name);
    const settings = parseNonSensitiveSettings(entry['settings'], name);
    extensions[name] = {
      source,
      versionKey: versionKey.trim(),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(settings ? { settings } : {}),
    };
  }
  return {
    version: WORKSPACE_EXTENSIONS_SCHEMA_VERSION,
    extensions,
  };
}

function assertWorkspacePathConfined(
  workspaceDir: string,
  targetPath: string,
): void {
  const qwenDir = path.join(workspaceDir, QWEN_DIR);
  if (fs.existsSync(qwenDir) && !realPathWithin(qwenDir, workspaceDir)) {
    throw new Error(
      `Workspace "${QWEN_DIR}" directory resolves through a symlink outside the workspace.`,
    );
  }
  if (fs.existsSync(targetPath) && !realPathWithin(targetPath, workspaceDir)) {
    throw new Error(
      `Workspace extensions manifest resolves through a symlink outside the workspace.`,
    );
  }
}

export function readWorkspaceExtensionsManifest(
  workspaceDir: string,
): ReadWorkspaceManifestResult {
  const filePath = getWorkspaceExtensionsManifestPath(workspaceDir);
  try {
    fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { manifest: null, filePath };
    }
  }
  try {
    assertWorkspacePathConfined(workspaceDir, filePath);
    const rawText = fs.readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(rawText);
    return {
      manifest: validateWorkspaceExtensionsManifest(parsed),
      filePath,
    };
  } catch (error) {
    return {
      manifest: null,
      filePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function writeWorkspaceExtensionsManifest(
  workspaceDir: string,
  manifest: WorkspaceExtensionsManifest,
): Promise<string> {
  const normalized = validateWorkspaceExtensionsManifest(manifest);
  const qwenDir = path.join(workspaceDir, QWEN_DIR);
  const filePath = getWorkspaceExtensionsManifestPath(workspaceDir);
  assertWorkspacePathConfined(workspaceDir, filePath);
  await fsp.mkdir(qwenDir, { recursive: true });
  assertWorkspacePathConfined(workspaceDir, filePath);
  await atomicWriteFile(filePath, `${JSON.stringify(normalized, null, 2)}\n`, {
    noFollow: true,
  });
  return filePath;
}

export function findWorkspaceExtensionDeclaration(
  manifest: WorkspaceExtensionsManifest | null | undefined,
  name: string,
): { name: string; declaration: WorkspaceExtensionDeclaration } | undefined {
  if (!manifest) return undefined;
  const target = name.toLowerCase();
  for (const [declaredName, declaration] of Object.entries(
    manifest.extensions,
  )) {
    if (declaredName.toLowerCase() === target) {
      return { name: declaredName, declaration };
    }
  }
  return undefined;
}

/**
 * Resolves a workspace manifest declaration into `ExtensionInstallMetadata`
 * suitable for `getExtensionId()`. Relative `link` targets resolve against
 * `workspaceDir` so each Git worktree targets its own local directory tree.
 */
export function resolveDeclaredInstallMetadata(
  name: string,
  declaration: WorkspaceExtensionDeclaration,
  workspaceDir: string,
): ExtensionInstallMetadata {
  const { source } = declaration;
  if (source.type === 'link' && !path.isAbsolute(source.source)) {
    const resolvedSource = canonicalizeWorkspacePath(
      path.resolve(workspaceDir, source.source),
    );
    const linkMetadata: ExtensionInstallMetadata = {
      ...source,
      source: resolvedSource,
    };
    const versionKey =
      computeVersionKey({ name, version: '' }, linkMetadata) ??
      declaration.versionKey;
    return {
      ...linkMetadata,
      versionKey,
    };
  }
  if (source.type === 'local' && !path.isAbsolute(source.source)) {
    return {
      ...source,
      source: path.resolve(workspaceDir, source.source),
      versionKey: declaration.versionKey,
    };
  }
  return {
    ...source,
    versionKey: declaration.versionKey,
  };
}
