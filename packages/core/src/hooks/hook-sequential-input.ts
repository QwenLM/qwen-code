/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createHookOutput,
  HookEventName,
  toUpdatedToolOutput,
} from './types.js';
import type {
  HookInput,
  HookOutput,
  PostToolUseInput,
  PreToolUseHookOutput,
  PreToolUseInput,
  UserPromptExpansionInput,
  UserPromptSubmitInput,
} from './types.js';

/**
 * Apply hook output to modify input for the next hook in sequential execution
 */
export function applyHookOutputToInput(
  originalInput: HookInput,
  hookOutput: HookOutput,
  eventName: HookEventName,
): HookInput {
  // Create a copy of the original input
  const modifiedInput = { ...originalInput };

  // Apply modifications based on hook output and event type
  if (hookOutput.hookSpecificOutput) {
    switch (eventName) {
      case HookEventName.UserPromptSubmit:
        {
          const additionalContext =
            hookOutput.hookSpecificOutput['additionalContext'];
          if (
            typeof additionalContext === 'string' &&
            additionalContext &&
            'prompt' in modifiedInput
          ) {
            (modifiedInput as UserPromptSubmitInput).prompt +=
              '\n\n' + additionalContext;
          }
        }
        break;

      case HookEventName.UserPromptExpansion:
        {
          const additionalContext = createHookOutput(
            eventName,
            hookOutput,
          ).getAdditionalContext();
          if (additionalContext && 'prompt' in modifiedInput) {
            (modifiedInput as UserPromptExpansionInput).prompt +=
              '\n\n' + additionalContext;
          }
        }
        break;

      case HookEventName.PreToolUse: {
        // The canonical replacement takes precedence over the legacy
        // `tool_input` merge; an invalid one leaves the input unchanged
        // (the aggregated result still rejects the call).
        const updatedInput = (
          createHookOutput(eventName, hookOutput) as PreToolUseHookOutput
        ).getUpdatedInput();
        if (updatedInput !== undefined) {
          if (updatedInput && 'tool_input' in modifiedInput) {
            (modifiedInput as PreToolUseInput).tool_input = updatedInput;
          }
        } else if ('tool_input' in hookOutput.hookSpecificOutput) {
          const newToolInput = hookOutput.hookSpecificOutput[
            'tool_input'
          ] as Record<string, unknown>;
          if (newToolInput && 'tool_input' in modifiedInput) {
            (modifiedInput as PreToolUseInput).tool_input = {
              ...(modifiedInput as PreToolUseInput).tool_input,
              ...newToolInput,
            };
          }
        }
        break;
      }

      case HookEventName.PostToolUse: {
        // An invalid replacement leaves the response unchanged (the
        // aggregated result still withholds the output).
        const llmContent = toUpdatedToolOutput(
          hookOutput.hookSpecificOutput['updatedToolOutput'],
        );
        if (llmContent != null && 'tool_response' in modifiedInput) {
          (modifiedInput as PostToolUseInput).tool_response = {
            ...(modifiedInput as PostToolUseInput).tool_response,
            llmContent,
          };
        }
        break;
      }

      default:
        // For other events, no special input modification is needed
        break;
    }
  }

  return modifiedInput;
}
