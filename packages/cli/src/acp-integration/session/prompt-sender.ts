/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UserPromptSource } from '@qwen-code/qwen-code-core/hooks/types.js';
import { getChannelWorkflowOrigin } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import { DAEMON_USER_PROMPT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';

export function readPromptSource(value: unknown): UserPromptSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { sessionId, workspaceCwd } = value as Record<string, unknown>;
  return typeof sessionId === 'string' && typeof workspaceCwd === 'string'
    ? { session_id: sessionId, cwd: workspaceCwd }
    : undefined;
}

/**
 * Who sent a prompt, as far as the prompt tells.
 *
 * `submittedByPerson`: whether the sender says a person submitted it. A
 * channel says so in the origin of a message a person sent; the bridge stamps
 * every channel prompt as a user prompt, its own loop and webhook jobs too.
 * Otherwise the daemon says so: it stamps `userPrompt` false on what it
 * dispatches itself, such as a scheduled run or a live task, and a client the
 * daemon does not front sends no stamp. The UserPromptSubmit gate and the
 * compaction mark both read this.
 *
 * `markTyped`: whether a person typed its text blocks into this session, so
 * the request sent from them is marked for compaction (#9455). A model-only
 * prompt and a runtime Goal continuation are written by code. A prompt another
 * session delegated was not typed into this one, and this session cannot tell
 * a person's `/send` from a model's `create_sub_session` call.
 */
export function readPromptSender(prompt: {
  channelTurn: boolean;
  promptMetadata: Record<string, unknown> | undefined;
  modelPrompt: string | undefined;
  goalOrigin: 'runtime' | 'user' | undefined;
  delegatedPromptSource: UserPromptSource | undefined;
}): { submittedByPerson: boolean; markTyped: boolean } {
  const submittedByPerson = prompt.channelTurn
    ? getChannelWorkflowOrigin()?.userInitiated === true
    : prompt.promptMetadata?.[DAEMON_USER_PROMPT_META_KEY] !== false;
  return {
    submittedByPerson,
    markTyped:
      submittedByPerson &&
      prompt.modelPrompt === undefined &&
      prompt.goalOrigin !== 'runtime' &&
      prompt.delegatedPromptSource === undefined,
  };
}
