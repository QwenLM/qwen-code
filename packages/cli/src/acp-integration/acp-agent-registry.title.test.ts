/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockRegisterSession,
  mockPeerMessagingStart,
  mockGetLastPeerInboxFailure,
  mockConnectionState,
} from './__tests__/acp-agent-mocks.js';
import {
  makeSessionSettings,
  setupSessionMocks,
  bootInitializedAcpAgent,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { manualSessionDisplayName } from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { SessionService, type Config } from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { startSessionRegistration } from '../peerMessaging/session-registration.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('ACP session titles in the session registry', () => {
  function messagingOn() {
    return makeSessionSettings({
      mcpServers: {},
      agents: { crossSessionMessaging: true },
    });
  }

  beforeEach(() => {
    mockPeerMessagingStart.mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
    });
    mockGetLastPeerInboxFailure.mockReturnValue(null);
  });

  it.each([
    ['hosted-resume', 'hosted-resume'],
    [
      '6BA7B810-9DAD-11D1-80B4-00C04FD430C8',
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    ],
  ])(
    'tracks the hosted title for %s separately from its registry key',
    async (persistedId, key) => {
      const config = await setupSessionMocks(persistedId);
      vi.mocked(manualSessionDisplayName).mockImplementationOnce(
        async (_dir, id) => (id === persistedId ? 'coder-agent-rs' : undefined),
      );
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        await config.trackSessionRegistration.mock.calls[0]![0];
        await expect(
          config.trackSessionRegistration.mock.calls[0]![1],
        ).resolves.toBe('coder-agent-rs');
        expect(manualSessionDisplayName).toHaveBeenCalledWith(
          path.join('/tmp', 'chats'),
          persistedId,
        );
        expect(mockRegisterSession).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: key,
            slot: 'own',
          }),
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('never borrows a title from a different session during registration', async () => {
    const config = await setupSessionMocks('other-session');
    vi.mocked(manualSessionDisplayName).mockClear();
    startSessionRegistration(config as unknown as Config, mockRegisterSession, {
      kind: 'headless',
      slot: 'own',
      sessionId: 'registered-session',
      qwenVersion: null,
    });
    expect(mockRegisterSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'registered-session' }),
    );
    expect(manualSessionDisplayName).not.toHaveBeenCalled();
    expect(config.trackSessionRegistration.mock.calls[0]![1]).toBeUndefined();
  });

  it('publishes live ACP and serve renames through the owning recorder', async () => {
    const sessionId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const config = await setupSessionMocks(sessionId);
    vi.mocked(loadSettings).mockReturnValue(messagingOn());
    const { agent, agentPromise } =
      await bootInitializedAcpAgent(messagingOn());
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-rename-'));
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const updateSessionRegistryName = vi.fn();
      config.storage.getProjectDir.mockReturnValue(root);
      Object.assign(config, {
        updateSessionRegistryName,
        getResumedSessionData: () => undefined,
      });
      const recorder = new ChatRecordingService(
        config as unknown as Config,
        undefined,
        true,
      );
      recorder.activate({
        sessionId,
        appendJsonLine: vi.fn().mockResolvedValue(undefined),
        assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
        release: vi.fn().mockResolvedValue(undefined),
      } as unknown as Parameters<ChatRecordingService['activate']>[0]);
      config.getChatRecordingService.mockReturnValue(recorder);

      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
        sessionId,
        displayName: 'first-name',
      });
      await agent.extMethod('renameSession', {
        cwd: '/tmp',
        sessionId,
        title: 'second-name',
      });

      expect(updateSessionRegistryName.mock.calls).toEqual([
        ['first-name', 'manual'],
        ['second-name', 'manual'],
      ]);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(['saved', 'uppercase', 'failed', 'rotated', 'closed'])(
    'publishes a persisted rename without a recorder only to its live owner (%s)',
    async (outcome) => {
      const sessionId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const persistedId =
        outcome === 'uppercase' ? sessionId.toUpperCase() : sessionId;
      const config = await setupSessionMocks(persistedId);
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        const publish = vi.fn();
        Object.assign(config, { updateSessionRegistryName: publish });
        config.getChatRecordingService.mockReturnValue(undefined);
        const renameSession = vi.fn(async () => {
          expect(publish).not.toHaveBeenCalled();
          if (outcome === 'rotated')
            config.getSessionId.mockReturnValue('next');
          if (outcome === 'closed') {
            await agent.extMethod('qwen/control/session/close', {
              sessionId,
              requireFlush: false,
            });
          }
          return outcome !== 'failed';
        });
        vi.mocked(SessionService).mockImplementationOnce(
          () => ({ renameSession }) as unknown as SessionService,
        );
        await expect(
          agent.extMethod('renameSession', {
            cwd: '/tmp',
            sessionId,
            title: 'renamed',
          }),
        ).resolves.toEqual({ success: outcome !== 'failed' });
        expect(renameSession).toHaveBeenCalledWith(sessionId, 'renamed');
        if (outcome === 'uppercase') {
          expect(config.getSessionId()).toBe(persistedId);
        }
        expect(publish.mock.calls).toEqual(
          outcome === 'saved' || outcome === 'uppercase'
            ? [['renamed', 'manual']]
            : [],
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );
});
