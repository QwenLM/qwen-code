/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { QWEN_DIR } from '../utils/paths.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { realPathWithin } from './gemini-converter.js';
import {
  ExtensionStoreInUseError,
  canonicalizeWorkspacePath,
  type ClearWorkspaceActivationOptions,
  type ExtensionActivation,
  type ExtensionActivationResult,
  type ExtensionIdentity,
  type ExtensionStore,
  type ExtensionStoreSnapshot,
  type InitialExtensionActivation,
  type WorkspaceActivation,
} from './extension-store.js';
import { clearWorkspaceExtensionSettings } from './extensionSettings.js';
import { computeVersionKey } from './extension-version-key.js';

const debugLogger = createDebugLogger('WORKSPACE_EXTENSIONS');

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

export const WORKSPACE_MANIFEST_LOCK_FILENAME = '.extensions-manifest.lock';

const MANIFEST_LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  retries: {
    retries: 8,
    minTimeout: 25,
    maxTimeout: 500,
    factor: 2,
    randomize: true,
  },
  stale: 10_000,
  onCompromised: (error) => {
    debugLogger.warn('workspace manifest lock compromised:', error);
  },
};

// The declaration is authoritative for workspace selection, and independent
// CLI processes read-modify-write the same `.qwen/extensions.json`. An
// in-memory mutex cannot serialize those processes; lock the file so atomic
// replacement cannot lose a concurrent update.
async function withWorkspaceManifestLock<T>(
  workspaceDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const qwenDir = path.join(workspaceDir, QWEN_DIR);
  try {
    await fsp.mkdir(qwenDir, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      // A file already occupies the .qwen path, so the manifest cannot be
      // read or written. Run without the lock and let the read below surface
      // the corruption with its own error rather than masking it here.
      return await operation();
    }
    throw error;
  }
  const lockPath = path.join(qwenDir, WORKSPACE_MANIFEST_LOCK_FILENAME);
  // proper-lockfile acquires `${lockPath}.lock` with an atomic mkdir; do not
  // create `lockPath` itself or every operation would leave a placeholder.
  const release = await lockfile.lock(lockPath, MANIFEST_LOCK_OPTIONS);
  try {
    return await operation();
  } finally {
    try {
      await release();
    } catch {
      // The mutation already committed; stale-lock cleanup is non-fatal.
    }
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
        !path.isAbsolute(source.source) &&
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

function readManifestForUpdate(workspaceDir: string) {
  const { manifest, filePath, error } =
    readWorkspaceExtensionsManifest(workspaceDir);
  if (error) throw new Error(`Cannot update ${filePath}: ${error}`);
  return manifest;
}

export function upsertWorkspaceExtensionDeclaration(
  workspaceDir: string,
  name: string,
  declaration: WorkspaceExtensionDeclaration,
): Promise<WorkspaceExtensionsManifest> {
  return withWorkspaceManifestLock(workspaceDir, async () => {
    const manifest: WorkspaceExtensionsManifest = readManifestForUpdate(
      workspaceDir,
    ) ?? {
      version: WORKSPACE_EXTENSIONS_SCHEMA_VERSION,
      extensions: {},
    };
    const previous = findWorkspaceExtensionDeclaration(manifest, name);
    const preservedSettings =
      declaration.settings ?? previous?.declaration.settings;
    // `enabled` is a user preference managed by enable/disable; a reinstall must
    // not flip a deliberately disabled declaration back to enabled.
    if (previous && previous.name !== name) {
      delete manifest.extensions[previous.name];
    }
    manifest.extensions[name] = {
      ...declaration,
      enabled: previous?.declaration.enabled ?? declaration.enabled,
      ...(preservedSettings ? { settings: preservedSettings } : {}),
    };
    await writeWorkspaceExtensionsManifest(workspaceDir, manifest);
    return manifest;
  });
}

export function setWorkspaceExtensionDeclarationEnabled(
  workspaceDir: string,
  name: string,
  enabled: boolean,
): Promise<WorkspaceExtensionsManifest | null> {
  return withWorkspaceManifestLock(workspaceDir, async () => {
    const manifest = readManifestForUpdate(workspaceDir);
    const found = findWorkspaceExtensionDeclaration(manifest, name);
    if (!manifest || !found) return null;
    found.declaration.enabled = enabled;
    await writeWorkspaceExtensionsManifest(workspaceDir, manifest);
    return manifest;
  });
}

export function removeWorkspaceExtensionDeclaration(
  workspaceDir: string,
  name: string,
): Promise<{
  name: string;
  declaration: WorkspaceExtensionDeclaration;
  manifest: WorkspaceExtensionsManifest;
} | null> {
  return withWorkspaceManifestLock(workspaceDir, async () => {
    const { manifest } = readWorkspaceExtensionsManifest(workspaceDir);
    const found = findWorkspaceExtensionDeclaration(manifest, name);
    // A malformed manifest must not block uninstall of a host-local extension.
    if (!manifest || !found) return null;
    delete manifest.extensions[found.name];
    await writeWorkspaceExtensionsManifest(workspaceDir, manifest);
    return { ...found, manifest };
  });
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
    const effective =
      cliOverride === undefined
        ? declaredWorkspace
        : cliOverride
          ? 'enabled'
          : 'disabled';
    return {
      ...baseActivation,
      workspace: declaredWorkspace,
      effective,
      source: cliOverride === undefined ? 'workspace_override' : 'cli_override',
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
  loadedIds: ReadonlySet<string>,
  resolveId: (
    declaredName: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string,
  getByIdentity: (identity: {
    id: string;
    name: string;
  }) => ExtensionActivationResult,
  cliOverride?: boolean,
): ExtensionActivationResult | null {
  const declared = findWorkspaceExtensionDeclaration(manifest, name);
  if (declared) {
    const identity = {
      id: resolveId(declared.name, declared.declaration),
      name: declared.name,
    };
    // A store policy record does not establish that the artifact is actually
    // loaded; use the set of loaded extension IDs so a stale policy never
    // reads back as enabled while Core reports the artifact missing.
    if (!loadedIds.has(identity.id)) {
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

export function buildWorkspaceInstallDeclaration(
  isWorkspaceTrusted: boolean,
  activation: InitialExtensionActivation & {
    declarationOwned?: boolean;
    skipManifestWrite?: boolean;
  },
  metadata: ExtensionInstallMetadata,
): {
  workspacePath: string;
  declaration: WorkspaceExtensionDeclaration;
} | null {
  if (
    !isWorkspaceTrusted ||
    activation.scope !== 'workspace' ||
    !activation.declarationOwned ||
    activation.skipManifestWrite
  ) {
    return null;
  }
  const { workspacePath } = activation;
  const declaration = buildWorkspaceExtensionDeclaration(
    metadata,
    workspacePath,
  );
  return declaration ? { workspacePath, declaration } : null;
}

export function resolveExistingWorkspaceDeclaration(
  isWorkspaceTrusted: boolean,
  activation: InitialExtensionActivation & {
    declarationOwned?: boolean;
    skipManifestWrite?: boolean;
  },
  extensionName: string,
  useVersionedSlot: boolean,
  installMetadata: ExtensionInstallMetadata,
): WorkspaceExtensionDeclaration | undefined {
  if (activation.scope !== 'workspace' || !isWorkspaceTrusted) return undefined;
  const existing = findWorkspaceExtensionDeclaration(
    readWorkspaceExtensionsManifest(activation.workspacePath).manifest,
    extensionName,
  )?.declaration;
  if (
    existing &&
    !activation.skipManifestWrite &&
    !(
      useVersionedSlot &&
      buildWorkspaceInstallDeclaration(
        isWorkspaceTrusted,
        activation,
        installMetadata,
      )
    )
  ) {
    throw new Error(
      `Extension "${extensionName}" is already declared in this workspace's .qwen/extensions.json. ` +
        'A host-local install cannot override a declared extension; reinstall without --local-only ' +
        'to update the declaration, or remove the declaration first.',
    );
  }
  return existing;
}

export async function commitWorkspaceInstallDeclaration(params: {
  extensionStore: ExtensionStore;
  identity: ExtensionIdentity;
  workspacePath: string;
  declaration: WorkspaceExtensionDeclaration;
  snapshot: ExtensionStoreSnapshot;
  previousActivation?: WorkspaceActivation;
  onManifestUpdated?: (manifest: WorkspaceExtensionsManifest) => void;
}): Promise<ExtensionStoreSnapshot> {
  const { extensionStore, identity, workspacePath, declaration } = params;
  // Mark ownership only after the manifest write, so a failed write doesn't
  // leave a slot that prune can never reclaim.
  try {
    const manifest = await upsertWorkspaceExtensionDeclaration(
      workspacePath,
      identity.name,
      declaration,
    );
    params.onManifestUpdated?.(manifest);
  } catch (error) {
    // A failed write must not drop a selection that predates this adoption
    // (for example a host-local install of the same version); restore it
    // instead of unconditionally clearing the just-committed activation.
    const rollback =
      params.previousActivation === 'enabled' ||
      params.previousActivation === 'disabled'
        ? extensionStore.setWorkspaceActivation(
            identity,
            workspacePath,
            params.previousActivation,
          )
        : extensionStore.clearWorkspaceActivation(identity, workspacePath);
    await rollback.catch(() => undefined);
    throw error;
  }
  let snapshot = params.snapshot;
  try {
    snapshot = await extensionStore.markDeclarationOwned(
      identity,
      workspacePath,
    );
    snapshot = await extensionStore.clearWorkspaceActivation(
      identity,
      workspacePath,
      { preserveSourceDigest: true },
    );
  } catch (error) {
    // Keep the temporary override if a turn lease blocks adoption.
    if (!(error instanceof ExtensionStoreInUseError)) throw error;
  }
  return snapshot;
}

export async function adoptDeclaredWorkspaceSlots<
  TExtension extends ExtensionIdentity,
>(params: {
  isWorkspaceTrusted: boolean;
  manifest: WorkspaceExtensionsManifest | null;
  loadedExtensions: readonly TExtension[];
  extensionStore: ExtensionStore;
  snapshot: ExtensionStoreSnapshot;
  workspacePath: string;
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string;
}): Promise<ExtensionStoreSnapshot> {
  if (!params.isWorkspaceTrusted || !params.manifest) return params.snapshot;
  let current = params.snapshot;
  const loadedById = new Map(
    params.loadedExtensions.map((extension) => [extension.id, extension]),
  );
  const workspace = canonicalizeWorkspacePath(params.workspacePath);
  for (const [name, declaration] of Object.entries(
    params.manifest.extensions,
  )) {
    const id = params.resolveId(name, declaration);
    const policy = current.extensions[id];
    const loaded = loadedById.get(id);
    if (!policy?.versionSlot || !loaded) continue;
    // A declaration whose resolved id belongs to a differently named artifact
    // must not be adopted: sync rejects it with an integrity mismatch.
    if (loaded.name.toLowerCase() !== name.toLowerCase()) continue;
    const hasWorkspaceBinding = Object.hasOwn(
      policy.workspaceOverrides,
      workspace,
    );
    if (!policy.declarationOwned || hasWorkspaceBinding) {
      try {
        // A copied declaration needs cross-workspace prune protection even
        // before the user explicitly runs sync.
        if (!policy.declarationOwned) {
          current = await params.extensionStore.markDeclarationOwned(
            loaded,
            params.workspacePath,
          );
        }
        // A turn lease can block the install-time cleanup, leaving the
        // temporary workspace activation behind. Clear it on a later refresh
        // once the lease is free.
        if (hasWorkspaceBinding) {
          current = await params.extensionStore.clearWorkspaceActivation(
            loaded,
            params.workspacePath,
          );
        }
      } catch (error) {
        if (error instanceof ExtensionStoreInUseError) return current;
        throw error;
      }
    }
  }
  return current;
}

export async function removeWorkspaceManifestDeclarationEntry(params: {
  name: string;
  workspacePath: string;
  clearLocalSettings: boolean;
  extensionStore: ExtensionStore;
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
    workspacePath: string,
  ) => string;
  onManifestUpdated?: (manifest: WorkspaceExtensionsManifest | null) => void;
  clearOptions?: ClearWorkspaceActivationOptions;
}): Promise<ExtensionStoreSnapshot | null> {
  // The manifest write is the commit point: remove the declaration first so a
  // failed write preserves both the declaration and its host-local
  // configuration, then clear the store overrides and workspace settings.
  const removed = await removeWorkspaceExtensionDeclaration(
    params.workspacePath,
    params.name,
  );
  if (!removed) return null;
  const { name: removedName, declaration, manifest } = removed;
  const id = params.resolveId(removedName, declaration, params.workspacePath);
  const snapshot =
    await params.extensionStore.clearDeclarationWorkspaceOverrides(
      id,
      removedName,
      params.workspacePath,
      params.clearOptions,
    );
  if (params.clearLocalSettings) {
    const envPath = params.extensionStore.workspaceEnvFilePath(
      id,
      params.workspacePath,
    );
    await fsp.rm(envPath, { force: true }).catch(() => undefined);
    await clearWorkspaceExtensionSettings(removedName, id, {
      workspaceDir: params.workspacePath,
      workspaceEnvFilePath: envPath,
    }).catch(() => undefined);
  }
  params.onManifestUpdated?.(manifest);
  return snapshot;
}

export async function syncWorkspaceManifestDeclarations<
  TExtension extends ExtensionIdentity,
>(params: {
  manifest: WorkspaceExtensionsManifest | null;
  manifestError: string | undefined;
  workspaceDir: string;
  extensionStore: ExtensionStore;
  getAllLoadedExtensions: () => readonly TExtension[];
  resolveExpectedId: (
    name: string,
    metadata: ExtensionInstallMetadata,
  ) => string;
  install: (
    metadata: ExtensionInstallMetadata,
    validateIdentity: (identity: ExtensionIdentity) => void,
  ) => Promise<TExtension>;
  extractCommittedWarnings: (error: unknown) =>
    | {
        identity: ExtensionIdentity;
        warnings: ReadonlyArray<{ code: string; error: string }>;
      }
    | undefined;
}): Promise<{
  installed: TExtension[];
  alreadyPresent: string[];
  disabledCount: number;
  warnings?: ReadonlyArray<{ code: string; error: string }>;
}> {
  if (params.manifestError) {
    throw new Error(params.manifestError);
  }
  const loadedById = new Map(
    params
      .getAllLoadedExtensions()
      .map((extension) => [extension.id, extension]),
  );
  const installed: TExtension[] = [];
  const alreadyPresent: string[] = [];
  const warnings: Array<{ code: string; error: string }> = [];
  const cwd = params.workspaceDir;
  const workspaceKey = canonicalizeWorkspacePath(cwd);
  // A rejected mismatched install must not discard a host-local workspace
  // selection that predated this sync. Capture the pre-sync bindings so the
  // rollback can restore them instead of unconditionally clearing.
  const startSnapshot = await params.extensionStore.readSnapshot();
  const rollbackMismatchedInstall = async (
    identity: ExtensionIdentity,
  ): Promise<void> => {
    const previous =
      startSnapshot.extensions[identity.id]?.workspaceOverrides[workspaceKey];
    if (previous === 'enabled' || previous === 'disabled') {
      await params.extensionStore.setWorkspaceActivation(
        identity,
        cwd,
        previous,
      );
    } else {
      await params.extensionStore.clearWorkspaceActivation(identity, cwd);
    }
  };
  let disabledCount = 0;
  let mismatch: Error | undefined;
  for (const [name, declaration] of Object.entries(
    params.manifest?.extensions ?? {},
  )) {
    if (declaration.enabled === false) {
      disabledCount++;
      continue;
    }
    const metadata = resolveDeclaredInstallMetadata(name, declaration, cwd);
    const expectedId = params.resolveExpectedId(name, metadata);
    let extension = loadedById.get(expectedId);
    if (extension) {
      if (extension.name.toLowerCase() !== name.toLowerCase()) {
        mismatch ??= new Error(
          `Integrity mismatch for "${name}": declared version "${declaration.versionKey}" resolved to extension "${extension.name}".`,
        );
        continue;
      }
      alreadyPresent.push(name);
    } else {
      const integrityError = new Error(
        `Integrity mismatch for "${name}": declared version "${declaration.versionKey}" resolved to a different artifact.`,
      );
      const matchesDeclaration = (identity: ExtensionIdentity) =>
        identity.id === expectedId &&
        identity.name.toLowerCase() === name.toLowerCase();
      try {
        extension = await params.install(
          { ...metadata, versionKey: undefined },
          (identity) => {
            if (!matchesDeclaration(identity)) throw integrityError;
          },
        );
      } catch (error) {
        if (error === integrityError) {
          mismatch ??= integrityError;
          continue;
        }
        const committed = params.extractCommittedWarnings(error);
        if (!committed) throw error;
        if (!matchesDeclaration(committed.identity)) {
          await rollbackMismatchedInstall(committed.identity);
          mismatch ??= integrityError;
          continue;
        }
        await params.extensionStore.markDeclarationOwned(
          committed.identity,
          cwd,
        );
        await params.extensionStore.clearWorkspaceActivation(
          committed.identity,
          cwd,
        );
        warnings.push(...committed.warnings);
        const committedExtension = params
          .getAllLoadedExtensions()
          .find((candidate) => candidate.id === expectedId);
        if (committedExtension) installed.push(committedExtension);
        continue;
      }
      if (!matchesDeclaration(extension)) {
        await rollbackMismatchedInstall(extension);
        mismatch ??= integrityError;
        continue;
      }
      installed.push(extension);
    }
    await params.extensionStore.markDeclarationOwned(extension, cwd);
    await params.extensionStore.clearWorkspaceActivation(extension, cwd);
  }
  if (mismatch) throw mismatch;
  return warnings.length > 0
    ? { installed, alreadyPresent, disabledCount, warnings }
    : { installed, alreadyPresent, disabledCount };
}

export function collectDeclaredExtensionIds(
  manifest: WorkspaceExtensionsManifest | null,
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
  ) => string,
): Set<string> | undefined {
  if (!manifest) return undefined;
  const ids = new Set(
    Object.entries(manifest.extensions).map(([name, declaration]) =>
      resolveId(name, declaration),
    ),
  );
  return ids.size > 0 ? ids : undefined;
}

export function findDeclaredExtensionNameById(
  workspaceDir: string,
  extensionName: string,
  extensionId: string,
  resolveId: (
    name: string,
    declaration: WorkspaceExtensionDeclaration,
    workspaceDir: string,
  ) => string,
): string | undefined {
  const declared = findWorkspaceExtensionDeclaration(
    readWorkspaceExtensionsManifest(workspaceDir).manifest,
    extensionName,
  );
  return declared &&
    resolveId(declared.name, declared.declaration, workspaceDir) === extensionId
    ? declared.name
    : undefined;
}

export function partitionWorkspaceActivationBatch(
  isWorkspaceTrusted: boolean,
  manifest: WorkspaceExtensionsManifest | null,
  names: readonly string[],
): { declaredNames: string[]; storeNames: string[] } {
  const declaredNames: string[] = [];
  const storeNames: string[] = [];
  for (const name of names) {
    const declared = isWorkspaceTrusted
      ? findWorkspaceExtensionDeclaration(manifest, name)?.name
      : undefined;
    if (declared) declaredNames.push(declared);
    else storeNames.push(name);
  }
  return { declaredNames, storeNames };
}

export async function applyWorkspaceOrStoreToggle(params: {
  name: string;
  workspaceScoped: boolean;
  enabled: boolean;
  currentDir: string;
  homedir: string;
  isWorkspaceTrusted: boolean;
  manifest: WorkspaceExtensionsManifest | null;
  extension: { id: string; name: string } | undefined;
  extensionStore: ExtensionStore;
  onManifestUpdated: (manifest: WorkspaceExtensionsManifest) => void;
}): Promise<ExtensionStoreSnapshot> {
  const targetName =
    params.extension?.name ??
    (params.workspaceScoped
      ? findWorkspaceExtensionDeclaration(params.manifest, params.name)?.name
      : undefined);
  if (!targetName) {
    throw new Error(`Extension with name ${params.name} does not exist.`);
  }
  if (params.workspaceScoped && params.isWorkspaceTrusted) {
    const updated = await setWorkspaceExtensionDeclarationEnabled(
      params.currentDir,
      targetName,
      params.enabled,
    );
    if (updated) {
      params.onManifestUpdated(updated);
      return await params.extensionStore.readSnapshot();
    }
  }
  if (!params.extension) {
    throw new Error(`Extension with name ${params.name} does not exist.`);
  }
  const identity = { id: params.extension.id, name: params.extension.name };
  const activation = params.enabled ? 'enabled' : 'disabled';
  return params.workspaceScoped
    ? await params.extensionStore.setWorkspaceActivation(
        identity,
        params.currentDir,
        activation,
      )
    : await params.extensionStore.setLegacyPathActivation(
        identity,
        params.homedir,
        activation,
      );
}

export function prepareWorkspaceInstallDeclaration(
  isWorkspaceTrusted: boolean,
  operation: 'install' | 'update' | 'uninstall',
  versionSlot: string | undefined,
  activation: InitialExtensionActivation & {
    declarationOwned?: boolean;
    skipManifestWrite?: boolean;
  },
  metadata: ExtensionInstallMetadata,
): {
  workspacePath: string;
  declaration: WorkspaceExtensionDeclaration;
} | null {
  if (operation !== 'install' || !versionSlot) return null;
  const workspaceInstall = buildWorkspaceInstallDeclaration(
    isWorkspaceTrusted,
    activation,
    metadata,
  );
  if (workspaceInstall) {
    const { filePath, error } = readWorkspaceExtensionsManifest(
      workspaceInstall.workspacePath,
    );
    if (error) throw new Error(`Cannot update ${filePath}: ${error}`);
  }
  return workspaceInstall;
}

export async function applyWorkspaceManifestBatchActivation(params: {
  isWorkspaceTrusted: boolean;
  manifest: WorkspaceExtensionsManifest | null;
  names: readonly string[];
  activation: WorkspaceActivation;
  workspacePath: string;
  extensionStore: ExtensionStore;
  resolveStoreIdentities: (names: readonly string[]) => ExtensionIdentity[];
  validateStoreName: (name: string) => void;
  removeEntry: (name: string) => Promise<ExtensionStoreSnapshot | null>;
  toggleEntry: (
    name: string,
    enabled: boolean,
  ) => Promise<ExtensionStoreSnapshot | null>;
}): Promise<{
  snapshot: ExtensionStoreSnapshot;
  updated: boolean;
  storeIdentities: ExtensionIdentity[];
}> {
  const { declaredNames, storeNames } = partitionWorkspaceActivationBatch(
    params.isWorkspaceTrusted,
    params.manifest,
    params.names,
  );
  const storeIdentities = storeNames.length
    ? params.resolveStoreIdentities(storeNames)
    : [];
  for (const identity of storeIdentities) {
    params.validateStoreName(identity.name);
  }
  // A mixed batch must fail before the first declaration is changed.
  // Inherit also clears store overrides after removing the declaration.
  if (storeIdentities.length > 0 || params.activation === 'inherit') {
    params.extensionStore.assertWritable();
  }
  let snapshot = await params.extensionStore.readSnapshot();
  for (const declaredName of declaredNames) {
    const next =
      params.activation === 'inherit'
        ? await params.removeEntry(declaredName)
        : await params.toggleEntry(
            declaredName,
            params.activation === 'enabled',
          );
    if (next) snapshot = next;
  }
  return { snapshot, updated: declaredNames.length > 0, storeIdentities };
}
