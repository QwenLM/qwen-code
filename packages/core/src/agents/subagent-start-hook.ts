/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookSystem } from '../hooks/hookSystem.js';
import type { PermissionMode } from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { ContextState } from './runtime/agent-headless.js';

const debugLogger = createDebugLogger('SUBAGENT_START_HOOK');

/**
 * Fires SubagentStart and hands its `additionalContext` to the turn about to
 * run: through `${hook_context}` when `systemPrompt` places it, appended to
 * the task otherwise. Omit `systemPrompt` once the chat's system prompt is
 * rendered, so a resident agent's later turns get the context in the task.
 * Resolves true when the hook ran without throwing.
 */
export async function applySubagentStartHook(
  hookSystem: HookSystem | undefined,
  contextState: ContextState,
  opts: {
    agentId: string;
    agentType: string;
    resolvedMode: PermissionMode;
    signal?: AbortSignal;
    systemPrompt?: string;
  },
): Promise<boolean> {
  // Set even without context so the placeholder renders empty.
  contextState.set('hook_context', '');
  if (!hookSystem) return false;

  let additionalContext: string | undefined;
  try {
    const output = await hookSystem.fireSubagentStartEvent(
      opts.agentId,
      opts.agentType,
      opts.resolvedMode,
      opts.signal,
    );
    additionalContext = output?.getAdditionalContext();
  } catch (error) {
    debugLogger.warn(
      `SubagentStart hook failed, continuing execution: ${error}`,
    );
    return false;
  }
  if (!additionalContext) return true;

  contextState.set('hook_context', additionalContext);
  if (!opts.systemPrompt?.includes('${hook_context}')) {
    contextState.set(
      'task_prompt',
      `${String(contextState.get('task_prompt'))}\n\n${additionalContext}`,
    );
  }
  return true;
}
