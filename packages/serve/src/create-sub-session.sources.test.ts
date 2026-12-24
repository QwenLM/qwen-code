/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { makeFakeBridge } from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

describe('sub-session sources', () => {
  const WS = '/tmp/ws';

  it('registers a named tool launch on the parent without copying the prompt', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    await launcher.launch({
      prompt: 'do the thing',
      completion: 'sent',
      name: 'my task',
      callerSessionId: 'caller-1',
    });
    expect(fake.registerSessionSource).toHaveBeenCalledExactlyOnceWith(
      'caller-1',
      {
        title: 'my task',
        locator: {
          type: 'session',
          scope: 'local',
          workspaceCwd: WS,
          sessionId: 'sub-1',
        },
        acceptedAt: expect.any(String),
      },
    );
    await launcher.stop();
  });

  it('does not wait for source persistence or fail the launch on a write error', async () => {
    const fake = makeFakeBridge();
    let rejectWrite!: (reason: Error) => void;
    fake.registerSessionSource.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectWrite = reject;
      }),
    );
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const result = await launcher.launchForPerson({
      callerSessionId: 'parent',
      prompt: 'private prompt',
    });
    expect(result.sessionId).toBe('sub-1');
    expect(fake.registerSessionSource).toHaveBeenCalledOnce();
    rejectWrite(new Error('source_limit_reached'));
    await launcher.stop();
    expect(fake.prompts).toHaveLength(1);
  });

  it('skips automatic registration when session sources are disabled', async () => {
    vi.stubEnv('QWEN_DISABLE_SESSION_SOURCE_SESSIONS', '1');
    try {
      const fake = makeFakeBridge();
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
      });
      await launcher.launchForPerson({
        callerSessionId: 'parent',
        prompt: 'p',
      });
      expect(fake.registerSessionSource).not.toHaveBeenCalled();
      await launcher.stop();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
