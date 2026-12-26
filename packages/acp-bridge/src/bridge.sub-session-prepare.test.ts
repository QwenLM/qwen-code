/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { describe, it, expect } from 'vitest';
import { WS_A, makeBridge, makeChannel } from './internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

describe('session owner clientId & control event helpers (#19254)', () => {
  it('preserves a departed owner across a failed reconnect with an observer present', async () => {
    const handle = makeChannel({
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
          throw new RequestError(-32000, 'approval failed');
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const req = { sessionId: owner.sessionId, workspaceCwd: WS_A };
      await bridge.resumeSession(req);
      await bridge.detachClient(owner.sessionId, owner.clientId);
      const retry = { ...req, clientId: owner.clientId };
      await expect(
        bridge.resumeSession({ ...retry, approvalMode: ApprovalMode.YOLO }),
      ).rejects.toThrow('approval failed');
      const restored = await bridge.resumeSession(retry);
      expect(restored.clientId).toBeTruthy();
      expect(bridge.getSessionOwnerClientId?.(owner.sessionId)).toBe(
        restored.clientId,
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('leaves ownership open when the daemon spawns a child', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const child = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        parentSessionId: 'parent',
        sessionScope: 'thread',
        backgroundClient: true,
      });
      expect(bridge.getSessionOwnerClientId?.(child.sessionId)).toBeUndefined();
      const host = await bridge.resumeSession({
        workspaceCwd: WS_A,
        sessionId: child.sessionId,
      });
      expect(host.clientId).toBeTruthy();
      expect(bridge.getSessionOwnerClientId?.(child.sessionId)).toBe(
        host.clientId,
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('tracks initial spawn owner across observer attaches and clears on owner detach', async () => {
    const detached: Array<{ sessionId: string; clientId: string }> = [];
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      onClientDetached: (sessionId, clientId) => {
        detached.push({ sessionId, clientId });
      },
    });
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(spawned.clientId).toBeTruthy();
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBe(
      spawned.clientId,
    );

    // A second client attaching must NOT overwrite the authoritative owner.
    const observer = await bridge.resumeSession({
      sessionId: spawned.sessionId,
      workspaceCwd: WS_A,
    });
    expect(observer.clientId).not.toBe(spawned.clientId);
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBe(
      spawned.clientId,
    );

    // Detaching the observer keeps the original owner intact.
    await bridge.detachClient(spawned.sessionId, observer.clientId);
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBe(
      spawned.clientId,
    );

    // Detaching the owner clears ownership and fires onClientDetached.
    await bridge.detachClient(spawned.sessionId, spawned.clientId);
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBeUndefined();
    expect(detached).toContainEqual({
      sessionId: spawned.sessionId,
      clientId: spawned.clientId!,
    });
    await bridge.shutdown();
  });

  it('publishSessionControlEvent delivers only when a live subscriber exists', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    // No subscribers yet -> returns 0.
    expect(
      bridge.publishSessionControlEvent?.(spawned.sessionId, {
        type: 'sub_session_prepare',
        data: { sessionId: spawned.sessionId, requestId: 'req-0' },
        originatorClientId: spawned.clientId,
      }),
    ).toBe(0);

    const abort = new AbortController();
    const iter = bridge
      .subscribeEvents(spawned.sessionId, { signal: abort.signal })
      [Symbol.asyncIterator]();

    const delivered = bridge.publishSessionControlEvent?.(spawned.sessionId, {
      type: 'sub_session_prepare',
      data: { sessionId: spawned.sessionId, requestId: 'req-1' },
      originatorClientId: spawned.clientId,
    });
    expect(delivered).toBe(1);

    const next = await iter.next();
    expect(next.done).toBe(false);
    expect(next.value?.type).toBe('sub_session_prepare');
    expect(next.value?.originatorClientId).toBe(spawned.clientId);
    expect(next.value?.data).toEqual({
      sessionId: spawned.sessionId,
      requestId: 'req-1',
    });

    abort.abort();
    await bridge.shutdown();
  });

  it('reclaims vacant owner on reconnect without stealing from a live owner, and notifies detach on shutdown', async () => {
    const detached: Array<{ sessionId: string; clientId: string }> = [];
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      onClientDetached: (sessionId, clientId) => {
        detached.push({ sessionId, clientId });
      },
    });
    const spawned = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const observer = await bridge.resumeSession({
      sessionId: spawned.sessionId,
      workspaceCwd: WS_A,
    });
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBe(
      spawned.clientId,
    );
    expect(bridge.isKnownClientId?.(spawned.sessionId, spawned.clientId!)).toBe(
      true,
    );
    expect(bridge.isKnownClientId?.(spawned.sessionId, 'unknown-id')).toBe(
      false,
    );

    await bridge.detachClient(spawned.sessionId, spawned.clientId);
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBeUndefined();

    const reclaimed = await bridge.resumeSession({
      sessionId: spawned.sessionId,
      workspaceCwd: WS_A,
      clientId: spawned.clientId,
    });
    expect(bridge.getSessionOwnerClientId?.(spawned.sessionId)).toBe(
      reclaimed.clientId,
    );

    detached.length = 0;
    await bridge.shutdown();
    expect(detached).toContainEqual({
      sessionId: spawned.sessionId,
      clientId: observer.clientId!,
    });
    expect(detached).toContainEqual({
      sessionId: spawned.sessionId,
      clientId: reclaimed.clientId!,
    });

    // R5-4: closeSession, killSession, and killAllSync also fire onClientDetached.
    const lifecycleDetached: Array<{ sessionId: string; clientId: string }> =
      [];
    const lifecycleBridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
      onClientDetached: (sessionId, clientId) => {
        lifecycleDetached.push({ sessionId, clientId });
      },
    });
    const sClose = await lifecycleBridge.spawnOrAttach({ workspaceCwd: WS_A });
    await lifecycleBridge.closeSession(sClose.sessionId);
    expect(lifecycleDetached).toContainEqual({
      sessionId: sClose.sessionId,
      clientId: sClose.clientId!,
    });

    const sKill = await lifecycleBridge.spawnOrAttach({ workspaceCwd: WS_A });
    await lifecycleBridge.killSession(sKill.sessionId);
    expect(lifecycleDetached).toContainEqual({
      sessionId: sKill.sessionId,
      clientId: sKill.clientId!,
    });

    const sKillAll = await lifecycleBridge.spawnOrAttach({
      workspaceCwd: WS_A,
    });
    lifecycleBridge.killAllSync();
    expect(lifecycleDetached).toContainEqual({
      sessionId: sKillAll.sessionId,
      clientId: sKillAll.clientId!,
    });
    await lifecycleBridge.shutdown();
  });

  it('reclaims vacant ownership for a sole reconnecting client across resumeSession and spawnOrAttach (#19254 R3-6/R3-7)', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const initial = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    expect(bridge.getSessionOwnerClientId?.(initial.sessionId)).toBe(
      initial.clientId,
    );

    // Keep an event subscriber open so the session stays alive while its
    // owner detaches, leaving ownership vacant with zero registered clients.
    const subAc = new AbortController();
    const subIt = bridge
      .subscribeEvents(initial.sessionId, { signal: subAc.signal })
      [Symbol.asyncIterator]();
    await bridge.detachClient(initial.sessionId, initial.clientId);
    expect(bridge.getSessionOwnerClientId?.(initial.sessionId)).toBeUndefined();
    // Single-scope attach with a brand-new clientId reclaims vacant ownership as sole client.
    const reattached = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
      clientId: 'fresh-sole-client',
    });
    expect(reattached.sessionId).toBe(initial.sessionId);
    expect(reattached.clientId).toBeTruthy();
    expect(reattached.clientId).not.toBe(initial.clientId);
    expect(bridge.getSessionOwnerClientId?.(initial.sessionId)).toBe(
      reattached.clientId,
    );

    // A second live client must never steal ownership from a connected live owner.
    const second = await bridge.resumeSession({
      sessionId: initial.sessionId,
      workspaceCwd: WS_A,
      clientId: 'second-observer',
    });
    expect(second.clientId).toBeTruthy();
    expect(second.clientId).not.toBe(reattached.clientId);
    expect(bridge.getSessionOwnerClientId?.(initial.sessionId)).toBe(
      reattached.clientId,
    );

    // R4-3: when the owner detaches while `second` remains connected, ownership
    // stays vacant; attaching a third unknown client (clientIds.size === 2) hits
    // the "neither reclaim condition" branch so neither steals ownership.
    await bridge.detachClient(initial.sessionId, reattached.clientId);
    expect(bridge.getSessionOwnerClientId?.(initial.sessionId)).toBeUndefined();
    const third = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
      clientId: 'third-observer',
    });
    expect(third.clientId).toBeTruthy();
    expect(bridge.getSessionOwnerClientId?.(initial.sessionId)).toBeUndefined();

    subAc.abort();
    await subIt.return?.();
    await bridge.shutdown();
  });

  it('lets a real client own a session restored for daemon background work', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const request = { sessionId: 'background-restore', workspaceCwd: WS_A };

    try {
      const background = await bridge.resumeSession({
        ...request,
        backgroundClient: true,
      });
      expect(background.clientId).toBeTruthy();
      expect(
        bridge.getSessionOwnerClientId?.(request.sessionId),
      ).toBeUndefined();

      const client = await bridge.resumeSession(request);
      expect(client.clientId).toBeTruthy();
      expect(client.clientId).not.toBe(background.clientId);
      expect(bridge.getSessionOwnerClientId?.(request.sessionId)).toBe(
        client.clientId,
      );

      const secondBackground = await bridge.resumeSession({
        ...request,
        backgroundClient: true,
      });
      await bridge.detachClient(request.sessionId, client.clientId);
      expect(
        bridge.getSessionOwnerClientId?.(request.sessionId),
      ).toBeUndefined();

      const reconnect = await bridge.resumeSession(request);
      expect(reconnect.clientId).toBeTruthy();
      expect(bridge.getSessionOwnerClientId?.(request.sessionId)).toBe(
        reconnect.clientId,
      );
      expect(reconnect.clientId).not.toBe(secondBackground.clientId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('leaves the live child session open when sessionClose is definitively refused and closes cleanly on retry', async () => {
    const extCalls: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];
    let refuseClose = true;
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        extCalls.push({
          method,
          params: (params ?? {}) as Record<string, unknown>,
        });
        if (method === SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd) {
          return {
            name: (params as { name: string }).name,
            sessionId: (params as { sessionId: string }).sessionId,
            transport: 'stdio',
            replaced: false,
            shadowedSettings: false,
            toolCount: 1,
            originatorClientId: 'owner-1',
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose && refuseClose) {
          throw new RequestError(-32000, 'close refused: active close gate');
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const child = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
      parentSessionId: 'parent-1',
    });
    await bridge.addSessionRuntimeMcpServer(
      child.sessionId,
      'host-browser',
      { command: 'node' },
      'owner-1',
    );

    const killed = await bridge.killSession(child.sessionId);
    expect(killed).toBe(false);
    expect(bridge.getSessionSummary(child.sessionId).sessionId).toBe(
      child.sessionId,
    );

    const closeCallsBeforeRetry = extCalls.filter(
      (c) => c.method === SERVE_CONTROL_EXT_METHODS.sessionClose,
    ).length;
    refuseClose = false;
    await expect(bridge.killSession(child.sessionId)).resolves.toBe(true);
    expect(
      extCalls.filter(
        (c) => c.method === SERVE_CONTROL_EXT_METHODS.sessionClose,
      ).length,
    ).toBe(closeCallsBeforeRetry + 1);
    expect(() => bridge.getSessionSummary(child.sessionId)).toThrow();
    await bridge.shutdown();
  });
});
