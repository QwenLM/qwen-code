/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { BridgeEvent } from './eventBus.js';
import { DEFAULT_UNATTACHED_PERMISSION_TIMEOUT_MS } from './session-permission-timeout.js';
import { WS_A, makeBridge, makeChannel } from './internal/testUtils.js';

describe('unattached sub-session permission bound (#19253)', () => {
  it('(0) defaults to opt-in (0 / disabled) so unattached sub-sessions keep waiting unless configured', async () => {
    expect(DEFAULT_UNATTACHED_PERMISSION_TIMEOUT_MS).toBe(0);
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    const session = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });

    let settled = false;
    const perm = handle.agentConnection
      .requestPermission({
        sessionId: session.sessionId,
        toolCall: { toolCallId: 'call-default-opt-in', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .then((res) => {
        settled = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 80));
    expect(settled).toBe(false);

    const [reqId] = bridge.getSessionPendingPermissionIds(session.sessionId);
    expect(reqId).toBeDefined();
    bridge.respondToPermission(
      reqId!,
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      { clientId: session.clientId, fromLoopback: true },
    );
    await expect(perm).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await bridge.shutdown();
  });

  it('(a) denies interactive permissions after unattachedPermissionTimeoutMs when a sub-session has attachCount === 0', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 40,
    });
    const session = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });

    const events: BridgeEvent[] = [];
    const subAc = new AbortController();
    const pump = (async () => {
      for await (const e of bridge.subscribeEvents(session.sessionId, {
        signal: subAc.signal,
      })) {
        events.push(e);
      }
    })();

    const response = await handle.agentConnection.requestPermission({
      sessionId: session.sessionId,
      toolCall: { toolCallId: 'call-1', title: 'Write file' },
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(response).toEqual({
      outcome: { outcome: 'cancelled' },
      _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
    });
    expect(events.some((e) => e.type === 'permission_resolved')).toBe(true);

    subAc.abort();
    await pump.catch(() => {});
    await bridge.shutdown();
  });

  it('(b) preserves unbounded interactive wait for attached sub-sessions and top-level sessions', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 30,
    });
    const topLevel = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const sub = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: topLevel.sessionId,
    });
    const attached = await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
    });

    let topSettled = false;
    let subSettled = false;
    const topPerm = handle.agentConnection
      .requestPermission({
        sessionId: topLevel.sessionId,
        toolCall: { toolCallId: 'call-top', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .then((res) => {
        topSettled = true;
        return res;
      });
    const subPerm = handle.agentConnection
      .requestPermission({
        sessionId: sub.sessionId,
        toolCall: { toolCallId: 'call-sub', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .then((res) => {
        subSettled = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 80));
    expect(topSettled).toBe(false);
    expect(subSettled).toBe(false);

    const [topReqId] = bridge.getSessionPendingPermissionIds(
      topLevel.sessionId,
    );
    const [subReqId] = bridge.getSessionPendingPermissionIds(sub.sessionId);
    bridge.respondToPermission(
      topReqId!,
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      { clientId: topLevel.clientId, fromLoopback: true },
    );
    bridge.respondToPermission(
      subReqId!,
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      { clientId: attached.clientId, fromLoopback: true },
    );
    await expect(topPerm).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await expect(subPerm).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await bridge.shutdown();
  });

  it('(c) disarms the unattached bound when a client attaches before the timer fires', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 80,
    });
    const sub = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });

    let settled = false;
    const perm = handle.agentConnection
      .requestPermission({
        sessionId: sub.sessionId,
        toolCall: { toolCallId: 'call-late', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() =>
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        1,
      ),
    );
    // Client attaches before the 80ms bound fires.
    const lateClient = await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(settled).toBe(false);

    const [reqId] = bridge.getSessionPendingPermissionIds(sub.sessionId);
    bridge.respondToPermission(
      reqId!,
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      { clientId: lateClient.clientId, fromLoopback: true },
    );
    await expect(perm).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await bridge.shutdown();
  });

  it('(d) re-arms unattended approvals and questions when the last eligible client detaches', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 50,
    });
    const sub = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });

    vi.useFakeTimers();
    try {
      const toolCalls = [
        { toolCallId: 'call-rearm', title: 'Write file' },
        {
          toolCallId: 'question-rearm',
          title: 'Choose an option',
          _meta: { qwenInteractionKind: 'user_question' },
        },
      ];
      const requests = toolCalls.map((toolCall) =>
        handle.agentConnection.requestPermission({
          sessionId: sub.sessionId,
          toolCall,
          options: [
            { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
          ],
        }),
      );

      await vi.waitFor(
        () =>
          expect(
            bridge.getSessionPendingPermissionIds(sub.sessionId),
          ).toHaveLength(2),
        { interval: 1 },
      );
      const attached = await bridge.resumeSession({
        sessionId: sub.sessionId,
        workspaceCwd: WS_A,
      });
      await vi.advanceTimersByTimeAsync(80);
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        2,
      );

      await bridge.detachClient(sub.sessionId, attached.clientId);
      await vi.advanceTimersByTimeAsync(49);
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        2,
      );
      await vi.advanceTimersByTimeAsync(1);
      const expired = {
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
      };
      await expect(Promise.all(requests)).resolves.toEqual([expired, expired]);
    } finally {
      vi.useRealTimers();
      await bridge.shutdown();
    }
  });

  it('(e) expires unattended under designated and consensus policies without permission_forbidden', async () => {
    for (const permissionPolicy of ['designated', 'consensus'] as const) {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        permissionPolicy,
        unattachedPermissionTimeoutMs: 30,
      });
      const sub = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
        parentSessionId: 'parent-1',
      });
      const events: BridgeEvent[] = [];
      const subAc = new AbortController();
      const pump = (async () => {
        for await (const e of bridge.subscribeEvents(sub.sessionId, {
          signal: subAc.signal,
        })) {
          events.push(e);
        }
      })();

      const response = await handle.agentConnection.requestPermission({
        sessionId: sub.sessionId,
        toolCall: { toolCallId: `call-${permissionPolicy}`, title: 'Run cmd' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      });
      expect(response).toEqual({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
      });
      expect(events.some((e) => e.type === 'permission_resolved')).toBe(true);
      expect(events.some((e) => e.type === 'permission_forbidden')).toBe(false);

      subAc.abort();
      await pump.catch(() => {});
      await bridge.shutdown();
    }
  });

  it('(f) falls back to cancelled when no reject_once option is offered, and exempts personInitiated regular and standalone spawns', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 35,
    });
    const noRejectSub = await bridge.spawnStandaloneSession({
      sessionId: 'standalone-no-reject',
      workspaceCwd: WS_A,
      parentSessionId: 'parent-1',
    });

    const noRejectResp = await handle.agentConnection.requestPermission({
      sessionId: noRejectSub.sessionId,
      toolCall: { toolCallId: 'call-no-reject', title: 'Ask question' },
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    });
    expect(noRejectResp).toEqual({
      outcome: { outcome: 'cancelled' },
      _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
    });

    const personSub = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
      personInitiated: true,
    });
    const standalonePersonSub = await bridge.spawnStandaloneSession({
      sessionId: 'standalone-person-sub',
      workspaceCwd: WS_A,
      parentSessionId: 'parent-1',
      personInitiated: true,
    });
    const response = {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    } as const;
    for (const { sessionId, clientId } of [personSub, standalonePersonSub]) {
      const permission = handle.agentConnection.requestPermission({
        sessionId,
        toolCall: { toolCallId: `call-${sessionId}`, title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      });
      await vi.waitFor(() =>
        expect(bridge.getSessionPendingPermissionIds(sessionId)).toHaveLength(
          1,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(bridge.getSessionPendingPermissionIds(sessionId)).toHaveLength(1);
      const [requestId] = bridge.getSessionPendingPermissionIds(sessionId);
      bridge.respondToPermission(requestId!, response, {
        clientId,
        fromLoopback: true,
      });
      await expect(permission).resolves.toEqual(response);
    }
    await bridge.shutdown();
  });

  it('(g) disarms the unattached bound when a cold resumeSession restores a sub-session', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 40,
    });
    const restored = await bridge.resumeSession({
      sessionId: 'cold-restored-sub',
      workspaceCwd: WS_A,
      parentSessionId: 'parent-1',
    });

    let settled = false;
    const perm = handle.agentConnection
      .requestPermission({
        sessionId: restored.sessionId,
        toolCall: { toolCallId: 'call-cold-restore', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .then((res) => {
        settled = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 80));
    expect(settled).toBe(false);

    const [reqId] = bridge.getSessionPendingPermissionIds(restored.sessionId);
    bridge.respondToPermission(
      reqId!,
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      { clientId: restored.clientId, fromLoopback: true },
    );
    await expect(perm).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await bridge.shutdown();
  });

  it('keeps a request pending while a client is attached, even under local-only policy', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      permissionPolicy: 'local-only',
      unattachedPermissionTimeoutMs: 40,
    });
    try {
      const sub = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
        parentSessionId: 'parent-1',
      });
      const attached = await bridge.resumeSession({
        sessionId: sub.sessionId,
        workspaceCwd: WS_A,
      });
      const permission = handle.agentConnection.requestPermission({
        sessionId: sub.sessionId,
        toolCall: {
          toolCallId: 'call-attached-local-only',
          title: 'Write file',
        },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        1,
      );
      await bridge.detachClient(sub.sessionId, attached.clientId);
      await expect(permission).resolves.toEqual({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('(i) arms the unattached timer when a permission is issued while attached and the last interactive client detaches', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 40,
    });
    const sub = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });
    const attached = await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
    });

    const perm = handle.agentConnection.requestPermission({
      sessionId: sub.sessionId,
      toolCall: { toolCallId: 'call-issued-attached', title: 'Write file' },
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await vi.waitFor(() =>
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        1,
      ),
    );
    await new Promise((r) => setTimeout(r, 70));
    expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
      1,
    );

    await bridge.detachClient(sub.sessionId, attached.clientId);
    await expect(perm).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
      _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
    });
    await bridge.shutdown();
  });

  it('keeps permission pending after detaching from a restored human-started child', async () => {
    const handle = makeChannel({
      promptImpl: async ({ sessionId }) => {
        await handle.agentConnection.requestPermission({
          sessionId,
          toolCall: { toolCallId: 'call-cold-human', title: 'Write file' },
          options: [
            { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          ],
        });
        return { stopReason: 'end_turn' as const };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 40,
    });
    try {
      const restored = await bridge.resumeSession({
        sessionId: 'cold-human-started-sub',
        workspaceCwd: WS_A,
        parentSessionId: 'parent-1',
        personInitiated: true,
      });
      const { sessionId, clientId } = restored;
      const turn = bridge.sendPrompt(
        sessionId,
        { sessionId, prompt: [{ type: 'text', text: 'Write file' }] },
        undefined,
        { clientId },
      );
      await vi.waitFor(() =>
        expect(bridge.getSessionPendingPermissionIds(sessionId)).toHaveLength(
          1,
        ),
      );
      await bridge.detachClient(sessionId, clientId);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(bridge.getSessionPendingPermissionIds(sessionId)).toHaveLength(1);
      const reattached = await bridge.resumeSession({
        sessionId,
        workspaceCwd: WS_A,
      });
      const [requestId] = bridge.getSessionPendingPermissionIds(sessionId);
      bridge.respondToPermission(
        requestId!,
        { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
        { clientId: reattached.clientId, fromLoopback: true },
      );
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    } finally {
      await bridge.shutdown();
    }
  });

  it('(k) refcounts reused clientId across spawn/attach/detach and handles multi-client partial detach cleanly', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 50,
    });

    // Both interactive attaches use the spawner's client ID.
    const sub = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });
    const reused = await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
      clientId: sub.clientId,
    });
    expect(reused.clientId).toBe(sub.clientId);
    await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
      clientId: sub.clientId,
    });

    const permReused = handle.agentConnection.requestPermission({
      sessionId: sub.sessionId,
      toolCall: { toolCallId: 'call-reused-client', title: 'Write file' },
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await vi.waitFor(() =>
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        1,
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
      1,
    );
    await bridge.detachClient(sub.sessionId, sub.clientId);
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
      1,
    );
    await bridge.detachClient(sub.sessionId, sub.clientId);
    await expect(permReused).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
      _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
    });

    // Multi-client partial detach: two interactive clients attached -> first detaches (stays disarmed) -> second detaches (re-arms).
    const c1 = await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
    });
    const c2 = await bridge.resumeSession({
      sessionId: sub.sessionId,
      workspaceCwd: WS_A,
    });
    const permMulti = handle.agentConnection.requestPermission({
      sessionId: sub.sessionId,
      toolCall: { toolCallId: 'call-multi-client', title: 'Write file' },
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await vi.waitFor(() =>
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        1,
      ),
    );
    await bridge.detachClient(sub.sessionId, c1.clientId);
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
      1,
    );
    await bridge.detachClient(sub.sessionId, c2.clientId);
    await expect(permMulti).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
      _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
    });
    await bridge.shutdown();
  });

  it('(l) re-arms a cold-restored sub-session when its last client detaches', async () => {
    let coldPerm: Promise<RequestPermissionResponse> | undefined;
    const handle = makeChannel({
      promptImpl: async (req) => {
        coldPerm = handle.agentConnection.requestPermission({
          sessionId: req.sessionId,
          toolCall: { toolCallId: 'call-cold-rearm', title: 'Write file' },
          options: [
            { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
          ],
        });
        await coldPerm;
        return { stopReason: 'end_turn' as const };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 40,
    });
    const restored = await bridge.resumeSession({
      sessionId: 'cold-restored-rearm-sub',
      workspaceCwd: WS_A,
      parentSessionId: 'parent-1',
    });
    const coldTurn = bridge.sendPrompt(
      restored.sessionId,
      {
        sessionId: restored.sessionId,
        prompt: [{ type: 'text', text: 'run while viewed then detach' }],
      },
      undefined,
      { clientId: restored.clientId },
    );
    await vi.waitFor(() =>
      expect(
        bridge.getSessionPendingPermissionIds(restored.sessionId),
      ).toHaveLength(1),
    );
    await new Promise((r) => setTimeout(r, 70));
    expect(
      bridge.getSessionPendingPermissionIds(restored.sessionId),
    ).toHaveLength(1);
    await bridge.detachClient(restored.sessionId, restored.clientId);
    await expect(coldPerm).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
      _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
    });
    await coldTurn;
    await bridge.shutdown();
  });

  it('keeps unattached permission timeout armed on backgroundClient resumes (live & cold) until a normal human resume (#19253 R1-3)', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      unattachedPermissionTimeoutMs: 50,
    });

    try {
      // 1) Live follow-up path: model-spawned child resumed with backgroundClient: true
      const sub = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
        parentSessionId: 'parent-1',
      });
      await bridge.resumeSession({
        sessionId: sub.sessionId,
        workspaceCwd: WS_A,
        backgroundClient: true,
      });

      const followUpPerm = handle.agentConnection.requestPermission({
        sessionId: sub.sessionId,
        toolCall: { toolCallId: 'call-bg-live', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      });
      await expect(followUpPerm).resolves.toEqual({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
      });

      // 2) Cold-restored follow-up with backgroundClient: true still arms and expires timer
      const coldBg = await bridge.resumeSession({
        sessionId: 'cold-bg-sub',
        workspaceCwd: WS_A,
        parentSessionId: 'parent-1',
        backgroundClient: true,
      });
      const coldBgPerm = handle.agentConnection.requestPermission({
        sessionId: coldBg.sessionId,
        toolCall: { toolCallId: 'call-bg-cold', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      });
      await expect(coldBgPerm).resolves.toEqual({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
      });

      // 3) Normal human resume (no backgroundClient) disarms the timer; detaching re-arms it
      const heldPerm = handle.agentConnection.requestPermission({
        sessionId: sub.sessionId,
        toolCall: { toolCallId: 'call-human-reattach', title: 'Write file' },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      });
      await vi.waitFor(() =>
        expect(
          bridge.getSessionPendingPermissionIds(sub.sessionId),
        ).toHaveLength(1),
      );
      const human = await bridge.resumeSession({
        sessionId: sub.sessionId,
        workspaceCwd: WS_A,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(bridge.getSessionPendingPermissionIds(sub.sessionId)).toHaveLength(
        1,
      );
      await bridge.detachClient(sub.sessionId, human.clientId);
      await expect(heldPerm).resolves.toEqual({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'unattended_timeout' },
      });
    } finally {
      await bridge.shutdown();
    }
  });
});
