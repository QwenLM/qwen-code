/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Response } from 'express';
import {
  listHistoryAttachments,
  readHistoryAttachment,
  SessionAttachmentStore,
  type SessionAttachmentReference,
} from '@qwen-code/acp-bridge/sessionAttachments';
import type { ServeSessionContextStatus } from '@qwen-code/acp-bridge/status';
import type { GoalSnapshotV2 } from '@qwen-code/qwen-code-core';
import type { DaemonWorkspaceSessionContext } from '@qwen-code/sdk';
import {
  SessionNotFoundError,
  SessionConflictError,
} from '../acp-session-bridge.js';
import { isAcpMethodNotFoundError } from './acp-method-not-found.js';
import { sessionAttachmentsRoots } from '../session-attachments-root.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PersistedWorkspaceHistory } from '../persisted-workspace-history.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

export type WorkspaceSessionReadOp =
  | 'context'
  | 'goal'
  | 'attachments'
  | 'attachment';

export const WORKSPACE_SESSION_READ_SUFFIX: Record<
  WorkspaceSessionReadOp,
  string
> = {
  context: '/context',
  goal: '/goal',
  attachments: '/attachments',
  attachment: '/attachments/:attachmentId',
};

type WorkspaceSessionContext =
  | ({ source: 'live' } & ServeSessionContextStatus)
  | Extract<DaemonWorkspaceSessionContext, { source: 'persisted' }>;

export interface WorkspaceSessionGoal {
  source: 'live' | 'persisted';
  snapshot: GoalSnapshotV2;
}

export interface WorkspaceSessionAttachments {
  source: 'live' | 'persisted';
  attachments: SessionAttachmentReference[];
}

export interface WorkspaceSessionAttachmentData {
  data: Buffer;
  mimeType: string;
}

async function requireOwnedPersistedSessionId(
  runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
  sessionId: string,
): Promise<string> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const storedId = await service.resolveOwnedPersistedSessionId(sessionId);
  if (storedId === 'conflict') throw new SessionConflictError(sessionId);
  if (!storedId) throw new SessionNotFoundError(sessionId);
  return storedId;
}

export async function readWorkspaceSessionContext(
  runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
  sessionId: string,
  live: boolean,
): Promise<WorkspaceSessionContext> {
  if (live && 'bridge' in runtime) {
    try {
      const context = await runtime.bridge.getSessionContextStatus(sessionId);
      return { ...context, source: 'live' };
    } catch (err) {
      if (!isAcpMethodNotFoundError(err)) throw err;
      const service = createWorkspaceRuntimeSessionService(runtime);
      const persisted = await service.readPersistedSessionContext(sessionId);
      if (persisted === 'conflict') throw new SessionConflictError(sessionId);
      if (persisted) {
        return {
          v: 1,
          source: 'persisted',
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          persisted,
        };
      }
      return {
        v: 1,
        source: 'live',
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        state: { configOptions: [] },
        unavailable: true,
      };
    }
  }
  const service = createWorkspaceRuntimeSessionService(runtime);
  const persisted = await service.readPersistedSessionContext(sessionId);
  if (persisted === 'conflict') throw new SessionConflictError(sessionId);
  if (!persisted) throw new SessionNotFoundError(sessionId);
  return {
    v: 1,
    source: 'persisted',
    sessionId,
    workspaceCwd: runtime.workspaceCwd,
    persisted,
  };
}

export async function readWorkspaceSessionGoal(
  runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
  sessionId: string,
  live: boolean,
): Promise<WorkspaceSessionGoal> {
  if (live && 'bridge' in runtime) {
    try {
      const goal = await runtime.bridge.getSessionGoal(sessionId);
      return { source: 'live', snapshot: goal.snapshot };
    } catch (err) {
      if (!isAcpMethodNotFoundError(err)) throw err;
      const service = createWorkspaceRuntimeSessionService(runtime);
      const persisted = await service.readPersistedSessionGoal(sessionId);
      if (persisted === 'conflict') throw new SessionConflictError(sessionId);
      if (persisted) {
        return { source: 'persisted', snapshot: persisted };
      }
      return {
        source: 'live',
        snapshot: { v: 2, goal: null, activity: 'idle' },
      };
    }
  }
  const service = createWorkspaceRuntimeSessionService(runtime);
  const persisted = await service.readPersistedSessionGoal(sessionId);
  if (persisted === 'conflict') throw new SessionConflictError(sessionId);
  if (!persisted) throw new SessionNotFoundError(sessionId);
  return { source: 'persisted', snapshot: persisted };
}

export async function listWorkspaceSessionAttachments(
  runtime: WorkspaceRuntime,
  sessionId: string,
  live: boolean,
): Promise<WorkspaceSessionAttachments> {
  if (live) {
    return {
      source: 'live',
      attachments: await runtime.bridge.listSessionAttachments(sessionId),
    };
  }
  const storedId = await requireOwnedPersistedSessionId(runtime, sessionId);
  const { root, fallback } = sessionAttachmentsRoots(
    runtime.workspaceCwd,
    runtime.sessionRuntimeBaseDir,
  );
  const candidateIds =
    storedId === sessionId ? [sessionId] : [sessionId, storedId];
  const seen = new Set<string>();
  const attachments: SessionAttachmentReference[] = [];
  for (const candidateId of candidateIds) {
    const items = await new SessionAttachmentStore(
      root,
      candidateId,
      fallback,
    ).list();
    for (const item of items) {
      if (seen.has(item.attachmentId)) continue;
      seen.add(item.attachmentId);
      attachments.push(item);
    }
  }
  return { source: 'persisted', attachments };
}

export async function readWorkspaceSessionAttachment(
  runtime: WorkspaceRuntime,
  sessionId: string,
  attachmentId: string,
  live: boolean,
): Promise<WorkspaceSessionAttachmentData | undefined> {
  if (live) {
    return runtime.bridge.readSessionAttachment(sessionId, attachmentId);
  }
  const storedId = await requireOwnedPersistedSessionId(runtime, sessionId);
  const { root, fallback } = sessionAttachmentsRoots(
    runtime.workspaceCwd,
    runtime.sessionRuntimeBaseDir,
  );
  const candidateIds =
    storedId === sessionId ? [sessionId] : [sessionId, storedId];
  for (const candidateId of candidateIds) {
    const attachment = await new SessionAttachmentStore(
      root,
      candidateId,
      fallback,
    ).read(attachmentId);
    if (attachment) return attachment;
  }
  return undefined;
}

export async function readWorkspaceSessionResource(
  operation: WorkspaceSessionReadOp,
  runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
  sessionId: string,
  live: boolean,
  attachmentId?: string,
): Promise<unknown> {
  if (operation === 'context') {
    return readWorkspaceSessionContext(runtime, sessionId, live);
  }
  if (operation === 'goal') {
    return readWorkspaceSessionGoal(runtime, sessionId, live);
  }
  if (!('bridge' in runtime)) {
    const storedId = await requireOwnedPersistedSessionId(runtime, sessionId);
    const base = runtime.sessionRuntimeBaseDir;
    const { root, fallback } = sessionAttachmentsRoots(
      runtime.workspaceCwd,
      base,
    );
    const primary = {
      root,
      anchor: fallback ? path.dirname(path.dirname(root)) : base,
    };
    const legacy = fallback ? { root: fallback, anchor: base } : undefined;
    const ids = [sessionId, storedId];
    if (operation === 'attachments') {
      return {
        source: 'persisted',
        attachments: await listHistoryAttachments(primary, ids, legacy),
      };
    }
    return {
      attachment: await readHistoryAttachment(
        primary,
        ids,
        attachmentId!,
        legacy,
      ),
    };
  }
  if (operation === 'attachments') {
    return listWorkspaceSessionAttachments(runtime, sessionId, live);
  }
  return {
    attachment: await readWorkspaceSessionAttachment(
      runtime,
      sessionId,
      attachmentId!,
      live,
    ),
  };
}

export function sendWorkspaceSessionAttachmentResponse(
  res: Response,
  result: unknown,
): void {
  const { attachment } = result as {
    attachment: WorkspaceSessionAttachmentData | undefined;
  };
  if (!attachment) {
    res.status(404).json({ error: 'session attachment not found' });
    return;
  }
  res.setHeader('Content-Type', attachment.mimeType);
  res.setHeader('Content-Length', String(attachment.data.byteLength));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(attachment.data);
}
