/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { MCPServerConfig } from '../config/mcp-server-config.js';
import { SubagentError } from '../subagents/types.js';
import { copyPortableHookMarker } from './agent-plugins-v1/hooks.js';
import {
  AGENT_PLUGIN_MANIFEST,
  getAgentPluginSchemaStatus,
} from './agent-plugins-v1/index.js';
import type { HookDefinition } from '../hooks/types.js';
import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';
import { resolveContainedExistingPath } from './agent-plugins-v1/paths.js';
import { getExtensionContextFileNames } from './context-files.js';
import type { Extension } from './extensionManager.js';
import type { ExtensionStoreSnapshot } from './extension-store.js';
import {
  EXTENSIONS_CONFIG_FILENAME,
  EXTENSION_SETTINGS_FILENAME,
  INSTALL_METADATA_FILENAME,
} from './variables.js';
import {
  getWorkspaceExtensionsManifestPath,
  type WorkspaceExtensionsManifest,
} from './workspace-extension-manifest.js';

const MAX_WATCHED_PATHS = 512;
const MAX_SUBRESOURCE_DEPTH = 3;
const SKIPPED_DIR_NAMES = new Set(['.git', 'node_modules']);

let extensionMutationEpoch = 0;

export function bumpExtensionMutationEpoch(): void {
  extensionMutationEpoch += 1;
}

function stampPathForFingerprint(
  target: string,
  followSymlinks = true,
): string {
  try {
    const stats = followSymlinks ? fs.statSync(target) : fs.lstatSync(target);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return '-';
  }
}

export interface ExtensionDirFingerprintParams {
  readonly configDir: string;
  readonly versionsDir: string;
  readonly workspaceDir: string;
  readonly isWorkspaceTrusted: boolean;
  readonly loadInstallMetadata: (
    extensionRoot: string,
  ) => ExtensionInstallMetadata | undefined;
}

export function computeExtensionDirFingerprint(
  params: ExtensionDirFingerprintParams,
): string {
  let entries: string[];
  try {
    entries = fs.readdirSync(params.configDir);
  } catch {
    return 'dir:-';
  }
  const stampExtensionRoot = (extensionRoot: string): string => {
    const installMetadata = params.loadInstallMetadata(extensionRoot);
    const effectiveRoot =
      installMetadata?.type === 'link' &&
      typeof installMetadata.source === 'string' &&
      installMetadata.source.length > 0
        ? installMetadata.source
        : extensionRoot;
    const manifestName =
      getAgentPluginSchemaStatus(effectiveRoot) === 'unrelated'
        ? EXTENSIONS_CONFIG_FILENAME
        : AGENT_PLUGIN_MANIFEST;
    let manifestPath = path.join(effectiveRoot, manifestName);
    let followManifestSymlink = true;
    if (manifestName === AGENT_PLUGIN_MANIFEST) {
      try {
        manifestPath = resolveContainedExistingPath(
          effectiveRoot,
          manifestPath,
        );
      } catch {
        followManifestSymlink = false;
      }
    }
    return stampPathForFingerprint(manifestPath, followManifestSymlink);
  };
  const parts: string[] = [];
  for (const entry of entries) {
    const stamp = stampExtensionRoot(path.join(params.configDir, entry));
    if (stamp === '-') continue;
    parts.push(`ext:${entry}:${stamp}`);
  }
  let versionedNames: string[] = [];
  try {
    versionedNames = fs.readdirSync(params.versionsDir);
  } catch {
    versionedNames = [];
  }
  for (const extName of versionedNames) {
    const extDir = path.join(params.versionsDir, extName);
    let slots: string[] = [];
    try {
      slots = fs.readdirSync(extDir);
    } catch {
      continue;
    }
    for (const slot of slots) {
      const stamp = stampExtensionRoot(path.join(extDir, slot));
      if (stamp === '-') continue;
      parts.push(`ver:${extName}/${slot}:${stamp}`);
    }
  }
  parts.push(
    `manifest:${params.isWorkspaceTrusted ? stampPathForFingerprint(getWorkspaceExtensionsManifestPath(params.workspaceDir), false) : 'untrusted'}`,
  );
  return parts.sort().join('|');
}

export function computeExtensionStoreFingerprint(
  configFilePath: string,
  storeDir: string,
): string {
  return [
    `enablement:${stampPathForFingerprint(configFilePath)}`,
    `state:${stampPathForFingerprint(path.join(storeDir, 'state.json'))}`,
  ].join('|');
}

export interface ExtensionManagerCacheSnapshot {
  readonly mutationEpoch: number;
  readonly workspaceDir: string;
  readonly configDir: string;
  readonly isWorkspaceTrusted: boolean;
  readonly locale: string | undefined;
  readonly enabledExtensionNamesOverride: readonly string[];
  readonly lastSourceFingerprint: string;
  readonly watchedStamps: ReadonlyArray<readonly [string, string]>;
  readonly extensions: readonly Extension[];
  readonly runtimeExtensionMcpServers: ReadonlyArray<
    readonly [number, Record<string, MCPServerConfig>]
  >;
  readonly storeSnapshot: ExtensionStoreSnapshot;
  readonly workspaceManifest: WorkspaceExtensionsManifest | null;
}

function statStamp(targetPath: string): string | undefined {
  try {
    const st = fs.statSync(targetPath, { bigint: true });
    if (typeof st.ctimeNs !== 'bigint') {
      return undefined;
    }
    return `${st.isDirectory() ? 'd' : 'f'}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    return undefined;
  }
}

function addWatchedPath(
  targetPath: string,
  stamps: Map<string, string>,
): boolean {
  const resolved = path.resolve(targetPath);
  if (stamps.has(resolved)) {
    return true;
  }
  if (stamps.size >= MAX_WATCHED_PATHS) {
    return false;
  }
  const value = statStamp(resolved);
  if (value === undefined) {
    return false;
  }
  stamps.set(resolved, value);
  return true;
}

function walkWatchedDirectory(
  dirPath: string,
  depth: number,
  stamps: Map<string, string>,
): boolean {
  if (!addWatchedPath(dirPath, stamps)) {
    return false;
  }
  if (stamps.get(path.resolve(dirPath)) === 'missing' || depth <= 0) {
    return true;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
  for (const entry of entries) {
    if (SKIPPED_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const childPath = path.join(dirPath, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      if (!walkWatchedDirectory(childPath, depth - 1, stamps)) {
        return false;
      }
    } else if (entry.isFile()) {
      if (!addWatchedPath(childPath, stamps)) {
        return false;
      }
    }
  }
  return true;
}

export function collectExtensionSubresourceStamps(
  extensions: readonly Extension[],
  extraWatchedPaths: readonly string[] = [],
): Array<[string, string]> | null {
  const stamps = new Map<string, string>();
  for (const extraPath of extraWatchedPaths) {
    if (!addWatchedPath(extraPath, stamps)) {
      return null;
    }
  }
  for (const extension of extensions) {
    const root = extension.path;
    if (!addWatchedPath(root, stamps)) {
      return null;
    }
    if (extension.installDir && extension.installDir !== root) {
      if (!addWatchedPath(extension.installDir, stamps)) {
        return null;
      }
    }
    if (extension.format === 'agent-plugins-v1') {
      for (const subDir of [
        'skills',
        'hooks',
        '.claude-plugin',
        '.cursor-plugin',
        '.qwen-plugin',
      ]) {
        if (
          !walkWatchedDirectory(
            path.join(root, subDir),
            MAX_SUBRESOURCE_DEPTH,
            stamps,
          )
        ) {
          return null;
        }
      }
      // `loadAgentPluginHooks()` reads the plugin-root hooks.json, not the
      // hooks/ directory, so an in-place edit there must invalidate too.
      for (const fileName of ['mcp.json', '.mcp.json', 'hooks.json']) {
        if (!addWatchedPath(path.join(root, fileName), stamps)) {
          return null;
        }
      }
      continue;
    }
    for (const subDir of [
      'commands',
      'skills',
      'agents',
      'workflows',
      'hooks',
    ]) {
      if (
        !walkWatchedDirectory(
          path.join(root, subDir),
          MAX_SUBRESOURCE_DEPTH,
          stamps,
        )
      ) {
        return null;
      }
    }
    if (typeof extension.config.hooks === 'string') {
      const hooksPath = path.isAbsolute(extension.config.hooks)
        ? extension.config.hooks
        : path.join(root, extension.config.hooks);
      if (!addWatchedPath(hooksPath, stamps)) {
        return null;
      }
    }
    const declaredWorkflows = Array.isArray(extension.config.workflows)
      ? extension.config.workflows
      : typeof extension.config.workflows === 'string'
        ? [extension.config.workflows]
        : [];
    for (const workflowEntry of declaredWorkflows) {
      // Mirror `declaredWorkflowCandidates()`: the loader ignores non-string
      // and blank entries, so stamping must not throw on them.
      if (
        typeof workflowEntry !== 'string' ||
        workflowEntry.trim().length === 0
      )
        continue;
      const workflowPath = path.isAbsolute(workflowEntry)
        ? workflowEntry
        : path.join(root, workflowEntry);
      if (!walkWatchedDirectory(workflowPath, MAX_SUBRESOURCE_DEPTH, stamps)) {
        return null;
      }
    }
    for (const contextFileName of getExtensionContextFileNames(extension)) {
      if (!addWatchedPath(path.join(root, contextFileName), stamps)) {
        return null;
      }
    }
    for (const contextFilePath of extension.contextFiles) {
      if (!addWatchedPath(contextFilePath, stamps)) {
        return null;
      }
    }
  }
  return [...stamps.entries()];
}

const ENV_REFERENCE = /\$(?:(\w+)|\{([^}]+)\})/g;
// Placeholders the loaders expand from plugin/session context, not process.env.
const NON_ENV_PLACEHOLDERS = new Set([
  'PLUGIN_ROOT',
  'PLUGIN_DATA',
  'EXTENSIONPATH',
  'SESSION_ID',
  'QWEN_CODE_SESSION_ID',
]);

/**
 * Manifest values are env-expanded once at load time, so a cached snapshot
 * would keep serving the expansion of whichever environment happened to be
 * active. File stamps cannot see that: an unset variable that later becomes
 * defined changes no watched file. Decline to cache such extensions.
 */
function declaresEnvironmentVariables(paths: readonly string[]): boolean {
  // Only string *values* are env-expanded; scanning raw text would flag JSON
  // keys such as "$schema".
  const visit = (value: unknown): boolean => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(ENV_REFERENCE)) {
        const name = match[1] ?? match[2] ?? '';
        if (!name) continue;
        if (NON_ENV_PLACEHOLDERS.has(name.toUpperCase())) continue;
        if (isInternalSecretEnvVar(name)) continue;
        return true;
      }
      return false;
    }
    if (Array.isArray(value)) return value.some(visit);
    if (value && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some(visit);
    }
    return false;
  };
  for (const file of paths) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (visit(parsed)) return true;
  }
  return false;
}

export function verifyExtensionWatchedStamps(
  stamps: ReadonlyArray<readonly [string, string]>,
): boolean {
  for (const [targetPath, expected] of stamps) {
    if (statStamp(targetPath) !== expected) {
      return false;
    }
  }
  return true;
}

export function cloneMcpServerConfig(server: MCPServerConfig): MCPServerConfig {
  const cloned = structuredClone(server);
  if (server instanceof MCPServerConfig) {
    Object.setPrototypeOf(cloned, MCPServerConfig.prototype);
  }
  return cloned;
}

export function cloneMcpServersMap(
  servers: Record<string, MCPServerConfig>,
): Record<string, MCPServerConfig> {
  const result: Record<string, MCPServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    result[name] = cloneMcpServerConfig(server);
  }
  return result;
}

function restorePortableHookMarkers(
  source: Extension['hooks'],
  target: Extension['hooks'],
): void {
  if (
    !source ||
    !target ||
    typeof source !== 'object' ||
    typeof target !== 'object'
  ) {
    return;
  }
  const sourceEvents = source as Record<string, HookDefinition[]>;
  const targetEvents = target as Record<string, HookDefinition[]>;
  for (const [event, definitions] of Object.entries(sourceEvents)) {
    const clonedDefinitions = targetEvents[event];
    if (!Array.isArray(definitions) || !Array.isArray(clonedDefinitions)) {
      continue;
    }
    definitions.forEach((definition, definitionIndex) => {
      const clonedDefinition = clonedDefinitions[definitionIndex];
      if (!clonedDefinition) return;
      definition.hooks?.forEach((hook, hookIndex) => {
        const clonedHook = clonedDefinition.hooks?.[hookIndex];
        if (clonedHook) copyPortableHookMarker(hook, clonedHook);
      });
    });
  }
}

export function cloneExtensionForSnapshot(extension: Extension): Extension {
  const { mcpServers, skills, agentExecutorRefusals, ...rest } = extension;
  const clonedRest = structuredClone(rest);
  const cloned: Extension = {
    ...clonedRest,
    ...(mcpServers !== undefined
      ? { mcpServers: cloneMcpServersMap(mcpServers) }
      : {}),
    ...(skills !== undefined
      ? {
          skills: skills.map(({ body, ...metadata }) => ({
            ...structuredClone(metadata),
            body,
          })),
        }
      : {}),
    ...(agentExecutorRefusals !== undefined
      ? {
          agentExecutorRefusals: new Map(
            [...agentExecutorRefusals.entries()].map(([name, error]) => [
              name,
              new SubagentError(error.message, error.code, error.subagentName),
            ]),
          ),
        }
      : {}),
  };
  restorePortableHookMarkers(extension.hooks, cloned.hooks);
  return cloned;
}

export interface ExtensionManagerSnapshotExportState {
  readonly cacheInitialized: boolean;
  readonly extensionCache: ReadonlyMap<string, Extension> | null;
  readonly storeSnapshot: ExtensionStoreSnapshot | undefined;
  readonly lastSourceFingerprint: string | undefined;
  readonly workspaceManifest: WorkspaceExtensionsManifest | null;
  readonly workspaceManifestError: string | undefined;
  readonly workspaceDir: string;
  readonly configDir: string;
  readonly configFilePath: string;
  readonly storeDir: string;
  readonly isWorkspaceTrusted: boolean;
  readonly locale: string | undefined;
  readonly enabledExtensionNamesOverride: readonly string[];
  readonly runtimeExtensionMcpServers: WeakMap<
    Extension,
    Record<string, MCPServerConfig>
  >;
  readonly getWorkspaceEnvFilePath: (
    extensionId: string,
    workspaceDir: string,
  ) => string;
  readonly getUserSettingsDirectory: (extensionName: string) => string;
}

export function exportExtensionManagerCacheSnapshot(
  state: ExtensionManagerSnapshotExportState,
): ExtensionManagerCacheSnapshot | null {
  if (
    !state.cacheInitialized ||
    !state.extensionCache ||
    !state.storeSnapshot ||
    state.lastSourceFingerprint === undefined ||
    state.workspaceManifestError !== undefined
  ) {
    return null;
  }
  const loaded = [...state.extensionCache.values()];
  const extraWatchedPaths: string[] = [
    state.configFilePath,
    path.join(state.storeDir, 'state.json'),
  ];
  if (state.isWorkspaceTrusted) {
    extraWatchedPaths.push(
      getWorkspaceExtensionsManifestPath(state.workspaceDir),
    );
  }
  for (const extension of loaded) {
    if (extension.skillsDiscoveryHasErrors) {
      return null;
    }
    if (
      declaresEnvironmentVariables([
        path.join(extension.path, EXTENSIONS_CONFIG_FILENAME),
        path.join(extension.path, AGENT_PLUGIN_MANIFEST),
        path.join(extension.path, 'mcp.json'),
        path.join(extension.path, '.mcp.json'),
      ])
    ) {
      return null;
    }
    extraWatchedPaths.push(
      path.join(extension.path, EXTENSIONS_CONFIG_FILENAME),
      path.join(extension.path, AGENT_PLUGIN_MANIFEST),
      path.join(
        extension.installDir ?? extension.path,
        INSTALL_METADATA_FILENAME,
      ),
    );
    if (
      extension.versionSlot &&
      state.isWorkspaceTrusted &&
      extension.config.mcpServers &&
      extension.config.settings?.length
    ) {
      // Keychain-backed secrets cannot be validated by filesystem stat alone.
      if (extension.config.settings.some((setting) => setting.sensitive)) {
        return null;
      }
      extraWatchedPaths.push(
        state.getWorkspaceEnvFilePath(extension.id, state.workspaceDir),
        path.join(
          state.getUserSettingsDirectory(extension.name),
          EXTENSION_SETTINGS_FILENAME,
        ),
      );
    }
  }
  const watchedStamps = collectExtensionSubresourceStamps(
    loaded,
    extraWatchedPaths,
  );
  if (!watchedStamps) {
    return null;
  }
  const clonedExtensions: Extension[] = [];
  const runtimeEntries: Array<[number, Record<string, MCPServerConfig>]> = [];
  for (let i = 0; i < loaded.length; i++) {
    const extension = loaded[i]!;
    clonedExtensions.push(cloneExtensionForSnapshot(extension));
    const runtimeServers = state.runtimeExtensionMcpServers.get(extension);
    if (runtimeServers) {
      runtimeEntries.push([i, cloneMcpServersMap(runtimeServers)]);
    }
  }
  return {
    mutationEpoch: extensionMutationEpoch,
    workspaceDir: path.resolve(state.workspaceDir),
    configDir: path.resolve(state.configDir),
    isWorkspaceTrusted: state.isWorkspaceTrusted,
    locale: state.locale,
    enabledExtensionNamesOverride: [...state.enabledExtensionNamesOverride],
    lastSourceFingerprint: state.lastSourceFingerprint,
    watchedStamps,
    extensions: clonedExtensions,
    runtimeExtensionMcpServers: runtimeEntries,
    storeSnapshot: structuredClone(state.storeSnapshot),
    workspaceManifest: structuredClone(state.workspaceManifest),
  };
}

export interface ExtensionManagerSnapshotHydrateTarget {
  readonly workspaceDir: string;
  readonly configDir: string;
  readonly isWorkspaceTrusted: boolean;
  readonly locale: string | undefined;
  readonly enabledExtensionNamesOverride: readonly string[];
  readonly getCurrentSourceFingerprint: () => string;
  readonly runtimeExtensionMcpServers: WeakMap<
    Extension,
    Record<string, MCPServerConfig>
  >;
  readonly commitHydratedState: (hydrated: {
    extensionCache: Map<string, Extension>;
    storeSnapshot: ExtensionStoreSnapshot;
    workspaceManifest: WorkspaceExtensionsManifest | null;
    lastSourceFingerprint: string;
  }) => void;
}

export function hydrateExtensionManagerFromCacheSnapshot(
  target: ExtensionManagerSnapshotHydrateTarget,
  snapshot: ExtensionManagerCacheSnapshot,
): boolean {
  if (
    snapshot.mutationEpoch !== extensionMutationEpoch ||
    snapshot.workspaceDir !== path.resolve(target.workspaceDir) ||
    snapshot.configDir !== path.resolve(target.configDir) ||
    snapshot.isWorkspaceTrusted !== target.isWorkspaceTrusted ||
    snapshot.locale !== target.locale ||
    snapshot.enabledExtensionNamesOverride.length !==
      target.enabledExtensionNamesOverride.length ||
    snapshot.enabledExtensionNamesOverride.some(
      (name, index) => name !== target.enabledExtensionNamesOverride[index],
    )
  ) {
    return false;
  }
  if (target.getCurrentSourceFingerprint() !== snapshot.lastSourceFingerprint) {
    return false;
  }
  if (!verifyExtensionWatchedStamps(snapshot.watchedStamps)) {
    return false;
  }

  const clonedExtensions = snapshot.extensions.map(cloneExtensionForSnapshot);
  const nextCache = new Map<string, Extension>();
  for (const extension of clonedExtensions) {
    nextCache.set(`${extension.name}\u0000${extension.id}`, extension);
  }
  for (const [index, runtimeServers] of snapshot.runtimeExtensionMcpServers) {
    const targetExtension = clonedExtensions[index];
    if (targetExtension) {
      target.runtimeExtensionMcpServers.set(
        targetExtension,
        cloneMcpServersMap(runtimeServers),
      );
    }
  }
  target.commitHydratedState({
    extensionCache: nextCache,
    storeSnapshot: structuredClone(snapshot.storeSnapshot),
    workspaceManifest: structuredClone(snapshot.workspaceManifest),
    lastSourceFingerprint: snapshot.lastSourceFingerprint,
  });
  return true;
}
