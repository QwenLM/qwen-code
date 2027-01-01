/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { EventBus } from '@qwen-code/acp-bridge/eventBus';
import { ClientMcpWsConnection } from './client-mcp-ws.js';
import {
  ClientMcpSenderRegistry,
  createClientMcpServerProvider,
  type ClientMcpBridge,
} from './client-mcp-sender-registry.js';

const msg = (id: number): JSONRPCMessage => ({
  jsonrpc: '2.0',
  id,
  method: 'ping',
});

function setupBridge(
  addResult: Awaited<ReturnType<ClientMcpBridge['addRuntimeMcpServer']>>,
) {
  return {
    addRuntimeMcpServer: vi.fn(async () => addResult),
    removeRuntimeMcpServer: vi.fn(async () => ({})),
    addSessionRuntimeMcpServer: vi.fn(async () => addResult),
    removeSessionRuntimeMcpServer: vi.fn(async () => ({})),
  } satisfies ClientMcpBridge;
}

function parkSessionAdd(bridge: ReturnType<typeof setupBridge>) {
  type Result = Awaited<
    ReturnType<ClientMcpBridge['addSessionRuntimeMcpServer']>
  >;
  let resolve!: (result: Result) => void;
  let reject!: (error: Error) => void;
  bridge.addSessionRuntimeMcpServer.mockReturnValueOnce(
    new Promise<Result>((res, rej) => {
      resolve = res;
      reject = rej;
    }),
  );
  return { resolve, reject };
}

describe('session-scoped client MCP lifetime', () => {
  function setup() {
    const bus = new EventBus();
    const registry = new ClientMcpSenderRegistry();
    const bridge = {
      ...setupBridge({ toolCount: 1 }),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          bus.subscribe(options),
      ),
      detachClient: vi.fn(async () => {}),
    };
    const frames: unknown[] = [];
    const connect = (owner: string) =>
      new ClientMcpWsConnection(
        (frame) => frames.push(frame),
        createClientMcpServerProvider(registry, bridge, owner),
      );
    const register = (
      connection: ClientMcpWsConnection,
      sessionId = 'session-1',
    ) =>
      connection.handleFrame({
        type: 'mcp_register',
        server: 'desktop-node-repl',
        sessionId,
      });
    return { bus, registry, bridge, frames, connect, register };
  }

  async function expectRoundTrip(
    registry: ClientMcpSenderRegistry,
    frames: unknown[],
    connection: ClientMcpWsConnection,
  ) {
    const reply = registry.lookup('desktop-node-repl')!(msg(7), {
      sessionId: 'session-1',
    });
    expect(connection.pendingCount()).toBe(1);
    const { id } = frames.at(-1) as { id: string };
    const payload = { jsonrpc: '2.0', id: 7, result: {} };
    await connection.handleFrame({ type: 'mcp_message', id, payload });
    await expect(reply).resolves.toEqual(payload);
  }

  it('protects a first-party channel_loop sender from WS replacement but allows refresh', async () => {
    const { registry, bridge } = setup();
    const provider = createClientMcpServerProvider(registry, bridge, 'browser');
    const name = 'channel_loop';
    const sessionId = 'session-1';
    const release = vi.fn();
    registry.setSession(
      name,
      sessionId,
      async () => msg(1),
      'worker',
      undefined,
      release,
      { firstParty: true },
    );

    await expect(
      provider.registerClientMcpServer(name, vi.fn(), { sessionId }),
    ).rejects.toThrow(/bound as a first-party runtime server/);
    expect(bridge.subscribeEvents).not.toHaveBeenCalled();
    expect(bridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();
    expect(() =>
      registry.setSession(name, sessionId, vi.fn(), 'browser'),
    ).toThrow(/bound as a first-party runtime server/);
    expect(release).not.toHaveBeenCalled();
    await expect(
      registry.lookup(name)!(msg(7), { sessionId }),
    ).resolves.toEqual(msg(1));

    registry.setSession(
      name,
      sessionId,
      async () => msg(2),
      'worker',
      undefined,
      undefined,
      { firstParty: true },
    );
    expect(release).toHaveBeenCalledOnce();
    await expect(
      registry.lookup(name)!(msg(8), { sessionId }),
    ).resolves.toEqual(msg(2));
  });

  it('holds the live session without a client attachment, and fails closed on session end', async () => {
    const { bus, registry, bridge, frames, connect, register } = setup();
    const connection = connect('desktop');
    expect(await register(connection)).toMatchObject({ kind: 'registered' });
    expect(bus.subscriberCount).toBe(1);
    expect(bridge.subscribeEvents).toHaveBeenCalledWith('session-1', {
      signal: expect.any(AbortSignal),
    });
    bus.publish({
      type: 'session_update',
      data: { privateContent: 'must not be forwarded' },
    });
    expect(frames).toEqual([]);
    bus.close();
    await vi.waitFor(() => expect(connection.registeredServers()).toEqual([]));
    expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    expect(frames).toEqual([
      expect.objectContaining({ type: 'mcp_error', code: 'session_closed' }),
    ]);
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
    expect(bridge.detachClient).toHaveBeenCalledWith('session-1');
    await connection.dispose();
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
  });

  it('re-subscribes after subscriber eviction and waits for session close', async () => {
    const { registry, bridge, frames, connect, register } = setup();
    let closeSession: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      closeSession = resolve;
    });
    bridge.subscribeEvents
      .mockImplementationOnce(async function* () {
        yield { v: 1 as const, type: 'client_evicted', data: {} };
      })
      .mockImplementationOnce(async function* () {
        await closed;
        yield { v: 1 as const, type: 'session_closed', data: {} };
      });
    const connection = connect('desktop');

    expect(await register(connection)).toMatchObject({ kind: 'registered' });
    await vi.waitFor(() =>
      expect(bridge.subscribeEvents).toHaveBeenCalledTimes(2),
    );
    expect(registry.lookup('desktop-node-repl')).toBeDefined();
    expect(frames).toEqual([]);

    closeSession?.();
    await vi.waitFor(() =>
      expect(registry.lookup('desktop-node-repl')).toBeUndefined(),
    );
    expect(frames).toEqual([
      expect.objectContaining({ type: 'mcp_error', code: 'session_closed' }),
    ]);
  });

  it.each(['unregister', 'dispose'] as const)(
    'releases the non-voting hold on %s without reporting a session failure',
    async (action) => {
      const { bus, bridge, frames, connect, register } = setup();
      const connection = connect('desktop');
      await register(connection);
      if (action === 'dispose') await connection.dispose();
      else
        await connection.handleFrame({
          type: 'mcp_unregister',
          server: 'desktop-node-repl',
        });
      expect(bus.subscriberCount).toBe(0);
      expect(bridge.detachClient).toHaveBeenCalledWith('session-1');
      bus.close();
      await Promise.resolve();
      expect(frames).toEqual([]);
      expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
    },
  );

  it('replaces the old hold without letting its later disconnect release the new owner', async () => {
    const { bus, frames, connect, register } = setup();
    const oldConnection = connect('old');
    const newConnection = connect('new');
    await register(oldConnection);
    await register(newConnection);
    expect(bus.subscriberCount).toBe(1);
    await oldConnection.dispose();
    expect(bus.subscriberCount).toBe(1);
    expect(newConnection.registeredServers()).toEqual(['desktop-node-repl']);
    expect(frames).toEqual([]);
    await newConnection.dispose();
    expect(bus.subscriberCount).toBe(0);
  });

  it.each([
    'skipped',
    'invalid_config',
    'mcp_budget_would_exceed',
    'priorIntact',
  ])(
    'keeps the old sender and hold on a refused replacement (%s)',
    async (reason) => {
      const { bus, registry, bridge, frames, connect, register } = setup();
      const old = connect('old');
      const next = connect('next');
      await register(old);
      if (reason === 'skipped') {
        bridge.addSessionRuntimeMcpServer.mockResolvedValueOnce({
          skipped: true,
          reason: 'budget_warning_only',
        });
      } else {
        bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
          Object.assign(new Error(reason), {
            data:
              reason === 'priorIntact'
                ? { priorIntact: true }
                : { errorKind: reason },
          }),
        );
      }
      expect(await register(next)).toMatchObject({ code: 'register_failed' });
      await next.dispose();
      await expectRoundTrip(registry, frames, old);
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      expect(bus.subscriberCount).toBe(1);
      await old.dispose();
      expect(bus.subscriberCount).toBe(0);
      expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['refused', 'budget_warning_only'],
    ['failed', 'discovery failed'],
  ])(
    'keeps a newer registration after a late add (%s)',
    async (outcome, reason) => {
      const { bus, registry, bridge, connect, register } = setup();
      await register(connect('old'));
      const add = parkSessionAdd(bridge);
      const pending = register(connect('next'));
      const latest = connect('latest');
      expect(await register(latest)).toMatchObject({ kind: 'registered' });
      if (outcome === 'refused') {
        add.resolve({ skipped: true, reason: 'budget_warning_only' });
      } else {
        add.reject(new Error('discovery failed'));
      }
      expect(await pending).toMatchObject({
        code: 'register_failed',
        message: expect.stringContaining(reason),
      });
      expect(
        registry.ownsSession('desktop-node-repl', 'session-1', 'latest'),
      ).toBe(true);
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      expect(bus.subscriberCount).toBe(1);
      await latest.dispose();
    },
  );

  it.each(['older', 'latest'])(
    'restores the confirmed sender after both replacements are refused (%s first)',
    async (first) => {
      const { bus, registry, bridge, connect, register } = setup();
      const old = connect('old');
      await register(old);
      const b = parkSessionAdd(bridge);
      const older = register(connect('next'));
      const c = parkSessionAdd(bridge);
      const latest = register(connect('latest'));
      const refuseOlder = async () => {
        b.resolve({ skipped: true, reason: 'budget_warning_only' });
        expect(await older).toMatchObject({ code: 'register_failed' });
      };
      const refuseLatest = async () => {
        c.reject(
          Object.assign(new Error('invalid'), {
            data: { errorKind: 'invalid_config' },
          }),
        );
        expect(await latest).toMatchObject({ code: 'register_failed' });
      };
      if (first === 'older') {
        await refuseOlder();
        expect(
          registry.ownsSession('desktop-node-repl', 'session-1', 'latest'),
        ).toBe(true);
        await refuseLatest();
      } else {
        await refuseLatest();
        expect(
          registry.ownsSession('desktop-node-repl', 'session-1', 'next'),
        ).toBe(true);
        expect(bus.subscriberCount).toBe(2);
        await refuseOlder();
      }
      expect(
        registry.ownsSession('desktop-node-repl', 'session-1', 'old'),
      ).toBe(true);
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      expect(bus.subscriberCount).toBe(1);
      await old.dispose();
      expect(bus.subscriberCount).toBe(0);
    },
  );

  it.each(['dispose', 'unregister', 'accepted', 'failed'] as const)(
    'waits for the child decision when a pending replacement disconnects (%s)',
    async (action) => {
      const { bus, registry, bridge, frames, connect, register } = setup();
      const old = connect('old');
      const next = connect('next');
      await register(old);
      const add = parkSessionAdd(bridge);
      const pending = register(next);
      if (action === 'unregister') {
        await next.handleFrame({
          type: 'mcp_unregister',
          server: 'desktop-node-repl',
        });
      } else {
        await next.dispose();
      }
      expect(bus.subscriberCount).toBe(1);
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      // B may have already replaced A in the child. Never send B's discovery to A.
      expect(registry.hasSession('desktop-node-repl', 'session-1')).toBe(false);
      await expect(
        registry.lookup('desktop-node-repl')!(msg(1), {
          sessionId: 'session-1',
        }),
      ).rejects.toThrow('No session-scoped MCP sender');
      if (action === 'accepted') add.resolve({ toolCount: 1 });
      else if (action === 'failed') add.reject(new Error('discovery failed'));
      else add.resolve({ skipped: true, reason: 'budget_warning_only' });
      expect(await pending).toMatchObject({ kind: 'error' });
      expect(registry.hasSession('desktop-node-repl', 'session-1')).toBe(
        action === 'dispose' || action === 'unregister',
      );
      if (action === 'accepted' || action === 'failed') {
        expect(registry.lookup('desktop-node-repl')).toBeUndefined();
        expect(bus.subscriberCount).toBe(0);
      } else {
        expect(
          registry.ownsSession('desktop-node-repl', 'session-1', 'old'),
        ).toBe(true);
        await expectRoundTrip(registry, frames, old);
        expect(bus.subscriberCount).toBe(1);
        expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      }
      await old.dispose();
      expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['older', 'latest'] as const)(
    'keeps a successful earlier replacement when the later one is refused (%s first)',
    async (first) => {
      const { bus, registry, bridge, connect, register, frames } = setup();
      const old = connect('old');
      const next = connect('next');
      await register(old);
      const b = parkSessionAdd(bridge);
      const older = register(next);
      const c = parkSessionAdd(bridge);
      const latest = register(connect('latest'));
      const accept = async () => {
        b.resolve({ toolCount: 1 });
        expect(await older).toMatchObject({ kind: 'registered' });
      };
      if (first === 'older') await accept();
      c.resolve({ skipped: true, reason: 'budget_warning_only' });
      expect(await latest).toMatchObject({ code: 'register_failed' });
      await expectRoundTrip(registry, frames, next);
      expect(old.pendingCount()).toBe(0);
      if (first === 'latest') await accept();
      await old.dispose();
      expect(
        registry.ownsSession('desktop-node-repl', 'session-1', 'next'),
      ).toBe(true);
      expect(bus.subscriberCount).toBe(1);
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      await next.dispose();
      expect(bus.subscriberCount).toBe(0);
    },
  );

  it.each(['failed', 'disconnected'] as const)(
    'never revives an unsafe predecessor after a later refusal (%s)',
    async (outcome) => {
      const { bus, registry, bridge, connect, register } = setup();
      const old = connect('old');
      await register(old);
      const add = parkSessionAdd(bridge);
      const pending = register(connect('next'));
      bridge.addSessionRuntimeMcpServer.mockResolvedValueOnce({
        skipped: true,
        reason: 'budget_warning_only',
      });
      expect(await register(connect('latest'))).toMatchObject({
        code: 'register_failed',
      });
      if (outcome === 'disconnected') {
        await old.dispose();
        add.resolve({ skipped: true, reason: 'budget_warning_only' });
      } else {
        add.reject(new Error('discovery failed'));
      }
      expect(await pending).toMatchObject({ code: 'register_failed' });
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
      expect(bus.subscriberCount).toBe(0);
      expect(
        bridge.removeSessionRuntimeMcpServer,
      ).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        'desktop-node-repl',
        'next',
      );
    },
  );

  it.each([false, true])(
    'notifies closed registrations without removing a pending route (shared close: %s)',
    async (shared) => {
      const { bus, registry, bridge, frames, connect, register } = setup();
      const remove = bridge.removeSessionRuntimeMcpServer;
      const oldBus = shared ? bus : new EventBus();
      bridge.subscribeEvents.mockImplementationOnce((_, options) =>
        oldBus.subscribe(options),
      );
      const old = connect('old');
      const next = connect('next');
      expect(await register(old)).toMatchObject({ kind: 'registered' });
      const add = parkSessionAdd(bridge);
      const pending = register(next);
      oldBus.publish({ type: 'session_closed', data: {} });
      const closed = expect.objectContaining({
        type: 'mcp_error',
        code: 'session_closed',
        server: 'desktop-node-repl',
      });
      await vi.waitFor(() =>
        expect(bridge.detachClient).toHaveBeenCalledTimes(shared ? 2 : 1),
      );
      expect(frames).toEqual(shared ? [closed, closed] : [closed]);
      expect(old.registeredServers()).toEqual([]);
      expect(next.registeredServers()).toEqual(
        shared ? [] : ['desktop-node-repl'],
      );
      expect(bus.subscriberCount).toBe(shared ? 0 : 1);
      expect(remove).not.toHaveBeenCalled();

      add.resolve({ skipped: true, reason: 'budget_warning_only' });
      expect(await pending).toMatchObject({ code: 'register_failed' });
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
      expect(bus.subscriberCount).toBe(0);
      expect(remove).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        'desktop-node-repl',
        'next',
      );
      expect(await register(old, 'session-2')).toMatchObject({
        kind: 'registered',
      });
      await old.dispose();
    },
  );

  it.each(['workspace', 'session'])(
    'rejects a conflicting scope before changing the %s sender or starting discovery',
    async (first) => {
      const { registry, bus, bridge, frames, connect, register } = setup();
      const owner = connect('owner');
      const peer = connect('peer');
      const workspace = (ws: ClientMcpWsConnection) =>
        ws.handleFrame({ type: 'mcp_register', server: 'desktop-node-repl' });
      const [claim, conflict] =
        first === 'workspace' ? [workspace, register] : [register, workspace];
      expect(await claim(owner)).toMatchObject({ kind: 'registered' });
      expect(await conflict(peer)).toMatchObject({
        code: 'register_failed',
        message: expect.stringContaining('scope'),
      });
      expect(peer.registeredServers()).toEqual([]);
      expect(bridge.addRuntimeMcpServer).toHaveBeenCalledTimes(
        first === 'workspace' ? 1 : 0,
      );
      expect(bridge.addSessionRuntimeMcpServer).toHaveBeenCalledTimes(
        first === 'session' ? 1 : 0,
      );
      expect(bridge.subscribeEvents).toHaveBeenCalledTimes(
        first === 'session' ? 1 : 0,
      );
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
      expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
      await expectRoundTrip(registry, frames, owner);
      const remove =
        first === 'workspace'
          ? bridge.removeRuntimeMcpServer
          : bridge.removeSessionRuntimeMcpServer;
      let finish!: () => void;
      remove.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = () => resolve({});
        }),
      );
      const closing = owner.dispose();
      expect(remove).toHaveBeenCalledOnce();
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
      expect(await conflict(peer)).toMatchObject({ code: 'register_failed' });
      finish();
      await closing;
      expect(await conflict(peer)).toMatchObject({ kind: 'registered' });
      await peer.dispose();
      expect(bus.subscriberCount).toBe(0);
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    },
  );

  it('keeps the workspace scope until a disconnected add replies, even if removal fails', async () => {
    const { bridge, connect, register } = setup();
    const owner = connect('workspace');
    const peer = connect('peer');
    let finish!: () => void;
    bridge.addRuntimeMcpServer.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ toolCount: 1 });
      }),
    );
    const pending = owner.handleFrame({
      type: 'mcp_register',
      server: 'desktop-node-repl',
    });
    bridge.removeRuntimeMcpServer.mockRejectedValueOnce(new Error('offline'));
    await owner.dispose();
    expect(bridge.removeRuntimeMcpServer).toHaveBeenCalledOnce();
    expect(await register(peer)).toMatchObject({ code: 'register_failed' });
    expect(bridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();
    finish();
    expect(await pending).toMatchObject({ code: 'closed' });
    expect(await register(peer)).toMatchObject({ kind: 'registered' });
    await peer.dispose();
  });

  it('reserves the name until the last session add settles, even after disconnect', async () => {
    const { bridge, connect, register } = setup();
    const first = connect('first');
    const second = connect('second');
    const ws = connect('workspace');
    const claim = () =>
      ws.handleFrame({ type: 'mcp_register', server: 'desktop-node-repl' });
    expect(await register(first)).toMatchObject({ kind: 'registered' });
    const add = parkSessionAdd(bridge);
    const pending = register(second, 'session-2');
    await first.dispose();
    await second.dispose();
    expect(await claim()).toMatchObject({ code: 'register_failed' });
    expect(bridge.addRuntimeMcpServer).not.toHaveBeenCalled();
    add.resolve({ skipped: true, reason: 'budget_warning_only' });
    expect(await pending).toMatchObject({ code: 'closed' });
    expect(await claim()).toMatchObject({ kind: 'registered' });
    await ws.dispose();
  });

  it.each(['skipped', 'failed'])(
    'does not remove a dropped route again after a late %s add',
    async (outcome) => {
      const { registry, bridge, connect, register } = setup();
      const add = parkSessionAdd(bridge);
      const pending = register(connect('old'));
      bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
        new Error('discovery failed'),
      );
      expect(await register(connect('next'))).toMatchObject({
        code: 'register_failed',
      });
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
      if (outcome === 'skipped') {
        add.resolve({ skipped: true, reason: 'budget_warning_only' });
      } else {
        add.reject(new Error('late failure'));
      }
      expect(await pending).toMatchObject({ code: 'register_failed' });
      expect(
        bridge.removeSessionRuntimeMcpServer,
      ).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        'desktop-node-repl',
        'next',
      );
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    },
  );

  it.each(['none', 'session', 'workspace'])(
    'cleans up a late success only if no route survives (replacement: %s)',
    async (replacement) => {
      const { registry, bridge, connect, register, frames } = setup();
      const remove = bridge.removeSessionRuntimeMcpServer;
      const add = parkSessionAdd(bridge);
      const pending = register(connect('old'));
      bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
        new Error('discovery failed'),
      );
      remove.mockRejectedValueOnce(new Error('offline'));
      expect(await register(connect('next'))).toMatchObject({
        code: 'register_failed',
      });
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
      expect(remove).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        'desktop-node-repl',
        'next',
      );
      const latest = connect('latest');
      const claimWorkspace = () =>
        latest.handleFrame({
          type: 'mcp_register',
          server: 'desktop-node-repl',
        });
      if (replacement === 'none') {
        expect(await claimWorkspace()).toMatchObject({
          code: 'register_failed',
        });
        expect(bridge.addRuntimeMcpServer).not.toHaveBeenCalled();
      } else if (replacement === 'session') {
        expect(await register(latest)).toMatchObject({ kind: 'registered' });
      } else if (replacement === 'workspace') {
        // Exercise the defensive check for an independently installed route.
        // WS registrations cannot change scope until the old add settles.
        registry.set('desktop-node-repl', async () => msg(9), 'workspace');
      }
      add.resolve({ toolCount: 1 });
      expect(await pending).toMatchObject({
        code: 'register_failed',
        message: expect.stringContaining('superseded'),
      });
      if (replacement === 'workspace') {
        expect(remove).toHaveBeenCalledTimes(1);
        await expect(
          registry.lookup('desktop-node-repl')!(msg(8), {
            sessionId: 'session-1',
          }),
        ).resolves.toEqual(msg(9));
      } else if (replacement === 'session') {
        expect(remove).toHaveBeenCalledTimes(1);
        await expectRoundTrip(registry, frames, latest);
        await latest.dispose();
      } else {
        expect(remove).toHaveBeenLastCalledWith(
          'session-1',
          'desktop-node-repl',
          'old',
        );
        expect(registry.lookup('desktop-node-repl')).toBeUndefined();
        expect(await claimWorkspace()).toMatchObject({ kind: 'registered' });
        await latest.dispose();
      }
    },
  );

  it('does not restore a sender that disconnected during replacement', async () => {
    const { bus, registry, bridge, connect, register } = setup();
    const old = connect('old');
    await register(old);
    bridge.addSessionRuntimeMcpServer.mockImplementationOnce(async () => {
      await old.dispose();
      return { skipped: true, reason: 'budget_warning_only' };
    });
    expect(await register(connect('next'))).toMatchObject({
      code: 'register_failed',
    });
    expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    expect(bus.subscriberCount).toBe(0);
  });

  it.each([
    { errorKind: 'mcp_server_spawn_failed' },
    { errorKind: 'invalid_config', priorIntact: false },
    { errorKind: 'unknown' },
  ])('does not assume a prior transport is intact on %o', async (data) => {
    const { bus, registry, bridge, connect, register } = setup();
    await register(connect('old'));
    bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
      Object.assign(new Error('add failed'), { data }),
    );
    expect(await register(connect('next'))).toMatchObject({
      code: 'register_failed',
    });
    expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    expect(bus.subscriberCount).toBe(0);
  });

  it.each([false, true])(
    'leaves a restored dynamic server alone without retaining a stale sender (prior route: %s)',
    async (prior) => {
      const { bus, registry, bridge, connect, register } = setup();
      const old = connect('old');
      if (prior) await register(old);
      const next = connect('next');
      bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
        Object.assign(new Error('blocked'), {
          data: { errorKind: 'invalid_config', restoredDynamic: true },
        }),
      );
      expect(await register(next)).toMatchObject({ code: 'register_failed' });
      expect(registry.lookup('desktop-node-repl')).toBeUndefined();
      expect(bus.subscriberCount).toBe(0);
      await next.dispose();
      await old.dispose();
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
    },
  );

  it('does not advertise tools when subscribing fails, and releases a hold if discovery fails', async () => {
    const { bus, registry, bridge, connect, register } = setup();
    const connection = connect('desktop');
    bridge.subscribeEvents.mockImplementationOnce(() => {
      throw new Error('session unavailable');
    });
    expect(await register(connection)).toMatchObject({
      kind: 'error',
      code: 'register_failed',
    });
    expect(bridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();
    bridge.addSessionRuntimeMcpServer.mockRejectedValueOnce(
      new Error('discovery failed'),
    );
    expect(await register(connection)).toMatchObject({
      kind: 'error',
      code: 'register_failed',
    });
    expect(bus.subscriberCount).toBe(0);
    expect(registry.lookup('desktop-node-repl')).toBeUndefined();
    expect(connection.registeredServers()).toEqual([]);
    await connection.dispose();
  });
});

describe('ClientMcpSenderRegistry', () => {
  it('lookup routes to the registered sender; undefined for unknown server', async () => {
    const reg = new ClientMcpSenderRegistry();
    const sender = vi.fn(async () => msg(1));
    reg.set('srv', sender, 'connA');

    expect(reg.serverNames()).toEqual(['srv']);
    expect(reg.lookup('other')).toBeUndefined();

    const bound = reg.lookup('srv');
    expect(bound).toBeTypeOf('function');
    await bound!(msg(7));
    expect(sender).toHaveBeenCalledWith('srv', msg(7));
  });

  it('ownership-scoped delete: a stale owner cannot remove an entry a peer re-registered', () => {
    const reg = new ClientMcpSenderRegistry();
    const senderA = vi.fn(async () => msg(1));
    const senderB = vi.fn(async () => msg(2));

    // A registers, then B re-registers the same name (last-writer-wins + takes
    // ownership — the regression: A's later teardown must not delete B's entry).
    reg.set('srv', senderA, 'connA');
    reg.set('srv', senderB, 'connB');

    reg.delete('srv', 'connA'); // A disconnects — must be a no-op now
    expect(reg.serverNames()).toEqual(['srv']);

    reg.lookup('srv')!(msg(9));
    expect(senderB).toHaveBeenCalledWith('srv', msg(9));
    expect(senderA).not.toHaveBeenCalled();

    reg.delete('srv', 'connB'); // the real owner removes it
    expect(reg.serverNames()).toEqual([]);
    expect(reg.lookup('srv')).toBeUndefined();
  });

  it('delete is idempotent and a no-op for an unknown name', () => {
    const reg = new ClientMcpSenderRegistry();
    reg.set(
      'srv',
      vi.fn(async () => msg(1)),
      'connA',
    );
    reg.delete('nope', 'connA'); // unknown name
    reg.delete('srv', 'connA'); // owned -> removed
    reg.delete('srv', 'connA'); // already gone -> no throw
    expect(reg.serverNames()).toEqual([]);
  });

  it('does not request removal for a late success under a workspace owner', () => {
    const registry = new ClientMcpSenderRegistry();
    registry.set('srv', async () => msg(1), 'workspace');
    expect(
      registry.settleSessionRegistration('srv', 'session-a', {}, 'accepted'),
    ).toBe('keep');
  });

  it('routes session-scoped senders by exact session id', async () => {
    const reg = new ClientMcpSenderRegistry();
    const senderA = vi.fn(async () => msg(1));
    const senderB = vi.fn(async () => msg(2));
    reg.setSession('channel_loop', 'session-a', senderA, 'worker-a');
    reg.setSession('channel_loop', 'session-b', senderB, 'worker-a');

    await reg.lookup('channel_loop')!(msg(7), { sessionId: 'session-b' });

    expect(senderA).not.toHaveBeenCalled();
    expect(senderB).toHaveBeenCalledWith(msg(7));
  });

  it('keeps session deletion scoped to the current worker owner', async () => {
    const reg = new ClientMcpSenderRegistry();
    const senderA = vi.fn(async () => msg(1));
    const senderB = vi.fn(async () => msg(2));
    reg.setSession('channel_loop', 'session-a', senderA, 'worker-a');
    reg.setSession('channel_loop', 'session-a', senderB, 'worker-b');

    expect(reg.deleteSession('channel_loop', 'session-a', 'worker-a')).toBe(
      false,
    );
    await reg.lookup('channel_loop')!(msg(7), { sessionId: 'session-a' });
    expect(senderB).toHaveBeenCalled();
    expect(reg.deleteSession('channel_loop', 'session-a', 'worker-b')).toBe(
      true,
    );
  });

  it('never falls back to a global sender for a reserved session server', async () => {
    const reg = new ClientMcpSenderRegistry();
    const globalSender = vi.fn(async () => msg(1));
    reg.set('channel_loop', globalSender, 'browser');
    reg.setSession(
      'channel_loop',
      'session-a',
      vi.fn(async () => msg(2)),
      'worker',
    );

    await expect(
      reg.lookup('channel_loop')!(msg(7), { sessionId: 'session-b' }),
    ).rejects.toThrow(/No session-scoped MCP sender/);
    await expect(reg.lookup('channel_loop')!(msg(8))).rejects.toThrow(
      /requires a session context/,
    );
    expect(globalSender).not.toHaveBeenCalled();
  });
});

describe('createClientMcpServerProvider', () => {
  it('rolls back the sender when bridge add is skipped', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ skipped: true, reason: 'disabled' });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'srv',
        vi.fn(async () => msg(1)),
      ),
    ).rejects.toThrow(/runtime MCP add skipped: disabled/);

    expect(registry.serverNames()).toEqual([]);
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
  });

  it('removes the runtime server and rolls back the sender when settings are shadowed', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1, shadowedSettings: true });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'srv',
        vi.fn(async () => msg(1)),
      ),
    ).rejects.toThrow(/conflicts with a configured MCP server/);

    expect(bridge.removeRuntimeMcpServer).toHaveBeenCalledWith('srv', 'connA');
    expect(registry.serverNames()).toEqual([]);
  });

  it('rolls back the sender when bridge add throws', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = {
      addRuntimeMcpServer: vi.fn(async () => {
        throw new Error('boom');
      }),
      removeRuntimeMcpServer: vi.fn(async () => ({})),
      addSessionRuntimeMcpServer: vi.fn(async () => {
        throw new Error('boom');
      }),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({})),
    } satisfies ClientMcpBridge;
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'srv',
        vi.fn(async () => msg(1)),
      ),
    ).rejects.toThrow('boom');

    expect(registry.serverNames()).toEqual([]);
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
  });

  it('does not unregister a server now owned by another connection', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    registry.set(
      'srv',
      vi.fn(async () => msg(2)),
      'connB',
    );
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await provider.unregisterClientMcpServer('srv');

    expect(registry.serverNames()).toEqual(['srv']);
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
  });
});

describe('createClientMcpServerProvider (session scope)', () => {
  const SESSION = 'session-1';

  it('adds to the one session only, never to the workspace, and eager-loads tools', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 2 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    const result = await provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );

    expect(result).toEqual({ toolCount: 2 });
    expect(bridge.addRuntimeMcpServer).not.toHaveBeenCalled();
    expect(bridge.addSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      // alwaysLoadTools: without it the tools sit behind tool_search and the
      // agent has to guess their names before it can use the bridge at all.
      expect.objectContaining({ type: 'sdk', alwaysLoadTools: true }),
      'connA',
    );
    // The workspace-wide name list stays empty — nothing leaked to siblings.
    expect(registry.serverNames()).toEqual([]);
  });

  it('routes the bound session and hard-rejects every other caller', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');
    const sender = vi.fn(async () => msg(1));
    await provider.registerClientMcpServer('local-files', sender, {
      sessionId: SESSION,
    });

    const bound = registry.lookup('local-files');
    expect(bound).toBeTypeOf('function');

    await bound!(msg(7), { sessionId: SESSION });
    expect(sender).toHaveBeenCalledWith('local-files', msg(7));

    // A sibling session — including one created after the registration — must
    // not reach the client's machine through this server.
    await expect(bound!(msg(8), { sessionId: 'session-2' })).rejects.toThrow(
      /No session-scoped MCP sender/,
    );
    // Nor may a caller with no session context at all.
    await expect(bound!(msg(9))).rejects.toThrow(/requires a session context/);
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['fails', 'accepted'],
    ['succeeds', 'accepted'],
    ['succeeds', 'pending'],
  ])(
    'keeps the newer sender when a stale add %s and the replacement is %s',
    async (outcome, replacement) => {
      const registry = new ClientMcpSenderRegistry();
      const bridge = setupBridge({ toolCount: 1 });
      const firstAdd = parkSessionAdd(bridge);
      const provider = createClientMcpServerProvider(registry, bridge, 'connA');

      // Register #1 parks inside the (slow) child-side add; the user reconnects
      // and register #2 re-installs the route on the same connection.
      const first = provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(1)),
        { sessionId: SESSION },
      );
      const secondSender = vi.fn(async () => msg(2));
      const secondAdd =
        replacement === 'pending' ? parkSessionAdd(bridge) : undefined;
      const registered = vi.fn();
      const second = provider
        .registerClientMcpServer('local-files', secondSender, {
          sessionId: SESSION,
        })
        .then(registered);
      if (!secondAdd) await second;

      if (outcome === 'fails') {
        firstAdd.reject(new Error('deadline'));
        await expect(first).rejects.toThrow(/deadline/);
      } else {
        firstAdd.resolve({ toolCount: 1 });
        await expect(first).rejects.toThrow(/superseded/);
      }
      if (secondAdd) {
        expect(registered).not.toHaveBeenCalled();
        secondAdd.resolve({ toolCount: 1 });
        await second;
      }

      const sender = registry.lookup('local-files');
      expect(sender).toBeTypeOf('function');
      await sender!(msg(7), { sessionId: SESSION });
      expect(secondSender).toHaveBeenCalledWith('local-files', msg(7));
      expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
    },
  );

  it('removes the session server on scoped unregister', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');
    await provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      {
        sessionId: SESSION,
      },
    );

    await provider.unregisterClientMcpServer('local-files', {
      sessionId: SESSION,
    });

    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
    expect(bridge.removeRuntimeMcpServer).not.toHaveBeenCalled();
    expect(registry.lookup('local-files')).toBeUndefined();
  });

  it('leaves a session route a peer re-registered untouched', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    registry.setSession(
      'local-files',
      SESSION,
      vi.fn(async () => msg(2)),
      'connB',
    );
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await provider.unregisterClientMcpServer('local-files', {
      sessionId: SESSION,
    });

    // connA never owned it: tearing the child server down by name would kill
    // connB's live tools.
    expect(bridge.removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
    expect(registry.lookup('local-files')).toBeTypeOf('function');
  });

  it('rolls the session sender back when the add is skipped', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ skipped: true, reason: 'disabled' });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(1)),
        {
          sessionId: SESSION,
        },
      ),
    ).rejects.toThrow(/runtime MCP add skipped: disabled/);

    expect(registry.lookup('local-files')).toBeUndefined();
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
  });

  it('rolls the session sender back when settings already define the name', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1, shadowedSettings: true });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await expect(
      provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(1)),
        {
          sessionId: SESSION,
        },
      ),
    ).rejects.toThrow(/conflicts with a configured MCP server/);

    expect(registry.lookup('local-files')).toBeUndefined();
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
  });

  it('releases the name reservation when the last session entry goes', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    await provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );
    await provider.unregisterClientMcpServer('local-files', {
      sessionId: SESSION,
    });

    // The reservation must not outlive the last session entry, or every
    // later workspace-wide registration of the name is acked and then
    // rejected at lookup for the daemon's lifetime.
    await expect(
      provider.registerClientMcpServer(
        'local-files',
        vi.fn(async () => msg(2)),
      ),
    ).resolves.toEqual({ toolCount: 1 });
    expect(bridge.addRuntimeMcpServer).toHaveBeenCalled();
    const bound = registry.lookup('local-files');
    expect(bound).toBeTypeOf('function');
    await expect(bound!(msg(3))).resolves.toBeDefined();
  });

  it('removes the child-side server when the route disappears mid-add', async () => {
    const registry = new ClientMcpSenderRegistry();
    const bridge = setupBridge({ toolCount: 1 });
    const add = parkSessionAdd(bridge);
    const provider = createClientMcpServerProvider(registry, bridge, 'connA');

    const pending = provider.registerClientMcpServer(
      'local-files',
      vi.fn(async () => msg(1)),
      { sessionId: SESSION },
    );
    await Promise.resolve();
    // dispose() equivalent: the connection teardown deletes the entry while
    // the child-side add is still in flight.
    registry.deleteSession('local-files', SESSION, 'connA');
    add.resolve({ toolCount: 1 });

    await expect(pending).rejects.toThrow(/superseded/);
    expect(bridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      SESSION,
      'local-files',
      'connA',
    );
  });
});
