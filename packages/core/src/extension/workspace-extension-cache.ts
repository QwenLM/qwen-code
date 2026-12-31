/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { MCPServerConfig } from '../config/mcp-server-config.js';
import { SubagentError } from '../subagents/types.js';
import { cloneSkillConfig } from '../skills/bundled-skills-manifest.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';
import { copyPortableHookMarker } from './agent-plugins-v1/hooks.js';
import {
  AGENT_PLUGIN_MANIFEST,
  getAgentPluginSchemaStatus,
} from './agent-plugins-v1/index.js';
import { normalizeCommand } from './agent-plugins-v1/mcp.js';
import type { HookConfig } from '../hooks/types.js';
import { containsEnvReference } from '../config/workspace-env-references.js';
import {
  isPathWithin,
  resolveContainedExistingPath,
  resolveExistingPathPrefix,
} from './agent-plugins-v1/paths.js';
import { getExtensionContextFileNames } from './context-files.js';
import type { Extension } from './extensionManager.js';
import type { ExtensionStoreSnapshot } from './extension-store.js';
import { Override } from './override.js';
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
const MAX_STORE_STATE_BYTES = 4 * 1024 * 1024;
const SKIPPED_DIR_NAMES = new Set(['.git', 'node_modules']);
const FOLD_FS = process.platform === 'win32' || process.platform === 'darwin';

export interface WorkspaceScopedExtensionStoreInspection {
  readonly stateStamp: string;
  readonly enablementStamp: string;
  readonly inactivePrimaryDirs: ReadonlySet<string>;
  readonly inactiveVersionSlots: ReadonlySet<string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string');
}

function normalizeRulePath(workspacePath: string): string {
  let normalized = workspacePath.replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (!normalized.endsWith('/')) normalized = `${normalized}/`;
  return normalized;
}

function canonicalizeStorePath(targetPath: string): string | null {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? resolved : null;
  }
}

function sameWorkspacePath(
  candidateKey: string,
  wsResolved: string,
  wsCanon: string,
): boolean {
  if (!candidateKey || candidateKey.includes('\0')) return true;
  const eq = (a: string, b: string) =>
    FOLD_FS ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (eq(candidateKey, wsCanon) || eq(candidateKey, wsResolved)) return true;
  const candidateCanon = canonicalizeStorePath(candidateKey);
  if (candidateCanon === null) return true;
  return eq(candidateCanon, wsCanon);
}

function readBoundedStoreFile(
  filePath: string,
): { raw: Record<string, unknown>; stamp: string } | 'missing' | null {
  let fd: number;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : null;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > BigInt(MAX_STORE_STATE_BYTES)) return null;
    const buf = fs.readFileSync(fd);
    if (buf.byteLength > MAX_STORE_STATE_BYTES) return null;
    const parsed: unknown = JSON.parse(
      buf.toString('utf8').replace(/^\uFEFF/, ''),
    );
    if (!isPlainRecord(parsed)) return null;
    const stamp = `f:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    return { raw: parsed, stamp };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function enablementMapAffectsWorkspace(
  raw: Record<string, unknown>,
  ruleCandidates: readonly string[],
  pinnedLowerNames: ReadonlySet<string>,
  projectedPrimaryLowerNames?: ReadonlySet<string>,
): boolean {
  const seenLowerNames = new Set<string>();
  for (const [extName, entry] of Object.entries(raw)) {
    if (!isPlainRecord(entry) || !isStringArray(entry['overrides'])) {
      return true;
    }
    const lowerName = extName.toLowerCase();
    if (seenLowerNames.has(lowerName)) {
      return true;
    }
    seenLowerNames.add(lowerName);
    if (
      pinnedLowerNames.has(lowerName) &&
      !projectedPrimaryLowerNames?.has(lowerName)
    ) {
      return true;
    }
    let enabled = true;
    for (const rule of entry['overrides']) {
      const override = Override.fromFileRule(rule);
      if (ruleCandidates.some((c) => override.matchesPath(c))) {
        enabled = !override.isDisable;
      }
    }
    if (enabled) {
      return true;
    }
  }
  return false;
}

/**
 * Inspects global `extension-store/state.json` and `extension-enablement.json`
 * scoped to `workspaceDir`. Returns file stamps and the sets of on-disk
 * extensions already accounted for as inactive for `workspaceDir`, or `null`
 * (fail closed) whenever any entry affects `workspaceDir` or cannot be parsed.
 */
export function inspectWorkspaceScopedExtensionStore(params: {
  readonly statePath: string;
  readonly enablementPath: string;
  readonly workspaceDir: string;
  readonly pinnedLowerNames: ReadonlySet<string>;
}): WorkspaceScopedExtensionStoreInspection | null {
  const wsResolved = path.resolve(params.workspaceDir);
  const wsCanon = canonicalizeStorePath(wsResolved);
  if (wsCanon === null) return null;
  const ruleCandidates = [
    normalizeRulePath(wsResolved),
    normalizeRulePath(wsCanon),
  ];
  const inactivePrimaryDirs = new Set<string>();
  const inactivePrimaryLowerNames = new Set<string>();
  const inactiveVersionSlots = new Set<string>();

  const stateRead = readBoundedStoreFile(params.statePath);
  if (stateRead === null) return null;

  let stateLegacyProjectionHash: string | undefined;
  if (stateRead !== 'missing') {
    const { raw } = stateRead;
    if (raw['version'] !== 2) return null;
    if (typeof raw['legacyProjectionHash'] === 'string') {
      stateLegacyProjectionHash = raw['legacyProjectionHash'];
    }
    const extensions = raw['extensions'];
    const versioned = raw['versionedExtensions'];
    const remainder = raw['legacyProjectionRemainder'];
    if (!isPlainRecord(extensions)) return null;
    if (versioned !== undefined && !isPlainRecord(versioned)) return null;
    if (remainder !== undefined) {
      if (
        !isPlainRecord(remainder) ||
        enablementMapAffectsWorkspace(
          remainder,
          ruleCandidates,
          params.pinnedLowerNames,
        )
      ) {
        return null;
      }
    }

    const inspectPolicies = (
      map: Record<string, unknown>,
      isVersionedMap: boolean,
    ): boolean => {
      for (const policy of Object.values(map)) {
        if (!isPlainRecord(policy)) return false;
        const name = policy['name'];
        const defaultActivation = policy['defaultActivation'];
        const overrides = policy['workspaceOverrides'];
        const legacyPathRules = policy['legacyPathRules'];
        const skillOverrides = policy['skillWorkspaceOverrides'];
        const artifactDirectory = policy['artifactDirectory'];
        const versionSlot = policy['versionSlot'];
        if (
          typeof name !== 'string' ||
          !name ||
          (defaultActivation !== 'enabled' &&
            defaultActivation !== 'disabled') ||
          !isPlainRecord(overrides) ||
          !Object.values(overrides).every(
            (v) => v === 'enabled' || v === 'disabled' || v === 'inherit',
          ) ||
          (legacyPathRules !== undefined && !isStringArray(legacyPathRules)) ||
          (skillOverrides !== undefined && !isPlainRecord(skillOverrides)) ||
          (artifactDirectory !== undefined &&
            (typeof artifactDirectory !== 'string' || !artifactDirectory)) ||
          (versionSlot !== undefined &&
            (typeof versionSlot !== 'string' || !versionSlot)) ||
          (isVersionedMap && typeof versionSlot !== 'string')
        ) {
          return false;
        }
        if (defaultActivation === 'enabled') return false;
        if (
          Object.keys(overrides).some((k) =>
            sameWorkspacePath(k, wsResolved, wsCanon),
          )
        ) {
          return false;
        }
        if (
          skillOverrides !== undefined &&
          Object.keys(skillOverrides).some((k) =>
            sameWorkspacePath(k, wsResolved, wsCanon),
          )
        ) {
          return false;
        }
        if (
          legacyPathRules !== undefined &&
          legacyPathRules.some((rule) => {
            const ov = Override.fromFileRule(rule);
            return ruleCandidates.some((c) => ov.matchesPath(c));
          })
        ) {
          return false;
        }
        const isVersioned = isVersionedMap || versionSlot !== undefined;
        if (
          !isVersioned &&
          params.pinnedLowerNames.has(name.toLowerCase()) &&
          !Object.values(overrides).some((v) => v === 'enabled')
        ) {
          return false;
        }
        if (isVersioned) {
          inactiveVersionSlots.add(
            `${artifactDirectory ?? name}/${versionSlot}`,
          );
        } else {
          inactivePrimaryDirs.add(artifactDirectory ?? name);
          inactivePrimaryLowerNames.add(name.toLowerCase());
        }
      }
      return true;
    };

    if (!inspectPolicies(extensions, false)) return null;
    if (versioned !== undefined && !inspectPolicies(versioned, true)) {
      return null;
    }
  }

  const enRead = readBoundedStoreFile(params.enablementPath);
  if (enRead === null) return null;
  if (enRead !== 'missing') {
    const matchesStateProjection =
      stateLegacyProjectionHash !== undefined &&
      createHash('sha256').update(JSON.stringify(enRead.raw)).digest('hex') ===
        stateLegacyProjectionHash;
    if (
      enablementMapAffectsWorkspace(
        enRead.raw,
        ruleCandidates,
        params.pinnedLowerNames,
        matchesStateProjection ? inactivePrimaryLowerNames : undefined,
      )
    ) {
      return null;
    }
  }

  return {
    stateStamp: stateRead === 'missing' ? 'missing' : stateRead.stamp,
    enablementStamp: enRead === 'missing' ? 'missing' : enRead.stamp,
    inactivePrimaryDirs,
    inactiveVersionSlots,
  };
}

function extractFingerprintEntryName(
  part: string,
  prefix: 'ext:' | 'ver:',
): string | null {
  const body = part.slice(prefix.length);
  const sizeSep = body.lastIndexOf(':');
  if (sizeSep <= 0) return null;
  const mtimeSep = body.lastIndexOf(':', sizeSep - 1);
  if (mtimeSep <= 0) return null;
  return body.slice(0, mtimeSep);
}

let extensionMutationEpoch = 0;

export function bumpExtensionMutationEpoch(): void {
  extensionMutationEpoch += 1;
}

export function getExtensionMutationEpoch(): number {
  return extensionMutationEpoch;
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

/**
 * Fingerprints which extension directories exist (install / uninstall) and
 * each manifest's mtime and size (in-place edits).
 *
 * A pure function of on-disk state, deliberately independent of the current
 * cache, so the same disk yields the same value before and after a refresh.
 * A refresh never writes these paths, which is what makes it safe to commit
 * the pre-load value — see `refreshCacheWithSnapshot`.
 *
 * Deliberately cheap: one `readdir`, one manifest `stat` per entry, and a
 * sidecar read for linked entries, where `refreshCache()` parses every
 * manifest and re-lists every extension skill directory. That difference is
 * what lets a status read stay self-healing without becoming a directory
 * scan.
 *
 * mtime-and-size is the usual stat-based approximation, so an edit that
 * preserves both is not detected. That is acceptable here: this is only the
 * out-of-band safety net — mutations made through the daemon invalidate
 * explicitly and never rely on it.
 */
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
    // Entries with no manifest are not extensions — notably the enablement
    // file, which lives in this directory and is created lazily by the store.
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
  // Sorted so directory iteration order cannot make an unchanged set look
  // moved.
  return parts.sort().join('|');
}

/**
 * Fingerprints the enablement file and the store's activation state — where
 * `enable` / `disable` land.
 *
 * Unlike the directory part this is stamped *after* a refresh, because a
 * refresh writes the store itself. That is safe: store mutations hold the
 * store lock, so no external write can interleave with the refresh and be
 * masked by the post-load stamp.
 */
export function computeExtensionStoreFingerprint(
  configFilePath: string,
  storeDir: string,
): string {
  return [
    `enablement:${stampPathForFingerprint(configFilePath)}`,
    `state:${stampPathForFingerprint(path.join(storeDir, 'state.json'))}`,
  ].join('|');
}

export interface CompiledCatalogSourceBaseline {
  readonly rev: string;
  readonly mutationEpoch: number;
  readonly watchedStamps: ReadonlyArray<readonly [string, string]>;
  readonly versionsDir: string;
  readonly workspaceDir: string;
  readonly storeStatePath: string;
  readonly enablementPath: string;
  readonly pinnedLowerNames: readonly string[];
}

export type ExtensionSourceBaseline = string | CompiledCatalogSourceBaseline;

export function isExtensionSourcesUnchanged(
  baseline: ExtensionSourceBaseline | undefined,
  currentSourceFingerprint: string,
): boolean {
  if (baseline === undefined) return false;
  if (typeof baseline === 'string') {
    return baseline === currentSourceFingerprint;
  }
  if (baseline.mutationEpoch !== extensionMutationEpoch) {
    return false;
  }
  const sep = currentSourceFingerprint.indexOf('||');
  const dir =
    sep === -1
      ? currentSourceFingerprint
      : currentSourceFingerprint.slice(0, sep);
  const dirHasNoExtensions =
    dir === 'dir:-' || dir === 'manifest:-' || dir === 'manifest:untrusted';

  if (
    verifyExtensionWatchedStamps(baseline.watchedStamps) &&
    dirHasNoExtensions
  ) {
    if (dir !== 'dir:-') return true;
    try {
      if (fs.readdirSync(baseline.versionsDir).length === 0) return true;
    } catch {
      return true;
    }
  }

  const storePaths = new Set([
    path.resolve(baseline.storeStatePath),
    path.resolve(baseline.enablementPath),
  ]);
  for (const [targetPath, expected] of baseline.watchedStamps) {
    if (storePaths.has(path.resolve(targetPath))) continue;
    if (statExtensionWatchPath(targetPath) !== expected) {
      return false;
    }
  }

  const inspection = inspectWorkspaceScopedExtensionStore({
    statePath: baseline.storeStatePath,
    enablementPath: baseline.enablementPath,
    workspaceDir: baseline.workspaceDir,
    pinnedLowerNames: new Set(baseline.pinnedLowerNames),
  });
  if (!inspection) return false;

  if (dir === 'dir:-') {
    try {
      for (const extName of fs.readdirSync(baseline.versionsDir)) {
        const extDir = path.join(baseline.versionsDir, extName);
        let slots: string[];
        try {
          slots = fs.readdirSync(extDir);
        } catch {
          continue;
        }
        for (const slot of slots) {
          try {
            if (!fs.statSync(path.join(extDir, slot)).isDirectory()) continue;
          } catch {
            continue;
          }
          if (!inspection.inactiveVersionSlots.has(`${extName}/${slot}`)) {
            return false;
          }
        }
      }
    } catch {
      // Missing or unreadable versionsDir means no versioned extensions on disk.
    }
    return true;
  }

  for (const part of dir.split('|')) {
    if (part === 'manifest:-' || part === 'manifest:untrusted') continue;
    if (part.startsWith('ext:')) {
      const entry = extractFingerprintEntryName(part, 'ext:');
      if (!entry || !inspection.inactivePrimaryDirs.has(entry)) {
        return false;
      }
      continue;
    }
    if (part.startsWith('ver:')) {
      const versionKey = extractFingerprintEntryName(part, 'ver:');
      if (!versionKey || !inspection.inactiveVersionSlots.has(versionKey)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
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
  readonly compiledCatalog?: {
    readonly rev: string;
  };
}

export function statExtensionWatchPath(targetPath: string): string | undefined {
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
  const value = statExtensionWatchPath(resolved);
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
  const resolved = path.resolve(dirPath);
  if (stamps.get(resolved) === 'missing') {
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
      // The loaders glob these trees without this exclusion, so declining the
      // snapshot is safer than silently missing changes inside them.
      return false;
    }
    const childPath = path.join(dirPath, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      // The loaders glob these trees recursively; a nested directory below the
      // stamping depth can change without moving any stamped entry, so decline
      // instead of publishing a snapshot that cannot observe it.
      if (depth <= 0) {
        return false;
      }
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
      if (!watchPortableHookExecutables(root, stamps)) {
        return null;
      }
      if (!watchPortableMcpPaths(root, stamps)) {
        return null;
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

/**
 * Records the resolved executable paths referenced by a plugin's hooks.json,
 * including ones that do not exist yet: `loadAgentPluginHooks()` skips a
 * handler whose executable is missing, so creating the file later must
 * invalidate the cached extension.
 */
function watchPortableHookExecutables(
  root: string,
  stamps: Map<string, string>,
): boolean {
  const hooksPath = path.join(root, 'hooks.json');
  const { text, decline } = readRegularContainedText(hooksPath, root);
  if (decline) return false;
  if (text === undefined) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== 'object') return true;
  const hooks = (parsed as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== 'object') return true;
  for (const entries of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const candidates: unknown[] = [(entry as { command?: unknown }).command];
      const nested = (entry as { hooks?: unknown }).hooks;
      if (Array.isArray(nested)) {
        for (const inner of nested) {
          if (inner && typeof inner === 'object') {
            candidates.push((inner as { command?: unknown }).command);
          }
        }
      }
      for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        let normalized: string;
        try {
          normalized = normalizeCommand(candidate, root);
        } catch {
          // Only `./` candidates can later become loadable through a symlink
          // retarget; permanently invalid spellings can be skipped safely.
          if (candidate.startsWith('./') && !candidate.includes('\\')) {
            return false;
          }
          continue;
        }
        if (!path.isAbsolute(normalized)) continue;
        if (candidate.startsWith('./') && !candidate.includes('\\')) {
          if (!addWatchedPath(path.resolve(root, candidate.slice(2)), stamps)) {
            return false;
          }
        }
        if (!addWatchedPath(normalized, stamps)) return false;
      }
    }
  }
  return true;
}

function portablePluginDataMatches(
  extension: Extension,
  pluginDataBaseDir: string,
): boolean {
  if (extension.format !== 'agent-plugins-v1') return true;
  const expectedDataRoots = new Set<string>();
  for (const server of Object.values(extension.config.mcpServers ?? {})) {
    if (typeof server.command !== 'string' || server.command.length === 0) {
      continue;
    }
    const pluginData = server.env?.['PLUGIN_DATA'];
    if (typeof pluginData !== 'string' || pluginData.length === 0) {
      return false;
    }
    expectedDataRoots.add(pluginData);
  }
  if (expectedDataRoots.size === 0) return true;
  const currentDataRoot = path.join(
    pluginDataBaseDir,
    'plugin-data',
    'agent-plugins',
    extension.id,
  );
  try {
    const stat = fs.statSync(currentDataRoot);
    if (!stat.isDirectory()) return false;
    const resolved = fs.realpathSync.native(currentDataRoot);
    return [...expectedDataRoots].every((root) => root === resolved);
  } catch {
    return false;
  }
}

function watchPortableMcpPaths(
  root: string,
  stamps: Map<string, string>,
): boolean {
  const mcpPath = path.join(root, 'mcp.json');
  const { text, decline } = readRegularContainedText(mcpPath, root);
  if (decline) return false;
  if (text === undefined) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== 'object') return true;
  const servers = (parsed as { mcpServers?: unknown }).mcpServers;
  if (!servers || typeof servers !== 'object') return true;
  const rootResolved = path.resolve(root);
  const addDeclaredPath = (target: string): boolean => {
    const resolved = path.resolve(target);
    const rel = path.relative(rootResolved, resolved);
    if (
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      return true;
    }
    return addWatchedPath(resolved, stamps);
  };
  for (const server of Object.values(servers)) {
    if (!server || typeof server !== 'object') continue;
    const { command, cwd } = server as { command?: unknown; cwd?: unknown };
    if (
      typeof command === 'string' &&
      command.startsWith('./') &&
      !command.includes('\\')
    ) {
      if (!addDeclaredPath(path.resolve(root, command.slice(2)))) {
        return false;
      }
    }
    if (typeof cwd === 'string') {
      if (cwd.includes('${PLUGIN_DATA}')) {
        // A normal load creates/realpaths the data directory; file-stat
        // snapshots cannot track removal or symlink retargeting under it.
        return false;
      }
      const expanded = cwd.replaceAll('${PLUGIN_ROOT}', root);
      let target: string | undefined;
      if (expanded === './') {
        target = root;
      } else if (expanded.startsWith('./')) {
        target = path.resolve(root, expanded.slice(2));
      } else if (path.isAbsolute(expanded)) {
        target = expanded;
      }
      if (target !== undefined && !addDeclaredPath(target)) {
        return false;
      }
    }
  }
  return true;
}

function portableMcpResolutionMatches(
  root: string,
  expectedServers: Record<string, MCPServerConfig> | undefined,
): boolean {
  const expectedStdio = new Map(
    Object.entries(expectedServers ?? {}).filter(
      ([, server]) =>
        typeof server.command === 'string' && server.command.length > 0,
    ),
  );
  const mcpPath = path.join(root, 'mcp.json');
  const { text, decline } = readRegularContainedText(mcpPath, root);
  if (decline) return false;
  if (text === undefined) return expectedStdio.size === 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return expectedStdio.size === 0;
  }
  const declarations =
    parsed && typeof parsed === 'object'
      ? (parsed as { mcpServers?: unknown }).mcpServers
      : undefined;
  if (!declarations || typeof declarations !== 'object') {
    return expectedStdio.size === 0;
  }
  let rootReal: string;
  try {
    rootReal = fs.realpathSync.native(root);
  } catch {
    return false;
  }
  const resolvedRoot = resolveExistingPathPrefix(rootReal);
  const seen = new Set<string>();
  for (const [name, rawDeclaration] of Object.entries(
    declarations as Record<string, unknown>,
  )) {
    if (!rawDeclaration || typeof rawDeclaration !== 'object') continue;
    const rawType = (rawDeclaration as { type?: unknown }).type;
    if (rawType !== 'stdio') continue;
    const { command, cwd } = rawDeclaration as {
      command?: unknown;
      cwd?: unknown;
    };
    if (typeof command !== 'string' || command.length === 0) continue;
    const rawArgs = (rawDeclaration as { args?: unknown }).args;
    if (
      rawArgs !== undefined &&
      rawArgs !== null &&
      (!Array.isArray(rawArgs) ||
        rawArgs.some((arg) => typeof arg !== 'string'))
    ) {
      continue;
    }
    const rawEnv = (rawDeclaration as { env?: unknown }).env;
    if (
      rawEnv !== undefined &&
      rawEnv !== null &&
      (typeof rawEnv !== 'object' ||
        Array.isArray(rawEnv) ||
        Object.values(rawEnv as Record<string, unknown>).some(
          (value) => typeof value !== 'string',
        ))
    ) {
      continue;
    }
    if (cwd !== undefined && cwd !== null && typeof cwd !== 'string') continue;
    let resolvedCommand: string;
    try {
      resolvedCommand = normalizeCommand(command, rootReal);
    } catch {
      continue;
    }
    const declaredCwd = typeof cwd === 'string' ? cwd : '${PLUGIN_ROOT}';
    if (declaredCwd.includes('${PLUGIN_DATA}')) return false;
    if (
      !(
        declaredCwd === './' ||
        declaredCwd.startsWith('./') ||
        declaredCwd === '${PLUGIN_ROOT}' ||
        declaredCwd.startsWith('${PLUGIN_ROOT}/')
      )
    ) {
      continue;
    }
    const expandedCwd = declaredCwd.replaceAll('${PLUGIN_ROOT}', rootReal);
    let resolvedCwd: string;
    try {
      const expandedPath = path.isAbsolute(expandedCwd)
        ? expandedCwd
        : path.resolve(resolvedRoot, expandedCwd);
      resolvedCwd = resolveExistingPathPrefix(expandedPath);
      if (!isPathWithin(resolvedRoot, resolvedCwd)) continue;
    } catch {
      continue;
    }
    const expected = expectedStdio.get(name);
    if (!expected) return false;
    if (resolvedCommand !== expected.command) return false;
    if (resolvedCwd !== expected.cwd) return false;
    seen.add(name);
  }
  return seen.size === expectedStdio.size;
}

// Exact braced placeholders each loader substitutes itself before env expansion.
const AGENT_PLUGIN_PLACEHOLDERS = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);
const NATIVE_MANIFEST_PLACEHOLDERS = new Set([
  'extensionPath',
  'CLAUDE_PLUGIN_ROOT',
  'workspacePath',
  'pathSeparator',
  '/',
]);

/**
 * Manifest values are env-expanded once at load time, so a cached snapshot
 * would keep serving the expansion of whichever environment happened to be
 * active. File stamps cannot see that: an unset variable that later becomes
 * defined changes no watched file. Decline to cache such extensions.
 */
function readRegularContainedText(
  filePath: string,
  root: string,
): { text?: string; decline: boolean } {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return { decline: true };
    const realFile = fs.realpathSync.native(filePath);
    const realRoot = fs.realpathSync.native(root);
    if (
      realFile !== realRoot &&
      !realFile.startsWith(`${realRoot}${path.sep}`)
    ) {
      return { decline: true };
    }
    return { text: fs.readFileSync(filePath, 'utf8'), decline: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { decline: code !== 'ENOENT' && code !== 'ENOTDIR' };
  }
}

function declaresEnvironmentVariables(
  format: Extension['format'],
  paths: readonly string[],
  root: string,
): boolean {
  const placeholders =
    format === 'agent-plugins-v1'
      ? AGENT_PLUGIN_PLACEHOLDERS
      : NATIVE_MANIFEST_PLACEHOLDERS;
  for (const file of paths) {
    const { text, decline } = readRegularContainedText(file, root);
    if (decline) return true;
    if (text === undefined) continue;
    let parsed: unknown;
    try {
      // Match the loader's UTF-8 BOM handling; an unparseable file we cannot
      // inspect must fail closed rather than exempting env references.
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      return true;
    }
    if (containsEnvReference(parsed, placeholders)) return true;
  }
  return false;
}

/**
 * The pre-load baseline only walks the extension root, so a subresource path
 * declared outside it can change between the load and the export stamp
 * without being noticed — the snapshot would then serve the old content under
 * the new stamp forever. Decline to cache such extensions.
 */
function declaresSubresourcesOutsideRoot(extension: Extension): boolean {
  // Exactly the tree the pre-load baseline walks.
  const root = path.resolve(extension.path);
  const candidates: string[] = [];
  const collect = (value: unknown, honorAbsolute: boolean): void => {
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (typeof entry !== 'string' || entry.trim().length === 0) continue;
      candidates.push(
        honorAbsolute && path.isAbsolute(entry)
          ? entry
          : path.join(extension.path, entry),
      );
    }
  };
  collect(extension.config.hooks, true);
  collect(extension.config.workflows, true);
  // Context file names are always joined onto the root, even when absolute.
  collect(extension.config.contextFileName, false);
  return candidates.some((entry) => {
    const resolved = path.resolve(entry);
    return resolved !== root && !resolved.startsWith(root + path.sep);
  });
}

export function verifyExtensionWatchedStamps(
  stamps: ReadonlyArray<readonly [string, string]>,
): boolean {
  for (const [targetPath, expected] of stamps) {
    if (statExtensionWatchPath(targetPath) !== expected) {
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
  // Object.fromEntries defines own properties, so a server literally named
  // `__proto__` stays an enumerable entry instead of mutating the prototype.
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      cloneMcpServerConfig(server),
    ]),
  );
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
  const sourceEvents = source as Record<string, unknown>;
  const targetEvents = target as Record<string, unknown>;
  for (const [event, definitions] of Object.entries(sourceEvents)) {
    const clonedDefinitions = targetEvents[event];
    if (!Array.isArray(definitions) || !Array.isArray(clonedDefinitions)) {
      continue;
    }
    definitions.forEach((definition, definitionIndex) => {
      const clonedDefinition = clonedDefinitions[definitionIndex];
      if (
        !definition ||
        typeof definition !== 'object' ||
        !clonedDefinition ||
        typeof clonedDefinition !== 'object'
      ) {
        return;
      }
      const sourceHooks = (definition as { hooks?: unknown }).hooks;
      const clonedHooks = (clonedDefinition as { hooks?: unknown }).hooks;
      if (!Array.isArray(sourceHooks) || !Array.isArray(clonedHooks)) return;
      sourceHooks.forEach((hook, hookIndex) => {
        const clonedHook = clonedHooks[hookIndex];
        if (
          hook &&
          typeof hook === 'object' &&
          clonedHook &&
          typeof clonedHook === 'object'
        ) {
          copyPortableHookMarker(hook as HookConfig, clonedHook as HookConfig);
        }
      });
    });
  }
}

/**
 * Pre-load baseline for one extension, built from the same subresource
 * collector the export stamps with. Walking the whole extension root instead
 * would stat unrelated packaged assets, exhaust the watched-path budget, and
 * disable reuse for the entire workspace.
 */
export function captureExtensionPreLoadStamps(
  extension: Extension,
  extraPaths: readonly string[] = [],
): Map<string, string> | null {
  const entries = collectExtensionSubresourceStamps([extension], extraPaths);
  return entries ? new Map(entries) : null;
}

/** Stamps known files (plugin `mcp.json`, extension settings) before they are read. */
export function capturePreLoadFileStamps(
  paths: readonly string[],
): Map<string, string> | null {
  const stamps = new Map<string, string>();
  for (const targetPath of paths) {
    if (!addWatchedPath(targetPath, stamps)) return null;
  }
  return stamps;
}

/**
 * Combines baseline samples taken at different moments during the load. A
 * path present in both must be unchanged, otherwise the bytes the load read
 * cannot be tied to the stamp the export would record. `undefined` means no
 * earlier sample was taken.
 */
export function mergePreLoadStamps(
  earlier: ReadonlyMap<string, string> | null | undefined,
  later: ReadonlyMap<string, string> | null,
): Map<string, string> | null {
  if (earlier === undefined) return later ? new Map(later) : null;
  if (earlier === null || later === null) return null;
  const merged = new Map(earlier);
  for (const [watchedPath, stamp] of later) {
    const existing = merged.get(watchedPath);
    if (existing !== undefined && existing !== stamp) return null;
    merged.set(watchedPath, stamp);
  }
  return merged;
}

export function capturePluginMcpPreLoadStamps(
  pluginRoot: string,
): Map<string, string> | null {
  return capturePreLoadFileStamps([path.join(pluginRoot, 'mcp.json')]);
}

export function captureExtensionLoadBaseline(
  extension: Extension,
  earlier: ReadonlyMap<string, string> | null | undefined,
): Map<string, string> | null {
  return mergePreLoadStamps(
    earlier,
    captureExtensionPreLoadStamps(extension, [
      path.join(extension.path, EXTENSIONS_CONFIG_FILENAME),
      path.join(extension.path, AGENT_PLUGIN_MANIFEST),
      path.join(
        extension.installDir ?? extension.path,
        INSTALL_METADATA_FILENAME,
      ),
    ]),
  );
}

export function captureExtensionSettingsBaseline(
  earlier: ReadonlyMap<string, string> | null | undefined,
  workspaceEnvFilePath: string,
  userSettingsDir: string,
): Map<string, string> | null {
  return mergePreLoadStamps(
    earlier,
    capturePreLoadFileStamps([
      workspaceEnvFilePath,
      path.join(userSettingsDir, EXTENSION_SETTINGS_FILENAME),
    ]),
  );
}

export function watchedStampsStableSincePreLoad(
  rootDir: string,
  watchedStamps: ReadonlyArray<readonly [string, string]>,
  preLoadStamps: ReadonlyMap<string, string> | null | undefined,
): boolean {
  if (!preLoadStamps) return false;
  const root = path.resolve(rootDir);
  const prefix = root + path.sep;
  for (const [watchedPath, stamp] of watchedStamps) {
    // Manager-level files outside the root (store state, enablement) are
    // written by the refresh itself; only baseline-sampled paths are compared.
    const outsideRoot = watchedPath !== root && !watchedPath.startsWith(prefix);
    if (outsideRoot && !preLoadStamps.has(watchedPath)) continue;
    if (stamp === 'missing' && !preLoadStamps.has(watchedPath)) continue;
    if (preLoadStamps.get(watchedPath) !== stamp) return false;
  }
  return true;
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
          skills: skills.map(cloneSkillConfig),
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
  // Only Agent Plugins attach the portable marker; native Qwen hooks can hold
  // arbitrary shapes (a string or string[]), which must stay untouched.
  if (extension.format === 'agent-plugins-v1') {
    restorePortableHookMarkers(extension.hooks, cloned.hooks);
  }
  return cloned;
}

export interface ExtensionManagerSnapshotExportState {
  readonly cacheInitialized: boolean;
  readonly extensionCache: ReadonlyMap<string, Extension> | null;
  readonly storeSnapshot: ExtensionStoreSnapshot | undefined;
  readonly lastSourceFingerprint: ExtensionSourceBaseline | undefined;
  readonly workspaceManifest: WorkspaceExtensionsManifest | null;
  readonly workspaceManifestError: string | undefined;
  readonly workspaceDir: string;
  readonly configDir: string;
  readonly configFilePath: string;
  readonly storeDir: string;
  readonly pluginDataBaseDir?: string;
  readonly isWorkspaceTrusted: boolean;
  readonly locale: string | undefined;
  readonly enabledExtensionNamesOverride: readonly string[];
  readonly runtimeExtensionMcpServers: WeakMap<
    Extension,
    Record<string, MCPServerConfig>
  >;
  readonly preLoadStamps?: WeakMap<
    Extension,
    ReadonlyMap<string, string> | null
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
    typeof state.lastSourceFingerprint !== 'string' ||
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
    if (declaresSubresourcesOutsideRoot(extension)) {
      return null;
    }
    if (
      declaresEnvironmentVariables(
        extension.format,
        extension.format === 'agent-plugins-v1'
          ? [
              path.join(extension.path, AGENT_PLUGIN_MANIFEST),
              path.join(extension.path, 'mcp.json'),
              path.join(extension.path, '.mcp.json'),
            ]
          : [path.join(extension.path, EXTENSIONS_CONFIG_FILENAME)],
        extension.path,
      )
    ) {
      return null;
    }
    if (
      extension.format === 'agent-plugins-v1' &&
      (!portableMcpResolutionMatches(
        extension.path,
        extension.config.mcpServers,
      ) ||
        !portablePluginDataMatches(
          extension,
          state.pluginDataBaseDir ?? state.storeDir,
        ))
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
  for (const extension of loaded) {
    const preLoad = state.preLoadStamps?.get(extension);
    if (
      !watchedStampsStableSincePreLoad(extension.path, watchedStamps, preLoad)
    ) {
      return null;
    }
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
  readonly storeDir: string;
  readonly pluginDataBaseDir?: string;
  readonly versionsDir?: string;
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
    lastSourceFingerprint: ExtensionSourceBaseline;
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
  if (
    !snapshot.compiledCatalog &&
    target.getCurrentSourceFingerprint() !== snapshot.lastSourceFingerprint
  ) {
    return false;
  }
  if (!verifyExtensionWatchedStamps(snapshot.watchedStamps)) {
    return false;
  }
  for (const extension of snapshot.extensions) {
    if (
      extension.format === 'agent-plugins-v1' &&
      (!portableMcpResolutionMatches(
        extension.path,
        extension.config.mcpServers,
      ) ||
        !portablePluginDataMatches(
          extension,
          target.pluginDataBaseDir ?? target.storeDir,
        ) ||
        !watchPortableHookExecutables(extension.path, new Map()))
    ) {
      return false;
    }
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
    lastSourceFingerprint: snapshot.compiledCatalog
      ? {
          rev: snapshot.compiledCatalog.rev,
          mutationEpoch: snapshot.mutationEpoch,
          watchedStamps: snapshot.watchedStamps.map(
            ([targetPath, stamp]) => [targetPath, stamp] as const,
          ),
          versionsDir:
            target.versionsDir ??
            path.join(path.dirname(target.configDir), 'extension-versions'),
          workspaceDir: path.resolve(target.workspaceDir),
          storeStatePath: path.join(target.storeDir, 'state.json'),
          enablementPath: path.join(
            target.configDir,
            'extension-enablement.json',
          ),
          pinnedLowerNames: snapshot.extensions.map((ext) =>
            ext.name.toLowerCase(),
          ),
        }
      : snapshot.lastSourceFingerprint,
  });
  return true;
}
