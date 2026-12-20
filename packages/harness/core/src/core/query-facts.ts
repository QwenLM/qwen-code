/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  getRequestSetIdFromContext,
  getSessionIdFromContext,
} from '../utils/sessionIdContext.js';
import { runLogger } from '../utils/runLogger.js';

export interface QueryFact {
  sessionId: string;
  eventName: string;
  attributes: Record<string, unknown>;
  config?: Config;
}

const observers = new Set<(fact: QueryFact) => void>();

export function onQueryFact(observer: (fact: QueryFact) => void): () => void {
  observers.add(observer);
  return () => {
    observers.delete(observer);
  };
}

export function publishQueryFact(
  eventName: string,
  attributes: Record<string, unknown>,
  config?: Config,
): void {
  if (observers.size === 0) return;
  try {
    const sessionId = config?.getSessionId() ?? getSessionIdFromContext();
    const taskId = attributes['task_id'] ?? getRequestSetIdFromContext();
    if (!sessionId || typeof taskId !== 'string' || !taskId) return;
    const fact: QueryFact = {
      sessionId,
      eventName,
      attributes: { ...attributes, task_id: taskId },
      config,
    };
    for (const observer of observers) {
      try {
        observer(fact);
      } catch (error) {
        runLogger.debug('[query-facts] Observer failed:', error);
      }
    }
  } catch (error) {
    runLogger.debug('[query-facts] Failed to publish:', error);
  }
}
