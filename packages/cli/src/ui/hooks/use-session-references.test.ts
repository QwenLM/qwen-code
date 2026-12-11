/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { expect, it, vi } from 'vitest';
import {
  createSessionReferencePart,
  type ReadSessionTool,
} from '../../runtime/session-references.js';
import { useSessionReferences } from './use-session-references.js';

it('clears tool registration after cancelling a submission during setup', async () => {
  let tool: ReadSessionTool | undefined;
  const registry = {
    getAllToolNames: () => (tool ? [tool.name] : []),
    getTool: () => tool,
    registerTool: (registered: ReadSessionTool) => {
      tool = registered;
    },
    unregisterTool: () => {
      tool = undefined;
    },
  };
  let finishRegistration!: () => void;
  const registration = new Promise<void>((resolve) => {
    finishRegistration = resolve;
  });
  const setTools = vi
    .fn()
    .mockResolvedValue(undefined)
    .mockReturnValueOnce(registration);
  const config = {
    getLlmClient: () => ({ setTools }),
    getSessionId: () => 'receiving-session',
    getToolRegistry: () => registry,
    isTrustedFolder: () => true,
  } as unknown as Config;
  const id = '550e8400-e29b-41d4-a716-446655440000';
  const cancelled = { current: false };
  const { result } = renderHook(() =>
    useSessionReferences(
      config,
      'receiving-session',
      false,
      { current: false },
      cancelled,
    ),
  );
  const interrupted = new AbortController();
  const turn = { type: SendMessageType.UserQuery, foreground: true };
  const pending = result.current.prepare(
    [createSessionReferencePart(config, [{ session_id: id }])],
    { ...turn, promptId: 'interrupted', signal: interrupted.signal },
  );
  try {
    await vi.waitFor(() => expect(setTools).toHaveBeenCalledOnce());
    expect(tool?.name).toBe('read_session');
    cancelled.current = true;
    interrupted.abort();
    const close = result.current.close();
    cancelled.current = false;
    const next = result.current.prepare('follow-up', {
      ...turn,
      promptId: 'next',
      signal: new AbortController().signal,
    });
    finishRegistration();

    const [stopped, following] = await Promise.all([pending, next, close]);
    expect(stopped.onPromptAdmitted).toBeUndefined();
    expect(following.parts).toBe('follow-up');
    expect(following.onPromptAdmitted).toBeUndefined();
    expect(tool).toBeUndefined();
    expect(setTools).toHaveBeenCalledTimes(2);
  } finally {
    finishRegistration();
    await result.current.close();
    await pending;
  }
});
