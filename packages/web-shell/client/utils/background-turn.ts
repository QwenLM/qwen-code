/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonBackgroundTurn } from '@qwen-code/sdk/daemon';

const backgroundTurnKinds = new Set<unknown>([
  'agent',
  'monitor',
  'shell',
  'workflow',
  'peer',
  'video',
  'teammate',
] satisfies DaemonBackgroundTurn['kind'][]);

export function isReplyTurn(msg: {
  backgroundTurn?: DaemonBackgroundTurn;
  data?: unknown;
}): boolean {
  const data = msg.data as
    | {
        kind?: unknown;
        backgroundTask?: { fromSession?: unknown };
      }
    | undefined;
  return (
    msg.backgroundTurn?.kind === 'teammate' ||
    data?.kind === 'teammate' ||
    !!data?.backgroundTask?.fromSession
  );
}

/**
 * Browser-safe runtime parser matching `parseDaemonBackgroundTurn` in
 * `@qwen-code/sdk/daemon` so shared message components do not pull daemon
 * runtime code into the managed-host bundle.
 */
export function parseBackgroundTurn(
  value: unknown,
): DaemonBackgroundTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['turnId'] !== 'string' ||
    !record['turnId'] ||
    typeof record['taskId'] !== 'string' ||
    !record['taskId'] ||
    !backgroundTurnKinds.has(record['kind']) ||
    typeof record['startedAt'] !== 'number' ||
    !Number.isFinite(record['startedAt']) ||
    record['startedAt'] < 0 ||
    ['toolUseId', 'sourceTurnId', 'label'].some(
      (key) => record[key] !== undefined && typeof record[key] !== 'string',
    )
  ) {
    return undefined;
  }
  return value as DaemonBackgroundTurn;
}

export interface BackgroundMarkerOwnership {
  sourceTurnId?: string;
  toolUseId?: string;
  taskId?: string;
}

function firstNonEmptyString(
  ...values: ReadonlyArray<unknown>
): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

export function readBackgroundMarkerOwnership(message: {
  backgroundTurn?: DaemonBackgroundTurn;
  data?: unknown;
}): BackgroundMarkerOwnership {
  const data =
    message.data &&
    typeof message.data === 'object' &&
    !Array.isArray(message.data)
      ? (message.data as {
          sourceTurnId?: unknown;
          toolUseId?: unknown;
          taskId?: unknown;
          backgroundTask?: {
            sourceTurnId?: unknown;
            toolUseId?: unknown;
            taskId?: unknown;
          };
        })
      : undefined;
  return {
    sourceTurnId: firstNonEmptyString(
      message.backgroundTurn?.sourceTurnId,
      data?.sourceTurnId,
      data?.backgroundTask?.sourceTurnId,
    ),
    toolUseId: firstNonEmptyString(
      message.backgroundTurn?.toolUseId,
      data?.toolUseId,
      data?.backgroundTask?.toolUseId,
    ),
    taskId: firstNonEmptyString(
      message.backgroundTurn?.taskId,
      data?.taskId,
      data?.backgroundTask?.taskId,
    ),
  };
}

export function isBackgroundMarkerOwnedByTurn(
  message: { backgroundTurn?: DaemonBackgroundTurn; data?: unknown },
  turnId: string,
  items: readonly {
    type: string;
    message?: { role: string; backgroundTurn?: unknown; promptId?: string };
  }[],
  start: number,
  end: number,
  hasMatchingTool: (toolUseId?: string, taskId?: string) => boolean,
): boolean {
  const { sourceTurnId, toolUseId, taskId } =
    readBackgroundMarkerOwnership(message);
  if (sourceTurnId) {
    if (sourceTurnId === turnId) return true;
    for (let i = start; i <= end; i++) {
      const item = items[i];
      if (
        item?.type === 'message' &&
        item.message &&
        item.message.role !== 'system' &&
        !item.message.backgroundTurn &&
        item.message.promptId === sourceTurnId
      ) {
        return true;
      }
    }
  }
  if (!toolUseId && !taskId) return false;
  return hasMatchingTool(toolUseId, taskId);
}
