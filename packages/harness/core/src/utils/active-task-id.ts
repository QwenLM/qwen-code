/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getRequestSetIdFromContext } from './sessionIdContext.js';

export function withActiveTaskId<T extends Record<string, unknown>>(
  content: T,
  explicitTaskId?: string,
): T & { task_id?: string } {
  const { task_id: taskIdCandidate } = content;
  const ownTaskId =
    typeof taskIdCandidate === 'string' ? taskIdCandidate : undefined;
  const taskId = explicitTaskId ?? ownTaskId ?? getRequestSetIdFromContext();
  return taskId ? { ...content, task_id: taskId } : content;
}
