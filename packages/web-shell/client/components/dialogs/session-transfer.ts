/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonHttpError,
  type DaemonSessionSummary,
  type DaemonSessionTransferOptions,
  type DaemonSessionTransferResult,
} from '@qwen-code/sdk/daemon';
import type { RefObject } from 'react';
import { storageKey, type PortableWorkspace } from './portable-session';

export type PendingTransfer = Omit<
  DaemonSessionTransferOptions,
  'signal' | 'workspaceGeneration'
> & {
  sessionId: string;
};

export type TransferAction = {
  kind: 'transfer';
  workspace: PortableWorkspace;
  restoreFocusRef?: RefObject<HTMLElement | null>;
} & (
  | { session: DaemonSessionSummary; pending?: never }
  | { session?: never; pending: PendingTransfer }
);

export type OnTransferStarted = (
  sessionId: string,
  workspaceCwd: string,
) => ((completed: boolean) => void) | undefined;

export function transferErrorCode(err: unknown) {
  return err instanceof DaemonHttpError
    ? (err.body as { code?: string } | null)?.code
    : undefined;
}

const unsaved = new Map<string, PendingTransfer[]>();

export function pendingTransfers(
  baseUrl: string,
  workspaceId: string,
): PendingTransfer[] {
  const key = storageKey(baseUrl, workspaceId, 'transfers');
  try {
    const cached = unsaved.get(key);
    if (cached) return cached;
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (Array.isArray(items)) {
      return items.filter(
        (item: PendingTransfer) =>
          typeof item?.includeArtifacts === 'boolean' &&
          [
            item.operationId,
            item.sessionId,
            item.linkName,
            item.receiverId,
            item.targetWorkspaceId,
            item.targetWorkspaceGeneration,
          ].every((value) => typeof value === 'string' && value.length > 0),
      );
    }
  } catch {
    // The host may disable storage or the previous entry may be unreadable.
  }
  return [];
}

export function updateTransfers(
  baseUrl: string,
  workspaceId: string,
  change: PendingTransfer | { finished: string },
) {
  const key = storageKey(baseUrl, workspaceId, 'transfers');
  const id = 'finished' in change ? change.finished : change.operationId;
  const items = pendingTransfers(baseUrl, workspaceId).filter(
    (p) => p.operationId !== id,
  );
  if ('operationId' in change) items.push(change);
  try {
    if (items.length) sessionStorage.setItem(key, JSON.stringify(items));
    else sessionStorage.removeItem(key);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, items);
  }
}

// A status GET validates the source and operation in the SDK. Also bind it to
// the original choice before allowing a retry or navigation to another daemon.
export function matchesTransfer(
  pending: PendingTransfer,
  result: DaemonSessionTransferResult,
) {
  return (
    pending.operationId === result.operationId &&
    pending.sessionId === result.sessionId &&
    pending.linkName === result.linkName &&
    pending.receiverId === result.receiverId &&
    pending.targetWorkspaceId === result.workspaceId &&
    pending.includeArtifacts === result.includeArtifacts
  );
}
