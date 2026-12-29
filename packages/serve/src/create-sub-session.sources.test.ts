/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateSessionSourceInput } from '@qwen-code/qwen-code-core/services/session-sources.js';
import {
  expectLocalSource,
  makeFakeBridge,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import { createSessionSourceRegistrar } from './create-sub-session-source.js';
import * as linkClient from './daemon-link-client.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

describe('sub-session sources', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const WS = '/tmp/ws';
  const followUp = {
    callerSessionId: 'caller',
    sessionId: 'kid',
    completion: 'first-turn',
    prompt: 'review',
  } as const;

  it('records a linked first turn once on dispatch, even after the caller times out', () => {
    const fake = makeFakeBridge();
    const registrar = createSessionSourceRegistrar(
      'parent',
      { getBridge: () => fake.bridge },
      new AbortController().signal,
      () => {},
    );
    registrar.linked(
      {
        type: 'accepted',
        sessionId: 'child',
        workspaceId: 'ws',
        workspaceGeneration: 'gen',
        workspaceCwd: WS,
      },
      'Review',
      'devbox',
      false,
    );
    registrar.linked(
      { type: 'first_turn', stopReason: 'timeout', result: '' },
      'Review',
      'devbox',
      false,
    );
    expect(fake.registerSessionSource).not.toHaveBeenCalled();
    registrar.linked({ type: 'dispatched' }, 'Review', 'devbox', false);
    registrar.linked({ type: 'dispatched' }, 'Review', 'devbox', false);
    expect(fake.registerSessionSource).toHaveBeenCalledOnce();
  });

  it.each(['end_turn', 'max_tokens', 'max_turn_requests'] as const)(
    'registers a linked first turn once on %s without dispatched and ignores duplicate confirmations',
    (stopReason) => {
      const fake = makeFakeBridge();
      const registrar = createSessionSourceRegistrar(
        'parent',
        { getBridge: () => fake.bridge },
        new AbortController().signal,
        () => {},
      );
      registrar.linked(
        {
          type: 'accepted',
          sessionId: 'child',
          workspaceId: 'ws',
          workspaceGeneration: 'gen',
          workspaceCwd: WS,
        },
        'Review',
        'devbox',
        false,
      );
      expect(fake.registerSessionSource).not.toHaveBeenCalled();

      registrar.linked(
        { type: 'first_turn', stopReason, result: 'partial' },
        'Review',
        'devbox',
        false,
      );
      expect(fake.registerSessionSource).toHaveBeenCalledExactlyOnceWith(
        'parent',
        {
          title: 'Review',
          description: 'devbox',
          locator: {
            type: 'session',
            scope: 'remote',
            daemonLink: 'devbox',
            sessionId: 'child',
            workspaceId: 'ws',
            workspaceGeneration: 'gen',
          },
          acceptedAt: expect.any(String),
        },
      );

      registrar.linked(
        { type: 'first_turn', stopReason, result: 'partial' },
        'Review',
        'devbox',
        false,
      );
      registrar.linked(
        { type: 'settled', status: 'completed' },
        'Review',
        'devbox',
        false,
      );
      registrar.linked({ type: 'dispatched' }, 'Review', 'devbox', false);
      expect(fake.registerSessionSource).toHaveBeenCalledOnce();
    },
  );

  it.each(['blocked', 'error', 'shutdown', 'incomplete', 'cancelled'] as const)(
    'does not register a linked first turn on unconfirmed stop reason %s without dispatched',
    (stopReason) => {
      const fake = makeFakeBridge();
      const registrar = createSessionSourceRegistrar(
        'parent',
        { getBridge: () => fake.bridge },
        new AbortController().signal,
        () => {},
      );
      registrar.linked(
        {
          type: 'accepted',
          sessionId: 'child',
          workspaceId: 'ws',
          workspaceGeneration: 'gen',
          workspaceCwd: WS,
        },
        'Review',
        'devbox',
        false,
      );
      registrar.linked(
        { type: 'first_turn', stopReason, result: '' },
        'Review',
        'devbox',
        false,
      );
      registrar.linked(
        { type: 'settled', status: 'failed' },
        'Review',
        'devbox',
        false,
      );
      expect(fake.registerSessionSource).not.toHaveBeenCalled();
    },
  );

  it('registers a timed-out older linked first turn only when settled completed arrives', () => {
    const accepted = {
      type: 'accepted',
      sessionId: 'child',
      workspaceId: 'ws',
      workspaceGeneration: 'gen',
      workspaceCwd: WS,
    } as const;

    for (const status of ['failed', 'cancelled'] as const) {
      const fake = makeFakeBridge();
      const registrar = createSessionSourceRegistrar(
        'parent',
        { getBridge: () => fake.bridge },
        new AbortController().signal,
        () => {},
      );
      registrar.linked(accepted, 'Review', 'devbox', false);
      registrar.linked(
        { type: 'first_turn', stopReason: 'timeout', result: '' },
        'Review',
        'devbox',
        false,
      );
      registrar.linked({ type: 'settled', status }, 'Review', 'devbox', false);
      expect(fake.registerSessionSource).not.toHaveBeenCalled();
    }

    const fake = makeFakeBridge();
    const registrar = createSessionSourceRegistrar(
      'parent',
      { getBridge: () => fake.bridge },
      new AbortController().signal,
      () => {},
    );
    registrar.linked(accepted, 'Review', 'devbox', false);
    registrar.linked(
      { type: 'first_turn', stopReason: 'timeout', result: '' },
      'Review',
      'devbox',
      false,
    );
    expect(fake.registerSessionSource).not.toHaveBeenCalled();

    registrar.linked(
      { type: 'settled', status: 'completed' },
      'Review',
      'devbox',
      false,
    );
    expect(fake.registerSessionSource).toHaveBeenCalledExactlyOnceWith(
      'parent',
      {
        title: 'Review',
        description: 'devbox',
        locator: {
          type: 'session',
          scope: 'remote',
          daemonLink: 'devbox',
          sessionId: 'child',
          workspaceId: 'ws',
          workspaceGeneration: 'gen',
        },
        acceptedAt: expect.any(String),
      },
    );
    registrar.linked(
      { type: 'settled', status: 'completed' },
      'Review',
      'devbox',
      false,
    );
    registrar.linked({ type: 'dispatched' }, 'Review', 'devbox', false);
    expect(fake.registerSessionSource).toHaveBeenCalledOnce();
  });

  it('keeps accepted-only and sent registration semantics unchanged for linked launches', () => {
    const accepted = {
      type: 'accepted',
      sessionId: 'child',
      workspaceId: 'ws',
      workspaceGeneration: 'gen',
      workspaceCwd: WS,
    } as const;

    // A bare accepted receipt without confirmation never registers a first-turn launch.
    const acceptedOnlyFake = makeFakeBridge();
    const acceptedOnlyRegistrar = createSessionSourceRegistrar(
      'parent',
      { getBridge: () => acceptedOnlyFake.bridge },
      new AbortController().signal,
      () => {},
    );
    acceptedOnlyRegistrar.linked(accepted, 'Review', 'devbox', false);
    expect(acceptedOnlyFake.registerSessionSource).not.toHaveBeenCalled();

    // Events arriving before an accepted receipt do not retroactively register on accepted.
    const outOfOrderFake = makeFakeBridge();
    const outOfOrderRegistrar = createSessionSourceRegistrar(
      'parent',
      { getBridge: () => outOfOrderFake.bridge },
      new AbortController().signal,
      () => {},
    );
    outOfOrderRegistrar.linked(
      { type: 'first_turn', stopReason: 'end_turn', result: 'ok' },
      'Review',
      'devbox',
      false,
    );
    outOfOrderRegistrar.linked(
      { type: 'settled', status: 'completed' },
      'Review',
      'devbox',
      false,
    );
    outOfOrderRegistrar.linked(accepted, 'Review', 'devbox', false);
    expect(outOfOrderFake.registerSessionSource).not.toHaveBeenCalled();

    // A sent launch registers immediately on accepted even if no settled event ever follows.
    const sentFake = makeFakeBridge();
    const sentRegistrar = createSessionSourceRegistrar(
      'parent',
      { getBridge: () => sentFake.bridge },
      new AbortController().signal,
      () => {},
    );
    sentRegistrar.linked(accepted, 'Review', 'devbox', true);
    expect(sentFake.registerSessionSource).toHaveBeenCalledOnce();
    sentRegistrar.linked(
      { type: 'settled', status: 'completed' },
      'Review',
      'devbox',
      true,
    );
    expect(sentFake.registerSessionSource).toHaveBeenCalledOnce();
  });

  it('registers a listed linked first turn when an older daemon settles completed after timeout without resending', async () => {
    const fake = makeFakeBridge({ approvalModes: { caller: 'default' } });
    const link = {
      name: 'devbox',
      url: 'https://devbox.example',
      secret: 'test',
      createdAt: '',
    };
    const binding = {
      workspaceId: 'ws-b',
      workspaceGeneration: 'gen-b',
      workspaceCwd: '/srv/ws-b',
    };
    vi.spyOn(linkClient, 'resolveLinkedWorkspace').mockResolvedValue(binding);

    let finishStream!: () => void;
    let emitEvent!: (event: linkClient.LinkedLaunchEvent) => void;
    const streamOpen = new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    const streamSpy = vi
      .spyOn(linkClient, 'streamLinkedLaunch')
      .mockImplementation(async (_link, _request, emit) => {
        emitEvent = emit;
        emit({ type: 'accepted', ...binding, sessionId: 'remote-child' });
        emit({ type: 'first_turn', stopReason: 'timeout', result: '' });
        await streamOpen;
      });

    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      isTrusted: () => true,
      readDaemonLinks: () => [link],
    });
    try {
      const result = await launcher.launch({
        callerSessionId: 'caller',
        daemon: link.name,
        workspace: 'ws-b',
        workspaceGeneration: 'gen-b',
        completion: 'first-turn',
        prompt: 'review',
        name: 'Review',
      });
      expect(result.stopReason).toBe('timeout');
      expect(fake.registerSessionSource).not.toHaveBeenCalled();

      emitEvent({ type: 'settled', status: 'completed' });
      emitEvent({ type: 'settled', status: 'completed' });
      finishStream();

      await vi.waitFor(() =>
        expect(fake.registerSessionSource).toHaveBeenCalledExactlyOnceWith(
          'caller',
          {
            title: 'Review',
            description: 'devbox',
            locator: {
              type: 'session',
              scope: 'remote',
              daemonLink: 'devbox',
              sessionId: 'remote-child',
              workspaceId: 'ws-b',
              workspaceGeneration: 'gen-b',
            },
            acceptedAt: expect.any(String),
          },
        ),
      );
      expect(streamSpy).toHaveBeenCalledOnce();
    } finally {
      finishStream();
      await launcher.stop();
    }
  });

  it('skips the source when a queued first-turn follow-up loses approval', async () => {
    const fake = makeFakeBridge({
      restoredCallerParents: { kid: 'someone-else' },
      resumable: ['kid'],
      approvalModes: { kid: 'default', caller: 'default' },
      beforeQueuedDispatch: async () => {
        fake.changeApprovalMode('caller', 'yolo');
      },
      blockAfterEvents: true,
    });
    const coordinator = new SessionArchiveCoordinator();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      getArchiveCoordinator: () => coordinator,
    });
    try {
      await expect(launcher.launch(followUp)).rejects.toThrow(
        'approval mode changed',
      );
      expect(fake.prompts).toEqual([]);
      expect(fake.registerSessionSource).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
    }
  });

  it('registers a queued follow-up dispatched after the first-turn wait expires', async () => {
    let release!: () => void;
    const queue = new Promise<void>((resolve) => (release = resolve));
    const fake = makeFakeBridge({
      restoredCallerParents: { kid: 'caller' },
      resumable: ['kid'],
      approvalModes: { kid: 'default', caller: 'default' },
      beforeQueuedDispatch: () => queue,
      blockAfterEvents: true,
    });
    const coordinator = new SessionArchiveCoordinator();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      getArchiveCoordinator: () => coordinator,
      firstTurnTimeoutMs: 10,
    });
    try {
      expect((await launcher.launch(followUp)).stopReason).toBe('timeout');
      expect(fake.registerSessionSource).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expectLocalSource(fake, WS, 'kid'));
      expect(fake.prompts).toHaveLength(1);
    } finally {
      release();
      await launcher.stop();
    }
  });

  it.each(['before', 'after'] as const)(
    'records a default local first turn only if written (failure %s write confirmation)',
    async (failure) => {
      const fake = makeFakeBridge({ blockAfterEvents: true });
      vi.spyOn(fake.bridge, 'sendPrompt').mockImplementationOnce(
        async (_sessionId, _request, _signal, context) => {
          context?.onPromptAdmitted?.();
          context?.onPromptWriteStarted?.();
          if (failure === 'before') throw new Error('ACP write failed');
          context?.onPromptDispatched?.();
          throw new Error('Turn failed');
        },
      );
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
      });
      try {
        await expect(
          launcher.launch({
            callerSessionId: 'caller',
            completion: 'first-turn',
            prompt: 'review',
          }),
        ).rejects.toThrow(
          failure === 'before' ? 'ACP write failed' : 'Turn failed',
        );
        if (failure === 'before') {
          expect(fake.registerSessionSource).not.toHaveBeenCalled();
        } else {
          expectLocalSource(fake, WS, 'sub-1');
        }
      } finally {
        await launcher.stop();
      }
    },
  );

  it('registers a fresh first turn after dispatch and before the reply', async () => {
    let dispatch!: () => void;
    const promise = new Promise<void>((resolve) => {
      dispatch = resolve;
    });
    const queued = vi.fn(() => promise);
    const fake = makeFakeBridge({
      approvalModes: { caller: 'default' },
      beforeQueuedDispatch: queued,
      blockAfterEvents: true,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      isTrusted: () => true,
      resolveWorkspace: () => ({
        kind: 'found',
        launcher,
        workspaceId: 'ws',
        workspaceCwd: WS,
        workspaceGeneration: 'gen',
        assertCurrent: () => {},
      }),
    });
    const launch = launcher.launch({
      callerSessionId: 'caller',
      workspace: WS,
      workspaceGeneration: 'gen',
      completion: 'first-turn',
      prompt: 'review',
    });
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
      expect(fake.registerSessionSource).not.toHaveBeenCalled();
      dispatch();
      await vi.waitFor(() => expectLocalSource(fake, WS, 'sub-1'));
      expect(fake.prompts).toHaveLength(1);
    } finally {
      dispatch();
      await launcher.stop();
    }
    expect((await launch).stopReason).toBe('shutdown');
  });

  it.each(['confirmed', 'failed'] as const)(
    'waits for the initial local sent prompt write before recording a source (%s write)',
    async (outcome) => {
      let dispatch!: () => void;
      const queued = new Promise<void>((resolve) => {
        dispatch = resolve;
      });
      const fake = makeFakeBridge({
        beforeQueuedDispatch: () => queued,
        beforePromptDispatch() {
          if (outcome === 'failed') throw new Error('ACP write failed');
        },
        blockAfterEvents: true,
      });
      const sendPrompt = vi.spyOn(fake.bridge, 'sendPrompt');
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
      });
      try {
        const { sessionId } = await launcher.launch({
          callerSessionId: 'caller',
          completion: 'sent',
          prompt: 'review',
        });
        expect(sendPrompt).toHaveBeenCalledOnce();
        expect(fake.registerSessionSource).not.toHaveBeenCalled();
        dispatch();
        if (outcome === 'failed') {
          await expect(sendPrompt.mock.results[0]?.value).rejects.toThrow(
            'ACP write failed',
          );
          expect(fake.prompts).toHaveLength(0);
          expect(fake.registerSessionSource).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expectLocalSource(fake, WS, sessionId));
          expect(fake.prompts).toHaveLength(1);
        }
      } finally {
        dispatch();
        await launcher.stop();
      }
    },
  );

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

  it.each([
    ['👩‍💻 Review', '👩💻 Review'],
    ['\u200d', 'sub-1'],
  ])('produces a valid source for the task name %j', async (name, title) => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: path.resolve(WS),
    });
    try {
      await launcher.launch({
        callerSessionId: 'caller',
        completion: 'sent',
        prompt: 'private prompt',
        name,
      });
      expect(fake.registerSessionSource).toHaveBeenCalledOnce();
      const input = fake.registerSessionSource.mock.calls[0]![1];
      expect(validateSessionSourceInput(input).title).toBe(title);
    } finally {
      await launcher.stop();
    }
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
