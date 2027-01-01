/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { BridgeClient } from './bridgeClient.js';

describe('BridgeClient — notifyOnCompletion of create-sub-session', () => {
  const noFlow = () => {
    throw new Error('test: should not run');
  };
  const request = {
    prompt: 'research it',
    completion: 'sent',
    callerSessionId: 'parent',
  };

  function setUp() {
    const create = vi.fn(async () => ({ sessionId: 'sub' }));
    const client = new BridgeClient(
      (() => undefined) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      create,
    );
    const launch = (extra: Record<string, unknown>) =>
      client.extMethod('qwen/control/create-sub-session', {
        ...request,
        ...extra,
      });
    return { create, launch };
  }

  it('passes it on only when the child sets it', async () => {
    const { create, launch } = setUp();
    await launch({ notifyOnCompletion: true });
    expect(create).toHaveBeenLastCalledWith({
      ...request,
      notifyOnCompletion: true,
    });
    await launch({});
    expect(create).toHaveBeenLastCalledWith(request);
  });

  it.each([
    ['false', { notifyOnCompletion: false }],
    ['a string', { notifyOnCompletion: 'true' }],
    ['first-turn', { notifyOnCompletion: true, completion: 'first-turn' }],
    [
      'a scheduled-task run',
      {
        notifyOnCompletion: true,
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ],
  ])('refuses %s', async (_label, extra) => {
    const { create, launch } = setUp();
    await expect(launch(extra)).rejects.toThrow(/`notifyOnCompletion` must be/);
    expect(create).not.toHaveBeenCalled();
  });
});
