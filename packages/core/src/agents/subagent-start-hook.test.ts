/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { HookSystem } from '../hooks/hookSystem.js';
import { PermissionMode } from '../hooks/types.js';
import { ContextState, templateString } from './runtime/agent-headless.js';
import { applySubagentStartHook } from './subagent-start-hook.js';

const launch = {
  agentId: 'researcher-1',
  agentType: 'researcher',
  resolvedMode: PermissionMode.Default,
};

const hookReturning = (additionalContext: string | undefined) =>
  ({
    fireSubagentStartEvent: vi.fn().mockResolvedValue({
      getAdditionalContext: () => additionalContext,
    }),
  }) as unknown as HookSystem;

const taskContext = () => {
  const context = new ContextState();
  context.set('task_prompt', 'Find the bug.');
  return context;
};

describe('applySubagentStartHook', () => {
  it.each([
    ['without a system prompt', undefined],
    ['when the system prompt does not place it', 'You are a researcher.'],
  ])('appends the context to the task %s', async (_case, systemPrompt) => {
    const context = taskContext();
    await expect(
      applySubagentStartHook(hookReturning('Repo rules.'), context, {
        ...launch,
        systemPrompt,
      }),
    ).resolves.toBe(true);
    expect(context.get('task_prompt')).toBe('Find the bug.\n\nRepo rules.');
    expect(context.get('hook_context')).toBe('Repo rules.');
  });

  it('leaves the task alone when the system prompt places ${hook_context}', async () => {
    const systemPrompt = 'You are a researcher. ${hook_context}';
    const context = taskContext();
    await applySubagentStartHook(hookReturning('Repo rules.'), context, {
      ...launch,
      systemPrompt,
    });
    expect(context.get('task_prompt')).toBe('Find the bug.');
    expect(templateString(systemPrompt, context)).toBe(
      'You are a researcher. Repo rules.',
    );
  });

  it.each([
    ['no hook system', undefined, false],
    ['a hook without context', hookReturning(undefined), true],
    [
      'a failing hook',
      {
        fireSubagentStartEvent: vi.fn().mockRejectedValue(new Error('boom')),
      } as unknown as HookSystem,
      false,
    ],
  ])(
    'keeps the task and an empty placeholder with %s',
    async (_case, hookSystem, ran) => {
      const context = taskContext();
      await expect(
        applySubagentStartHook(hookSystem, context, launch),
      ).resolves.toBe(ran);
      expect(context.get('task_prompt')).toBe('Find the bug.');
      expect(context.get('hook_context')).toBe('');
    },
  );

  it('passes the launch identity and signal to the hook', async () => {
    const hookSystem = hookReturning(undefined);
    const signal = new AbortController().signal;
    await applySubagentStartHook(hookSystem, taskContext(), {
      ...launch,
      signal,
    });
    expect(hookSystem.fireSubagentStartEvent).toHaveBeenCalledWith(
      'researcher-1',
      'researcher',
      PermissionMode.Default,
      signal,
    );
  });
});
