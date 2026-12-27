/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockRegisterSession,
  mockPeerMessagingStart,
  mockGetLastPeerInboxFailure,
  mockConnectionState,
  mockPersistSessionUsageOnClose,
  mockRegisterCleanup,
} from './__tests__/acp-agent-mocks.js';
import {
  makeSessionSettings,
  setupSessionMocks,
  bootInitializedAcpAgent,
  lastSessionMock,
  makeInnerConfig,
  bootAcpAgent,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { manualSessionDisplayName } from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import {
  ApprovalMode,
  SessionService,
  uiTelemetryService,
  type Config,
} from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { startSessionRegistration } from '../peerMessaging/session-registration.js';
import { registerCreateSubSessionTool } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  describe('daemon-managed sessions in the session registry', () => {
    /** Settings with cross-session messaging explicitly on. */
    function messagingOn() {
      return makeSessionSettings({
        mcpServers: {},
        agents: { crossSessionMessaging: true },
      });
    }

    // Off has to be said: the switch is on by default, so settings that
    // never mention the key are the *on* case.
    function messagingOff() {
      return makeSessionSettings({
        mcpServers: {},
        agents: { crossSessionMessaging: false },
      });
    }

    // Settings that never mention the switch: the on-by-default case.
    function messagingUnset() {
      return makeSessionSettings({ mcpServers: {} });
    }

    beforeEach(() => {
      mockRegisterSession.mockClear();
      mockPeerMessagingStart.mockReset();
      mockPeerMessagingStart.mockResolvedValue({
        close: vi.fn().mockResolvedValue(undefined),
      });
      mockGetLastPeerInboxFailure.mockReset();
      mockGetLastPeerInboxFailure.mockReturnValue(null);
    });

    // Messaging is on by default, so suites after this one bind an inbox
    // too; hand them back the bare mock rather than this suite's fake.
    afterEach(() => {
      mockPeerMessagingStart.mockReset();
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
          async (_dir, id) =>
            id === persistedId ? 'coder-agent-rs' : undefined,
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
      startSessionRegistration(
        config as unknown as Config,
        mockRegisterSession,
        {
          kind: 'headless',
          slot: 'own',
          sessionId: 'registered-session',
          qwenVersion: null,
        },
      );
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

    it('gives each hosted session a record of its own, and the shared inbox address', async () => {
      const innerConfig = await setupSessionMocks('hosted-a');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      // The inbox is bound by the first session that needs one, so the
      // address arrives after that session already has a record — the
      // ordering production sees, and the one the fan-out exists for.
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const options = mockPeerMessagingStart.mock.calls[0]![0] as {
        updateSessionRegistryIpcPath: (
          path: string,
          token: string,
        ) => Promise<void>;
        ownsSessionId: (id: string) => boolean;
      };
      await options.updateSessionRegistryIpcPath('/tmp/acp.sock', 'tok');

      expect(mockRegisterSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'hosted-a',
          cwd: '/tmp',
          // One record per session, not one per process: they have their
          // own ids, names and working directories.
          slot: 'own',
          kind: 'headless',
        }),
      );
      expect(innerConfig.trackSessionRegistration).toHaveBeenCalledTimes(1);
      // Every hosted session advertises the one inbox this process bound.
      expect(innerConfig.updateSessionRegistryIpcPath).toHaveBeenCalledWith(
        '/tmp/acp.sock',
        'tok',
      );
      // What would be held is refused instead: nobody is watching a hold
      // list on a daemon-managed session's behalf.
      expect(mockPeerMessagingStart.mock.calls[0]![0]).toMatchObject({
        presentsHolds: false,
      });
      expect(options.ownsSessionId('hosted-a')).toBe(true);
      expect(options.ownsSessionId('someone-else')).toBe(false);

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('publishes storage.getProjectRoot() as projectRoot when distinct from cwd', async () => {
      const innerConfig = await setupSessionMocks('hosted-anchor');
      innerConfig.storage.getProjectRoot.mockReturnValue(
        '/tmp/main-repo-anchor',
      );
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() =>
        expect(mockRegisterSession).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'hosted-anchor',
            cwd: '/tmp',
            projectRoot: '/tmp/main-repo-anchor',
          }),
        ),
      );

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('records the daemon as the registrant when it spawned this process', async () => {
      const previous = process.env['QWEN_CODE_SERVE'];
      process.env['QWEN_CODE_SERVE'] = '1';
      try {
        await setupSessionMocks('hosted-serve');
        vi.mocked(loadSettings).mockReturnValue(messagingOn());
        const { agent, agentPromise } =
          await bootInitializedAcpAgent(messagingOn());
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        await vi.waitFor(() =>
          expect(mockPeerMessagingStart).toHaveBeenCalled(),
        );

        expect(mockRegisterSession).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'serve' }),
        );
        mockConnectionState.resolve();
        await agentPromise;
      } finally {
        if (previous === undefined) delete process.env['QWEN_CODE_SERVE'];
        else process.env['QWEN_CODE_SERVE'] = previous;
      }
    });

    it('registers nothing while cross-session messaging is off', async () => {
      // A record with no inbox behind it would advertise an address that
      // never answers, which is worse than not being listed at all.
      await setupSessionMocks('hosted-off');
      vi.mocked(loadSettings).mockReturnValue(messagingOff());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOff());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      expect(mockPeerMessagingStart).not.toHaveBeenCalled();
      expect(mockRegisterSession).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });

    // Both suppressions, on the path that hosts daemon sessions. The setting
    // is on here, so this is the case the setting reader alone cannot see:
    // an interactive TUI under the same flag binds nothing, while a hosted
    // session that bound an inbox would publish its `ipcPath` — and having
    // one is what makes a session addressable to every peer and allowed to
    // send. Varying only the setting (the cases above) cannot tell the two
    // gates apart.
    it.each([
      ['safe mode', 'isSafeMode'],
      ['bare mode', 'getBareMode'],
    ] as const)(
      'registers nothing when the hosted session runs in %s',
      async (_label, flag) => {
        const innerConfig = await setupSessionMocks(`hosted-${flag}`);
        innerConfig[flag].mockReturnValue(true);
        vi.mocked(loadSettings).mockReturnValue(messagingOn());
        const { agent, agentPromise } =
          await bootInitializedAcpAgent(messagingOn());
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });

        expect(mockPeerMessagingStart).not.toHaveBeenCalled();
        expect(mockRegisterSession).not.toHaveBeenCalled();
        expect(innerConfig.updateSessionRegistryIpcPath).not.toHaveBeenCalled();

        mockConnectionState.resolve();
        await agentPromise;
      },
    );

    it("removes a session's record when the session goes", async () => {
      const innerConfig = await setupSessionMocks('hosted-gone');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      expect(innerConfig.unregisterSessionRegistry).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;

      // Left behind, the record would keep advertising a session that is
      // gone until this process exits.
      expect(innerConfig.unregisterSessionRegistry).toHaveBeenCalled();
    });

    it('answers for the id the record advertises after a /clear swap', async () => {
      // The sessions map is keyed by the id as it was at publication,
      // while the record a sender reads follows the Config's live id —
      // /clear swaps it under a running session. Ownership must be
      // judged against both, or every frame pinned to the advertised id
      // is answered misaddressed from then on.
      const innerConfig = await setupSessionMocks('hosted-a');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const options = mockPeerMessagingStart.mock.calls[0]![0] as {
        ownsSessionId: (id: string) => boolean;
      };

      vi.mocked(innerConfig.getSessionId).mockReturnValue('hosted-clear-2');

      expect(options.ownsSessionId('hosted-clear-2')).toBe(true);
      // The frozen publication key still answers: a skipped /clear patch
      // leaves the record advertising it.
      expect(options.ownsSessionId('hosted-a')).toBe(true);
      expect(options.ownsSessionId('someone-else')).toBe(false);

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('judges and queues a message for the session it is addressed to', async () => {
      const innerConfig = await setupSessionMocks('hosted-a');
      innerConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.AUTO_EDIT);
      const settings = makeSessionSettings({
        mcpServers: {},
        agents: { crossSessionInbound: 'accept' },
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      const { agent, agentPromise } = await bootInitializedAcpAgent(settings);
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const session = lastSessionMock!;
      const options = mockPeerMessagingStart.mock.calls[0]![0] as {
        getApprovalMode: (id?: string) => unknown;
        getPolicySetting: (id?: string) => unknown;
        submit: (
          modelText: string,
          displayText: string,
          delivery?: { msgId: string; toSessionId?: string },
        ) => boolean;
      };

      // After a /clear the record advertises the new id; the frozen key
      // still answers too.
      vi.mocked(innerConfig.getSessionId).mockReturnValue('hosted-a-2');
      for (const id of ['hosted-a', 'hosted-a-2']) {
        expect(options.getApprovalMode(id)).toBe(ApprovalMode.AUTO_EDIT);
        expect(options.getPolicySetting(id)).toBe('accept');
      }
      expect(options.getApprovalMode('someone-else')).toBeNull();

      const delivery = { msgId: 'm-1', toSessionId: 'hosted-a-2' };
      expect(options.submit('model', 'display', delivery)).toBe(true);
      expect(session.enqueuePeerMessage).toHaveBeenCalledWith(
        'model',
        'display',
        delivery,
      );
      expect(
        options.submit('model', 'display', {
          msgId: 'm-2',
          toSessionId: 'someone-else',
        }),
      ).toBe(false);
      vi.mocked(session.enqueuePeerMessage).mockReturnValue(false);
      expect(options.submit('model', 'display', delivery)).toBe(false);

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('reserves the live conversation id after /clear and rejects ambiguous peer destinations', async () => {
      const firstConfig = await setupSessionMocks('hosted-first');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const first = lastSessionMock!;
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());

      vi.mocked(firstConfig.getSessionId).mockReturnValue('hosted-current');
      await expect(
        agent.loadSession({
          sessionId: 'hosted-current',
          cwd: '/tmp',
          mcpServers: [],
        }),
      ).rejects.toMatchObject({
        data: { errorKind: 'session_id_conflict', sessionId: 'hosted-current' },
      });

      await setupSessionMocks('hosted-second');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const second = lastSessionMock!;
      vi.mocked(firstConfig.getSessionId).mockReturnValue('hosted-second');
      const options = mockPeerMessagingStart.mock.calls[0]![0] as {
        ownsSessionId: (id: string) => boolean;
        submit: (
          modelText: string,
          displayText: string,
          delivery: { msgId: string; toSessionId: string },
        ) => boolean;
      };
      expect(options.ownsSessionId('hosted-first')).toBe(true);
      expect(options.ownsSessionId('hosted-second')).toBe(false);
      expect(
        options.submit('model', 'display', {
          msgId: 'ambiguous',
          toSessionId: 'hosted-second',
        }),
      ).toBe(false);
      expect(first.enqueuePeerMessage).not.toHaveBeenCalled();
      expect(second.enqueuePeerMessage).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('tells the senders of messages a session never read', async () => {
      const close = vi.fn().mockResolvedValue(undefined);
      mockPeerMessagingStart.mockResolvedValue({ close });
      await setupSessionMocks('hosted-unread');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const unread = [{ msgId: 'm-unread', from: '/tmp/sender.sock' }];
      const take = lastSessionMock!.takeQueuedPeerDeliveries;
      vi.mocked(take).mockReturnValueOnce(unread);

      mockConnectionState.resolve();
      await agentPromise;

      // Detach before yielding to inbox teardown and sending the correction.
      expect(take.mock.invocationCallOrder[0]).toBeLessThan(
        close.mock.invocationCallOrder[0]!,
      );
      expect(close).toHaveBeenCalledExactlyOnceWith(unread);
    });

    it.each(['plain', 'managed'] as const)(
      'waits for expiries discovered during %s session teardown',
      async (shutdown) => {
        let releaseExpiry!: () => void;
        const receipt = new Promise<void>((resolve) => {
          releaseExpiry = resolve;
        });
        const expireQueued = vi.fn().mockReturnValue(receipt);
        const close = vi.fn().mockResolvedValue(undefined);
        mockPeerMessagingStart.mockResolvedValue({ close, expireQueued });
        await setupSessionMocks('hosted-late-unread');
        vi.mocked(loadSettings).mockReturnValue(messagingOn());
        const { agent, agentPromise } =
          await bootInitializedAcpAgent(messagingOn());
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        await vi.waitFor(() =>
          expect(mockPeerMessagingStart).toHaveBeenCalled(),
        );
        const unread = [{ msgId: 'requeued-during-shutdown' }];
        vi.mocked(lastSessionMock!.takeQueuedPeerDeliveries)
          .mockReturnValueOnce([])
          .mockReturnValueOnce(unread);

        const internals = agent as unknown as {
          disposeSessions: () => Promise<void>;
          finishManagedShutdown: (configs: Config[]) => Promise<void>;
        };
        const disposed = vi.fn();
        const complete = (
          shutdown === 'plain'
            ? internals.disposeSessions()
            : internals.finishManagedShutdown([])
        ).then(disposed);
        try {
          await vi.waitFor(() =>
            expect(expireQueued).toHaveBeenCalledExactlyOnceWith(unread),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(close).toHaveBeenCalledExactlyOnceWith([]);
          expect(disposed).not.toHaveBeenCalled();
        } finally {
          releaseExpiry();
          await complete;
          mockConnectionState.resolve();
          await agentPromise;
        }
      },
    );

    it('tells the senders of messages a closed session never read', async () => {
      const expireQueued = vi.fn().mockResolvedValue(undefined);
      mockPeerMessagingStart.mockResolvedValue({
        close: vi.fn().mockResolvedValue(undefined),
        expireQueued,
      });
      await setupSessionMocks('hosted-closing');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const unread = [{ msgId: 'm-unread', from: '/tmp/sender.sock' }];
      vi.mocked(lastSessionMock!.takeQueuedPeerDeliveries).mockReturnValueOnce(
        unread,
      );

      await agent.extMethod('qwen/control/session/close', {
        sessionId: 'hosted-closing',
        requireFlush: false,
      });

      await vi.waitFor(() => expect(expireQueued).toHaveBeenCalledWith(unread));
      mockConnectionState.resolve();
      await agentPromise;
    });

    it('persists session live usage before removing session telemetry on close', async () => {
      mockPersistSessionUsageOnClose.mockClear();
      vi.mocked(uiTelemetryService.removeSession).mockClear();
      const sessionConfigMock = await setupSessionMocks('hosted-usage-persist');
      sessionConfigMock.getProjectRoot = vi
        .fn()
        .mockReturnValue('/tmp/session-specific-project');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({
        cwd: '/tmp/session-specific-project',
        mcpServers: [],
      });

      await agent.extMethod('qwen/control/session/close', {
        sessionId: 'hosted-usage-persist',
        requireFlush: false,
      });

      expect(mockPersistSessionUsageOnClose).toHaveBeenCalledTimes(1);
      const [persistedConfig, persistedId] =
        mockPersistSessionUsageOnClose.mock.calls[0]!;
      expect(persistedConfig).toBe(sessionConfigMock);
      expect(persistedId).toBe('hosted-usage-persist');
      expect((persistedConfig as Config).getProjectRoot()).toBe(
        '/tmp/session-specific-project',
      );
      expect(uiTelemetryService.removeSession).toHaveBeenCalledWith(
        'hosted-usage-persist',
      );
      expect(
        mockPersistSessionUsageOnClose.mock.invocationCallOrder[0]!,
      ).toBeLessThan(
        vi.mocked(uiTelemetryService.removeSession).mock
          .invocationCallOrder[0]!,
      );
      mockConnectionState.resolve();
      await agentPromise;
    });

    it('persists and removes a rotated session id after /clear when closing the registry entry', async () => {
      mockPersistSessionUsageOnClose.mockClear();
      vi.mocked(uiTelemetryService.removeSession).mockClear();
      const sessionConfigMock = await setupSessionMocks('hosted-usage-orig');
      sessionConfigMock.getProjectRoot = vi
        .fn()
        .mockReturnValue('/tmp/rotated-session-project');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({
        cwd: '/tmp/rotated-session-project',
        mcpServers: [],
      });
      // Simulate /clear rotating Config's active session id while the registry
      // entry stays keyed by the original id.
      vi.mocked(sessionConfigMock.getSessionId).mockReturnValue(
        'hosted-usage-rotated',
      );

      await agent.extMethod('qwen/control/session/close', {
        sessionId: 'hosted-usage-orig',
        requireFlush: false,
      });

      expect(mockPersistSessionUsageOnClose).toHaveBeenCalledTimes(2);
      expect(
        mockPersistSessionUsageOnClose.mock.calls.map(([cfg, id]) => ({
          sameConfig: cfg === sessionConfigMock,
          project: (cfg as Config).getProjectRoot(),
          id,
        })),
      ).toEqual([
        {
          sameConfig: true,
          project: '/tmp/rotated-session-project',
          id: 'hosted-usage-orig',
        },
        {
          sameConfig: true,
          project: '/tmp/rotated-session-project',
          id: 'hosted-usage-rotated',
        },
      ]);
      expect(uiTelemetryService.removeSession).toHaveBeenCalledWith(
        'hosted-usage-orig',
      );
      expect(uiTelemetryService.removeSession).toHaveBeenCalledWith(
        'hosted-usage-rotated',
      );
      expect(
        mockPersistSessionUsageOnClose.mock.invocationCallOrder[1]!,
      ).toBeLessThan(
        vi.mocked(uiTelemetryService.removeSession).mock
          .invocationCallOrder[1]!,
      );
      mockConnectionState.resolve();
      await agentPromise;
    });

    it('sweeps and persists per-session live usage during disposeSessions when close throws on drain timeout', async () => {
      mockPersistSessionUsageOnClose.mockClear();
      vi.mocked(uiTelemetryService.removeSession).mockClear();
      const sessionConfigMock = await setupSessionMocks('hosted-drain-timeout');
      sessionConfigMock.getProjectRoot = vi
        .fn()
        .mockReturnValue('/tmp/drain-timeout-project');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({
        cwd: '/tmp/drain-timeout-project',
        mcpServers: [],
      });
      // Force closeStoredSession to reject before removeStoredSessionEntry runs.
      vi.mocked(lastSessionMock!.waitForActiveTurnsToSettle).mockRejectedValue(
        new Error('drain budget exceeded'),
      );

      await (
        agent as unknown as { disposeSessions(): Promise<void> }
      ).disposeSessions();

      expect(mockPersistSessionUsageOnClose).toHaveBeenCalledTimes(1);
      const [persistedConfig, persistedId] =
        mockPersistSessionUsageOnClose.mock.calls[0]!;
      expect(persistedConfig).toBe(sessionConfigMock);
      expect(persistedId).toBe('hosted-drain-timeout');
      expect(uiTelemetryService.removeSession).toHaveBeenCalledWith(
        'hosted-drain-timeout',
      );
      expect(
        mockPersistSessionUsageOnClose.mock.invocationCallOrder[0]!,
      ).toBeLessThan(
        vi.mocked(uiTelemetryService.removeSession).mock
          .invocationCallOrder[0]!,
      );
      mockConnectionState.resolve();
      await agentPromise;
    });

    it('completes disposeSessions without throwing when a staged session lacks getConfig', async () => {
      mockPersistSessionUsageOnClose.mockClear();
      vi.mocked(uiTelemetryService.removeSession).mockClear();
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      // Stage a partial session without getConfig (mirrors newSession staging
      // or minimal mocks) alongside a real drain failure so the sweep executes.
      const stagedWithoutConfig = {
        waitForActiveTurnsToSettle: vi
          .fn()
          .mockRejectedValue(new Error('staged drain error')),
      };
      (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
        'staged-no-config',
        stagedWithoutConfig,
      );

      await expect(
        (
          agent as unknown as { disposeSessions(): Promise<void> }
        ).disposeSessions(),
      ).resolves.toBeUndefined();
      expect(mockPersistSessionUsageOnClose).not.toHaveBeenCalled();
      expect(uiTelemetryService.removeSession).toHaveBeenCalledWith(
        'staged-no-config',
      );
      mockConnectionState.resolve();
      await agentPromise;
    });

    it("registers nothing when the session's own settings turn messaging off, whatever the process started with", async () => {
      // Startup settings on, session settings off: the per-setting
      // contract the docs state is about the session, and a session that
      // turned messaging off must not appear in any peer's listing.
      await setupSessionMocks('hosted-off');
      vi.mocked(loadSettings).mockReturnValue(messagingOff());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      expect(mockPeerMessagingStart).not.toHaveBeenCalled();
      expect(mockRegisterSession).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('registers a session whose own settings turn messaging on, whatever the process started with', async () => {
      // The mirror case: startup settings off, session settings on. The
      // bind fires for the first session that needs one; it is not
      // settled once for the process at boot.
      await setupSessionMocks('hosted-on');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
      );
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      expect(mockRegisterSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'hosted-on', slot: 'own' }),
      );

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('registers a hosted session whose own settings never mention the switch', async () => {
      // On by default: an explicit true and false read the same through
      // the old comparison and the helper alike, so only an unset key
      // pins that a daemon-hosted session joins without a settings edit.
      // The gate reads the session's settings, so the key is left out of
      // those too, not only the process's boot settings.
      await setupSessionMocks('hosted-unset');
      vi.mocked(loadSettings).mockReturnValue(messagingUnset());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingUnset());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      expect(mockRegisterSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'hosted-unset', slot: 'own' }),
      );

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('does not retry the bind on a platform with no inbox transport', async () => {
      // That refusal holds for every candidate path, so a second hosted
      // session could never succeed where the first did not.
      mockPeerMessagingStart.mockResolvedValue(null);
      mockGetLastPeerInboxFailure.mockReturnValue({
        cause: 'unsupported_platform',
      });
      await setupSessionMocks('hosted-platform-a');
      vi.mocked(loadSettings).mockReturnValue(messagingUnset());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingUnset());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() =>
        expect(mockPeerMessagingStart).toHaveBeenCalledTimes(1),
      );
      // Let the settled null land before the next session asks.
      await new Promise((resolve) => setTimeout(resolve, 0));

      await setupSessionMocks('hosted-platform-b');
      vi.mocked(loadSettings).mockReturnValue(messagingUnset());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockPeerMessagingStart).toHaveBeenCalledTimes(1);

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('retries the inbox bind for the next session after a failed start', async () => {
      mockPeerMessagingStart.mockResolvedValue(null);
      // Any cause but a missing transport is worth a retry: a runtime
      // directory can be fixed, or free up, while the process runs.
      mockGetLastPeerInboxFailure.mockReturnValue({ cause: 'permission' });
      await setupSessionMocks('hosted-retry-a');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() =>
        expect(mockPeerMessagingStart).toHaveBeenCalledTimes(1),
      );

      // The failed bind is not "started": the next hosted session tries
      // again rather than the process staying dark until exit.
      await setupSessionMocks('hosted-retry-b');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() =>
        expect(mockPeerMessagingStart).toHaveBeenCalledTimes(2),
      );

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('does not retry the bind once the inbox has been closed', async () => {
      mockPeerMessagingStart.mockResolvedValue(null);
      await setupSessionMocks('hosted-closed-a');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() =>
        expect(mockPeerMessagingStart).toHaveBeenCalledTimes(1),
      );

      await (
        agent as unknown as { closePeerMessaging(): Promise<void> }
      ).closePeerMessaging();

      await setupSessionMocks('hosted-closed-b');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      // A retry must not resurrect an inbox after teardown ran.
      expect(mockPeerMessagingStart).toHaveBeenCalledTimes(1);

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('gives every hosted session the one inbox, however late it binds', async () => {
      // The daemon's steady state is many sessions in one process, and
      // the bind resolves while the first is still booting. Sessions
      // published before the address arrives depend on the fan-out;
      // sessions published after it depend on the catch-up. One test
      // walks both, because in production almost every session is the
      // second kind.
      const first = await setupSessionMocks('hosted-1');
      const second = makeInnerConfig();
      second.getSessionId = vi.fn().mockReturnValue('hosted-2');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      vi.mocked(loadCliConfig)
        .mockResolvedValueOnce(first as unknown as Config)
        .mockResolvedValue(second as unknown as Config);

      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp/one', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const options = mockPeerMessagingStart.mock.calls[0]![0] as {
        updateSessionRegistryIpcPath: (
          path: string | undefined,
          token?: string,
        ) => Promise<void>;
        ownsSessionId: (id: string) => boolean;
      };

      // Fan-out: the session already published gets the address.
      await options.updateSessionRegistryIpcPath('/tmp/acp.sock', 'tok');
      expect(first.updateSessionRegistryIpcPath).toHaveBeenCalledWith(
        '/tmp/acp.sock',
        'tok',
      );

      // Catch-up: a session published afterwards gets it on registration,
      // and the bind is not attempted a second time.
      await agent.newSession({ cwd: '/tmp/two', mcpServers: [] });
      expect(second.updateSessionRegistryIpcPath).toHaveBeenCalledWith(
        '/tmp/acp.sock',
        'tok',
      );
      expect(mockPeerMessagingStart).toHaveBeenCalledTimes(1);

      // Two records, one per session, both addressable through the
      // process's single inbox.
      expect(mockRegisterSession).toHaveBeenCalledTimes(2);
      expect(
        mockRegisterSession.mock.calls.map(([fields]) => fields.sessionId),
      ).toEqual(['hosted-1', 'hosted-2']);
      expect(
        mockRegisterSession.mock.calls.every(
          ([fields]) => fields.slot === 'own',
        ),
      ).toBe(true);
      expect(options.ownsSessionId('hosted-1')).toBe(true);
      expect(options.ownsSessionId('hosted-2')).toBe(true);

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('closes the inbox and stops advertising it when the sessions go', async () => {
      const close = vi.fn().mockResolvedValue(undefined);
      mockPeerMessagingStart.mockResolvedValue({ close });
      const innerConfig = await setupSessionMocks('hosted-close');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());
      const options = mockPeerMessagingStart.mock.calls[0]![0] as {
        updateSessionRegistryIpcPath: (
          path: string | undefined,
          token?: string,
        ) => Promise<void>;
      };
      await options.updateSessionRegistryIpcPath('/tmp/acp.sock', 'tok');

      // The clearing half, driven through the callback the agent handed
      // the transport — which is what `PeerMessaging.close()` calls when
      // the socket goes. A record still naming a socket that is gone
      // sends every peer at a dead address until the PID is swept.
      await options.updateSessionRegistryIpcPath(undefined, undefined);
      expect(innerConfig.updateSessionRegistryIpcPath).toHaveBeenLastCalledWith(
        undefined,
        undefined,
      );

      mockConnectionState.resolve();
      await agentPromise;

      // And the socket itself is closed on the way out, rather than left
      // listening for the life of the process.
      expect(close).toHaveBeenCalled();
    });

    it('arms the inbox close as exit cleanup, for the paths teardown never reaches', async () => {
      // A bare SIGTERM to a `qwen --acp` child reaches neither
      // disposeSessions nor finishManagedShutdown; runExitCleanup is
      // what runs there, so the close has to be registered with it.
      const close = vi.fn().mockResolvedValue(undefined);
      mockPeerMessagingStart.mockResolvedValue({ close });
      await setupSessionMocks('hosted-signal');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());

      expect(mockRegisterCleanup).toHaveBeenCalled();
      const armed = mockRegisterCleanup.mock.calls.map(
        ([entry]) => entry as () => Promise<void> | void,
      );
      await Promise.all(armed.map((entry) => entry()));
      expect(close).toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('aborts in-flight generations before waiting on the inbox drain', async () => {
      // The close can hang on a slow drain; a running turn must not keep
      // executing tools after the client is gone while it waits.
      let releaseClose: () => void = () => {};
      const close = vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releaseClose = resolve;
          }),
      );
      mockPeerMessagingStart.mockResolvedValue({ close });
      const innerConfig = await setupSessionMocks('hosted-drain');
      vi.mocked(loadSettings).mockReturnValue(messagingOn());
      const { agent, agentPromise } =
        await bootInitializedAcpAgent(messagingOn());
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await vi.waitFor(() => expect(mockPeerMessagingStart).toHaveBeenCalled());

      const internals = agent as unknown as {
        generationControllers: Map<
          string,
          { sessionId: string; controller: AbortController }
        >;
        disposeSessions: () => Promise<void>;
      };
      const controller = new AbortController();
      internals.generationControllers.set('req-1', {
        sessionId: 'hosted-drain',
        controller,
      });

      const disposed = internals.disposeSessions();
      await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
      expect(close).toHaveBeenCalled();
      // The record teardown still waits for the drain: the address clear
      // is a patch the records must still be there for.
      expect(innerConfig.unregisterSessionRegistry).not.toHaveBeenCalled();

      releaseClose();
      await disposed;
      expect(innerConfig.unregisterSessionRegistry).toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });
  });

  it('declares create_sub_session on the session it creates', async () => {
    const innerConfig = await setupSessionMocks('session-sub-session-tool');
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // This session's registry was built by `config.initialize()`, before the
    // Session wired the sub-session spawner, so the core-side gate in
    // `createToolRegistry` cannot cover it — the daemon declares it here or
    // nowhere.
    expect(vi.mocked(registerCreateSubSessionTool).mock.calls[0]?.[0]).toBe(
      innerConfig as unknown as Config,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('awaits create_sub_session registration before the new session is served', async () => {
    // The registration is awaited inside session creation, not fire-and-
    // forgotten: once `newSession` responds, the client can send its first
    // prompt immediately, and that turn's declarations are computed from the
    // registry as it stands — the tool must already be declared by then.
    const innerConfig = await setupSessionMocks(
      'session-sub-session-tool-await',
    );
    const { agent, agentPromise } = await bootAcpAgent();

    let resolveRegistration!: () => void;
    const registration = new Promise<void>((resolve) => {
      resolveRegistration = resolve;
    });
    vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(registration);

    let settled = false;
    const sessionPromise = agent
      .newSession({ cwd: '/tmp', mcpServers: [] })
      .then((result) => {
        settled = true;
        return result;
      });

    await vi.waitFor(() =>
      expect(registerCreateSubSessionTool).toHaveBeenCalledWith(
        innerConfig as unknown as Config,
      ),
    );
    expect(settled).toBe(false);

    resolveRegistration();
    await sessionPromise;
    expect(settled).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    'enable',
    'clear',
    'repoint',
    'remove-provider',
    'change-protocol',
    'unchanged',
    'busy-enable',
    'busy-clear',
    'busy-provider',
    'busy-protocol',
    'setter-failure',
    'registry-failure',
    'already-applied',
  ])(
    'reconciles image settings on general workspace reload (%s)',
    async (scenario) => {
      const sessionId = `session-image-reload-${scenario}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const oldImage = 'openai:image\0https://old.example/v1';
      const newImage = 'openai:image\0https://new.example/v1';
      const busy = scenario.startsWith('busy-');
      const providersChanged = [
        'remove-provider',
        'change-protocol',
        'busy-provider',
        'busy-protocol',
        'registry-failure',
        'already-applied',
      ].includes(scenario);
      const nextImage = ['clear', 'busy-clear'].includes(scenario)
        ? undefined
        : providersChanged || scenario === 'unchanged'
          ? oldImage
          : newImage;
      const nextFast = ['clear', 'busy-clear'].includes(scenario)
        ? undefined
        : 'openai:fast-next';
      const nextCompaction = ['clear', 'busy-clear'].includes(scenario)
        ? undefined
        : 'openai:compaction-next';
      let merged: Record<string, unknown> = {
        mcpServers: {},
        imageModel: ['enable', 'busy-enable'].includes(scenario)
          ? undefined
          : oldImage,
        fastModel: 'openai:fast',
        compactionModel: 'openai:compaction',
        modelProviders: { openai: [{ id: 'image', imageOnly: true }] },
      };
      const settings = makeSessionSettings();
      Object.defineProperty(settings, 'merged', { get: () => merged });
      vi.mocked(settings.reloadScopeFromDisk).mockImplementation(() => {
        merged = {
          ...merged,
          imageModel: nextImage,
          fastModel: nextFast,
          compactionModel: nextCompaction,
          ...([
            'remove-provider',
            'busy-provider',
            'registry-failure',
            'already-applied',
          ].includes(scenario)
            ? { modelProviders: { openai: [] } }
            : {}),
          ...([
            'change-protocol',
            'busy-protocol',
            'registry-failure',
            'already-applied',
          ].includes(scenario)
            ? { providerProtocol: { openai: 'anthropic' } }
            : {}),
        };
        return true;
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      const { agent, agentPromise } = await bootInitializedAcpAgent(settings);
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        if (scenario === 'already-applied') {
          innerConfig.reloadModelProvidersConfig(
            { openai: [] },
            { openai: 'anthropic' },
          );
        }
        innerConfig.setImageModel.mockClear();
        innerConfig.setFastModel.mockClear();
        innerConfig.setCompactionModel.mockClear();
        innerConfig.reloadModelProvidersConfig.mockClear();
        innerConfig.refreshAuth.mockClear();
        innerConfig.applyWorkflowsEnabledSetting.mockClear();
        if (busy) lastSessionMock!.isIdle.mockReturnValue(false);
        if (scenario === 'setter-failure') {
          innerConfig.setImageModel.mockRejectedValueOnce(
            new Error('Image tools refresh failed'),
          );
        }
        if (scenario === 'registry-failure') {
          innerConfig.reloadModelProvidersConfig.mockImplementationOnce(() => {
            throw new Error('Invalid registry');
          });
        }
        const result = await agent.extMethod(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: '/tmp' },
        );
        expect(result).toMatchObject({
          sessionsRefreshed: busy ? [] : [sessionId],
          sessionsSkipped: busy ? [sessionId] : [],
        });
        if (busy) {
          expect(innerConfig.setImageModel).not.toHaveBeenCalled();
          expect(innerConfig.setFastModel).not.toHaveBeenCalled();
          expect(innerConfig.setCompactionModel).not.toHaveBeenCalled();
        } else {
          expect(innerConfig.setImageModel).toHaveBeenCalledExactlyOnceWith(
            nextImage,
          );
          expect(innerConfig.setFastModel).toHaveBeenCalledExactlyOnceWith(
            nextFast,
          );
          expect(
            innerConfig.setCompactionModel,
          ).toHaveBeenCalledExactlyOnceWith(nextCompaction);
        }
        expect(innerConfig.reloadModelProvidersConfig).toHaveBeenCalledTimes(
          providersChanged && !busy && scenario !== 'already-applied' ? 1 : 0,
        );
        expect(innerConfig.refreshAuth).toHaveBeenCalledTimes(
          providersChanged && !busy && scenario !== 'already-applied' ? 1 : 0,
        );
        if (providersChanged && !busy && scenario !== 'already-applied') {
          expect(
            innerConfig.reloadModelProvidersConfig.mock.invocationCallOrder[0],
          ).toBeLessThan(
            innerConfig.setImageModel.mock.invocationCallOrder[0]!,
          );
        }
        if (scenario === 'setter-failure') {
          expect(
            innerConfig.applyWorkflowsEnabledSetting,
          ).toHaveBeenCalledOnce();
        }
        lastSessionMock!.isIdle.mockReturnValue(true);
        for (let reload = 0; reload < 2; reload++) {
          const idleResult = await agent.extMethod(
            SERVE_CONTROL_EXT_METHODS.workspaceReload,
            { cwd: '/tmp' },
          );
          expect(idleResult).toMatchObject({
            sessionsRefreshed: [sessionId],
            sessionsSkipped: [],
            changedKeys: [],
          });
          expect(innerConfig.setImageModel).toHaveBeenLastCalledWith(nextImage);
          expect(innerConfig.setImageModel).toHaveBeenCalledTimes(
            (busy ? 0 : 1) + reload + 1,
          );
          expect(innerConfig.setFastModel).toHaveBeenLastCalledWith(nextFast);
          expect(innerConfig.setFastModel).toHaveBeenCalledTimes(
            (busy ? 0 : 1) + reload + 1,
          );
          expect(innerConfig.setCompactionModel).toHaveBeenLastCalledWith(
            nextCompaction,
          );
          expect(innerConfig.setCompactionModel).toHaveBeenCalledTimes(
            (busy ? 0 : 1) + reload + 1,
          );
          expect(innerConfig.reloadModelProvidersConfig).toHaveBeenCalledTimes(
            scenario === 'registry-failure'
              ? 2
              : providersChanged && scenario !== 'already-applied'
                ? 1
                : 0,
          );
          expect(innerConfig.refreshAuth).toHaveBeenCalledTimes(
            scenario === 'registry-failure'
              ? 2
              : providersChanged && scenario !== 'already-applied'
                ? 1
                : 0,
          );
          expect(innerConfig.getModelProvidersConfig()).toEqual(
            merged['modelProviders'],
          );
          expect(innerConfig.getProviderProtocolConfig()).toEqual(
            merged['providerProtocol'] ?? {},
          );
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );
});
