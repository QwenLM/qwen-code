/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

const { stderrLines, updateSessionOrganization } = vi.hoisted(() => ({
  stderrLines: [] as string[],
  updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({ updateSessionOrganization }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

describe('unattached sub-session permission bound (#19253)', () => {
  const WS = '/tmp/ws-sub-session-perm';

  it('threads personInitiated for regular and standalone /send spawns', async () => {
    const fake = makeFakeBridge({
      callerSourceTypes: { 'caller-standalone': 'standalone' },
      restoredCallerParents: { kid: 'caller' },
      approvalModes: { caller: 'default', kid: 'default' },
      resumable: ['kid'],
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const createChildWithInitialPrompt = vi.fn(
      async (
        request: {
          sessionId: string;
          parentSessionId: string;
          promptId: string;
          personInitiated?: boolean;
        },
        prompt: string,
      ) => ({
        session: {
          sessionId: request.sessionId,
          workspaceCwd: WS,
          attached: false,
          sourceType: 'standalone' as const,
          sourcePersisted: true,
          parentSessionPersisted: true,
          modelApplied: false,
        },
        projectlessOutputDirectory: `${WS}/conversation-${request.sessionId}`,
        workingDirectory: { state: 'ready' as const },
        initialPrompt: {
          promptId: request.promptId,
          lastEventId: 37,
          turn: Promise.resolve({ stopReason: 'end_turn' as const }),
        },
        prompt,
      }),
    );
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      getStandaloneSessionService: () => ({
        createChildWithInitialPrompt,
        resume: vi.fn(),
        continueSession: vi.fn(async (_sessionId, dispatch) =>
          dispatch({ bridge: fake.bridge } as never, 'caller-standalone'),
        ),
      }),
    });

    await launcher.launchForPerson({
      prompt: 'human spawned',
      callerSessionId: 'caller',
    });
    expect(fake.spawns[0]).toEqual(
      expect.objectContaining({
        parentSessionId: 'caller',
        personInitiated: true,
      }),
    );

    await launcher.launchForPerson({
      prompt: 'human standalone spawned',
      callerSessionId: 'caller-standalone',
    });
    expect(createChildWithInitialPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'caller-standalone',
        personInitiated: true,
      }),
      'human standalone spawned',
    );
  });

  it('does not cancel a healthy streaming sub-session when first-turn or sent drain times out', async () => {
    const fake = makeFakeBridge({
      events: () => [chunk('still building...')],
      blockAfterEvents: true,
    });
    const cancelled: string[] = [];
    fake.bridge.cancelSession = (async (sessionId: string) => {
      cancelled.push(sessionId);
    }) as AcpSessionBridge['cancelSession'];

    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 25,
      sentModeDrainTimeoutMs: 25,
    });

    const first = await launcher.launch({
      prompt: 'long build',
      completion: 'first-turn',
      callerSessionId: 'caller',
    });
    expect(first.stopReason).toBe('timeout');
    expect(first.result).toBe('still building...');

    await launcher.launch({
      prompt: 'long background build',
      completion: 'sent',
      callerSessionId: 'caller',
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(cancelled).toEqual([]);
    expect(fake.closes).toEqual([]);
    expect(fake.kills).toEqual([]);
  });

  it('completes cleanly without cancelling when an unattended sub-session permission resolves as timeout cancellation', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [
        {
          v: 1,
          type: 'permission_requested',
          data: { sessionId: '', requestId: 'perm-1' },
        },
        {
          v: 1,
          type: 'permission_resolved',
          data: {
            sessionId: '',
            requestId: 'perm-1',
            outcome: { kind: 'cancelled', reason: 'timeout' },
          },
        },
        chunk('continued after permission timeout'),
        turnComplete(pid),
      ],
    });
    const cancelled: string[] = [];
    fake.bridge.cancelSession = (async (sessionId: string) => {
      cancelled.push(sessionId);
    }) as AcpSessionBridge['cancelSession'];

    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 100,
    });

    const outcome = await launcher.launch({
      prompt: 'trigger tool permission',
      completion: 'first-turn',
      callerSessionId: 'caller',
    });
    expect(outcome.stopReason).toBe('end_turn');
    expect(outcome.result).toBe('continued after permission timeout');
    expect(cancelled).toEqual([]);
  });

  it('forwards backgroundClient: true and stored parent metadata on reaped parent restore (#19253 R1-3)', async () => {
    const chatsDir = mkdtempSync(join(tmpdir(), 'reaped-parent-'));
    const chats = vi
      .spyOn(SessionService.prototype, 'getChatsDirForArchiveState')
      .mockReturnValue(chatsDir);
    const resolve = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValue('parent-reaped');
    const read = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValue({
        parentSessionId: 'grandparent',
        personInitiated: true,
      });
    const fake = makeFakeBridge({
      events: (pid) => [chunk('durable result'), turnComplete(pid)],
      reapedParentSessionId: 'parent-reaped',
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });

    try {
      const launched = await launcher.launch({
        prompt: 'finish after parent goes idle',
        completion: 'sent',
        callerSessionId: 'parent-reaped',
      });
      await vi.waitFor(() =>
        expect(fake.parentObserverClosures).toEqual([launched.sessionId]),
      );
      expect(resolve).toHaveBeenCalledWith('parent-reaped');
      expect(read).toHaveBeenCalledWith('parent-reaped', 'active');
      expect(fake.resumes).toEqual([
        {
          sessionId: 'parent-reaped',
          workspaceCwd: WS,
          backgroundClient: true,
          parentSessionId: 'grandparent',
          personInitiated: true,
        },
      ]);
    } finally {
      read.mockRestore();
      resolve.mockRestore();
      chats.mockRestore();
      launcher.stop();
      rmSync(chatsDir, { recursive: true, force: true });
    }
  });

  it('forwards backgroundClient: true on follow-up bridge.resumeSession (#19253 R1-3)', async () => {
    const fake = makeFakeBridge({
      resumable: ['sub-1'],
      approvalModes: { caller: 'default', 'sub-1': 'default' },
      events: (pid) => [chunk('follow up ok'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });

    await fake.bridge.spawnOrAttach({
      workspaceCwd: WS,
      sessionScope: 'thread',
      parentSessionId: 'caller',
    });
    const res = await launcher.launch({
      prompt: 'follow up',
      completion: 'first-turn',
      callerSessionId: 'caller',
      sessionId: 'sub-1',
    });
    expect(res.sessionId).toBe('sub-1');
    expect(fake.resumes).toContainEqual(
      expect.objectContaining({
        sessionId: 'sub-1',
        workspaceCwd: WS,
        backgroundClient: true,
      }),
    );
    launcher.stop();
  });
});
