/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { BridgeBackgroundNotification } from '@qwen-code/acp-bridge/bridgeTypes';
import type { CreateSubSessionInfo } from '@qwen-code/acp-bridge/bridgeOptions';
import {
  createManagedLocalSubSessionCoordinator,
  createManagedLocalSubSessionCoordinatorFromWebOptions,
  isManagedFollowUpApprovalAllowed,
  resolveManagedDelegatedApprovalMode,
  resolveManagedDestination,
  runManagedSubSession,
  type ManagedOutgoingReport,
} from './managed-local-sub-session.js';
import {
  deriveManagedWorkspaceGeneration,
  type ManagedLocalSubSessionClient,
  type ManagedStreamFrame,
} from './managed-local-sub-session-client.js';

function makeMockClient(
  overrides: Partial<ManagedLocalSubSessionClient> = {},
): ManagedLocalSubSessionClient {
  return {
    productScope: 'scope-local',
    tenantId: 'tenant-local',
    agentId: 'qwen-code',
    getWorkspace: vi.fn(async (workspaceId: string) => ({
      workspaceId,
      displayName: 'Alpha Workspace',
      state: 'ACTIVE',
      canCreateSessions: true,
    })),
    getSessionOptions: vi.fn(async () => ({
      approvalMode: 'auto-edit',
      availableApprovalModes: ['default', 'auto-edit', 'yolo'],
      modelSelectionSupported: true,
      reasoningEffortSupported: true,
    })),
    checkPersonalWorkerAvailability: vi.fn(async () => undefined),
    createSession: vi.fn(async () => ({
      sessionId: 'ms_100',
      turnId: 'mt_100',
    })),
    getSession: vi.fn(async (sessionId: string) => ({
      sessionId,
      status: 'active',
      lastSequence: 5,
      workspaceId: 'ws_alpha',
      workspaceDisplayName: 'Alpha Workspace',
      approvalMode: 'default',
    })),
    getSessionApproval: vi.fn(async () => ({
      approvalMode: 'default',
      availableApprovalModes: ['default', 'auto-edit'],
    })),
    submitTurn: vi.fn(async (input) => ({
      sessionId: input.sessionId,
      turnId: 'mt_200',
    })),
    cancelTurn: vi.fn(async () => undefined),
    queryTranscript: vi.fn(async () => ({
      items: [],
      events: [],
      coveredSequence: 0,
      lastSequence: 0,
    })),
    queryActions: vi.fn(async () => []),
    streamEvents: vi.fn(async function* (): AsyncIterable<ManagedStreamFrame> {
      yield {
        kind: 'event',
        event: {
          sequenceId: 1,
          turnId: 'mt_100',
          type: 'item.output_text.delta',
          data: { text: 'done from managed' },
        },
      };
      yield {
        kind: 'event',
        event: {
          sequenceId: 2,
          turnId: 'mt_100',
          type: 'turn.completed',
          data: {},
        },
      };
    }),
    ...overrides,
  };
}

function makeReport(): {
  report: ManagedOutgoingReport;
  started: ReturnType<typeof vi.fn>;
  waiting: ReturnType<typeof vi.fn>;
  settled: ReturnType<typeof vi.fn>;
  notifications: BridgeBackgroundNotification[];
} {
  const started = vi.fn();
  const waiting = vi.fn();
  const settled = vi.fn();
  const notifications: BridgeBackgroundNotification[] = [];
  return {
    started,
    waiting,
    settled,
    notifications,
    report: {
      reserve: () => () => undefined,
      reserveFirstTurn: () => () => undefined,
      started,
      waiting,
      tracking: vi.fn(),
      settled,
      pendingNotification: (n) => {
        notifications.push(n);
      },
      notificationDelivered: vi.fn(),
    },
  };
}

function makeBaseRunDeps(
  client: ManagedLocalSubSessionClient,
  infoOverrides: Partial<CreateSubSessionInfo> = {},
  extra: Partial<Parameters<typeof runManagedSubSession>[0]> = {},
) {
  const coordinator = createManagedLocalSubSessionCoordinator({
    client,
    reconnectDelaysMs: [1, 1],
    createAttemptToken: () => 'attempt-fixed',
  });
  const wsId = 'ws_alpha';
  const gen = deriveManagedWorkspaceGeneration(
    client.productScope,
    client.tenantId,
    wsId,
  );
  const { report, started, waiting, settled } = makeReport();
  const background: Array<Promise<void>> = [];
  const deliverCompletion = vi.fn(async () => undefined);
  const stopAc = new AbortController();
  const info: CreateSubSessionInfo = {
    callerSessionId: 'caller-1',
    prompt: 'check build',
    completion: 'first-turn',
    workspace: `managed:${wsId}`,
    workspaceGeneration: gen,
    ...infoOverrides,
  };
  return {
    coordinator,
    report,
    started,
    waiting,
    settled,
    background,
    deliverCompletion,
    stopAc,
    deps: {
      managedLocal: coordinator,
      info,
      byPerson: false,
      callerWorkspaceId: 'local-ws-1',
      notifySentCompletion: false,
      firstTurnTimeoutMs: 5_000,
      stopSignal: stopAc.signal,
      checkCaller: () => ({
        bridge: {},
        caller: {},
        assertCallerCurrent: () => undefined,
      }),
      assertMayDelegate: async () => undefined,
      readApprovalMode: async () => ({
        mode: 'default',
        canAcceptBackgroundNotifications: true,
        assertCurrent: () => undefined,
      }),
      takeConcurrencySlot: () => () => undefined,
      report,
      deliverCompletion,
      trackBackgroundWork: (work: Promise<void>) => {
        background.push(work);
      },
      refuse: (_code: string, message: string) => new Error(message),
      ...extra,
    },
  };
}

describe('managed-local-sub-session', () => {
  it('enforces monotonic non-escalating approval mode min(caller, targetDefault) bounded by available modes', () => {
    // Caller default never escalates to yolo target default.
    expect(
      resolveManagedDelegatedApprovalMode('default', 'yolo', [
        'default',
        'auto-edit',
        'yolo',
      ]),
    ).toEqual({ ok: true, approvalMode: 'default' });

    // Caller yolo never escalates above target default (auto-edit / default).
    expect(
      resolveManagedDelegatedApprovalMode('yolo', 'default', [
        'default',
        'auto-edit',
        'yolo',
      ]),
    ).toEqual({ ok: true, approvalMode: 'default' });
    expect(
      resolveManagedDelegatedApprovalMode('yolo', 'auto-edit', [
        'default',
        'auto-edit',
        'yolo',
      ]),
    ).toEqual({ ok: true, approvalMode: 'auto-edit' });

    // Caller auto caps at auto-edit when Managed lacks 'auto' (never escalates to yolo).
    expect(
      resolveManagedDelegatedApprovalMode('auto', 'yolo', [
        'default',
        'auto-edit',
        'yolo',
      ]),
    ).toEqual({ ok: true, approvalMode: 'auto-edit' });

    // Caller plan caps at default.
    expect(
      resolveManagedDelegatedApprovalMode('plan', 'auto-edit', [
        'default',
        'auto-edit',
      ]),
    ).toEqual({ ok: true, approvalMode: 'default' });

    // Fails closed when target offers no mode <= cap.
    expect(
      resolveManagedDelegatedApprovalMode('default', 'auto-edit', [
        'auto-edit',
        'yolo',
      ]).ok,
    ).toBe(false);

    // Follow-up approval check refuses escalation.
    expect(isManagedFollowUpApprovalAllowed('default', 'yolo')).toBe(false);
    expect(isManagedFollowUpApprovalAllowed('auto-edit', 'yolo')).toBe(false);
    expect(isManagedFollowUpApprovalAllowed('yolo', 'auto-edit')).toBe(true);
    expect(isManagedFollowUpApprovalAllowed('default', 'unknown')).toBe(false);
  });

  it('disables delegation when managedOnly/team mode is active', () => {
    expect(
      createManagedLocalSubSessionCoordinatorFromWebOptions(undefined),
    ).toBeUndefined();
    const teamBridge = createManagedLocalSubSessionCoordinatorFromWebOptions({
      javaUrl: 'http://127.0.0.1:8080',
      signingKey: 'key',
      tenantId: 't',
      actorId: 'a',
      agentId: 'qwen-code',
      productScope: 'scope',
      managedOnly: true,
    });
    expect(teamBridge).toEqual({
      available: false,
      reason: expect.stringMatching(/--team/i),
    });
  });

  it('creates a Managed session in first-turn mode with non-escalated approval and deterministic Idempotency-Key', async () => {
    const client = makeMockClient({
      getSessionOptions: vi.fn(async () => ({
        approvalMode: 'yolo',
        availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        modelSelectionSupported: true,
        reasoningEffortSupported: true,
      })),
    });
    const { deps, settled } = makeBaseRunDeps(client);

    const res = await runManagedSubSession(deps);
    expect(res).toEqual({
      sessionId: 'ms_100',
      taskId: 'ms_100:mt_100',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha Workspace',
      managedTurnId: 'mt_100',
      stopReason: 'end_turn',
      result: 'done from managed',
    });
    expect(res.workspaceCwd).toBeUndefined();
    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_alpha',
        approvalMode: 'default',
        idempotencyKey: expect.stringMatching(/^dw1:c:[0-9a-f]{32}$/),
      }),
      expect.anything(),
    );
    expect(settled).toHaveBeenCalledWith(
      'completed',
      'done from managed',
      false,
    );
  });

  it('supports follow-up sessionId turns and refuses workspace mismatch or approval escalation', async () => {
    const client = makeMockClient({
      streamEvents: vi.fn(
        async function* (): AsyncIterable<ManagedStreamFrame> {
          yield {
            kind: 'event',
            event: {
              sequenceId: 6,
              turnId: 'mt_200',
              type: 'item.output_text.delta',
              data: { text: 'follow-up answer' },
            },
          };
          yield {
            kind: 'event',
            event: {
              sequenceId: 7,
              turnId: 'mt_200',
              type: 'turn.completed',
              data: {},
            },
          };
        },
      ),
    });
    const { deps } = makeBaseRunDeps(client, { sessionId: 'ms_existing' });
    const res = await runManagedSubSession(deps);
    expect(res.sessionId).toBe('ms_existing');
    expect(res.managedTurnId).toBe('mt_200');
    expect(res.result).toBe('follow-up answer');
    expect(client.streamEvents).toHaveBeenCalledWith(
      'ms_existing',
      5,
      expect.anything(),
    );
    expect(client.submitTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'ms_existing',
        idempotencyKey: expect.stringMatching(/^dw1:t:[0-9a-f]{32}$/),
      }),
      expect.anything(),
    );

    // Mismatched workspace fails closed.
    const wrongWsClient = makeMockClient({
      getSession: vi.fn(async () => ({
        sessionId: 'ms_other',
        status: 'active',
        lastSequence: 1,
        workspaceId: 'ws_other',
        approvalMode: 'default',
      })),
    });
    await expect(
      runManagedSubSession(
        makeBaseRunDeps(wrongWsClient, { sessionId: 'ms_other' }).deps,
      ),
    ).rejects.toThrow(/does not belong/i);

    // Follow-up into yolo session from default caller fails closed.
    const yoloSessionClient = makeMockClient({
      getSessionApproval: vi.fn(async () => ({
        approvalMode: 'yolo',
        availableApprovalModes: ['default', 'yolo'],
      })),
    });
    await expect(
      runManagedSubSession(
        makeBaseRunDeps(yoloSessionClient, { sessionId: 'ms_yolo' }).deps,
      ),
    ).rejects.toThrow(/exceeds caller mode/i);
  });

  it('tracks action.updated waitingForInput, recovers via resync_required, and handles first-turn timeout without cancelling', async () => {
    let releaseSecondEvent!: () => void;
    const secondEventGate = new Promise<void>((resolve) => {
      releaseSecondEvent = resolve;
    });
    let streamCalls = 0;

    const client = makeMockClient({
      streamEvents: vi.fn(
        async function* (): AsyncIterable<ManagedStreamFrame> {
          streamCalls += 1;
          if (streamCalls === 1) {
            yield {
              kind: 'event',
              event: {
                sequenceId: 1,
                turnId: 'mt_100',
                type: 'action.updated',
                data: { actionId: 'act_1', state: 'requested' },
              },
            };
            yield {
              kind: 'event',
              event: {
                sequenceId: 2,
                turnId: 'mt_100',
                type: 'item.output_text.delta',
                data: { text: 'partial ' },
              },
            };
            yield { kind: 'resync_required' };
            return;
          }
          await secondEventGate;
          yield {
            kind: 'event',
            event: {
              sequenceId: 5,
              turnId: 'mt_100',
              type: 'turn.completed',
              data: {},
            },
          };
        },
      ),
      queryTranscript: vi.fn(async () => ({
        items: [
          {
            turnId: 'mt_100',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'authoritative partial' }],
          },
        ],
        events: [],
        coveredSequence: 4,
        lastSequence: 4,
      })),
    });

    const { deps, waiting, settled, background } = makeBaseRunDeps(
      client,
      {},
      { firstTurnTimeoutMs: 40 },
    );

    const res = await runManagedSubSession(deps);
    expect(res.stopReason).toBe('timeout');
    expect(res.result).toBe('authoritative partial');
    expect(waiting).toHaveBeenCalledWith(true);
    expect(client.cancelTurn).not.toHaveBeenCalled();

    releaseSecondEvent();
    await Promise.all(background);
    expect(settled).toHaveBeenCalledWith(
      'completed',
      'authoritative partial',
      false,
    );
  });

  it('cancels an active Managed task with deterministic cancel Idempotency-Key and settles as cancelled', async () => {
    let emitCancelled!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      emitCancelled = resolve;
    });
    const client = makeMockClient({
      streamEvents: vi.fn(
        async function* (): AsyncIterable<ManagedStreamFrame> {
          await cancelGate;
          yield {
            kind: 'event',
            event: {
              sequenceId: 2,
              turnId: 'mt_100',
              type: 'turn.cancelled',
              data: {},
            },
          };
        },
      ),
    });
    const { coordinator, deps, settled, background } = makeBaseRunDeps(client, {
      completion: 'sent',
    });

    const res = await runManagedSubSession(deps);
    expect(res.taskId).toBe('ms_100:mt_100');
    expect(coordinator.hasActiveTask('ms_100:mt_100')).toBe(true);

    const cancelled = await coordinator.cancelTask('ms_100:mt_100');
    expect(cancelled).toBe(true);
    expect(client.cancelTurn).toHaveBeenCalledWith(
      {
        sessionId: 'ms_100',
        turnId: 'mt_100',
        idempotencyKey: expect.stringMatching(/^dw1:x:[0-9a-f]{32}$/),
      },
      undefined,
    );

    emitCancelled();
    await Promise.all(background);
    expect(settled).toHaveBeenCalledWith('cancelled', undefined, false);
    expect(coordinator.hasActiveTask('ms_100:mt_100')).toBe(false);
  });

  it('propagates turn.failed error text into both first-turn result and outgoing settled outcome', async () => {
    const client = makeMockClient({
      streamEvents: vi.fn(
        async function* (): AsyncIterable<ManagedStreamFrame> {
          yield {
            kind: 'event',
            event: {
              sequenceId: 1,
              turnId: 'mt_100',
              type: 'item.output_text.delta',
              data: { text: 'step 1' },
            },
          };
          yield {
            kind: 'event',
            event: {
              sequenceId: 2,
              turnId: 'mt_100',
              type: 'turn.failed',
              data: { code: 'model_unavailable', message: 'model removed' },
            },
          };
        },
      ),
    });
    const { deps, settled } = makeBaseRunDeps(client);
    const res = await runManagedSubSession(deps);
    expect(res.stopReason).toBe('error');
    expect(res.result).toBe('step 1\n\n[turn error] model removed');
    expect(settled).toHaveBeenCalledWith(
      'failed',
      'step 1\n\n[turn error] model removed',
      false,
    );
  });

  it('fails closed on unsupported options, malformed managed targets, and missing managed coordinator', async () => {
    const client = makeMockClient();
    const cases: Array<Partial<CreateSubSessionInfo>> = [
      { isolation: 'worktree' },
      { baseRef: 'main' },
      { baseSessionId: 's-base' },
      { dependsOnSessionIds: ['s-dep'] },
      { daemon: 'devbox' },
      { workspace: 'managed:../escape' },
      { workspace: 'managed:' },
      { sourceType: 'scheduled_task_run' },
      { sessionId: 'ms_1', model: 'qwen-max' },
      { workspaceGeneration: '00000000-0000-4000-8000-000000000000' },
    ];
    for (const override of cases) {
      await expect(
        runManagedSubSession(makeBaseRunDeps(client, override).deps),
      ).rejects.toThrow();
    }

    // Missing coordinator (--managed off) fails closed at both resolve and launch.
    await expect(
      resolveManagedDestination({
        managedLocal: undefined,
        callerSessionId: 'caller-1',
        workspace: 'managed:ws_alpha',
        checkCaller: () => ({
          bridge: {},
          caller: {},
          assertCallerCurrent: () => undefined,
        }),
        assertMayDelegate: async () => undefined,
        refuse: (_c, m) => new Error(m),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/qwen serve --managed/);

    await expect(
      runManagedSubSession(
        makeBaseRunDeps(client, {}, { managedLocal: undefined }).deps,
      ),
    ).rejects.toThrow(/qwen serve --managed/);
  });
});
