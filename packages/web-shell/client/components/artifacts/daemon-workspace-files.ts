/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useMemo, useRef } from 'react';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonWorkspaceFileBytes,
  DaemonWorkspaceFileWriteResult,
} from '@qwen-code/sdk/daemon';
import {
  resolveArtifactWorkspaceOwner,
  type ArtifactWorkspaceActions,
  type ArtifactWorkspaceTarget,
} from './artifact-workspace-target.js';
import {
  WORKSPACE_FILE_EDIT_MAX_BYTES,
  WorkspaceFileConflict,
  WorkspaceFileReadError,
  type WorkspaceFileEdit,
} from './workspace-file-edit.js';

const MAX_BYTES = WORKSPACE_FILE_EDIT_MAX_BYTES;
const HASH = /^sha256:[0-9a-f]{64}$/;

export interface DaemonFileScopeValue {
  id: string;
  workspaceId?: string;
  workspaceCwd: string;
  cwd: string;
  query?: string;
  writable: boolean;
}

export type DaemonFileScope = DaemonFileScopeValue | null;

export function resolveDaemonWorktreePath(
  sessionWorktree?: { path?: string; worktreeRemoved?: unknown },
  summaryWorktree?: { path?: string; worktreeRemoved?: unknown },
): {
  path?: string;
  consistent: boolean;
  removed: boolean;
} {
  const sessionPath = sessionWorktree?.path;
  const summaryPath = summaryWorktree?.path;
  if (sessionPath && summaryPath && sessionPath !== summaryPath) {
    return { consistent: false, removed: true };
  }
  return {
    path: sessionPath ?? summaryPath,
    consistent: true,
    removed: Boolean(
      sessionWorktree?.worktreeRemoved || summaryWorktree?.worktreeRemoved,
    ),
  };
}

export function reconcileDaemonFilesTabs<
  T extends {
    id: string;
    kind: string;
    workspaceCwd?: string;
    workspaceId?: string;
  },
>(
  tabs: readonly T[],
  scope: { id: string; workspaceCwd: string; workspaceId?: string },
): { tabs: T[]; staleIds: string[]; moved: Record<string, string> } {
  const localId =
    scope.workspaceId !== undefined ? `files:${scope.workspaceId}` : undefined;
  const isCanonicalOldId = (id: string) =>
    (localId !== undefined && id === localId) || id.startsWith('files:[');
  const migrateId = (tab: T): string | undefined => {
    if (
      tab.workspaceCwd !== scope.workspaceCwd ||
      tab.workspaceId !== scope.workspaceId
    )
      return undefined;
    if (tab.kind === 'files') {
      return tab.id !== scope.id && isCanonicalOldId(tab.id)
        ? scope.id
        : undefined;
    }
    if (tab.kind === 'file' && tab.id.startsWith('files-preview:')) {
      try {
        const parsed = JSON.parse(tab.id.slice('files-preview:'.length));
        if (
          Array.isArray(parsed) &&
          parsed.length === 2 &&
          typeof parsed[0] === 'string' &&
          typeof parsed[1] === 'string' &&
          parsed[0] !== scope.id &&
          isCanonicalOldId(parsed[0])
        ) {
          return filePreviewId(scope.id, parsed[1]);
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  if (!tabs.some((tab) => migrateId(tab) !== undefined)) {
    return { tabs: [...tabs], staleIds: [], moved: {} };
  }
  const keptIds = new Set(
    tabs.filter((tab) => migrateId(tab) === undefined).map((tab) => tab.id),
  );
  const next: T[] = [];
  const staleIds: string[] = [];
  const moved: Record<string, string> = {};
  for (const tab of tabs) {
    const nextId = migrateId(tab);
    if (nextId === undefined) {
      next.push(tab);
      continue;
    }
    staleIds.push(tab.id);
    moved[tab.id] = nextId;
    if (keptIds.has(nextId)) continue;
    keptIds.add(nextId);
    next.push({
      ...tab,
      id: nextId,
      workspaceCwd: scope.workspaceCwd,
      workspaceId: scope.workspaceId,
    });
  }
  return { tabs: next, staleIds, moved };
}

export function supportsSessionWorktrees(capabilities?: DaemonCapabilities) {
  return Boolean(
    capabilities?.features?.some(
      (feature) =>
        feature.startsWith('session_worktree_') ||
        feature === 'session_branch_worktree' ||
        feature === 'workspace_git_worktrees',
    ),
  );
}

export function resolveDaemonPanelFileScope(
  capabilities: DaemonCapabilities | undefined,
  workspaceCwd: string | undefined,
  activeWorkspaceCwd: string | undefined,
  effectiveSessionContext: { kind: string; cwd?: string } | undefined,
  sessionId: string | undefined,
  sessionWorktree: { path?: string; worktreeRemoved?: unknown } | undefined,
  summary:
    | {
        sessionId?: string;
        worktree?: { path?: string; worktreeRemoved?: unknown };
      }
    | undefined,
  workspaceContextActive: boolean,
  worktreeIntent: boolean,
  pendingSessionContext: unknown,
): DaemonFileScope {
  const filesWorktree = resolveDaemonWorktreePath(
    sessionWorktree,
    summary?.worktree,
  );
  const sessionSummaryReady =
    !sessionId ||
    !supportsSessionWorktrees(capabilities) ||
    (summary !== undefined &&
      (!summary.sessionId || summary.sessionId === sessionId));
  return resolveDaemonFileScope(
    capabilities,
    workspaceCwd,
    sessionId,
    filesWorktree.path,
    workspaceContextActive &&
      activeWorkspaceCwd === workspaceCwd &&
      effectiveSessionContext?.kind === 'workspace' &&
      effectiveSessionContext.cwd === workspaceCwd &&
      filesWorktree.consistent &&
      sessionSummaryReady &&
      (!sessionId
        ? !worktreeIntent && !filesWorktree.path && !summary
        : !pendingSessionContext && !filesWorktree.removed),
  );
}

export function resolveDaemonFilesTabScope(
  fileScope: DaemonFileScope | undefined,
  tab: { id: string; workspaceCwd?: string; workspaceId?: string },
): DaemonFileScope | undefined {
  if (fileScope === undefined) return undefined;
  return fileScope &&
    (fileScope.id === tab.id ||
      (tab.workspaceCwd === fileScope.workspaceCwd &&
        tab.workspaceId === fileScope.workspaceId))
    ? fileScope
    : null;
}

export function resolveDaemonFilesPreviewScope(
  activeTab: { kind: string; id: string; workspacePath?: string } | undefined,
  fileScope: DaemonFileScope | undefined,
): {
  matching?: DaemonFileScopeValue;
  targetScope: DaemonFileScope | undefined;
} {
  if (
    activeTab?.kind !== 'file' ||
    !activeTab.id.startsWith('files-preview:')
  ) {
    return { targetScope: undefined };
  }
  const matching =
    fileScope !== null &&
    fileScope !== undefined &&
    activeTab.id === filePreviewId(fileScope.id, activeTab.workspacePath ?? '')
      ? fileScope
      : undefined;
  return {
    matching,
    targetScope: fileScope === undefined ? undefined : (matching ?? null),
  };
}

export function daemonFilesPreviewInsertProps(
  activeTab: unknown,
  matching: DaemonFileScopeValue | undefined,
  fallbackWorkspaceCwd: string | undefined,
): { tab: { workspaceCwd?: string } | undefined; workspaceCwd?: string } {
  const tab =
    activeTab && typeof activeTab === 'object'
      ? (activeTab as { workspaceCwd?: string })
      : undefined;
  if (matching && tab) {
    return {
      tab: { ...tab, workspaceCwd: matching.cwd },
      workspaceCwd: matching.cwd,
    };
  }
  return {
    tab: tab && 'workspaceCwd' in tab ? tab : undefined,
    workspaceCwd: fallbackWorkspaceCwd,
  };
}

export function resolveDaemonFileScope(
  capabilities: DaemonCapabilities | undefined,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
  worktreePath: string | undefined,
  ready: boolean,
): DaemonFileScope {
  if (!ready || !capabilities) return null;
  const owner = resolveArtifactWorkspaceOwner(capabilities, workspaceCwd);
  if (!owner) return null;
  if (!owner.id) {
    if (worktreePath !== undefined || import.meta.env.MODE === 'transcript')
      return null;
    return {
      id: `files:${owner.cwd}`,
      workspaceCwd: owner.cwd,
      cwd: owner.cwd,
      writable: false,
    };
  }
  if (sessionId === 'draft' || sessionId === '') return null;
  const entry = capabilities.workspaces?.find((item) => item.id === owner.id);
  if (!entry || entry.kind === 'live' || import.meta.env.MODE === 'transcript')
    return null;
  const scoped = entry.scopedFiles === true;
  const generation = entry.workspaceGeneration;
  if (
    worktreePath !== undefined &&
    (!sessionId || !worktreePath || worktreePath === owner.cwd || !scoped)
  )
    return null;
  if (
    scoped &&
    (typeof generation !== 'string' ||
      !generation ||
      entry.ssh ||
      !capabilities.features.includes('workspace_qualified_rest_core') ||
      !capabilities.features.includes('workspace_file_bytes') ||
      !capabilities.features.includes('workspace_file_read'))
  )
    return null;
  const cwd = worktreePath ?? owner.cwd;
  return {
    id: worktreePath
      ? `files:${JSON.stringify([owner.id, sessionId, cwd])}`
      : `files:${owner.id}`,
    workspaceId: owner.id,
    workspaceCwd: owner.cwd,
    cwd,
    query:
      scoped && generation
        ? new URLSearchParams({
            sessionId: sessionId ?? 'draft',
            cwd,
            workspaceGeneration: generation,
          }).toString()
        : undefined,
    writable: scoped && capabilities.features.includes('workspace_file_write'),
  };
}

export function filePreviewId(scopeId: string, path: string) {
  return `files-preview:${JSON.stringify([scopeId, path])}`;
}

function decodeSnapshot(path: string, bytes: DaemonWorkspaceFileBytes) {
  if (
    bytes.kind !== 'file_bytes' ||
    bytes.path !== path ||
    bytes.offset !== 0
  ) {
    throw new Error('Expected a complete workspace file');
  }
  if (
    bytes.truncated === true ||
    (typeof bytes.sizeBytes === 'number' && bytes.sizeBytes > MAX_BYTES) ||
    (typeof bytes.contentBase64 === 'string' &&
      bytes.contentBase64.length > Math.ceil(MAX_BYTES / 3) * 4)
  ) {
    throw new WorkspaceFileReadError('tooLarge');
  }
  if (
    bytes.truncated !== false ||
    typeof bytes.hash !== 'string' ||
    !HASH.test(bytes.hash) ||
    typeof bytes.contentBase64 !== 'string' ||
    bytes.sizeBytes !== bytes.returnedBytes
  )
    throw new Error('Expected a complete workspace file');
  const raw = atob(bytes.contentBase64);
  if (raw.length !== bytes.sizeBytes)
    throw new Error('Expected a complete workspace file');
  if (raw.includes('\0')) throw new WorkspaceFileReadError('invalid');
  const data = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
  if (`sha256:${bytesToHex(sha256(data))}` !== bytes.hash)
    throw new Error('Invalid workspace file digest');
  let text: string;
  try {
    text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(data);
  } catch {
    throw new WorkspaceFileReadError('invalid');
  }
  return { text, hash: bytes.hash };
}

export function createDaemonFileActions(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceId: string,
  query: string,
  assertCurrent: () => void,
) {
  const request = async <T>(
    route: string,
    path: string,
    options?: { offset?: number; maxBytes?: number },
    signal?: AbortSignal,
    body?: unknown,
  ) => {
    assertCurrent();
    signal?.throwIfAborted();
    const params = new URLSearchParams(query);
    if (!body) params.set('path', path);
    if (options?.offset !== undefined)
      params.set('offset', String(options.offset));
    if (options?.maxBytes !== undefined)
      params.set('maxBytes', String(options.maxBytes));
    const method = body ? 'POST' : 'GET';
    try {
      return await client.workspaceJsonRequest<T>(
        encodeURIComponent(workspaceId),
        `/files/${route}?${params}`,
        `${method} /workspaces/:workspace/files/${route}`,
        { mode: 'rest', method, body, signal },
      );
    } finally {
      assertCurrent();
      signal?.throwIfAborted();
    }
  };
  const reads: Pick<
    ArtifactWorkspaceActions,
    'listDirectory' | 'readWorkspaceFile' | 'readFileBytes' | 'stat'
  > = {
    listDirectory: (path: string, options?: { signal?: AbortSignal }) =>
      request('list', path, undefined, options?.signal),
    stat: (path) => request('stat', path),
    readWorkspaceFile: (path, options) => request('file', path, options),
    readFileBytes: (path, options) => request('file/bytes', path, options),
  };
  const edit: WorkspaceFileEdit = {
    draftKey: `daemon:${workspaceId}:${query}`,
    async read(path, signal) {
      let bytes: DaemonWorkspaceFileBytes;
      try {
        bytes = await request<DaemonWorkspaceFileBytes>(
          'file/bytes',
          path,
          { offset: 0, maxBytes: MAX_BYTES },
          signal,
        );
      } catch (error) {
        const errorKind = (
          error as { body?: { errorKind?: string } } | undefined
        )?.body?.errorKind;
        if (errorKind === 'binary_file')
          throw new WorkspaceFileReadError('invalid');
        if (errorKind === 'file_too_large')
          throw new WorkspaceFileReadError('tooLarge');
        throw error;
      }
      return decodeSnapshot(path, bytes);
    },
    async save(path, snapshot, text) {
      const encoded = new TextEncoder().encode(text);
      const size = encoded.length;
      if (
        !HASH.test(snapshot.hash) ||
        size > MAX_BYTES ||
        text.includes('\0') ||
        /[\uD800-\uDFFF]/u.test(text)
      )
        throw new Error('Invalid workspace text');
      const expectedNextHash = `sha256:${bytesToHex(sha256(encoded))}`;
      let result: DaemonWorkspaceFileWriteResult;
      try {
        result = await request<DaemonWorkspaceFileWriteResult>(
          'file/write',
          path,
          undefined,
          undefined,
          {
            path,
            mode: 'replace',
            expectedHash: snapshot.hash,
            content: text,
          },
        );
      } catch (error) {
        const failure = error as {
          status?: number;
          body?: { errorKind?: string };
        };
        if (
          (failure?.status === 409 &&
            failure.body?.errorKind === 'hash_mismatch') ||
          (failure?.status === 404 &&
            failure.body?.errorKind === 'path_not_found')
        ) {
          throw new WorkspaceFileConflict();
        }
        throw error;
      }
      if (
        result.kind !== 'file_write' ||
        result.mode !== 'replace' ||
        result.created !== false ||
        result.path !== path ||
        result.sizeBytes !== size ||
        result.hash !== expectedNextHash
      ) {
        throw new Error('Workspace write was not confirmed');
      }
      return { hash: result.hash };
    },
  };
  return { reads, edit };
}

export function useDaemonWorkspaceFiles(
  target: ArtifactWorkspaceTarget | undefined,
  scope: DaemonFileScope | undefined,
  client: DaemonClient,
) {
  const { query, writable, workspaceId, cwd, workspaceCwd } = scope ?? {};
  const actions =
    target?.workspaceId === workspaceId && target?.workspaceCwd === workspaceCwd
      ? target?.actions
      : undefined;
  const current = useRef<object | undefined>(undefined);
  const binding = useMemo(() => {
    if (!query || !actions || !workspaceId) return undefined;
    const token = {};
    const { reads, edit } = createDaemonFileActions(
      client,
      workspaceId,
      query,
      () => {
        if (current.current !== token)
          throw new Error('Workspace files are no longer available');
      },
    );
    const { listScheduledTasks, updateScheduledTask, deleteScheduledTask } =
      actions;
    return {
      token,
      actions: {
        ...(cwd === workspaceCwd
          ? actions
          : { listScheduledTasks, updateScheduledTask, deleteScheduledTask }),
        ...reads,
      },
      edit: writable ? edit : undefined,
    };
  }, [actions, client, cwd, query, workspaceCwd, workspaceId, writable]);
  useLayoutEffect(() => {
    current.current = binding?.token;
    return () => {
      current.current = undefined;
    };
  }, [binding]);
  if (scope === undefined) return target;
  if (!scope || !target || !actions) return undefined;
  if (!query) return target;
  return binding
    ? { ...target, actions: binding.actions, edit: binding.edit }
    : undefined;
}
