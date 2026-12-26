/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { markInterruptedShellReported } from './interrupted-shells.js';

const pendingReports = new Map<string, Set<string>>();

export function deferInterruptedShellReported(
  config: Config,
  taskId: string,
): void {
  const sessionId = config.getSessionId();
  const pending = pendingReports.get(sessionId) ?? new Set<string>();
  pending.add(taskId);
  pendingReports.set(sessionId, pending);
}

export async function flushInterruptedShellReported(
  config: Config,
  taskIds?: readonly string[],
): Promise<number> {
  const sessionId = config.getSessionId();
  const pending = pendingReports.get(sessionId);
  if (!pending?.size) return 0;
  const delivered = taskIds
    ? [...taskIds].filter((taskId) => pending.has(taskId))
    : [...pending];
  if (delivered.length === 0) return 0;
  let flushed = 0;
  for (const taskId of delivered) {
    if (await markInterruptedShellReported(config, taskId)) {
      pending.delete(taskId);
      flushed += 1;
    }
  }
  if (pending.size === 0) pendingReports.delete(sessionId);
  return flushed;
}

export async function flushRecoveredShellReports(
  rawSessionId: unknown,
  rawTaskIds: unknown,
  lookupConfig: (sessionId: string) => Config | undefined,
): Promise<number> {
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (
    rawTaskIds !== undefined &&
    (!Array.isArray(rawTaskIds) ||
      !rawTaskIds.every(
        (taskId) => typeof taskId === 'string' && taskId.length > 0,
      ))
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid taskIds');
  }
  const config = lookupConfig(rawSessionId);
  if (!config) return 0;
  return flushInterruptedShellReported(
    config,
    rawTaskIds as readonly string[] | undefined,
  );
}
