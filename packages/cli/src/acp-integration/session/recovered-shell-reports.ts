/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
): Promise<number> {
  const sessionId = config.getSessionId();
  const pending = pendingReports.get(sessionId);
  if (!pending?.size) return 0;
  pendingReports.delete(sessionId);
  for (const taskId of pending) {
    await markInterruptedShellReported(config, taskId);
  }
  return pending.size;
}
