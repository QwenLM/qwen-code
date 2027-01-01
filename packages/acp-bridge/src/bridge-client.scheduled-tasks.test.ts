/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import type { ScheduledTaskHandlers } from './bridgeOptions.js';
import { EventBus } from './eventBus.js';

function createClient(
  entry: Partial<BridgeClientSessionEntry> & { sessionId: string },
  handlers: ScheduledTaskHandlers,
) {
  const fullEntry = {
    workspaceCwd: '/tmp/ws',
    events: new EventBus(),
    activePromptId: 'prompt-1',
    pendingPromptCount: 1,
    promptActive: true,
    sourceType: 'default',
    ...entry,
  } as unknown as BridgeClientSessionEntry;
  const owned = new Set([fullEntry.sessionId]);
  const noFlow = async () => {
    throw new Error('not expected');
  };
  const args: ConstructorParameters<typeof BridgeClient> = [
    (id) => (id === fullEntry.sessionId ? fullEntry : undefined),
    () => undefined,
    { request: noFlow } as never,
    0,
    Infinity,
  ];
  args[9] = (id) => owned.has(id);
  args[39] = handlers;
  return new BridgeClient(...args);
}

describe('BridgeClient scheduled-task RPCs', () => {
  it('validates callerSessionId, active promptId, standalone sessions, and delegates create/list/delete', async () => {
    const handlers: ScheduledTaskHandlers = {
      create: vi.fn(async ({ cron, recurring }) => ({
        id: 't1234567',
        cron,
        recurring,
      })),
      list: vi.fn(async () => ({
        tasks: [
          {
            id: 't1234567',
            cron: '*/5 * * * *',
            prompt: 'ping',
            recurring: true,
            enabled: true,
          },
        ],
      })),
      delete: vi.fn(async () => ({ deleted: true })),
    };

    const client = createClient({ sessionId: 'sess-1' }, handlers);

    // Unknown callerSessionId rejected across all three methods.
    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.listScheduledTasks, {
        callerSessionId: 'other-sess',
      }),
    ).rejects.toThrow(/callerSessionId/);

    // Wrong promptId rejected on create.
    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.createScheduledTask, {
        callerSessionId: 'sess-1',
        promptId: 'wrong-prompt',
        cron: '*/5 * * * *',
        prompt: 'ping',
        recurring: true,
      }),
    ).rejects.toThrow(/active prompt/);

    // Valid create / list / delete succeed.
    const created = await client.extMethod(
      SERVE_CONTROL_EXT_METHODS.createScheduledTask,
      {
        callerSessionId: 'sess-1',
        promptId: 'prompt-1',
        cron: '*/5 * * * *',
        prompt: 'ping',
        recurring: true,
      },
    );
    expect(created).toEqual({
      id: 't1234567',
      cron: '*/5 * * * *',
      recurring: true,
    });

    const listed = await client.extMethod(
      SERVE_CONTROL_EXT_METHODS.listScheduledTasks,
      { callerSessionId: 'sess-1' },
    );
    expect(listed).toMatchObject({
      tasks: [expect.objectContaining({ id: 't1234567' })],
    });

    const deleted = await client.extMethod(
      SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
      { callerSessionId: 'sess-1', id: 't1234567' },
    );
    expect(deleted).toEqual({ deleted: true });

    // Standalone session rejected across create, list, and delete.
    const standaloneClient = createClient(
      { sessionId: 'sess-standalone', sourceType: 'standalone' },
      handlers,
    );
    await expect(
      standaloneClient.extMethod(
        SERVE_CONTROL_EXT_METHODS.createScheduledTask,
        {
          callerSessionId: 'sess-standalone',
          promptId: 'prompt-1',
          cron: '*/5 * * * *',
          prompt: 'ping',
          recurring: true,
        },
      ),
    ).rejects.toThrow(/standalone/);
    await expect(
      standaloneClient.extMethod(SERVE_CONTROL_EXT_METHODS.listScheduledTasks, {
        callerSessionId: 'sess-standalone',
      }),
    ).rejects.toThrow(/standalone/);
    await expect(
      standaloneClient.extMethod(
        SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
        {
          callerSessionId: 'sess-standalone',
          id: 't1234567',
        },
      ),
    ).rejects.toThrow(/standalone/);
  });
});
