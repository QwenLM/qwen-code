/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Mutex } from 'async-mutex';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { QWEN_DIR } from '../utils/paths.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { realPathWithin } from './gemini-converter.js';
import {
  canonicalizeWorkspacePath,
  type ExtensionActivation,
  type ExtensionActivationResult,
} from './extension-store.js';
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
    // A committed locator must not retain credentials in URL queries or
    // fragments. The conventional git SSH account is not a credential.
    return Boolean(
      parsed.password ||
        (parsed.username &&
          !(parsed.protocol === 'ssh:' && parsed.username === 'git')) ||
        parsed.search ||
        parsed.hash,
    );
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

const manifestMutexes = new Map<string, Mutex>();

function getManifestMutex(workspaceDir: string): Mutex {
  const key = canonicalizeWorkspacePath(workspaceDir);
  let mutex = manifestMutexes.get(key);
  if (!mutex) {
    mutex = new Mutex();
    manifestMutexes.set(key, mutex);
  }
  return mutex;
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
  if (source.type === 'link') {
    // The installer canonicalizes every declaration-owned link, so the
    // resolved source must match, or a symlinked absolute path produces a
    // different id than the installed artifact and sync fails on the original
    // machine.
    const resolvedSource = path.isAbsolute(source.source)
      ? source.source
      : path.resolve(workspaceDir, source.source);
    const resolved = {
      ...source,
      source: canonicalizeWorkspacePath(resolvedSource),
    };
    // Relative locator keys are portable; the actual linked artifact is
    // checkout-local and must use the same key as a normal link install.
    return {
      ...resolved,
      versionKey:
        declaration.versionKey === `link:${source.source}`
          ? computeVersionKey({ name, version: '' }, resolved)
          : declaration.versionKey,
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

function relativizeLocalSource(
  rawSource: string,
  workspaceDir: string,
): string {
  const canonicalWs = canonicalizeWorkspacePath(workspaceDir);
  const canonicalSrc = canonicalizeWorkspacePath(rawSource);
  const relative = path.relative(canonicalWs, canonicalSrc);
  if (!relative) return './';
  if (
    !relative.startsWith(`..${path.sep}`) &&
    relative !== '..' &&
    !path.isAbsolute(relative)
  ) {
    const normalized = relative.split(path.sep).join('/');
    return normalized.startsWith('./') ? normalized : `./${normalized}`;
  }
  return rawSource;
}

/**
 * Builds a portable, secret-free workspace declaration from resolved install
 * metadata. Returns `null` for credentialed (`stored`/`snapshot`) installs or
 * installs without a deterministic `versionKey`.
 */
export function buildWorkspaceExtensionDeclaration(
  installMetadata: ExtensionInstallMetadata,
  workspaceDir: string,
): WorkspaceExtensionDeclaration | null {
  if (
    !installMetadata.versionKey ||
    installMetadata.type === 'snapshot' ||
    installMetadata.credentialPersistence === 'stored' ||
    !ALLOWED_SOURCE_TYPES.has(
      installMetadata.type as WorkspaceExtensionSourceType,
    )
  ) {
    return null;
  }
  if (
    hasEmbeddedUrlCredentials(installMetadata.source) ||
    (installMetadata.registryUrl &&
      hasEmbeddedUrlCredentials(installMetadata.registryUrl))
  ) {
    return null;
  }
  const sourceValue =
    installMetadata.type === 'link' || installMetadata.type === 'local'
      ? relativizeLocalSource(installMetadata.source, workspaceDir)
      : installMetadata.source;
  const source: WorkspaceExtensionDeclaredSource = {
    type: installMetadata.type as WorkspaceExtensionSourceType,
    source: sourceValue,
    ...(installMetadata.ref ? { ref: installMetadata.ref } : {}),
    ...(installMetadata.gitCommit
      ? { gitCommit: installMetadata.gitCommit }
      : {}),
    ...(installMetadata.releaseTag
      ? { releaseTag: installMetadata.releaseTag }
      : {}),
    ...(installMetadata.registryUrl
      ? { registryUrl: installMetadata.registryUrl }
      : {}),
    ...(installMetadata.pluginName
      ? { pluginName: installMetadata.pluginName }
      : {}),
  };
  return {
    source,
    versionKey:
      source.type === 'link' && !path.isAbsolute(source.source)
        ? `link:${source.source}`
        : installMetadata.versionKey,
    enabled: true,
  };
}

export function upsertWorkspaceExtensionDeclaration(
  workspaceDir: string,
  name: string,
  declaration: WorkspaceExtensionDeclaration,
): Promise<WorkspaceExtensionsManifest> {
  return getManifestMutex(workspaceDir).runExclusive(async () => {
    const existing = readWorkspaceExtensionsManifest(workspaceDir);
    if (existing.error) {
      throw new Error(`Cannot update ${existing.filePath}: ${existing.error}`);
    }
    const extensions: Record<string, WorkspaceExtensionDeclaration> = {
      ...(existing.manifest?.extensions ?? {}),
    };
    const previous = findWorkspaceExtensionDeclaration(existing.manifest, name);
    const preservedSettings =
      declaration.settings ?? previous?.declaration.settings;
    // `enabled` is a user preference managed by enable/disable; a reinstall must
    // not flip a deliberately disabled declaration back to enabled.
    const preservedEnabled =
      previous?.declaration.enabled ?? declaration.enabled;
    if (previous && previous.name !== name) {
      delete extensions[previous.name];
    }
    extensions[name] = {
      ...declaration,
      enabled: preservedEnabled,
      ...(preservedSettings ? { settings: preservedSettings } : {}),
    };
    const next: WorkspaceExtensionsManifest = {
      version: WORKSPACE_EXTENSIONS_SCHEMA_VERSION,
      extensions,
    };
    await writeWorkspaceExtensionsManifest(workspaceDir, next);
    return next;
  });
}

export function setWorkspaceExtensionDeclarationEnabled(
  workspaceDir: string,
  name: string,
  enabled: boolean,
): Promise<WorkspaceExtensionsManifest | null> {
  return getManifestMutex(workspaceDir).runExclusive(async () => {
    const existing = readWorkspaceExtensionsManifest(workspaceDir);
    if (existing.error) {
      throw new Error(`Cannot update ${existing.filePath}: ${existing.error}`);
    }
    const found = findWorkspaceExtensionDeclaration(existing.manifest, name);
    if (!found || !existing.manifest) {
      return null;
    }
    const next: WorkspaceExtensionsManifest = {
      version: WORKSPACE_EXTENSIONS_SCHEMA_VERSION,
      extensions: {
        ...existing.manifest.extensions,
        [found.name]: {
          ...found.declaration,
          enabled,
        },
      },
    };
    await writeWorkspaceExtensionsManifest(workspaceDir, next);
    return next;
  });
}

export function removeWorkspaceExtensionDeclaration(
  workspaceDir: string,
  name: string,
): Promise<{
  removed: boolean;
  name?: string;
  declaration?: WorkspaceExtensionDeclaration;
  manifest: WorkspaceExtensionsManifest | null;
}> {
  return getManifestMutex(workspaceDir).runExclusive(async () => {
    const existing = readWorkspaceExtensionsManifest(workspaceDir);
    if (existing.error) {
      throw new Error(`Cannot update ${existing.filePath}: ${existing.error}`);
    }
    const found = findWorkspaceExtensionDeclaration(existing.manifest, name);
    if (!found || !existing.manifest) {
      return { removed: false, manifest: existing.manifest };
    }
    const nextExtensions = { ...existing.manifest.extensions };
    delete nextExtensions[found.name];
    const next: WorkspaceExtensionsManifest = {
      version: WORKSPACE_EXTENSIONS_SCHEMA_VERSION,
      extensions: nextExtensions,
    };
    await writeWorkspaceExtensionsManifest(workspaceDir, next);
    return {
      removed: true,
      name: found.name,
      declaration: found.declaration,
      manifest: next,
    };
  });
}

export function collectDeclaredExtensionIds(
  manifest: WorkspaceExtensionsManifest | null,
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string,
): Set<string> {
  const ids = new Set<string>();
  if (!manifest) return ids;
  for (const [name, declaration] of Object.entries(manifest.extensions)) {
    ids.add(resolveId(name, declaration));
  }
  return ids;
}

export function collectWorkspaceManifestDiagnostics(
  manifest: WorkspaceExtensionsManifest | null,
  manifestError: string | undefined,
  loadedIds: ReadonlySet<string>,
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string,
): WorkspaceExtensionDiagnostic[] {
  const diagnostics: WorkspaceExtensionDiagnostic[] = [];
  if (manifestError) {
    diagnostics.push({ kind: 'invalid_manifest', message: manifestError });
  }
  if (!manifest) return diagnostics;
  for (const [name, declaration] of Object.entries(manifest.extensions)) {
    if (declaration.enabled === false) continue;
    const expectedExtensionId = resolveId(name, declaration);
    if (!loadedIds.has(expectedExtensionId)) {
      diagnostics.push({
        kind: 'missing',
        name,
        expectedExtensionId,
        source: declaration.source,
        versionKey: declaration.versionKey,
        message: `Extension "${name}" is declared in .qwen/extensions.json but not installed locally. Run "qwen extensions sync" to install.`,
      });
    }
  }
  return diagnostics;
}

export function resolveWorkspaceCommitDeclaration(
  allowDeclaration: boolean,
  installMetadata: ExtensionInstallMetadata,
  initialActivation:
    | { scope: 'user' }
    | { scope: 'workspace'; workspacePath: string; declarationOwned?: boolean },
): {
  declaration: WorkspaceExtensionDeclaration | null;
  commitActivation:
    | { scope: 'user' }
    | { scope: 'workspace'; workspacePath: string };
} {
  const declaration =
    allowDeclaration &&
    initialActivation.scope === 'workspace' &&
    initialActivation.declarationOwned
      ? buildWorkspaceExtensionDeclaration(
          installMetadata,
          initialActivation.workspacePath,
        )
      : null;
  // The owned mark is applied only after the declaration write succeeds, so
  // the committed activation never carries it (see
  // `commitWorkspaceManifestDeclarationAndAdopt`).
  const commitActivation =
    initialActivation.scope === 'workspace'
      ? {
          scope: 'workspace' as const,
          workspacePath: initialActivation.workspacePath,
        }
      : { scope: 'user' as const };
  return { declaration, commitActivation };
}

/**
 * Writes a workspace declaration after its artifact was committed, then marks
 * the committed slot declaration-owned. A failed write clears the workspace
 * activation so `pruneUnusedVersions` can reclaim the committed slot instead of
 * leaving an unprunable declaration-owned orphan.
 */
export async function commitWorkspaceManifestDeclarationAndAdopt(params: {
  store: {
    markDeclarationOwned(identity: {
      id: string;
      name: string;
    }): Promise<unknown>;
    clearWorkspaceActivation(
      identity: { id: string; name: string },
      workspacePath: string,
    ): Promise<unknown>;
  };
  initialActivation:
    | { scope: 'user' }
    | {
        scope: 'workspace';
        workspacePath: string;
        skipManifestWrite?: boolean;
      };
  isWorkspaceTrusted: boolean;
  isCurrentWorkspace: (workspacePath: string) => boolean;
  identity: { id: string; name: string };
  declaration: WorkspaceExtensionDeclaration | null;
  onManifestUpdated: (manifest: WorkspaceExtensionsManifest) => void;
  isInUseError: (error: unknown) => boolean;
}): Promise<void> {
  if (
    !params.declaration ||
    params.initialActivation.scope !== 'workspace' ||
    params.initialActivation.skipManifestWrite ||
    !params.isWorkspaceTrusted
  ) {
    return;
  }
  const workspacePath = params.initialActivation.workspacePath;
  try {
    const updated = await upsertWorkspaceExtensionDeclaration(
      workspacePath,
      params.identity.name,
      params.declaration,
    );
    if (params.isCurrentWorkspace(workspacePath)) {
      params.onManifestUpdated(updated);
    }
  } catch (error) {
    await params.store
      .clearWorkspaceActivation(params.identity, workspacePath)
      .catch(() => undefined);
    throw error;
  }
  try {
    await params.store.markDeclarationOwned(params.identity);
    await params.store.clearWorkspaceActivation(params.identity, workspacePath);
  } catch (error) {
    if (!params.isInUseError(error)) throw error;
    // Another session holds a turn lease: keep the workspace override so prune
    // cannot reclaim the slot before the next refresh adopts it.
  }
}

export function resolveWorkspaceManifestActivation(
  manifest: WorkspaceExtensionsManifest | null,
  manifestError: string | undefined,
  identity: { id: string; name: string },
  baseActivation: ExtensionActivationResult,
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string,
  cliOverride?: boolean,
): ExtensionActivationResult {
  const declared = findWorkspaceExtensionDeclaration(manifest, identity.name);
  if (declared) {
    const declaredId = resolveId(declared.name, declared.declaration);
    if (identity.id !== declaredId) {
      return {
        ...baseActivation,
        workspace: 'disabled',
        effective: 'disabled',
        source: 'workspace_override',
      };
    }
    const declaredWorkspace: ExtensionActivation =
      declared.declaration.enabled !== false ? 'enabled' : 'disabled';
    if (cliOverride !== undefined) {
      // Keep the persisted declaration preference in `workspace` so a CLI
      // override only changes `effective` instead of misreporting the legacy
      // store policy as the declared workspace preference.
      return {
        ...baseActivation,
        workspace: declaredWorkspace,
        effective: cliOverride ? 'enabled' : 'disabled',
        source: 'cli_override',
      };
    }
    return {
      ...baseActivation,
      workspace: declaredWorkspace,
      effective: declaredWorkspace,
      source: 'workspace_override',
    };
  }
  if (cliOverride !== undefined) {
    return {
      ...baseActivation,
      effective: cliOverride ? 'enabled' : 'disabled',
      source: 'cli_override',
    };
  }
  if (manifestError) {
    return {
      ...baseActivation,
      workspace: 'disabled',
      effective: 'disabled',
      source: 'workspace_override',
    };
  }
  return baseActivation;
}

export function resolveWorkspaceManifestActivationForName(
  manifest: WorkspaceExtensionsManifest | null,
  manifestError: string | undefined,
  name: string,
  resolveId: (
    declaredName: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string,
  getByIdentity: (identity: {
    id: string;
    name: string;
  }) => ExtensionActivationResult,
  isLoaded: (identity: { id: string; name: string }) => boolean,
  cliOverride?: boolean,
): ExtensionActivationResult | null {
  const declared = findWorkspaceExtensionDeclaration(manifest, name);
  if (declared) {
    const identity = {
      id: resolveId(declared.name, declared.declaration),
      name: declared.name,
    };
    if (!isLoaded(identity)) {
      // A declared extension whose artifact is absent cannot be effectively
      // available; keep the declared intent in `workspace` but report it
      // inactive so a missing selection never reads back as enabled.
      const intent: ExtensionActivation =
        declared.declaration.enabled !== false ? 'enabled' : 'disabled';
      return {
        default: 'enabled',
        workspace: intent,
        effective: 'disabled',
        source: 'workspace_override',
      };
    }
    return getByIdentity(identity);
  }
  if (!manifestError) return null;
  return {
    default: 'enabled',
    workspace: 'disabled',
    effective: cliOverride ? 'enabled' : 'disabled',
    source: cliOverride !== undefined ? 'cli_override' : 'workspace_override',
  };
}

export function getWorkspaceManifestRevision(
  workspaceDir: string,
  trusted: boolean,
): string | null {
  if (!trusted) return null;
  const filePath = getWorkspaceExtensionsManifestPath(workspaceDir);
  try {
    fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  try {
    assertWorkspacePathConfined(workspaceDir, filePath);
    const raw = fs.readFileSync(filePath);
    return createHash('sha256').update(raw).digest('hex').slice(0, 16);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return createHash('sha256')
      .update(`invalid:${msg}`)
      .digest('hex')
      .slice(0, 16);
  }
}

export async function removeWorkspaceExtensionDeclarationIfPresent(
  workspaceDir: string,
  name: string,
): Promise<{
  removed: boolean;
  name?: string;
  declaration?: WorkspaceExtensionDeclaration;
  manifest: WorkspaceExtensionsManifest | null;
}> {
  const existing = readWorkspaceExtensionsManifest(workspaceDir);
  if (
    existing.error ||
    !findWorkspaceExtensionDeclaration(existing.manifest, name)
  ) {
    return { removed: false, manifest: existing.manifest };
  }
  return await removeWorkspaceExtensionDeclaration(workspaceDir, name);
}

export async function syncDeclaredWorkspaceExtensions<
  TExtension extends { id: string; name: string },
>(params: {
  manifest: WorkspaceExtensionsManifest | null;
  manifestError: string | undefined;
  diagnostics: readonly WorkspaceExtensionDiagnostic[];
  workspaceDir: string;
  loadedExtensions: readonly TExtension[];
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string;
  markDeclarationOwned: (identity: {
    id: string;
    name: string;
  }) => Promise<unknown>;
  install: (metadata: ExtensionInstallMetadata) => Promise<TExtension>;
  rollback?: (extension: TExtension) => Promise<unknown>;
}): Promise<{
  installed: TExtension[];
  alreadyPresent: string[];
  disabledCount: number;
}> {
  if (params.manifestError) throw new Error(params.manifestError);
  if (!params.manifest) {
    return { installed: [], alreadyPresent: [], disabledCount: 0 };
  }
  const missingByName = new Map(
    params.diagnostics
      .filter((item) => item.kind === 'missing' && item.name)
      .map((item) => [item.name!.toLowerCase(), item]),
  );
  const installed: TExtension[] = [];
  const alreadyPresent: string[] = [];
  const mismatches: Error[] = [];
  let disabledCount = 0;
  for (const [name, declaration] of Object.entries(
    params.manifest.extensions,
  )) {
    if (declaration.enabled === false) {
      disabledCount += 1;
      continue;
    }
    const missing = missingByName.get(name.toLowerCase());
    if (!missing) {
      alreadyPresent.push(name);
      const id = params.resolveId(name, declaration);
      const loaded = params.loadedExtensions.find((e) => e.id === id);
      if (loaded) await params.markDeclarationOwned({ id, name: loaded.name });
      continue;
    }
    const metadata = resolveDeclaredInstallMetadata(
      name,
      declaration,
      params.workspaceDir,
    );
    const ext = await params.install({ ...metadata, versionKey: undefined });
    if (missing.expectedExtensionId && ext.id !== missing.expectedExtensionId) {
      // Roll back the host-local install so a mismatched artifact does not
      // keep a workspace activation that leaves it unprunable, then continue
      // syncing the remaining declarations instead of aborting on the first.
      await params.rollback?.(ext);
      mismatches.push(
        new Error(
          `Integrity mismatch for "${name}": declared version "${declaration.versionKey}" resolved to a different artifact.`,
        ),
      );
      continue;
    }
    // Adopt only after the identity verifies.
    await params.markDeclarationOwned({ id: ext.id, name: ext.name });
    installed.push(ext);
  }
  if (mismatches.length > 0) throw mismatches[0];
  return { installed, alreadyPresent, disabledCount };
}
