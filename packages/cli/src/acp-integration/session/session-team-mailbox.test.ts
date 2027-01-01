/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HOLD_CATEGORIES,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  makeBridge,
  makeChannel,
  WS_A,
} from '@qwen-code/acp-bridge/internal/testUtils';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { InProcessBackend } from '@qwen-code/qwen-code-core/agents/backends/InProcessBackend.js';
import { MAX_BACKGROUND_NOTIFICATION_QUEUE } from '@qwen-code/qwen-code-core/agents/background-notification-queue.js';
import { TeamManager } from '@qwen-code/qwen-code-core/agents/team/TeamManager.js';
import { TeamCoordinationHarness } from '@qwen-code/qwen-code-core/agents/team/test-utils/coordination-harness.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import {
  getInboxPath,
  readInbox,
  writeMessage,
} from '@qwen-code/qwen-code-core/agents/team/mailbox.js';
import { SendMessageType } from '@qwen-code/qwen-code-core';
import { ActiveWorkReporter } from '../active-work-reporter.js';
import { Session } from './Session.js';
import {
  createEmptyStream,
  createOpenStream,
  mockBackgroundShellRegistry,
  mockChat,
  mockClient,
  mockConfig,
  mockLlmClient,
  mockSettings,
  session,
  setTestSession,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, write: vi.fn(fs.write) };
});
vi.mock('node:fs/promises', { spy: true });

describe('Session', () => {
  setupSessionTests();

  it('delivers the team leader mailbox as its own ACP turn', async () => {
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'acp-team-inbox-'),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    const manager = new TeamManager(new InProcessBackend(mockConfig), {
      name: 'acp-team',
      createdAt: Date.now(),
      leadAgentId: 'leader',
      members: [],
    });
    try {
      const onTeamChanged = vi.mocked(mockConfig.onTeamManagerChange).mock
        .calls[0]?.[0];
      onTeamChanged?.(manager);
      let markStreaming!: () => void;
      const streaming = new Promise<void>((resolve) => {
        markStreaming = resolve;
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementationOnce(
          async (
            _model: string,
            request: { config: { abortSignal: AbortSignal } },
          ) =>
            createOpenStream(
              [],
              request.config.abortSignal,
              new Promise<void>(() => {}),
              markStreaming,
            ),
        )
        .mockImplementation(async () => createEmptyStream());

      await writeMessage('acp-team', 'leader', {
        from: 'researcher',
        text: 'The reproduction passed.',
        summary: 'Keep **this** summary.',
        timestamp: new Date().toISOString(),
        read: false,
      });
      await manager.drainLeaderInbox();
      expect((await readInbox('acp-team', 'leader'))[0]?.read).toBe(true);
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1),
      );
      const parts = (
        vi.mocked(mockChat.sendMessageStream).mock.calls[0]![1] as {
          message: Array<{ text: string }>;
        }
      ).message;
      expect(
        parts.some(
          ({ text }) =>
            text.includes('<teammate_message') &&
            text.includes('The reproduction passed.'),
        ),
      ).toBe(true);
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTurn: expect.objectContaining({
                kind: 'teammate',
                label: 'researcher: Keep **this** summary.',
              }),
            }),
          }),
        }),
      );

      await manager.drainLeaderInbox();
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);

      await streaming;
      await session.cancelPendingPrompt();
      await writeMessage('acp-team', 'leader', {
        from: 'researcher',
        text: 'Wait for the leader to resume.',
        timestamp: new Date().toISOString(),
        read: false,
      });
      await manager.drainLeaderInbox();
      expect((await readInbox('acp-team', 'leader')).at(-1)?.read).toBe(false);
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'Resume the investigation.' }],
      });
      await manager.drainLeaderInbox();
      expect((await readInbox('acp-team', 'leader')).at(-1)?.read).toBe(true);
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3),
      );

      const detach = vi.spyOn(manager, 'setLeaderMessageCallback');
      session.dispose();
      expect(mockConfig.onTeamManagerChange).toHaveBeenLastCalledWith(
        null,
        onTeamChanged,
      );
      expect(detach).toHaveBeenLastCalledWith(null);
      await writeMessage('acp-team', 'leader', {
        from: 'researcher',
        text: 'This still belongs to the mailbox.',
        timestamp: new Date().toISOString(),
        read: false,
      });
      await manager.drainLeaderInbox();
      expect((await readInbox('acp-team', 'leader')).at(-1)?.read).toBe(false);
    } finally {
      session.dispose();
      await manager.cleanup();
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  it.each(['terminal', 'idle'] as const)(
    'reaps the detached leader when the last report ran and the teammate is %s',
    async (lastStatus) => {
      const team = await TeamCoordinationHarness.create();
      vi.stubEnv('QWEN_HOME', team.tmpDir);
      const manager = team.teamManager;
      let reporter!: ActiveWorkReporter;
      const handle = makeChannel({
        initializeImpl: (request) => ({
          protocolVersion: PROTOCOL_VERSION,
          authMethods: [],
          agentCapabilities: {},
          _meta: {
            [ACTIVE_WORK_HEARTBEAT_META_KEY]:
              request._meta?.[ACTIVE_WORK_HEARTBEAT_META_KEY],
          },
        }),
        newSessionImpl: () => ({ sessionId: session.sessionId }),
        promptImpl: async (request) => {
          const response = await session.prompt(request);
          await reporter.flush();
          return response;
        },
        extMethodImpl: (method) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
          const holds = session.collectActiveWorkHolds({
            includeScheduledTasks: true,
          });
          return { closed: holds.length === 0, holds };
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      let finishReport!: () => void;
      const reportGate = new Promise<void>((resolve) => {
        finishReport = resolve;
      });
      try {
        session.dispose();
        vi.mocked(mockConfig.getTeamManager).mockReturnValue(manager);
        const { sessionId, clientId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        reporter = new ActiveWorkReporter(
          (method, params) =>
            handle.agentConnection.extNotification(method, params),
          () => [session],
          ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
          ACTIVE_WORK_HOLD_CATEGORIES,
        );
        setTestSession(
          new Session(
            sessionId,
            mockConfig,
            handle.agentConnection,
            mockSettings,
            undefined,
            () => reporter.notifyChanged(),
          ),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            await team.spawnTeammate('researcher', {
              onStart: (agent) => agent.setStatus(AgentStatus.RUNNING),
            });
            // With the client gone, settling this prompt triggers automatic close.
            await bridge.detachClient(sessionId, clientId);
            return createEmptyStream();
          })
          .mockImplementation(
            async (
              _model: string,
              request: { config: { abortSignal: AbortSignal } },
            ) =>
              createOpenStream(
                [],
                request.config.abortSignal,
                reportGate,
                () => {},
              ),
          );
        await bridge.sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'Delegate the investigation.' }],
        });
        expect(await readInbox(team.teamName, 'leader')).toEqual([]);
        expect(session.collectActiveWorkHolds()).toEqual([
          { category: 'agent', id: `team:${team.teamName}` },
        ]);
        expect(bridge.getSessionSummary(sessionId)).toMatchObject({
          hasActivePrompt: false,
          activeWorkState: 'active',
        });

        const report = 'The investigation is complete.';
        await manager.sendMessage('leader', report, 'researcher');
        if (lastStatus === 'terminal') {
          await team.getAgent('researcher').shutdown();
        } else {
          team.getAgent('researcher').setStatus(AgentStatus.IDLE);
        }
        // Let the real interval discover the report. Flush the subsequent
        // empty read after the teammate stops working while the admitted follow-up is still running.
        await vi.waitFor(
          () => expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
          { timeout: 3000 },
        );
        await manager.drainLeaderInbox();
        expect(session.collectActiveWorkHolds()).toEqual([
          { category: 'session', id: 'session:active-turn' },
        ]);
        expect(
          bridge.getSessionSummary(sessionId).backgroundTurn,
        ).toMatchObject({
          kind: 'teammate',
        });
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1]![1],
        ).toMatchObject({
          message: expect.arrayContaining([
            expect.objectContaining({ text: expect.stringContaining(report) }),
          ]),
        });

        finishReport();
        await vi.waitFor(() => expect(handle.killed).toBe(true));
        expect(session.collectActiveWorkHolds()).toEqual([]);
        expect(bridge.sessionCount).toBe(0);
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      } finally {
        finishReport();
        reporter?.dispose();
        session.dispose();
        await bridge.shutdown();
        await team.cleanup();
      }
    },
  );

  it('delivers a team coordination error once after resuming from Stop', async () => {
    const team = await TeamCoordinationHarness.create();
    vi.stubEnv('QWEN_HOME', team.tmpDir);
    try {
      const manager = team.teamManager;
      vi.mocked(mockConfig.getTeamManager).mockReturnValue(manager);
      const registration = vi.spyOn(manager, 'setLeaderMessageCallback');
      vi.mocked(mockConfig.onTeamManagerChange).mock.calls[0]?.[0]?.(manager);
      const researcher = await team.spawnTeammate('researcher');
      researcher.setStatus(AgentStatus.RUNNING);
      await manager.sendMessage('researcher', 'Queued while working.');
      const fault = 'Injected teammate queue failure.';
      const enqueue = vi
        .spyOn(researcher, 'enqueueMessage')
        .mockImplementationOnce(() => {
          throw new Error(fault);
        });

      let markStreaming!: () => void;
      const streaming = new Promise<void>((resolve) => {
        markStreaming = resolve;
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementationOnce(
          async (
            _model: string,
            request: { config: { abortSignal: AbortSignal } },
          ) =>
            createOpenStream(
              [],
              request.config.abortSignal,
              new Promise<void>(() => {}),
              markStreaming,
            ),
        )
        .mockImplementation(async () => createEmptyStream());
      const coordinationNotices = () =>
        vi
          .mocked(mockChat.sendMessageStream)
          .mock.calls.filter(([, request]) => {
            const message = JSON.stringify(request.message);
            return message.includes('<team_error>') && message.includes(fault);
          });

      const foreground = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'Start an investigation.' }],
      });
      await streaming;
      await session.cancelPendingPrompt(undefined, true);
      await foreground;

      const expireDirect = vi.fn();
      registration.mock.lastCall?.[0]?.(
        'Direct plan approval request.',
        'Plan approval request.',
        expireDirect,
      );
      expect(expireDirect).toHaveBeenCalledOnce();
      researcher.setStatus(AgentStatus.IDLE);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      expect(
        session.enqueuePeerMessage('peer', 'peer', { msgId: 'paused-peer' }),
      ).toBe(false);
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'Resume the investigation.' }],
      });
      await vi.waitFor(() => expect(coordinationNotices()).toHaveLength(1));
      await manager.drainLeaderInbox();
      await vi.waitFor(() => expect(session.isTurnIdle()).toBe(true));
      expect(coordinationNotices()).toHaveLength(1);
    } finally {
      session.dispose();
      await team.cleanup();
    }
  });

  describe('team leader mailbox admission', () => {
    let manager: TeamManager;
    let qwenHome: string;

    beforeEach(async () => {
      qwenHome = await fs.mkdtemp(
        path.join(os.tmpdir(), 'acp-team-admission-'),
      );
      vi.stubEnv('QWEN_HOME', qwenHome);
      manager = new TeamManager(new InProcessBackend(mockConfig), {
        name: 'admission-team',
        createdAt: Date.now(),
        leadAgentId: 'leader',
        members: [],
      });
      vi.mocked(mockConfig.getTeamManager).mockReturnValue(manager);
      vi.mocked(mockConfig.onTeamManagerChange).mock.calls[0]?.[0]?.(manager);
    });

    afterEach(async () => {
      session.dispose();
      await manager.cleanup();
      await fs.rm(qwenHome, { recursive: true, force: true });
    });

    async function report(text: string) {
      await writeMessage('admission-team', 'leader', {
        from: 'researcher',
        text,
        timestamp: new Date().toISOString(),
        read: false,
      });
      await manager.drainLeaderInbox();
    }

    it.each(['dispose', 'rebind'] as const)(
      'keeps reports unread during a foreground turn before %s',
      async (action) => {
        let finishForeground!: () => void;
        const foregroundCanFinish = new Promise<void>((resolve) => {
          finishForeground = resolve;
        });
        let markStreaming!: () => void;
        const streaming = new Promise<void>((resolve) => {
          markStreaming = resolve;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(
            async (
              _model: string,
              request: { config: { abortSignal: AbortSignal } },
            ) =>
              createOpenStream(
                [],
                request.config.abortSignal,
                foregroundCanFinish,
                markStreaming,
              ),
          )
          .mockImplementation(async () => createEmptyStream());
        const prompt = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'Investigate first.' }],
        });
        await streaming;
        const message = 'This report must stay in the mailbox.';
        await report(message);
        expect((await readInbox('admission-team', 'leader'))[0]?.read).toBe(
          false,
        );
        if (action === 'dispose') {
          session.dispose();
        } else {
          vi.mocked(mockConfig.getSessionId).mockReturnValue('next-session');
          session.rebindGoalRuntimeForNewSession();
        }
        await manager.drainLeaderInbox();
        expect((await readInbox('admission-team', 'leader'))[0]?.read).toBe(
          false,
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        finishForeground();
        await prompt;
        if (action === 'rebind') {
          await manager.drainLeaderInbox();
          await vi.waitFor(() =>
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
          );
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.lastCall?.[1],
          ).toMatchObject({
            message: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining(message),
              }),
            ]),
          });
          expect((await readInbox('admission-team', 'leader'))[0]?.read).toBe(
            true,
          );
          await manager.drainLeaderInbox();
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        }
      },
    );

    it.each(['read', 'acknowledgment'] as const)(
      'delivers a report once after Stop interrupts mailbox %s',
      async (phase) => {
        let markStreaming!: () => void;
        const streaming = new Promise<void>((resolve) => {
          markStreaming = resolve;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(
            async (
              _model: string,
              request: { config: { abortSignal: AbortSignal } },
            ) =>
              createOpenStream(
                [],
                request.config.abortSignal,
                new Promise<void>(() => {}),
                markStreaming,
              ),
          )
          .mockImplementation(async () => createEmptyStream());

        await report('Start a background turn.');
        await streaming;

        const message = 'Deliver this report after the leader resumes.';
        await writeMessage('admission-team', 'leader', {
          from: 'researcher',
          text: message,
          timestamp: new Date().toISOString(),
          read: false,
        });
        const inbox = getInboxPath('admission-team', 'leader');
        let stopped = false;
        const stop = async () => {
          await session.cancelPendingPrompt(undefined, true);
          stopped = true;
        };
        const pendingIo =
          phase === 'read'
            ? vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
                const raw = await fsSync.promises.readFile(...args);
                if (args[0] === inbox && fsSync.existsSync(inbox + '.lock')) {
                  await stop();
                }
                return raw;
              })
            : vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
                await fsSync.promises.rename(...args);
                if (args[1] === inbox) await stop();
              });
        try {
          await manager.drainLeaderInbox();
        } finally {
          pendingIo.mockRestore();
        }

        expect(stopped).toBe(true);
        expect((await readInbox('admission-team', 'leader')).at(-1)?.read).toBe(
          phase === 'acknowledgment',
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'Resume the investigation.' }],
        });
        await manager.drainLeaderInbox();
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3),
        );
        await manager.drainLeaderInbox();
        expect((await readInbox('admission-team', 'leader')).at(-1)?.read).toBe(
          true,
        );
        expect(
          vi
            .mocked(mockChat.sendMessageStream)
            .mock.calls.filter(([, request]) =>
              JSON.stringify(request).includes(message),
            ),
        ).toHaveLength(1);
      },
    );

    it('keeps a full team inbox unread without taking the peer allowance', async () => {
      const internals = session as unknown as {
        notificationProcessing: boolean;
      };
      internals.notificationProcessing = true;
      for (let i = 0; i < MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
        expect(
          session.enqueuePeerMessage('peer', 'peer', { msgId: `peer-${i}` }),
        ).toBe(true);
      }
      for (let i = 0; i < MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
        await report(`report-${i}`);
      }
      const inbox = await readInbox('admission-team', 'leader');
      expect(inbox.every((message) => message.read)).toBe(true);
      await report('overflow');
      expect((await readInbox('admission-team', 'leader')).at(-1)?.read).toBe(
        false,
      );
      expect(session.takeQueuedPeerDeliveries()).toHaveLength(
        MAX_BACKGROUND_NOTIFICATION_QUEUE,
      );
      internals.notificationProcessing = false;
    });

    it('keeps the plan approval sender plain in status labels only', () => {
      const internals = session as unknown as {
        notificationProcessing: boolean;
        notificationQueue: Array<{ label: string; displayText: string }>;
      };
      internals.notificationProcessing = true;
      const registration = vi.spyOn(manager, 'setLeaderMessageCallback');
      const changeTeam = vi.mocked(mockConfig.onTeamManagerChange).mock
        .calls[0]![0]!;
      changeTeam(null);
      changeTeam(manager);
      const deliver = registration.mock.calls.at(-1)![0]!;
      const displayText = '**planner** requested plan approval';
      deliver('Review the plan.', displayText, vi.fn());
      expect(internals.notificationQueue[0]).toMatchObject({
        displayText,
        label: 'planner requested plan approval',
      });
    });

    it('reserves the last slot while acknowledging an inbox report', async () => {
      const internals = session as unknown as {
        notificationProcessing: boolean;
        notificationQueue: Array<{ modelText: string; kind: string }>;
      };
      internals.notificationProcessing = true;
      const registration = vi.spyOn(manager, 'setLeaderMessageCallback');
      const changeTeam = vi.mocked(mockConfig.onTeamManagerChange).mock
        .calls[0]![0]!;
      changeTeam(null);
      changeTeam(manager);
      const deliver = registration.mock.calls.at(-1)![0]!;
      for (let i = 1; i < MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
        deliver('earlier report', 'earlier report', () => {});
      }

      const expired = vi.fn();
      const inbox = getInboxPath('admission-team', 'leader');
      await writeMessage('admission-team', 'leader', {
        from: 'researcher',
        text: 'Mail reserves the last slot.',
        timestamp: new Date().toISOString(),
        read: false,
      });
      const rename = vi
        .spyOn(fs, 'rename')
        .mockImplementation(async (...args) => {
          if (args[1] === inbox) {
            deliver('direct notice', 'direct notice', expired);
            deliver('<team_error>Flush failed.</team_error>', 'Flush failed.');
          }
          await fsSync.promises.rename(...args);
        });
      const write = vi.mocked(fsSync.write).mockImplementation(() => {});
      try {
        await manager.drainLeaderInbox();
        expect(write).toHaveBeenCalledWith(
          process.stderr.fd,
          'Team coordination notice expired before delivery: Flush failed.\n',
          expect.any(Function),
        );
      } finally {
        write.mockReset();
        rename.mockRestore();
      }

      expect(expired).toHaveBeenCalledOnce();
      const teammates = internals.notificationQueue.filter(
        ({ kind }) => kind === 'teammate',
      );
      expect(teammates).toHaveLength(MAX_BACKGROUND_NOTIFICATION_QUEUE);
      expect(teammates.at(-1)?.modelText).toContain(
        'Mail reserves the last slot.',
      );
    });

    it('keeps space for an active admission to return to the queue', async () => {
      let admit!: (result: { accepted: boolean }) => void;
      const admission = new Promise<{ accepted: boolean }>((resolve) => {
        admit = resolve;
      });
      mockClient.extMethod = vi
        .fn()
        .mockImplementation((method: string) =>
          method === '_qwencode/start_turn' ? admission : Promise.resolve({}),
        );
      await report('Waiting for ACP acknowledgment.');
      try {
        await vi.waitFor(() =>
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            '_qwencode/start_turn',
            expect.any(Object),
          ),
        );
        for (let i = 1; i < MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
          await report('Already accepted.');
        }
        await report('Leave this report unread.');
        expect((await readInbox('admission-team', 'leader')).at(-1)?.read).toBe(
          false,
        );

        await session.cancelPendingPrompt(undefined, true);
        admit({ accepted: true });
        const internals = session as unknown as {
          notificationQueue: Array<{ kind: string }>;
        };
        await vi.waitFor(() =>
          expect(internals.notificationQueue).toHaveLength(
            MAX_BACKGROUND_NOTIFICATION_QUEUE,
          ),
        );
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      } finally {
        admit({ accepted: true });
      }
    });

    it('accepts a direct report once interrupted admission returns its slot', async () => {
      mockChat.sendMessageStream = vi.fn(async () => createEmptyStream());
      const registration = vi.spyOn(manager, 'setLeaderMessageCallback');
      const changeTeam = vi.mocked(mockConfig.onTeamManagerChange).mock
        .calls[0]![0]!;
      changeTeam(null);
      changeTeam(manager);
      const deliver = registration.mock.calls.at(-1)![0]!;

      let admit!: (result: { accepted: boolean }) => void;
      const admission = new Promise<{ accepted: boolean }>((resolve) => {
        admit = resolve;
      });
      mockClient.extMethod = vi
        .fn()
        .mockImplementation((method: string) =>
          method === '_qwencode/start_turn' ? admission : Promise.resolve({}),
        );
      const expired = vi.fn();
      const returned = vi.fn(() =>
        deliver('direct report', 'direct report', expired),
      );
      mockClient.extNotification = vi
        .fn()
        .mockImplementation(
          async (method: string, params: { reason?: string }) => {
            if (
              method === '_qwencode/end_turn' &&
              params.reason === 'cancelled'
            ) {
              returned();
            }
          },
        );
      await report('Wait for ACP acknowledgment.');
      try {
        await vi.waitFor(() =>
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            '_qwencode/start_turn',
            expect.any(Object),
          ),
        );
        for (let i = 2; i < MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
          deliver('queued report', 'queued report', () => {});
        }
        const active = (
          session as unknown as {
            notificationAbortController: AbortController;
          }
        ).notificationAbortController.signal;
        const foreground = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'Run in the foreground.' }],
        });
        await vi.waitFor(() => expect(active.aborted).toBe(true));
        admit({ accepted: true });
        await foreground;
        expect(returned).toHaveBeenCalledOnce();
        expect(expired).not.toHaveBeenCalled();
      } finally {
        admit({ accepted: true });
      }
    });

    it('keeps a queued teammate report when background results overflow', async () => {
      const internals = session as unknown as {
        notificationProcessing: boolean;
        notificationQueue: Array<{ taskId: string; kind: string }>;
      };
      internals.notificationProcessing = true;
      await report('Preserve this queued report.');
      expect(internals.notificationQueue[0]?.kind).toBe('teammate');

      const shellCallback =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls[0][0];
      for (let i = 0; i <= MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
        shellCallback('shell completed', 'shell result', {
          shellId: `shell-${i}`,
          status: 'completed',
        });
      }

      expect(internals.notificationQueue[0]?.kind).toBe('teammate');
      const shells = internals.notificationQueue.filter(
        (item) => item.kind === 'shell',
      );
      expect(shells).toHaveLength(MAX_BACKGROUND_NOTIFICATION_QUEUE);
      expect(shells[0]?.taskId).toBe('shell-1');
      internals.notificationProcessing = false;
    });

    it('uses Teammate on the unified loop and Notification for other results', async () => {
      const send = vi.fn(() => createEmptyStream());
      Object.assign(mockLlmClient, { sendMessageStream: send });
      await report('Unified teammate report.');
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send).toHaveBeenLastCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining('Unified teammate report.'),
          }),
        ]),
        expect.any(AbortSignal),
        expect.any(String),
        expect.objectContaining({ type: SendMessageType.Teammate }),
      );
      const shellCallback =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls[0][0];
      shellCallback('shell completed', 'shell result', {
        shellId: 'shell-1',
        status: 'completed',
      });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send).toHaveBeenLastCalledWith(
        expect.any(Array),
        expect.any(AbortSignal),
        expect.any(String),
        expect.objectContaining({ type: SendMessageType.Notification }),
      );
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    });

    it.each(['dispose', 'rebind'] as const)(
      'expires queued reports and late callbacks on %s',
      (action) => {
        const callback = vi.spyOn(manager, 'setLeaderMessageCallback');
        vi.mocked(mockConfig.onTeamManagerChange).mock.calls[0]?.[0]?.(null);
        vi.mocked(mockConfig.onTeamManagerChange).mock.calls[0]?.[0]?.(manager);
        const deliver = callback.mock.calls.at(-1)![0]!;
        const queuedExpired = vi.fn();
        const lateExpired = vi.fn();
        const internals = session as unknown as {
          notificationProcessing: boolean;
        };
        internals.notificationProcessing = true;
        deliver('queued report', 'queued report', queuedExpired);
        if (action === 'dispose') {
          session.dispose();
        } else {
          vi.mocked(mockConfig.getSessionId).mockReturnValue('next-session');
          session.rebindGoalRuntimeForNewSession();
        }
        deliver('late report', 'late report', lateExpired);
        expect(queuedExpired).toHaveBeenCalledOnce();
        expect(lateExpired).toHaveBeenCalledOnce();
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        internals.notificationProcessing = false;
      },
    );

    it.each([true, false])(
      'expires an in-flight report if disposal precedes admission=%s',
      async (accepted) => {
        let admit!: (result: { accepted: boolean }) => void;
        const admission = new Promise<{ accepted: boolean }>((resolve) => {
          admit = resolve;
        });
        mockClient.extMethod = vi
          .fn()
          .mockImplementation((method: string) =>
            method === '_qwencode/start_turn' ? admission : Promise.resolve({}),
          );
        const callback = vi.spyOn(manager, 'setLeaderMessageCallback');
        vi.mocked(mockConfig.onTeamManagerChange).mock.calls[0]?.[0]?.(null);
        vi.mocked(mockConfig.onTeamManagerChange).mock.calls[0]?.[0]?.(manager);
        const expired = vi.fn();
        callback.mock.calls.at(-1)![0]!('report', 'report', expired);
        await vi.waitFor(() =>
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            '_qwencode/start_turn',
            expect.any(Object),
          ),
        );
        session.dispose();
        admit({ accepted });
        await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      },
    );
  });
});
