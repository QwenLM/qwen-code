/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { HookAggregator } from './hookAggregator.js';
import { blockOnFailure, blocksOnHookFailure } from './hook-on-failure.js';
import {
  PermissionRequestHookOutput,
  PreToolUseHookOutput,
  createHookOutput,
  type HookConfig,
  type HookEventName,
  type HookExecutionResult,
  type HookInput,
  type HookOutput,
} from './types.js';

export class HookRequestDeadline {
  static readonly context = new AsyncLocalStorage<HookRequestDeadline>();
  private completed?: Map<number, HookExecutionResult>;
  getTimeoutOutput?: () => HookOutput | undefined;

  constructor(private eventName: string | undefined) {}

  // Only the dispatched event can claim the deadline. Hooks it invokes
  // directly may inherit the async context but have no transport deadline.
  static claim(eventName: HookEventName): HookRequestDeadline | undefined {
    const request = this.context.getStore();
    if (request?.eventName !== eventName) return undefined;
    request.eventName = undefined;
    return request;
  }

  watch(
    eventName: HookEventName,
    input: HookInput,
    hooks: HookConfig[],
    aggregator: HookAggregator,
    willSkip: (hook: HookConfig, index: number) => boolean,
  ): void {
    const guards = hooks.map((hook) =>
      blocksOnHookFailure(hook, eventName, input),
    );
    if (!guards.includes(true)) return;

    const completed = new Map<number, HookExecutionResult>();
    this.completed = completed;
    this.getTimeoutOutput = () => {
      const pending = guards.findIndex(
        (guard, index) =>
          guard && !completed.has(index) && !willSkip(hooks[index], index),
      );
      if (pending !== -1) {
        return blockOnFailure(
          {
            hookConfig: hooks[pending],
            eventName,
            success: false,
            outcome: 'timeout',
            duration: 0,
          },
          input,
        ).output;
      }

      // Keep configuration order, as in a fully resolved parallel batch.
      const results = hooks.flatMap((_, index) => completed.get(index) ?? []);
      const merged = aggregator.aggregateResults(
        results,
        eventName,
      ).finalOutput;
      if (!merged) return undefined;
      const output = createHookOutput(eventName, merged);
      if (output instanceof PermissionRequestHookOutput) {
        if (output.isPermissionDenied()) return output;
        if (output.getUpdatedToolInput() !== undefined) {
          // A replacement cannot be applied without granting permission.
          // An incomplete batch may not grant it or fall back to the original input.
          return {
            hookSpecificOutput: {
              hookEventName: eventName,
              decision: {
                behavior: 'deny',
                message:
                  'Permission hooks timed out before the replacement input could be approved.',
              },
            },
          };
        }
        return undefined;
      }
      if (output instanceof PreToolUseHookOutput) {
        if (output.shouldStopExecution() || output.isDenied() || output.isAsk())
          return output;
        const updatedInput = output.hookSpecificOutput?.['updatedInput'];
        if (updatedInput !== undefined) {
          // Keep the replacement subject to the normal permission checks.
          return {
            hookSpecificOutput: { hookEventName: eventName, updatedInput },
          };
        }
        return undefined;
      }
      if (output.shouldStopExecution() || output.isBlockingDecision())
        return output;
      return undefined;
    };
  }

  record(index: number, result: HookExecutionResult): void {
    this.completed?.set(index, result);
  }

  close(): void {
    this.eventName = undefined;
    this.completed = undefined;
    this.getTimeoutOutput = undefined;
  }
}
