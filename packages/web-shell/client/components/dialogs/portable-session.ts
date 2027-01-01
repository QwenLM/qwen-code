/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

export type PortableWorkspace = DaemonWorkspaceCapability & {
  workspaceGeneration: string;
};

export function isPortableWorkspace(
  workspace: DaemonWorkspaceCapability,
): workspace is PortableWorkspace {
  return Boolean(
    workspace.trusted &&
      !workspace.ssh &&
      workspace.kind !== 'live' &&
      workspace.workspaceGeneration,
  );
}

interface PendingImport {
  operationId: string;
  regenerate: boolean;
  includeArtifacts?: boolean;
}

export type PortableAction =
  | { kind: 'export'; workspace: PortableWorkspace; sessionId: string }
  | { kind: 'import'; workspace: PortableWorkspace; pending?: PendingImport[] };

export interface PortableProps {
  client: DaemonClient;
  baseUrl: string;
  features?: readonly string[];
  workspaces: readonly PortableWorkspace[];
  onClose: () => void;
  onRefresh: (workspaceCwd: string) => void;
  onOpenSession: (sessionId: string, workspaceCwd: string) => void;
}

// A tab can change daemons. Keep file contents, filenames and connection tokens out of storage.
export function storageKey(
  baseUrl: string,
  workspaceId: string,
  kind: 'imports' | 'transfers' = 'imports',
) {
  const url = new URL(baseUrl, window.location.href);
  return `qwen:session-${kind}:${url.origin}${url.pathname}:${workspaceId}`;
}

// Some hosts disable sessionStorage. Keep unconfirmed operations until this page closes.
const unsavedImports = new Map<string, PendingImport[]>();

export function pendingImports(
  baseUrl: string,
  workspaceId: string,
): PendingImport[] {
  try {
    const key = storageKey(baseUrl, workspaceId);
    const unsaved = unsavedImports.get(key);
    if (unsaved) return unsaved;
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (Array.isArray(items))
      return items.filter(
        (item: PendingImport) =>
          typeof item?.operationId === 'string' &&
          item.operationId &&
          typeof item.regenerate === 'boolean' &&
          (item.includeArtifacts === undefined ||
            typeof item.includeArtifacts === 'boolean'),
      );
  } catch {
    // The host may restrict browser storage.
  }
  return [];
}

export function updateImports(
  baseUrl: string,
  workspaceId: string,
  change: PendingImport | { finished: string[] },
) {
  const key = storageKey(baseUrl, workspaceId);
  const pending = pendingImports(baseUrl, workspaceId);
  const completed = new Set(
    'finished' in change ? change.finished : [change.operationId],
  );
  const remaining = pending.filter((item) => !completed.has(item.operationId));
  if ('operationId' in change)
    remaining.push({
      operationId: change.operationId,
      regenerate: change.regenerate,
      includeArtifacts: change.includeArtifacts,
    });
  try {
    if (remaining.length)
      sessionStorage.setItem(key, JSON.stringify(remaining));
    else sessionStorage.removeItem(key);
    unsavedImports.delete(key);
  } catch {
    unsavedImports.set(key, remaining);
  }
}

export function resumeImports(
  baseUrl: string,
  workspaces: readonly PortableWorkspace[],
): PortableAction | undefined {
  for (const workspace of workspaces) {
    const pending = pendingImports(baseUrl, workspace.id);
    if (pending.length) return { kind: 'import', workspace, pending };
  }
  return undefined;
}
