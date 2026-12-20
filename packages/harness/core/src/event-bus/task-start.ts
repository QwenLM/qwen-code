/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemPrompt } from '../prompts/types.js';
import type { Message, UserMessage } from '../protocol/transcript/message.js';
import type { TaskTrigger } from '../input/prompt-event.js';
import type { WorkflowTelemetryContext } from '../workflows/workflow-event.js';

/** Business facts at the first selected model, before result handling. */
export interface TaskStartedFacts {
  readonly occurredAt: number;
  readonly taskId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly commandInvocationId?: string;
  readonly trigger: TaskTrigger;
  readonly promptText: string;
  readonly priorHistory: readonly Message[];
  readonly initialMessages: readonly Message[];
  readonly currentMessage?: UserMessage;
  readonly currentMessageUuid?: string;
  readonly systemPrompt?: SystemPrompt;
  readonly permissionMode?: string;
  readonly model: string;
  readonly thinkingBudget?: number;
  readonly reasoningEffort?: string;
  readonly isSubagent: boolean;
  readonly goal?: Readonly<{ id?: string; active: boolean }>;
  readonly workflow?: WorkflowTelemetryContext;
}

/** A detached, recursively frozen snapshot; transcript input is serializable. */
export function immutableSnapshot<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}
