/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  BridgeBackgroundNotification,
  SessionBackgroundNotificationResult,
} from '@qwen-code/acp-protocol/child/families/session-records.js';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

const MAX_DISPLAY_TEXT_CHARS = 8_192;
const MAX_MODEL_TEXT_CHARS = 32_768;
const MAX_TASK_ID_CHARS = 256;
const MAX_TOOL_USE_ID_CHARS = 256;
const MAX_LABEL_CHARS = 256;
const MAX_SOURCE_SESSION_ID_CHARS = 256;
const MAX_SOURCE_WORKSPACE_CWD_CHARS = 4_096;
const MAX_SENT_MESSAGE_CONTEXT_CHARS = 65_536;
const TASK_NOTIFICATION_OPEN_TAG = '<task-notification>';
const TASK_NOTIFICATION_CLOSE_TAG = '</task-notification>';

export type BackgroundNotificationStatus =
  BridgeBackgroundNotification['status'];

export type BackgroundNotificationFromSession = NonNullable<
  BridgeBackgroundNotification['fromSession']
>;

export interface BackgroundNotificationRecord {
  readonly taskId: string;
  readonly status: BackgroundNotificationStatus;
  readonly kind: 'agent';
  readonly displayText: string;
  readonly modelText: string;
  readonly toolUseId?: string;
  readonly label?: string;
  readonly fromSession?: BackgroundNotificationFromSession;
  readonly sentMessageContext?: string;
  readonly acceptedAt: string;
}

export interface SessionBackgroundNotificationHost {
  isLive(sessionId: string): boolean;
  /** Durable sidecar path for persisted background notifications, or undefined if unavailable. */
  getSidecarPath(sessionId: string): string | undefined;
  /** Enqueue the notification into the live session's Harness command queue. */
  enqueue(
    sessionId: string,
    modelText: string,
    record: BackgroundNotificationRecord,
  ): Promise<void>;
}

export interface SessionBackgroundNotificationController {
  handle(
    params: { sessionId: string } & BridgeBackgroundNotification,
  ): Promise<SessionBackgroundNotificationResult>;
  canAccept(sessionId: string): boolean;
  cleanupSession(sessionId: string): void;
}

export function deriveBackgroundNotificationSidecarPath(
  transcriptPath: string | undefined,
): string | undefined {
  if (!transcriptPath) return undefined;
  return transcriptPath.endsWith('.jsonl')
    ? `${transcriptPath.slice(0, -'.jsonl'.length)}.background-notifications.jsonl`
    : `${transcriptPath}.background-notifications.jsonl`;
}

export function createSessionBackgroundNotificationController(
  host: SessionBackgroundNotificationHost,
): SessionBackgroundNotificationController {
  const hydratedBySession = new Map<string, Promise<Set<string>>>();
  const inFlightBySession = new Map<string, Map<string, Promise<boolean>>>();
  const writeTailBySession = new Map<string, Promise<void>>();

  const enqueueSidecarWrite = (
    sessionId: string,
    sidecarPath: string,
    record: BackgroundNotificationRecord,
  ): Promise<void> => {
    const previous = writeTailBySession.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => appendDurableRecord(sidecarPath, record));
    const settled = next.then(
      () => {},
      () => {},
    );
    writeTailBySession.set(sessionId, settled);
    void settled.finally(() => {
      if (writeTailBySession.get(sessionId) === settled) {
        writeTailBySession.delete(sessionId);
      }
    });
    return next;
  };

  const loadPersistedTaskIds = async (
    sessionId: string,
    sidecarPath: string,
  ): Promise<Set<string>> => {
    let existing = hydratedBySession.get(sessionId);
    if (!existing) {
      existing = readPersistedTaskIds(sidecarPath);
      hydratedBySession.set(sessionId, existing);
    }
    try {
      return await existing;
    } catch (error) {
      if (hydratedBySession.get(sessionId) === existing) {
        hydratedBySession.delete(sessionId);
      }
      throw error;
    }
  };

  const acceptNotification = async (
    sessionId: string,
    record: BackgroundNotificationRecord,
  ): Promise<boolean> => {
    if (!host.isLive(sessionId)) return false;
    const sidecarPath = host.getSidecarPath(sessionId);
    if (!sidecarPath) return false;

    let persistedIds: Set<string>;
    try {
      persistedIds = await loadPersistedTaskIds(sessionId, sidecarPath);
    } catch {
      return false;
    }
    if (persistedIds.has(record.taskId)) {
      return true;
    }

    let inFlight = inFlightBySession.get(sessionId);
    if (!inFlight) {
      inFlight = new Map();
      inFlightBySession.set(sessionId, inFlight);
    }
    const pending = inFlight.get(record.taskId);
    if (pending) return pending;

    const acceptance = (async (): Promise<boolean> => {
      if (!host.isLive(sessionId)) return false;
      try {
        await enqueueSidecarWrite(sessionId, sidecarPath, record);
      } catch {
        return false;
      }
      persistedIds.add(record.taskId);
      if (host.isLive(sessionId)) {
        const effectiveModelText = applySentMessageContext(
          record.modelText,
          record.sentMessageContext,
        );
        try {
          await host.enqueue(sessionId, effectiveModelText, record);
        } catch {
          // Durably persisted in the sidecar; a session closing mid-enqueue
          // must not undo the accepted receipt.
        }
      }
      return true;
    })();

    inFlight.set(record.taskId, acceptance);
    try {
      return await acceptance;
    } finally {
      if (inFlight.get(record.taskId) === acceptance) {
        inFlight.delete(record.taskId);
        if (
          inFlight.size === 0 &&
          inFlightBySession.get(sessionId) === inFlight
        ) {
          inFlightBySession.delete(sessionId);
        }
      }
    }
  };

  return {
    async handle(params) {
      const parsed = parseParams(asWireRecord(params));
      if (!host.isLive(parsed.sessionId)) {
        throw RequestError.invalidParams(
          undefined,
          `Session not found: ${parsed.sessionId}`,
        );
      }
      const accepted = await acceptNotification(parsed.sessionId, {
        ...parsed.record,
        acceptedAt: new Date().toISOString(),
      });
      return { sessionId: parsed.sessionId, accepted };
    },
    canAccept(sessionId: string): boolean {
      const normalized = normalizeSessionId(sessionId);
      return (
        host.isLive(normalized) && host.getSidecarPath(normalized) !== undefined
      );
    },
    cleanupSession(sessionId: string): void {
      const normalized = normalizeSessionId(sessionId);
      hydratedBySession.delete(normalized);
      inFlightBySession.delete(normalized);
      writeTailBySession.delete(normalized);
    },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseParams(params: Record<string, unknown>): {
  sessionId: string;
  record: Omit<BackgroundNotificationRecord, 'acceptedAt'>;
} {
  const rawSessionId = params['sessionId'];
  const displayText = params['displayText'];
  const modelText = params['modelText'];
  const taskId = params['taskId'];
  const status = params['status'];
  const kind = params['kind'];
  const toolUseId = params['toolUseId'];
  const label = params['label'];
  const fromSession = params['fromSession'];
  const sourceSessionId = isObjectRecord(fromSession)
    ? fromSession['sessionId']
    : undefined;
  const sourceWorkspaceCwd = isObjectRecord(fromSession)
    ? fromSession['workspaceCwd']
    : undefined;
  const sentMessageContext = params['sentMessageContext'];

  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (
    typeof displayText !== 'string' ||
    displayText.length === 0 ||
    displayText.length > MAX_DISPLAY_TEXT_CHARS
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing background notification displayText',
    );
  }
  if (
    typeof modelText !== 'string' ||
    modelText.length === 0 ||
    modelText.length > MAX_MODEL_TEXT_CHARS
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing background notification modelText',
    );
  }
  if (
    typeof taskId !== 'string' ||
    taskId.length === 0 ||
    taskId.length > MAX_TASK_ID_CHARS
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing background notification taskId',
    );
  }
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid background notification status',
    );
  }
  if (kind !== 'agent') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid background notification kind',
    );
  }
  if (
    toolUseId !== undefined &&
    (typeof toolUseId !== 'string' ||
      toolUseId.length === 0 ||
      toolUseId.length > MAX_TOOL_USE_ID_CHARS)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid background notification toolUseId',
    );
  }
  if (
    label !== undefined &&
    (typeof label !== 'string' ||
      label.trim().length === 0 ||
      label.length > MAX_LABEL_CHARS)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid background notification label',
    );
  }
  if (
    fromSession !== undefined &&
    (typeof sourceSessionId !== 'string' ||
      sourceSessionId.length === 0 ||
      sourceSessionId.length > MAX_SOURCE_SESSION_ID_CHARS ||
      typeof sourceWorkspaceCwd !== 'string' ||
      sourceWorkspaceCwd.length === 0 ||
      sourceWorkspaceCwd.length > MAX_SOURCE_WORKSPACE_CWD_CHARS)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid background notification source session',
    );
  }
  if (
    sentMessageContext !== undefined &&
    (fromSession === undefined ||
      typeof sentMessageContext !== 'string' ||
      sentMessageContext.length > MAX_SENT_MESSAGE_CONTEXT_CHARS ||
      !modelText.startsWith(TASK_NOTIFICATION_OPEN_TAG) ||
      !modelText.endsWith(TASK_NOTIFICATION_CLOSE_TAG))
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid background notification sent message context',
    );
  }

  return {
    sessionId: normalizeSessionId(rawSessionId),
    record: {
      taskId,
      status,
      kind,
      displayText,
      modelText,
      ...(typeof toolUseId === 'string' ? { toolUseId } : {}),
      ...(typeof label === 'string' ? { label } : {}),
      ...(typeof sourceSessionId === 'string' &&
      typeof sourceWorkspaceCwd === 'string'
        ? {
            fromSession: {
              sessionId: sourceSessionId,
              workspaceCwd: sourceWorkspaceCwd,
            },
          }
        : {}),
      ...(typeof sentMessageContext === 'string' ? { sentMessageContext } : {}),
    },
  };
}

function applySentMessageContext(
  modelText: string,
  sentMessageContext: string | undefined,
): string {
  if (
    !sentMessageContext ||
    !modelText.startsWith(TASK_NOTIFICATION_OPEN_TAG) ||
    !modelText.endsWith(TASK_NOTIFICATION_CLOSE_TAG)
  ) {
    return modelText;
  }
  return `${modelText.slice(0, -TASK_NOTIFICATION_CLOSE_TAG.length)}${sentMessageContext}${TASK_NOTIFICATION_CLOSE_TAG}`;
}

async function readPersistedTaskIds(sidecarPath: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let raw: string;
  try {
    raw = await readFile(sidecarPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ids;
    throw error;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { taskId?: unknown };
      if (typeof parsed.taskId === 'string' && parsed.taskId.length > 0) {
        ids.add(parsed.taskId);
      }
    } catch {
      // Ignore torn trailing lines from a prior crash.
    }
  }
  return ids;
}

async function appendDurableRecord(
  sidecarPath: string,
  record: BackgroundNotificationRecord,
): Promise<void> {
  await mkdir(path.dirname(sidecarPath), { recursive: true });
  const handle = await open(sidecarPath, 'a');
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}
