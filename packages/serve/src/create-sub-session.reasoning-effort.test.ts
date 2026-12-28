/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { makeFakeBridge } from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import * as linkClient from './daemon-link-client.js';
import type { DaemonLink } from './daemon-links.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

describe('create_sub_session reasoningEffort', () => {
  const WS = '/tmp/ws';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies an explicit reasoningEffort on the inherited model', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });

    await launcher.launch({
      prompt: 'think less',
      completion: 'sent',
      reasoningEffort: 'low',
      callerSessionId: 'caller-1',
    });

    expect(fake.spawns[0]).toEqual({
      workspaceCwd: WS,
      sessionScope: 'thread',
      parentSessionId: 'caller-1',
      sourceType: 'sub_session',
      startupConfig: {
        modelServiceId: 'parent(openai)',
        reasoningEffort: 'low',
      },
    });
    launcher.stop();
  });

  it('applies model and reasoningEffort together via startupConfig', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });

    await launcher.launch({
      prompt: 'greet',
      completion: 'sent',
      model: 'model-x',
      reasoningEffort: 'none',
      callerSessionId: 'caller-1',
    });

    expect(fake.spawns[0]).toEqual({
      workspaceCwd: WS,
      sessionScope: 'thread',
      parentSessionId: 'caller-1',
      sourceType: 'sub_session',
      startupConfig: {
        modelServiceId: 'model-x',
        reasoningEffort: 'none',
      },
    });
    expect(fake.spawns[0]).not.toHaveProperty('modelServiceId');
    launcher.stop();
  });

  it('refuses reasoningEffort when no model can be resolved', async () => {
    const fake = makeFakeBridge();
    vi.mocked(fake.bridge.getSessionContextStatus).mockResolvedValue({
      state: { configOptions: [] },
    } as never);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });

    await expect(
      launcher.launch({
        prompt: 'think',
        completion: 'sent',
        reasoningEffort: 'high',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/reasoningEffort requires a model/i);
    expect(fake.spawns).toEqual([]);
    launcher.stop();
  });

  it('passes standalone model and reasoningEffort through startupConfig', async () => {
    const fake = makeFakeBridge({
      callerSourceTypes: { 'caller-standalone': 'standalone' },
    });
    const createChildWithInitialPrompt = vi.fn(
      async (request: {
        sessionId: string;
        parentSessionId: string;
        promptId: string;
      }) => ({
        session: {
          sessionId: request.sessionId,
          workspaceCwd: WS,
          attached: false,
          sourceType: 'standalone',
          sourcePersisted: true,
          parentSessionPersisted: true,
        },
        projectlessOutputDirectory: `${WS}/conversation-${request.sessionId}`,
        workingDirectory: { state: 'ready' as const },
        initialPrompt: {
          promptId: request.promptId,
          lastEventId: 37,
          turn: Promise.resolve({ stopReason: 'end_turn' as const }),
        },
      }),
    );
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getStandaloneSessionService: () => ({
        createChildWithInitialPrompt,
        resume: vi.fn(),
        continueSession: vi.fn(),
      }),
      boundWorkspace: WS,
    });

    await launcher.launch({
      prompt: 'standalone child task',
      completion: 'sent',
      model: 'model-x',
      reasoningEffort: 'low',
      callerSessionId: 'caller-standalone',
    });

    expect(createChildWithInitialPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'caller-standalone',
        startupConfig: {
          modelServiceId: 'model-x',
          reasoningEffort: 'low',
        },
      }),
      'standalone child task',
    );
    expect(createChildWithInitialPrompt.mock.calls[0]?.[0]).not.toHaveProperty(
      'modelServiceId',
    );
    launcher.stop();
  });

  it('rejects a spawn that does not confirm the requested effort', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const spawn = fake.bridge.spawnOrAttach;
    vi.spyOn(fake.bridge, 'spawnOrAttach').mockImplementationOnce(
      async (req) => ({
        ...(await spawn(req)),
        startupConfigApplied: {
          modelServiceId: req.startupConfig!.modelServiceId,
          reasoningEffort: 'high',
        },
      }),
    );
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    try {
      await expect(
        launcher.launch({
          prompt: 'think less',
          completion: 'sent',
          reasoningEffort: 'low',
          callerSessionId: 'caller-1',
        }),
      ).rejects.toThrow(/requested reasoning effort/);
      expect(fake.prompts).toEqual([]);
      expect(fake.closes).toContain('sub-1');
    } finally {
      remove.mockRestore();
      launcher.stop();
    }
  });
});

describe('linked create_sub_session reasoningEffort', () => {
  const WS_A = '/tmp/ws-a';
  const WS_B = '/tmp/ws-b';
  const BINDING = {
    workspaceId: 'ws-b',
    workspaceCwd: WS_B,
    workspaceGeneration: 'generation-b',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function caller() {
    const a = makeFakeBridge({
      approvalModes: { caller: 'default' },
      titles: { caller: 'Fix CI' },
    });
    const link: DaemonLink = {
      name: 'devbox',
      url: 'https://devbox.example',
      secret: 'good-secret',
      createdAt: '',
    };
    const launcherA = createSubSessionLauncher({
      getBridge: () => a.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS_A,
      isTrusted: () => true,
      readDaemonLinks: () => [link],
      maxConcurrentPerCaller: 1,
    });
    return { launcherA };
  }

  const launchInfo = {
    prompt: 'read QWEN.md',
    completion: 'sent' as const,
    workspace: WS_B,
    workspaceGeneration: 'generation-b',
    daemon: 'devbox',
    callerSessionId: 'caller',
  };

  it('forwards reasoningEffort when the target advertises it', async () => {
    const { launcherA } = caller();
    vi.spyOn(linkClient, 'resolveLinkedWorkspace').mockImplementation(
      async (_link, _selector, _signal, _followUp, capabilities) => {
        if (capabilities) {
          capabilities.requestedReasoningEffort = true;
          capabilities.callerReasoningEffort = true;
        }
        return BINDING;
      },
    );
    let forwarded: { reasoningEffort?: string } | undefined;
    vi.spyOn(linkClient, 'streamLinkedLaunch').mockImplementation(
      async (_link, request, emit) => {
        forwarded = request;
        emit({ type: 'accepted', sessionId: 'child', ...BINDING });
        emit({ type: 'settled', status: 'completed' });
      },
    );
    try {
      await launcherA.launch({
        ...launchInfo,
        reasoningEffort: 'low',
      });
      expect(forwarded).toMatchObject({ reasoningEffort: 'low' });
      expect(forwarded).not.toHaveProperty('callerReasoningEffort');
    } finally {
      launcherA.stop();
    }
  });

  it('refuses reasoningEffort when the target daemon is too old', async () => {
    const { launcherA } = caller();
    vi.spyOn(linkClient, 'resolveLinkedWorkspace').mockResolvedValue(BINDING);
    try {
      await expect(
        launcherA.launch({
          ...launchInfo,
          reasoningEffort: 'low',
        }),
      ).rejects.toThrow(/does not support per-launch reasoning effort/);
      await expect(
        launcherA.launch({
          callerSessionId: 'caller',
          completion: 'sent',
          prompt: 'start a local task',
        }),
      ).resolves.toHaveProperty('sessionId');
    } finally {
      launcherA.stop();
    }
  });
});
