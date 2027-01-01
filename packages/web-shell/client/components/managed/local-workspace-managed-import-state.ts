/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedAgentWorkspace } from './managed-agent-provider';

const STORAGE_PREFIX = 'qwen-web-shell:managed-local-import:v1:';

export interface StoredManagedImportLink {
  workspaceId: string;
  displayName: string;
  importedAt: string;
}

type ImportLinkMap = Record<string, StoredManagedImportLink>;
type WorkspaceRefreshListener = (restoredWorkspaceId?: string) => void;
type WorkspaceRemovalListener = (removedWorkspaceId?: string) => void;
const refreshListeners = new Map<string, Set<WorkspaceRefreshListener>>();
const removalListeners = new Map<string, Set<WorkspaceRemovalListener>>();

export function normalizeLocalWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const unified = trimmed.replace(/\\/gu, '/');
  if (unified === '/') return '/';
  return unified.replace(/\/+$/u, '');
}

export function stableDisplayNameForLocalPath(rawPath: string): string {
  const normalized = normalizeLocalWorkspacePath(rawPath);
  if (!normalized || normalized === '/') return 'Workspace';
  const lastSlash = normalized.lastIndexOf('/');
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  return (base.trim() || 'Workspace').slice(0, 120);
}

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function deterministicWorkspaceImportKey(
  rawPath: string,
  channel: 'local' | 'register',
  nodeId?: string,
): string {
  const normalized = normalizeLocalWorkspacePath(rawPath);
  const scope = nodeId
    ? `${channel}:${nodeId}:${normalized}`
    : `${channel}:${normalized}`;
  const h1 = fnv1aHex(scope, 0x811c9dc5);
  const h2 = fnv1aHex(`${scope}#2`, 0x811c9dc5 ^ 0x9e3779b9);
  const h3 = fnv1aHex(`${scope}#3`, 0x811c9dc5 ^ 0x85ebca6b);
  const h4 = fnv1aHex(`${scope}#4`, 0x811c9dc5 ^ 0xc2b2ae35);
  return `local-import-v1-${channel}-${h1}${h2}${h3}${h4}`;
}

export function readStoredManagedImportLinks(
  storageKey: string | undefined,
): ImportLinkMap {
  if (!storageKey || typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${storageKey}`);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: ImportLinkMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        value &&
        typeof value === 'object' &&
        typeof (value as StoredManagedImportLink).workspaceId === 'string' &&
        (value as StoredManagedImportLink).workspaceId.trim()
      ) {
        const entry = value as StoredManagedImportLink;
        result[normalizeLocalWorkspacePath(key)] = {
          workspaceId: entry.workspaceId.trim(),
          displayName:
            typeof entry.displayName === 'string' && entry.displayName.trim()
              ? entry.displayName
              : stableDisplayNameForLocalPath(key),
          importedAt:
            typeof entry.importedAt === 'string' ? entry.importedAt : '',
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeStoredManagedImportLink(
  storageKey: string | undefined,
  localPath: string,
  link: StoredManagedImportLink,
): ImportLinkMap {
  const normalized = normalizeLocalWorkspacePath(localPath);
  const next = {
    ...readStoredManagedImportLinks(storageKey),
    ...(normalized ? { [normalized]: link } : {}),
  };
  if (storageKey && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        `${STORAGE_PREFIX}${storageKey}`,
        JSON.stringify(next),
      );
    } catch {
      // Ignore storage quota / privacy mode errors; in-memory state still tracks links.
    }
  }
  return next;
}

export function resolveLiveImportedWorkspaceId(
  localPath: string,
  links: ImportLinkMap,
  liveWorkspaces: readonly ManagedAgentWorkspace[],
  catalogLoaded: boolean,
): string | undefined {
  const normalized = normalizeLocalWorkspacePath(localPath);
  const link = normalized ? links[normalized] : undefined;
  if (!link) return undefined;
  if (!catalogLoaded) return link.workspaceId;
  return liveWorkspaces.some((ws) => ws.workspaceId === link.workspaceId)
    ? link.workspaceId
    : undefined;
}

export function subscribeManagedWorkspaceRefresh(
  storageKey: string | undefined,
  listener: WorkspaceRefreshListener,
): () => void {
  if (!storageKey) return () => {};
  let bucket = refreshListeners.get(storageKey);
  if (!bucket) {
    bucket = new Set();
    refreshListeners.set(storageKey, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket?.delete(listener);
    if (bucket && bucket.size === 0) {
      refreshListeners.delete(storageKey);
    }
  };
}

export function notifyManagedWorkspaceRefresh(
  storageKey: string | undefined,
  restoredWorkspaceId?: string,
): void {
  if (!storageKey) return;
  const bucket = refreshListeners.get(storageKey);
  if (!bucket) return;
  for (const listener of [...bucket]) {
    try {
      listener(restoredWorkspaceId);
    } catch {
      // Keep notifying other subscribers.
    }
  }
}

export function subscribeManagedWorkspaceRemoval(
  storageKey: string | undefined,
  listener: WorkspaceRemovalListener,
): () => void {
  if (!storageKey) return () => {};
  let bucket = removalListeners.get(storageKey);
  if (!bucket) {
    bucket = new Set();
    removalListeners.set(storageKey, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket?.delete(listener);
    if (bucket && bucket.size === 0) {
      removalListeners.delete(storageKey);
    }
  };
}

export function notifyManagedWorkspaceRemoval(
  storageKey: string | undefined,
  removedWorkspaceId?: string,
): void {
  if (!storageKey) return;
  const bucket = removalListeners.get(storageKey);
  if (!bucket) return;
  for (const listener of [...bucket]) {
    try {
      listener(removedWorkspaceId);
    } catch {
      // Keep notifying other subscribers.
    }
  }
}
