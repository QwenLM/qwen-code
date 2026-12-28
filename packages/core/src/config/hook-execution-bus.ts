/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Config } from './config.js';
import type { HookSystem } from '../hooks/hookSystem.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import { createHookOutput } from '../hooks/index.js';
import {
  PermissionMode,
  type AgentType,
  type HookPhase,
  type InstructionLoadReason,
  type InstructionMemoryType,
  type NotificationType,
  type PermissionDeniedReason,
  type PermissionSuggestion,
  type PostCompactTrigger,
  type PostToolBatchToolCall,
  type PreCompactTrigger,
  type SessionEndReason,
  type SessionStartSource,
  type StopFailureErrorType,
  type TodoItem,
  type TodoStatus,
  type UserPromptSource,
} from '../hooks/types.js';
import { buildContextUsage } from '../hooks/context-usage.js';
import {
  assertHookExecutionOwner,
  runWithHookExecutionOwner,
} from '../hooks/hook-execution-context.js';
import type { DebugLogger } from '../utils/debugLogger.js';

/**
 * Install the HOOK_EXECUTION_REQUEST subscription on a hook message bus.
 * Extracted from Config initialization so a hot `disableAllHooks` toggle can
 * build the hook system later with exactly the same wiring. The hook system
 * is read through a getter on every request, so replacing it after the
 * subscription was installed keeps dispatching to the current one. The bus
 * must be announced to observers only after this subscription is in place.
 */
export function subscribeHookExecutionRequests(
  config: Config,
  messageBus: MessageBus,
  getHookSystem: () => HookSystem | undefined,
  debugLogger: DebugLogger,
): void {
  messageBus.subscribe<HookExecutionRequest>(
    MessageBusType.HOOK_EXECUTION_REQUEST,
    async (request: HookExecutionRequest) => {
      try {
        // Re-read per request: the config's hook system can be replaced
        // after the subscription was installed.
        const hookSystem = getHookSystem();
        if (!hookSystem) {
          messageBus.publish({
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId: request.correlationId,
            success: false,
            error: new Error('Hook system not initialized'),
          } as HookExecutionResponse);
          return;
        }

        // Check if request was aborted
        if (request.signal?.aborted) {
          messageBus.publish({
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId: request.correlationId,
            success: false,
            error: new Error('Hook execution cancelled (aborted)'),
          } as HookExecutionResponse);
          return;
        }

        assertHookExecutionOwner(
          request.owner,
          hookSystem.runtimeId,
          config.getSessionId(),
        );
        await runWithHookExecutionOwner(request.owner, async () => {
          // Execute the appropriate hook based on eventName
          let result;
          let stopHookCount: number | undefined;
          const input = request.input || {};
          const signal = request.signal;
          switch (request.eventName) {
            case 'UserPromptSubmit':
              result = await hookSystem.fireUserPromptSubmitEvent(
                (input['prompt'] as string) || '',
                signal,
                typeof input['submitted_prompt'] === 'string' &&
                  input['submitted_prompt'].trim().length > 0
                  ? input['submitted_prompt']
                  : undefined,
                input['source'] as UserPromptSource | undefined,
              );
              break;
            case 'UserPromptExpansion':
              result = await hookSystem.fireUserPromptExpansionEvent(
                (input['command_name'] as string) || '',
                (input['command_args'] as string) || '',
                (input['prompt'] as string) || '',
                signal,
              );
              break;
            case 'FileChanged': {
              const filePath = input['file_path'];
              const event = input['event'];
              if (
                typeof filePath !== 'string' ||
                !path.isAbsolute(filePath) ||
                (event !== 'add' && event !== 'change' && event !== 'unlink')
              ) {
                throw new Error('Invalid FileChanged hook input');
              }
              const changed = await hookSystem.fireFileChangedEvent(
                filePath,
                event,
                signal,
              );
              result = changed.finalOutput
                ? createHookOutput('FileChanged', changed.finalOutput)
                : undefined;
              break;
            }
            case 'Stop': {
              // Extract context usage data from input with runtime validation
              const contextUsageData = buildContextUsage(
                input['context_limit'] as number | undefined,
                (input['input_tokens'] as number | undefined) ?? 0,
              );

              const stopResult = await hookSystem.fireStopEvent(
                (input['stop_hook_active'] as boolean) || false,
                (input['last_assistant_message'] as string) || '',
                contextUsageData,
                signal,
              );
              result = stopResult.finalOutput
                ? createHookOutput('Stop', stopResult.finalOutput)
                : undefined;
              stopHookCount = stopResult.allOutputs.length;
              break;
            }
            case 'MessageDisplay': {
              const messageDisplayResult =
                await hookSystem.fireMessageDisplayEvent(
                  (input['message_id'] as string) || '',
                  (input['displayed_text'] as string) || '',
                  (input['is_final'] as boolean) || false,
                  signal,
                );
              result = messageDisplayResult.finalOutput
                ? createHookOutput(
                    'MessageDisplay',
                    messageDisplayResult.finalOutput,
                  )
                : undefined;
              break;
            }
            case 'PreToolUse': {
              result = await hookSystem.firePreToolUseEvent(
                (input['tool_name'] as string) || '',
                (input['tool_input'] as Record<string, unknown>) || {},
                (input['tool_use_id'] as string) || '',
                (input['permission_mode'] as PermissionMode | undefined) ??
                  PermissionMode.Default,
                signal,
                (input['tool_call_id'] as string) || undefined,
                request.registerTimeoutOutput,
              );
              break;
            }
            case 'PostToolUse':
              result = await hookSystem.firePostToolUseEvent(
                (input['tool_name'] as string) || '',
                (input['tool_input'] as Record<string, unknown>) || {},
                (input['tool_response'] as Record<string, unknown>) || {},
                (input['tool_use_id'] as string) || '',
                (input['permission_mode'] as PermissionMode) || 'default',
                signal,
                (input['tool_call_id'] as string) || undefined,
                typeof input['duration_ms'] === 'number'
                  ? input['duration_ms']
                  : undefined,
              );
              break;
            case 'PostToolUseFailure':
              result = await hookSystem.firePostToolUseFailureEvent(
                (input['tool_use_id'] as string) || '',
                (input['tool_name'] as string) || '',
                (input['tool_input'] as Record<string, unknown>) || {},
                (input['error'] as string) || '',
                input['is_interrupt'] as boolean | undefined,
                (input['permission_mode'] as PermissionMode) || 'default',
                signal,
                (input['tool_call_id'] as string) || undefined,
                typeof input['duration_ms'] === 'number'
                  ? input['duration_ms']
                  : undefined,
              );
              break;
            case 'PostToolBatch':
              result = await hookSystem.firePostToolBatchEvent(
                (input['tool_calls'] as PostToolBatchToolCall[]) || [],
                (input['permission_mode'] as PermissionMode) || 'default',
                signal,
              );
              break;
            case 'Notification':
              result = await hookSystem.fireNotificationEvent(
                (input['message'] as string) || '',
                (input['notification_type'] as NotificationType) ||
                  'permission_prompt',
                (input['title'] as string) || undefined,
                signal,
              );
              break;
            case 'PermissionRequest':
              result = await hookSystem.firePermissionRequestEvent(
                (input['tool_name'] as string) || '',
                (input['tool_input'] as Record<string, unknown>) || {},
                (input['permission_mode'] as PermissionMode) ||
                  PermissionMode.Default,
                (input['permission_suggestions'] as
                  | PermissionSuggestion[]
                  | undefined) || undefined,
                signal,
                request.registerTimeoutOutput,
              );
              break;
            case 'PermissionDenied':
              result = await hookSystem.firePermissionDeniedEvent(
                (input['tool_name'] as string) || '',
                (input['tool_input'] as Record<string, unknown>) || {},
                (input['tool_use_id'] as string) || '',
                (input['reason'] as PermissionDeniedReason) ||
                  'classifier_blocked',
                signal,
                (input['tool_call_id'] as string) || undefined,
              );
              break;
            case 'SubagentStart':
              result = await hookSystem.fireSubagentStartEvent(
                (input['agent_id'] as string) || '',
                (input['agent_type'] as string) || '',
                (input['permission_mode'] as PermissionMode) ||
                  PermissionMode.Default,
                signal,
              );
              break;
            case 'SubagentStop':
              result = await hookSystem.fireSubagentStopEvent(
                (input['agent_id'] as string) || '',
                (input['agent_type'] as string) || '',
                (input['agent_transcript_path'] as string) || '',
                (input['last_assistant_message'] as string) || '',
                (input['stop_hook_active'] as boolean) || false,
                (input['permission_mode'] as PermissionMode) ||
                  PermissionMode.Default,
                signal,
              );
              break;
            case 'SessionStart':
              result = await hookSystem.fireSessionStartEvent(
                input['source'] as SessionStartSource,
                (input['model'] as string) || '',
                (input['permission_mode'] as PermissionMode) || undefined,
                input['agent_type'] as AgentType | undefined,
                signal,
              );
              break;
            case 'SessionEnd':
              result = await hookSystem.fireSessionEndEvent(
                input['reason'] as SessionEndReason,
                signal,
              );
              break;
            case 'SessionDelete':
              result = await hookSystem.fireSessionDeleteEvent(
                (input['deleted_session_id'] as string) || '',
                signal,
              );
              break;
            case 'PreCompact':
              result = await hookSystem.firePreCompactEvent(
                input['trigger'] as PreCompactTrigger,
                (input['custom_instructions'] as string) || '',
                signal,
              );
              break;
            case 'PostCompact':
              result = await hookSystem.firePostCompactEvent(
                input['trigger'] as PostCompactTrigger,
                (input['compact_summary'] as string) || '',
                signal,
              );
              break;
            case 'InstructionsLoaded':
              result = await hookSystem.fireInstructionsLoadedEvent(
                (input['file_path'] as string) || '',
                input['memory_type'] as InstructionMemoryType,
                input['load_reason'] as InstructionLoadReason,
                {
                  triggerFilePath: input['trigger_file_path'] as
                    | string
                    | undefined,
                  parentFilePath: input['parent_file_path'] as
                    | string
                    | undefined,
                },
                signal,
              );
              break;
            // These three return the aggregated result, and the bus replies
            // with its final output as is. For TodoCreated and TodoCompleted
            // that is what direct callers read (todoWrite checks
            // `finalOutput.decision`). StopFailure is fire-and-forget: the
            // aggregator hard-codes its `finalOutput` to undefined and every
            // direct caller detaches without reading the result, so its arm
            // always replies with no output and awaits only so the hooks run.
            // Stop and MessageDisplay instead wrap theirs with
            // createHookOutput.
            case 'StopFailure':
              result = (
                await hookSystem.fireStopFailureEvent(
                  input['error'] as StopFailureErrorType,
                  input['error_details'] as string | undefined,
                  input['last_assistant_message'] as string | undefined,
                  signal,
                )
              ).finalOutput;
              break;
            case 'TodoCreated':
              result = (
                await hookSystem.fireTodoCreatedEvent(
                  (input['todo_id'] as string) || '',
                  (input['todo_content'] as string) || '',
                  input['todo_status'] as TodoStatus,
                  (input['all_todos'] as TodoItem[]) || [],
                  input['phase'] as HookPhase,
                  signal,
                )
              ).finalOutput;
              break;
            case 'TodoCompleted':
              result = (
                await hookSystem.fireTodoCompletedEvent(
                  (input['todo_id'] as string) || '',
                  (input['todo_content'] as string) || '',
                  input['previous_status'] as 'pending' | 'in_progress',
                  (input['all_todos'] as TodoItem[]) || [],
                  input['phase'] as HookPhase,
                  signal,
                )
              ).finalOutput;
              break;
            default:
              debugLogger.warn(`Unknown hook event: ${request.eventName}`);
              result = undefined;
          }

          // Send response
          messageBus.publish({
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId: request.correlationId,
            success: true,
            output: result,
            // Include stop hook count for Stop events
            stopHookCount,
          } as HookExecutionResponse);
        });
      } catch (error) {
        debugLogger.warn(`Hook execution failed: ${error}`);
        messageBus.publish({
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: request.correlationId,
          success: false,
          error: error instanceof Error ? error : new Error(String(error)),
        } as HookExecutionResponse);
      }
    },
  );
}
