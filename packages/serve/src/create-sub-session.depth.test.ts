/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

function setup(options: Parameters<typeof makeFakeBridge>[0] = {}) {
  const fake = makeFakeBridge({
    events: (id) => [turnComplete(id)],
    parentSessionPersisted: true,
    ...options,
  });
  const launcher = createSubSessionLauncher({
    getBridge: () => fake.bridge,
    boundWorkspace: '/tmp/depth',
    maxSubSessionDepth: 2,
    isTrusted: () => true,
    resolveWorkspace: () => ({
      kind: 'found',
      launcher,
      workspaceId: 'local',
      workspaceCwd: '/tmp/depth',
      workspaceGeneration: 'gen',
      assertCurrent: () => {},
    }),
  });
  const launch = (callerSessionId: string) =>
    launcher.launch({
      callerSessionId,
      prompt: 'work',
      completion: 'first-turn',
    });
  return { fake, launcher, launch };
}

describe('serve.maxSubSessionDepth', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows two edges, not three, and does not consume depth across siblings', async () => {
    const { launch, fake, launcher } = setup();
    await expect(launcher.canDelegateFromChild('root')).resolves.toBe(true);
    const child = await launch('root');
    await expect(launcher.canDelegateFromChild(child.sessionId)).resolves.toBe(
      false,
    );
    const grandchild = await launch(child.sessionId);
    await expect(launch(grandchild.sessionId)).rejects.toThrow('2 levels');
    await launch(child.sessionId);
    expect(fake.spawns.map((s) => s.parentSessionId)).toEqual([
      'root',
      child.sessionId,
      child.sessionId,
    ]);
    launcher.stop();
  });

  it('accepts a restored child naming its own workspace but not a follow-up or link', async () => {
    const { launcher, fake } = setup({
      restoredCallerParents: { child: 'root' },
    });
    const request = {
      callerSessionId: 'child',
      prompt: 'work',
      completion: 'first-turn' as const,
    };
    await expect(
      launcher.resolveDestination('child', 'local'),
    ).resolves.toMatchObject({ sameWorkspace: true });
    await launcher.launch({
      ...request,
      workspace: 'local',
      workspaceGeneration: 'gen',
    });
    await expect(
      launcher.launch({ ...request, sessionId: 'root' }),
    ).rejects.toThrow('one level');
    await expect(
      launcher.resolveDestination('child', 'remote', 'link'),
    ).rejects.toThrow('one level');
    expect(fake.spawns).toHaveLength(1);
    launcher.stop();
  });

  it('checks cold ancestry without resuming it and fails closed on missing metadata', async () => {
    const parent = randomUUID();
    const { launch, fake, launcher } = setup({
      restoredCallerParents: { child: parent },
      notLive: [parent],
    });
    const read = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ parentSessionId: 'root' })
      .mockResolvedValueOnce(undefined);
    await expect(launcher.canDelegateFromChild(parent)).resolves.toBe(true);
    await expect(launcher.canDelegateFromChild(parent)).resolves.toBe(false);
    await launch('child');
    expect(read).toHaveBeenCalledWith(parent, 'active');
    await expect(launch('child')).rejects.toThrow('2 levels');
    await expect(launch('child')).rejects.toThrow('Cannot verify');
    expect(fake.spawns).toHaveLength(1);
    launcher.stop();
  });

  it('rejects cyclic, linked and incomplete ancestry before spawning', async () => {
    const { launch, fake, launcher } = setup({
      restoredCallerParents: { cycle: 'cycle', linked: 'daemon-link:grant:id' },
      callerSourceTypes: { orphan: 'sub_session' },
    });
    await expect(
      launcher.canDelegateFromChild('daemon-link:grant:id'),
    ).resolves.toBe(false);
    await expect(launcher.canDelegateFromChild('orphan')).resolves.toBe(false);
    await expect(launch('cycle')).rejects.toThrow('2 levels');
    await expect(launch('linked')).rejects.toThrow('Cannot verify');
    await expect(launch('orphan')).rejects.toThrow('Cannot verify');
    expect(fake.spawns).toHaveLength(0);
    launcher.stop();
  });

  it('keeps the one-level limit for conversation storage', async () => {
    const fake = makeFakeBridge({ restoredCallerParents: { child: 'root' } });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: '/tmp/depth',
      maxSubSessionDepth: 3,
      isolatedWorkspace: {
        materializeDirectory: vi.fn(),
        discardEmptyDirectory: vi.fn(),
      },
    });
    await expect(launcher.canDelegateFromChild('root')).resolves.toBe(false);
    await expect(
      launcher.launch({
        callerSessionId: 'child',
        prompt: 'nested',
        completion: 'sent',
      }),
    ).rejects.toThrow('one level');
    expect(fake.spawns).toHaveLength(0);
    launcher.stop();
  });

  it('does not prompt a child that failed to persist its parent', async () => {
    const { launch, fake, launcher } = setup({ parentSessionPersisted: false });
    await expect(launch('root')).rejects.toThrow('could not record');
    expect(fake.prompts).toHaveLength(0);
    launcher.stop();
  });
});
