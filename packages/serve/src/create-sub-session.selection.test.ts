/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { makeFakeBridge } from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

describe('sub-session model inheritance', () => {
  const WS = '/tmp/ws';

  it('rejects a different route before prompting and releases the launch slot', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: 1,
    });
    const spawn = fake.bridge.spawnOrAttach;
    vi.spyOn(fake.bridge, 'spawnOrAttach').mockImplementationOnce(
      async (req) => ({
        ...(await spawn(req)),
        startupConfigApplied: { modelServiceId: 'other(openai)' },
      }),
    );
    const launch = () =>
      launcher.launch({
        prompt: 'work',
        completion: 'sent',
        callerSessionId: 'caller-1',
      });
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    try {
      await expect(launch()).rejects.toThrow(/inherited model/);
      expect(fake.prompts).toEqual([]);
      expect(fake.closes).toEqual(['sub-1']);
      expect(remove).toHaveBeenCalledWith('sub-1');
      await expect(launch()).resolves.toEqual({ sessionId: 'sub-2' });
    } finally {
      remove.mockRestore();
      launcher.stop();
    }
  });

  it('cleans up a rejected inherited selection without sending a prompt', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    vi.spyOn(fake.bridge, 'spawnOrAttach').mockRejectedValueOnce(
      Object.assign(new Error('unavailable route'), {
        code: 'startup_config_rejected',
        sessionId: 'rejected-child',
      }),
    );
    vi.spyOn(fake.bridge, 'hasSessionOrPendingRegistration').mockReturnValue(
      false,
    );
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    try {
      await expect(
        launcher.launch({
          prompt: 'work',
          completion: 'sent',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow('unavailable route');
      expect(remove).toHaveBeenCalledWith('rejected-child');
      expect(fake.prompts).toEqual([]);
    } finally {
      remove.mockRestore();
      launcher.stop();
    }
  });

  it('rejects a spawn that omits startupConfigApplied before prompting and releases the slot', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      maxConcurrentPerCaller: 1,
    });
    const spawn = fake.bridge.spawnOrAttach;
    vi.spyOn(fake.bridge, 'spawnOrAttach').mockImplementationOnce(
      async (req) => {
        const { startupConfigApplied: _omitted, ...withoutApplied } =
          await spawn(req);
        return withoutApplied;
      },
    );
    const launch = () =>
      launcher.launch({
        prompt: 'work',
        completion: 'sent',
        callerSessionId: 'caller-1',
      });
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    try {
      await expect(launch()).rejects.toThrow(/inherited model/);
      expect(fake.prompts).toEqual([]);
      expect(fake.closes).toEqual(['sub-1']);
      expect(remove).toHaveBeenCalledWith('sub-1');
      await expect(launch()).resolves.toEqual({ sessionId: 'sub-2' });
    } finally {
      remove.mockRestore();
      launcher.stop();
    }
  });

  it.each([
    [
      'missing model option',
      [{ id: 'reasoning_effort', currentValue: 'high' }],
    ],
    ['blank model currentValue', [{ id: 'model', currentValue: '   ' }]],
    ['null model currentValue', [{ id: 'model', currentValue: null }]],
  ])(
    'falls back to workspace defaults when the caller has %s',
    async (_label, configOptions) => {
      const fake = makeFakeBridge();
      const getStatus = fake.bridge.getSessionContextStatus;
      vi.spyOn(fake.bridge, 'getSessionContextStatus').mockImplementation(
        async (id) => {
          const status = await getStatus(id);
          return {
            ...status,
            state: {
              ...status.state,
              configOptions,
            },
          };
        },
      );
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
      });
      try {
        await expect(
          launcher.launch({
            prompt: 'work',
            completion: 'sent',
            callerSessionId: 'caller-1',
          }),
        ).resolves.toEqual({ sessionId: 'sub-1' });
        expect(fake.spawns[0]).not.toHaveProperty('startupConfig');
        expect(fake.spawns[0]).not.toHaveProperty('modelServiceId');
        expect(fake.prompts).toHaveLength(1);
      } finally {
        launcher.stop();
      }
    },
  );

  it('rejects a non-blank invalid caller model instead of falling back', async () => {
    const fake = makeFakeBridge();
    const getStatus = fake.bridge.getSessionContextStatus;
    vi.spyOn(fake.bridge, 'getSessionContextStatus').mockImplementation(
      async (id) => {
        const status = await getStatus(id);
        return {
          ...status,
          state: {
            ...status.state,
            configOptions: [{ id: 'model', currentValue: 'x'.repeat(300) }],
          },
        };
      },
    );
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'work',
          completion: 'sent',
          callerSessionId: 'caller-1',
        }),
      ).rejects.toThrow(/startupConfig requires modelServiceId/);
      expect(fake.spawns).toEqual([]);
      expect(fake.prompts).toEqual([]);
    } finally {
      launcher.stop();
    }
  });
});
