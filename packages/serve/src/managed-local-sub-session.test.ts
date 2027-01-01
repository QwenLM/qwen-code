/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { CreateSubSessionInfo } from '@qwen-code/acp-bridge/bridgeOptions';
import type { BridgeBackgroundNotification } from '@qwen-code/acp-bridge/bridgeTypes';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { OutgoingReport } from './create-sub-session.js';
import {
  createManagedLocalSubSessionClient,
  createManagedLocalSubSessionCoordinatorFromWebOptions,
  createManagedSubSessionDelegate,
  isManagedFollowUpApprovalAllowed,
  resolveManagedDelegatedApprovalMode,
  type ManagedLocalSubSessionBridge,
} from './managed-local-sub-session.js';

type Report = Omit<OutgoingReport, 'signal' | 'registerSource' | 'dispatched'>;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function sseRes(chunks: string[], hold?: Promise<void>) {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(c) {
        for (const chunk of chunks) c.enqueue(enc.encode(chunk));
        if (hold) await hold;
        c.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

function makeClient(
  handler: (
    path: string,
    body: Record<string, unknown>,
    headers: Headers,
  ) => Response | Promise<Response>,
  extra?: { reconnectDelaysMs?: number[]; createAttemptToken?: () => string },
) {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(String(input));
      const raw = init?.body
        ? Buffer.from(init.body as Uint8Array).toString('utf8')
        : '{}';
      const body = raw.trim()
        ? (JSON.parse(raw) as Record<string, unknown>)
        : {};
      return handler(
        url.pathname.replace('/api/agent/web-shell/v1', ''),
        body,
        new Headers(init?.headers),
      );
    },
  );
  return createManagedLocalSubSessionClient({
    javaUrl: 'http://127.0.0.1:18080',
    signingKey: 'test-signing-key',
    tenantId: 'tenant-local',
    actorId: 'actor-local',
    agentId: 'default-qwen',
    productScope: 'managed-local-default',
    mutationRetryDelayMs: 0,
    reconnectDelaysMs: extra?.reconnectDelaysMs ?? [1],
    createAttemptToken: extra?.createAttemptToken ?? (() => 'attempt-1'),
    fetch: fetchMock,
  });
}

function makeHarness(
  managedLocal: ManagedLocalSubSessionBridge | undefined,
  opts?: {
    callerMode?: string;
    canNotify?: boolean;
    firstTurnTimeoutMs?: number;
  },
) {
  const started: unknown[] = [];
  const waiting: boolean[] = [];
  const tracking: Array<string | undefined> = [];
  const settled: Array<{
    status: string;
    result?: string;
    lostContact?: boolean;
  }> = [];
  const pending: BridgeBackgroundNotification[] = [];
  const delivered: BridgeBackgroundNotification[] = [];
  const background: Array<Promise<void>> = [];
  let slots = 0;

  const report: Report = {
    reserve: () => () => undefined,
    reserveFirstTurn: () => () => undefined,
    started: (task) => void started.push(task),
    waiting: (w) => void waiting.push(w),
    tracking: (t) => void tracking.push(t),
    settled: (status, result, lostContact) =>
      void settled.push({ status, result, lostContact }),
    pendingNotification: (n) => void pending.push(n),
    notificationDelivered: (n) => void delivered.push(n),
  };

  const ac = new AbortController();
  const delegate = createManagedSubSessionDelegate({
    managedLocal,
    callerWorkspaceId: 'ws-caller',
    notifySentCompletion: false,
    firstTurnTimeoutMs: opts?.firstTurnTimeoutMs ?? 5_000,
    stopSignal: ac.signal,
    checkCaller: () => ({
      bridge: 'b',
      caller: 'c',
      assertCallerCurrent: () => undefined,
    }),
    assertMayDelegate: async () => undefined,
    readApprovalMode: async () => ({
      mode: opts?.callerMode ?? 'auto-edit',
      canAcceptBackgroundNotifications: opts?.canNotify ?? true,
      assertCurrent: () => undefined,
    }),
    takeConcurrencySlot: () => {
      slots += 1;
      let freed = false;
      return () => {
        if (!freed) {
          freed = true;
          slots -= 1;
        }
      };
    },
    deliverCompletion: async (_b, _id, n) => {
      delivered.push(n);
    },
    trackBackgroundWork: (w) => void background.push(w),
  });

  return {
    delegate,
    report,
    ac,
    started,
    waiting,
    tracking,
    settled,
    pending,
    delivered,
    background,
    activeSlots: () => slots,
  };
}

describe('managed-local-sub-session approval lattice & web options', () => {
  it('enforces monotonic non-escalating approval intersection and follow-up guard', () => {
    expect(
      resolveManagedDelegatedApprovalMode('default', 'yolo', [
        'default',
        'auto-edit',
        'auto',
        'yolo',
      ]),
    ).toEqual({ ok: true, approvalMode: 'default' });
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
    expect(
      resolveManagedDelegatedApprovalMode('auto', 'yolo', [
        'default',
        'auto-edit',
      ]),
    ).toEqual({ ok: true, approvalMode: 'auto-edit' });
    expect(
      resolveManagedDelegatedApprovalMode('plan', 'auto-edit', [
        'default',
        'auto-edit',
      ]),
    ).toEqual({ ok: true, approvalMode: 'default' });
    expect(
      resolveManagedDelegatedApprovalMode('default', 'auto-edit', [
        'auto-edit',
        'yolo',
      ]).ok,
    ).toBe(false);
    expect(
      resolveManagedDelegatedApprovalMode('unknown', 'default', ['default']).ok,
    ).toBe(false);
    expect(
      resolveManagedDelegatedApprovalMode('default', 'unknown', ['default']).ok,
    ).toBe(false);

    expect(isManagedFollowUpApprovalAllowed('default', 'default')).toBe(true);
    expect(isManagedFollowUpApprovalAllowed('yolo', 'auto-edit')).toBe(true);
    expect(isManagedFollowUpApprovalAllowed('default', 'auto-edit')).toBe(
      false,
    );
    expect(isManagedFollowUpApprovalAllowed('auto-edit', 'yolo')).toBe(false);
    expect(isManagedFollowUpApprovalAllowed('plan', 'auto-edit')).toBe(false);
    expect(isManagedFollowUpApprovalAllowed('yolo', undefined)).toBe(false);
  });

  it('disables delegation when --managed is off or --managed-only/--team is active', () => {
    expect(
      createManagedLocalSubSessionCoordinatorFromWebOptions(undefined),
    ).toBeUndefined();
    const team = createManagedLocalSubSessionCoordinatorFromWebOptions({
      javaUrl: 'http://127.0.0.1:18080',
      signingKey: 'k',
      tenantId: 't',
      actorId: 'a',
      agentId: 'default-qwen',
      productScope: 'managed-team',
      managedOnly: true,
    });
    expect(team).toMatchObject({ available: false });
    expect(team && !team.available ? team.reason : '').toMatch(/--team/i);
  });
});

describe('managed-local-sub-session lifecycle & guards', () => {
  it('resolves, runs first-turn with approval intersection, tracks action waiting state, and settles', async () => {
    let createdPayload: Record<string, unknown> | undefined;
    const client = makeClient((path, body) => {
      if (path === '/workspaces/get') {
        return jsonRes({
          workspaceId: 'ws_alpha',
          displayName: 'Alpha',
          state: 'active',
          canCreateSession: true,
        });
      }
      if (path === '/transcript/query') {
        return jsonRes({
          items: [
            {
              turnId: 'mt_1',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Part1 Part2' }],
            },
          ],
        });
      }
      if (path === '/session-options/query') {
        return jsonRes({
          approvalMode: 'yolo',
          availableApprovalModes: ['default', 'auto-edit', 'auto', 'yolo'],
        });
      }
      if (path === '/sessions/create') {
        createdPayload = body;
        return jsonRes({ sessionId: 'ms_1', turnId: 'mt_1' });
      }
      if (path === '/events/stream') {
        return sseRes([
          'data: {"sequenceId":1,"turnId":"mt_1","type":"item.output_text.delta","data":{"text":"Part1 "}}\n\n',
          'data: {"sequenceId":2,"turnId":"mt_1","type":"action.updated","data":{"actionId":"act_1","state":"requested"}}\n\n',
          'data: {"sequenceId":3,"turnId":"mt_1","type":"action.updated","data":{"actionId":"act_1","state":"approved"}}\n\n',
          'data: {"sequenceId":4,"turnId":"mt_1","type":"item.output_text.delta","data":{"text":"Part2"}}\n\n',
          'data: {"sequenceId":5,"turnId":"mt_1","type":"turn.completed","data":{}}\n\n',
        ]);
      }
      return jsonRes({});
    });

    const h = makeHarness(client, { callerMode: 'auto-edit' });
    const binding = await h.delegate.resolve('caller-1', 'managed:ws_alpha');
    expect(binding.managedApprovalMode).toBe('auto-edit');
    expect(binding.workspaceCwd).toBe('managed:ws_alpha');

    const res = await h.delegate.run(
      {
        callerSessionId: 'caller-1',
        prompt: 'Analyze repo',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: binding.workspaceGeneration,
        completion: 'first-turn',
        name: 'Audit',
        model: 'qwen3-coder',
        reasoningEffort: 'high',
      },
      false,
      h.report,
    );
    await Promise.all(h.background);

    expect(createdPayload?.['approvalMode']).toBe('auto-edit');
    expect(createdPayload?.['title']).toBe('Audit');
    expect(createdPayload?.['modelId']).toBe('qwen3-coder');
    expect(createdPayload?.['reasoningEffort']).toBe('high');
    expect(res).toMatchObject({
      sessionId: 'ms_1',
      taskId: 'ms_1:mt_1',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha',
      managedTurnId: 'mt_1',
      stopReason: 'end_turn',
      result: 'Part1 Part2',
    });
    expect(h.waiting).toEqual([true, false, false]);
    expect(h.settled).toEqual([
      { status: 'completed', result: 'Part1 Part2', lostContact: false },
    ]);
    expect(h.activeSlots()).toBe(0);
  });

  it('enforces workspace match and approval non-escalation on sessionId follow-up', async () => {
    let sessionWs = 'ws_other';
    let existingApproval = 'auto-edit';
    let submitted: Record<string, unknown> | undefined;
    const client = makeClient((path, body) => {
      if (path === '/workspaces/get') {
        return jsonRes({
          workspaceId: 'ws_alpha',
          displayName: 'Alpha',
          state: 'ACTIVE',
        });
      }
      if (path === '/sessions/get') {
        return jsonRes({
          sessionId: 'ms_1',
          workspaceId: sessionWs,
          status: 'active',
          lastSequence: 10,
        });
      }
      if (path === '/session-approval/query') {
        return jsonRes({ approvalMode: existingApproval });
      }
      if (path === '/turns/submit') {
        submitted = body;
        return jsonRes({ sessionId: 'ms_1', turnId: 'mt_2' });
      }
      if (path === '/events/stream') {
        expect(body['afterSequence']).toBe(10);
        return sseRes([
          'data: {"sequenceId":11,"turnId":"mt_2","type":"item.output_text.delta","data":{"text":"Follow-up ok"}}\n\n',
          'data: {"sequenceId":12,"turnId":"mt_2","type":"turn.completed","data":{}}\n\n',
        ]);
      }
      return jsonRes({});
    });

    const h = makeHarness(client, { callerMode: 'default' });
    const gen = client.gen('ws_alpha');
    const baseInfo: CreateSubSessionInfo = {
      callerSessionId: 'caller-1',
      prompt: 'continue',
      workspace: 'managed:ws_alpha',
      workspaceGeneration: gen,
      sessionId: 'ms_1',
      completion: 'first-turn',
    };

    await expect(h.delegate.run(baseInfo, false, h.report)).rejects.toThrow(
      /does not belong/i,
    );

    sessionWs = 'ws_alpha';
    await expect(h.delegate.run(baseInfo, false, h.report)).rejects.toThrow(
      /exceeds caller mode/i,
    );

    existingApproval = 'default';
    const res = await h.delegate.run(baseInfo, false, h.report);
    await Promise.all(h.background);
    expect(submitted?.['sessionId']).toBe('ms_1');
    expect(res).toMatchObject({
      sessionId: 'ms_1',
      managedTurnId: 'mt_2',
      result: 'Follow-up ok',
    });
  });

  it('handles sent + notifyOnCompletion (masking prompt-derived label in persisted copy), SSE resync_required, cancelTask, and first-turn timeout', async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((r) => {
      releaseStream = r;
    });
    let cancelKey = '';
    let streamCount = 0;

    const client = makeClient((path, _body, headers) => {
      if (path === '/workspaces/get') {
        return jsonRes({
          workspaceId: 'ws_alpha',
          displayName: 'Alpha',
          state: 'ACTIVE',
        });
      }
      if (path === '/session-options/query') {
        return jsonRes({
          approvalMode: 'default',
          availableApprovalModes: ['default'],
        });
      }
      if (path === '/sessions/create') {
        return jsonRes({ sessionId: 'ms_100', turnId: 'mt_100' });
      }
      if (path === '/turns/cancel') {
        cancelKey = headers.get('idempotency-key') ?? '';
        return jsonRes({});
      }
      if (path === '/sessions/get') {
        return jsonRes({ sessionId: 'ms_100', lastSequence: 3 });
      }
      if (path === '/transcript/query') {
        return jsonRes({
          items: [
            {
              turnId: 'mt_100',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Synced answer' }],
            },
          ],
          events: [
            {
              sequenceId: 3,
              turnId: 'mt_100',
              type: 'turn.completed',
              data: {},
            },
          ],
          coveredSequence: 3,
          lastSequence: 3,
        });
      }
      if (path === '/actions/query') return jsonRes({ data: [] });
      if (path === '/events/stream') {
        streamCount += 1;
        if (streamCount === 1) {
          return sseRes(
            [
              'data: {"sequenceId":1,"turnId":"mt_100","type":"item.output_text.delta","data":{"text":"Partial"}}\n\n',
            ],
            streamGate,
          );
        }
        return sseRes([
          'event: resync_required\ndata: {"code":"resync_required"}\n\n',
        ]);
      }
      return jsonRes({});
    });

    // 1) first-turn timeout does NOT cancel remote turn; cancelTask uses deterministic key.
    const h1 = makeHarness(client, {
      callerMode: 'default',
      firstTurnTimeoutMs: 25,
    });
    const gen = client.gen('ws_alpha');
    const timedOut = await h1.delegate.run(
      {
        callerSessionId: 'caller-1',
        prompt: 'long task',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: gen,
        completion: 'first-turn',
      },
      false,
      h1.report,
    );
    expect(timedOut).toMatchObject({
      stopReason: 'timeout',
      result: 'Partial',
    });
    expect(client.hasActiveTask('ms_100:mt_100')).toBe(true);
    expect(await client.cancelTask('ms_100:mt_100')).toBe(true);
    expect(cancelKey).toMatch(/^dw1:x:[0-9a-f]{32}$/);
    releaseStream();
    await Promise.all(h1.background);
    expect(client.hasActiveTask('ms_100:mt_100')).toBe(false);

    // 2) sent + notifyOnCompletion + resync_required recovery + title masking.
    const h2 = makeHarness(client, { callerMode: 'default' });
    const sentRes = await h2.delegate.run(
      {
        callerSessionId: 'caller-1',
        prompt: 'Secret prompt title',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: gen,
        completion: 'sent',
        notifyOnCompletion: true,
      },
      false,
      h2.report,
    );
    expect(sentRes).toMatchObject({
      sessionId: 'ms_100',
      taskId: 'ms_100:mt_100',
    });
    await Promise.all(h2.background);
    expect(h2.delivered).toHaveLength(2); // deliverCompletion + notificationDelivered
    expect(h2.delivered[0]!.modelText).toContain(
      '<managed-workspace-id>ws_alpha</managed-workspace-id>',
    );
    expect(h2.delivered[0]!.modelText).not.toContain('qwen-session://');
    expect(h2.delivered[0]!.modelText).toContain('Synced answer');
    expect(h2.pending[0]!.modelText).not.toContain('Secret prompt title');
  });

  it('marks lost-contact on exhausted reconnects and fails closed on unsupported options or missing coordinator', async () => {
    const client = makeClient((path) => {
      if (path === '/workspaces/get') {
        return jsonRes({
          workspaceId: 'ws_alpha',
          displayName: 'Alpha',
          state: 'ACTIVE',
        });
      }
      if (path === '/session-options/query') {
        return jsonRes({
          approvalMode: 'default',
          availableApprovalModes: ['default'],
        });
      }
      if (path === '/sessions/create')
        return jsonRes({ sessionId: 'ms_2', turnId: 'mt_2' });
      return new Response('down', { status: 503 });
    });

    const h = makeHarness(client, { callerMode: 'default' });
    const gen = client.gen('ws_alpha');
    const lost = await h.delegate.run(
      {
        callerSessionId: 'caller-1',
        prompt: 'hello',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: gen,
        completion: 'first-turn',
      },
      false,
      h.report,
    );
    await Promise.all(h.background);
    expect(lost).toMatchObject({ stopReason: 'lost-contact' });
    expect(h.settled[0]).toMatchObject({
      status: 'interrupted',
      lostContact: true,
    });

    const baseInfo: CreateSubSessionInfo = {
      callerSessionId: 'caller-1',
      prompt: 'test',
      workspace: 'managed:ws_alpha',
      workspaceGeneration: gen,
      completion: 'first-turn',
    };
    const badOverrides: Array<Partial<CreateSubSessionInfo>> = [
      { daemon: 'peer-1' },
      { isolation: 'worktree' },
      { baseRef: 'main' },
      { baseSessionId: 's0' },
      { dependsOnSessionIds: ['s0'] },
      { sourceType: 'scheduled_task_run' },
      {
        approvedPlan: {
          mode: ApprovalMode.DEFAULT,
          cwd: '/tmp',
          assertCurrent: () => undefined,
        },
      },
      { sessionId: 'ms_1', model: 'm1' },
      { workspaceGeneration: 'wrong-gen' },
    ];
    for (const override of badOverrides) {
      await expect(
        h.delegate.run({ ...baseInfo, ...override }, false, h.report),
      ).rejects.toThrow();
    }

    const noManaged = makeHarness(undefined);
    await expect(
      noManaged.delegate.resolve('caller-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/qwen serve --managed/);
    await expect(
      noManaged.delegate.run(baseInfo, false, noManaged.report),
    ).rejects.toThrow(/qwen serve --managed/);

    const closedWsClient = makeClient((path) =>
      path === '/workspaces/get'
        ? jsonRes({
            workspaceId: 'ws_ro',
            state: 'active',
            canCreateSession: false,
          })
        : jsonRes({}),
    );
    const closedH = makeHarness(closedWsClient, { callerMode: 'default' });
    await expect(
      closedH.delegate.resolve('caller-1', 'managed:ws_ro'),
    ).rejects.toThrow(/No new sessions/i);
  });
});
