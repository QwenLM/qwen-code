/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  MAX_SCHEDULED_TASK_CRON_CHARS,
  MAX_SCHEDULED_TASK_PROMPT_CHARS,
  type ScheduledTaskCreateResult,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskListResult,
} from '@qwen-code/acp-protocol/child/families/tasks.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type {
  BridgeExecutionEngine,
  ScheduledTaskHandlers,
} from './bridgeOptions.js';
import type { BridgeClientSessionEntry } from './bridgeClient.js';

export interface DaemonScheduledTasksCapabilityChannel {
  readonly handshakeComplete?: boolean;
  readonly daemonScheduledTasks?: boolean;
  readonly executionEngine?: BridgeExecutionEngine;
}

export function createDaemonScheduledTasksCapabilityTracker(
  pairedEngines: boolean,
) {
  let lastNegotiated: boolean | undefined;
  const listeners = new Set<
    (capabilities: { daemonScheduledTasks: boolean }) => void
  >();
  const governsWorkspace = (
    channel: DaemonScheduledTasksCapabilityChannel | undefined,
  ): boolean =>
    channel !== undefined &&
    (!pairedEngines || channel.executionEngine === 'legacy');
  return {
    onChannelCapabilities(channel: DaemonScheduledTasksCapabilityChannel) {
      if (!governsWorkspace(channel)) return;
      const daemonScheduledTasks = channel.daemonScheduledTasks === true;
      lastNegotiated = daemonScheduledTasks;
      for (const listener of listeners) {
        try {
          listener({ daemonScheduledTasks });
        } catch {
          // A failing observer must not disrupt channel startup.
        }
      }
    },
    supportsDaemonScheduledTasks(
      current: DaemonScheduledTasksCapabilityChannel | undefined,
    ): boolean | undefined {
      if (current?.handshakeComplete && governsWorkspace(current)) {
        return current.daemonScheduledTasks === true;
      }
      return lastNegotiated;
    },
    subscribe(
      listener: (capabilities: { daemonScheduledTasks: boolean }) => void,
    ): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface BridgeClientScheduledTaskContext {
  readonly handlers: ScheduledTaskHandlers | undefined;
  requireCallerSessionId(params: Record<string, unknown>): string;
  resolveEntry(sessionId: string): BridgeClientSessionEntry | undefined;
  ownsActivePrompt(entry: BridgeClientSessionEntry, promptId: string): boolean;
  preserveError(error: unknown): never;
}

export function isScheduledTaskControlMethod(method: string): boolean {
  return (
    method === SERVE_CONTROL_EXT_METHODS.createScheduledTask ||
    method === SERVE_CONTROL_EXT_METHODS.listScheduledTasks ||
    method === SERVE_CONTROL_EXT_METHODS.deleteScheduledTask
  );
}

export async function handleScheduledTaskControlMethod(
  method: string,
  params: Record<string, unknown>,
  ctx: BridgeClientScheduledTaskContext,
): Promise<Record<string, unknown>> {
  if (method === SERVE_CONTROL_EXT_METHODS.createScheduledTask) {
    return handleCreateScheduledTask(params, ctx);
  }
  if (method === SERVE_CONTROL_EXT_METHODS.listScheduledTasks) {
    return handleListScheduledTasks(params, ctx);
  }
  if (method === SERVE_CONTROL_EXT_METHODS.deleteScheduledTask) {
    return handleDeleteScheduledTask(params, ctx);
  }
  throw RequestError.methodNotFound(method);
}

async function handleCreateScheduledTask(
  params: Record<string, unknown>,
  ctx: BridgeClientScheduledTaskContext,
): Promise<Record<string, unknown>> {
  if (!ctx.handlers?.create) {
    throw RequestError.methodNotFound(
      SERVE_CONTROL_EXT_METHODS.createScheduledTask,
    );
  }
  const callerSessionId = ctx.requireCallerSessionId(params);
  const { promptId, cron, prompt, recurring } = params;
  if (typeof promptId !== 'string' || promptId.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      '`promptId` must be a non-empty string',
    );
  }
  if (
    typeof cron !== 'string' ||
    cron.length === 0 ||
    cron.length > MAX_SCHEDULED_TASK_CRON_CHARS
  ) {
    throw RequestError.invalidParams(
      undefined,
      `\`cron\` must be a non-empty string within the ${MAX_SCHEDULED_TASK_CRON_CHARS}-character limit`,
    );
  }
  if (
    typeof prompt !== 'string' ||
    prompt.length === 0 ||
    prompt.length > MAX_SCHEDULED_TASK_PROMPT_CHARS
  ) {
    throw RequestError.invalidParams(
      undefined,
      `\`prompt\` must be non-empty and within the ${MAX_SCHEDULED_TASK_PROMPT_CHARS}-character limit`,
    );
  }
  if (typeof recurring !== 'boolean') {
    throw RequestError.invalidParams(
      undefined,
      '`recurring` must be a boolean',
    );
  }
  const entry = ctx.resolveEntry(callerSessionId);
  if (
    !entry ||
    entry.sessionId !== callerSessionId ||
    !ctx.ownsActivePrompt(entry, promptId)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'The caller session does not own the active prompt',
    );
  }
  if (entry.sourceType === 'standalone') {
    throw RequestError.invalidParams(
      undefined,
      'Durable cron jobs are not supported in standalone sessions.',
    );
  }
  const result = await ctx.handlers
    .create({
      callerSessionId,
      promptId,
      cron,
      prompt,
      recurring,
      assertCallerPromptActive: () => {
        const currentEntry = ctx.resolveEntry(callerSessionId);
        if (
          currentEntry !== entry ||
          !ctx.ownsActivePrompt(currentEntry, promptId)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'The caller session no longer owns the active prompt',
          );
        }
      },
    })
    .catch((error: unknown) => ctx.preserveError(error));
  if (
    typeof result.id !== 'string' ||
    result.id.length === 0 ||
    typeof result.cron !== 'string' ||
    result.cron.length === 0 ||
    typeof result.recurring !== 'boolean'
  ) {
    throw RequestError.internalError(
      undefined,
      'Scheduled-task host returned an invalid result',
    );
  }
  return {
    id: result.id,
    cron: result.cron,
    recurring: result.recurring,
  } satisfies ScheduledTaskCreateResult;
}

function requireNonStandaloneCaller(
  params: Record<string, unknown>,
  ctx: BridgeClientScheduledTaskContext,
): string {
  const callerSessionId = ctx.requireCallerSessionId(params);
  const entry = ctx.resolveEntry(callerSessionId);
  if (!entry || entry.sessionId !== callerSessionId) {
    throw RequestError.invalidParams(
      undefined,
      'The caller session is not active on this channel',
    );
  }
  if (entry.sourceType === 'standalone') {
    throw RequestError.invalidParams(
      undefined,
      'Durable cron jobs are not supported in standalone sessions.',
    );
  }
  return callerSessionId;
}

async function handleListScheduledTasks(
  params: Record<string, unknown>,
  ctx: BridgeClientScheduledTaskContext,
): Promise<Record<string, unknown>> {
  if (!ctx.handlers?.list) {
    throw RequestError.methodNotFound(
      SERVE_CONTROL_EXT_METHODS.listScheduledTasks,
    );
  }
  const callerSessionId = requireNonStandaloneCaller(params, ctx);
  const result = await ctx.handlers
    .list({ callerSessionId })
    .catch((error: unknown) => ctx.preserveError(error));
  if (!Array.isArray(result.tasks)) {
    throw RequestError.internalError(
      undefined,
      'Scheduled-task host returned an invalid list result',
    );
  }
  return {
    tasks: result.tasks,
  } satisfies ScheduledTaskListResult;
}

async function handleDeleteScheduledTask(
  params: Record<string, unknown>,
  ctx: BridgeClientScheduledTaskContext,
): Promise<Record<string, unknown>> {
  if (!ctx.handlers?.delete) {
    throw RequestError.methodNotFound(
      SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
    );
  }
  const callerSessionId = requireNonStandaloneCaller(params, ctx);
  const { id } = params;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 256) {
    throw RequestError.invalidParams(
      undefined,
      '`id` must be a non-empty string within the 256-character limit',
    );
  }
  const result = await ctx.handlers
    .delete({ callerSessionId, id })
    .catch((error: unknown) => ctx.preserveError(error));
  if (typeof result.deleted !== 'boolean') {
    throw RequestError.internalError(
      undefined,
      'Scheduled-task host returned an invalid delete result',
    );
  }
  return {
    deleted: result.deleted,
  } satisfies ScheduledTaskDeleteResult;
}
