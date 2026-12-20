/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  ManagedAcpClientFilesBridge,
  type ManagedAcpMcpChannel,
} from './managed-acp-client-files-bridge.js';
import type { LocalFilesRpcServer } from './bridge-client.js';
import type { ManagedClientFilesState } from './managed-client-files-bridge.js';

function createScriptedChannel() {
  const listeners = new Set<(frame: Record<string, unknown>) => void>();
  const sent: Record<string, unknown>[] = [];
  let open = true;

  const channel: ManagedAcpMcpChannel = {
    sendMcpFrame(frame) {
      if (!open) return false;
      sent.push(frame);
      return true;
    },
    subscribeMcpFrames(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return {
    channel,
    sent,
    listeners,
    setOpen(next: boolean) {
      open = next;
    },
    deliver(frame: Record<string, unknown>) {
      for (const listener of [...listeners]) {
        listener(frame);
      }
    },
  };
}

describe('ManagedAcpClientFilesBridge', () => {
  it('answers concurrent discovery mcp_message frames, connects, serves tools, and ignores notifications', async () => {
    const scripted = createScriptedChannel();
    const server: LocalFilesRpcServer = {
      handle: vi.fn(async (req) => {
        if (req.method === 'notifications/initialized') return undefined;
        if (req.method === 'initialize') {
          return {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: { protocolVersion: '2024-11-05' },
          };
        }
        if (req.method === 'tools/list') {
          return {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: { tools: [{ name: 'list_directory' }] },
          };
        }
        return {
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: { content: [{ type: 'text', text: 'ok' }] },
        };
      }),
    };
    const states: ManagedClientFilesState[] = [];
    const bridge = new ManagedAcpClientFilesBridge({
      sessionId: 'sess-1',
      server,
      channel: scripted.channel,
    });
    bridge.onState((state) => states.push(state));

    await bridge.connect();
    expect(scripted.sent).toEqual([
      { type: 'mcp_register', server: 'local-files', sessionId: 'sess-1' },
    ]);
    expect(states).toEqual([{ phase: 'connecting' }]);

    // Discovery frames arrive while registration is still in flight.
    scripted.deliver({
      type: 'mcp_message',
      id: 'req-init',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    scripted.deliver({
      type: 'mcp_message',
      id: 'req-notif',
      server: 'local-files',
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    scripted.deliver({
      type: 'mcp_message',
      id: 'req-other',
      server: 'other-server',
      payload: { jsonrpc: '2.0', id: 99, method: 'tools/list' },
    });
    await vi.waitFor(() => expect(scripted.sent).toHaveLength(2));
    expect(scripted.sent[1]).toEqual({
      type: 'mcp_message',
      id: 'req-init',
      server: 'local-files',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: '2024-11-05' },
      },
    });

    scripted.deliver({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    expect(bridge.getState()).toEqual({
      phase: 'connected',
      generation: 1,
      toolCount: 4,
    });

    // Steady-state tool call + non-fatal per-request error keeps the bridge connected.
    scripted.deliver({
      type: 'mcp_error',
      server: 'local-files',
      code: 'client_files_payload_too_large',
      message: 'Reply exceeded payload limit.',
    });
    expect(bridge.getState().phase).toBe('connected');

    scripted.deliver({
      type: 'mcp_message',
      id: 'req-call',
      server: 'local-files',
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_directory' },
      },
    });
    await vi.waitFor(() => expect(scripted.sent).toHaveLength(3));
    expect(scripted.sent[2]).toEqual({
      type: 'mcp_message',
      id: 'req-call',
      server: 'local-files',
      payload: {
        jsonrpc: '2.0',
        id: 2,
        result: { content: [{ type: 'text', text: 'ok' }] },
      },
    });

    // Disconnect sends mcp_unregister synchronously and waits for mcp_unregistered.
    let disconnected = false;
    const disconnecting = bridge.disconnect().then(() => {
      disconnected = true;
    });
    expect(scripted.sent[3]).toEqual({
      type: 'mcp_unregister',
      server: 'local-files',
    });
    await Promise.resolve();
    expect(disconnected).toBe(false);

    // An unrelated in-flight per-request mcp_error must not prematurely resolve disconnect before mcp_unregistered.
    scripted.deliver({
      type: 'mcp_error',
      server: 'local-files',
      code: 'client_files_payload_too_large',
      message: 'late per-request error',
    });
    await Promise.resolve();
    expect(disconnected).toBe(false);

    scripted.deliver({
      type: 'mcp_unregistered',
      server: 'local-files',
    });
    await disconnecting;
    expect(disconnected).toBe(true);
    expect(bridge.getState()).toEqual({ phase: 'stopped' });
    expect(scripted.listeners.size).toBe(0);
  });

  it('converts thrown server errors into JSON-RPC -32603 replies and suppresses replies after disconnect', async () => {
    const scripted = createScriptedChannel();
    let releaseSlowCall!: () => void;
    const server: LocalFilesRpcServer = {
      handle: vi.fn(async (req) => {
        if (req.id === 1) throw new Error('disk read failed');
        await new Promise<void>((resolve) => {
          releaseSlowCall = resolve;
        });
        return { jsonrpc: '2.0', id: req.id ?? null, result: { ok: true } };
      }),
    };
    const bridge = new ManagedAcpClientFilesBridge({
      sessionId: 'sess-2',
      server,
      channel: scripted.channel,
      unregisterTimeoutMs: 20,
    });
    await bridge.connect();
    scripted.deliver({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 2,
    });

    scripted.deliver({
      type: 'mcp_message',
      id: 'req-err',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call' },
    });
    await vi.waitFor(() => expect(scripted.sent).toHaveLength(2));
    expect(scripted.sent[1]).toEqual({
      type: 'mcp_message',
      id: 'req-err',
      server: 'local-files',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32603, message: 'disk read failed' },
      },
    });

    // Start a slow tool call, disconnect while it is in flight, then resolve it.
    scripted.deliver({
      type: 'mcp_message',
      id: 'req-slow',
      server: 'local-files',
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/call' },
    });
    await vi.waitFor(() => expect(releaseSlowCall).toBeDefined());

    const disconnecting = bridge.disconnect();
    scripted.deliver({ type: 'mcp_unregistered', server: 'local-files' });
    await disconnecting;
    const sentBeforeResolve = scripted.sent.length;
    releaseSlowCall();
    await Promise.resolve();
    expect(scripted.sent).toHaveLength(sentBeforeResolve);
  });

  it('transitions to failed on fatal mcp_error, closed channel, or registration timeout', async () => {
    const server: LocalFilesRpcServer = {
      handle: vi.fn(async () => undefined),
    };

    // Closed channel on connect
    const closedChannel = createScriptedChannel();
    closedChannel.setOpen(false);
    const closedBridge = new ManagedAcpClientFilesBridge({
      sessionId: 'sess-closed',
      server,
      channel: closedChannel.channel,
    });
    await closedBridge.connect();
    expect(closedBridge.getState()).toEqual({
      phase: 'failed',
      code: 'channel_closed',
      message: 'ACP WebSocket Client-MCP channel is not open.',
    });
    expect(closedChannel.listeners.size).toBe(0);

    // Fatal session_closed error while connected
    const liveChannel = createScriptedChannel();
    const liveBridge = new ManagedAcpClientFilesBridge({
      sessionId: 'sess-live',
      server,
      channel: liveChannel.channel,
    });
    await liveBridge.connect();
    liveChannel.deliver({
      type: 'mcp_registered',
      server: 'local-files',
      toolCount: 4,
    });
    liveChannel.deliver({
      type: 'mcp_error',
      server: 'local-files',
      code: 'session_closed',
      message: 'The approved client-files binding ended.',
    });
    expect(liveBridge.getState()).toEqual({
      phase: 'failed',
      code: 'session_closed',
      message: 'The approved client-files binding ended.',
    });
    expect(liveChannel.listeners.size).toBe(0);

    // Registration timeout sends best-effort mcp_unregister and fails cleanly.
    vi.useFakeTimers();
    try {
      const slowChannel = createScriptedChannel();
      const timeoutBridge = new ManagedAcpClientFilesBridge({
        sessionId: 'sess-timeout',
        server,
        channel: slowChannel.channel,
        registerTimeoutMs: 500,
      });
      await timeoutBridge.connect();
      await vi.advanceTimersByTimeAsync(500);
      expect(timeoutBridge.getState()).toEqual({
        phase: 'failed',
        code: 'register_timeout',
        message: 'Timed out waiting for Client-MCP registration.',
      });
      expect(slowChannel.sent).toEqual([
        {
          type: 'mcp_register',
          server: 'local-files',
          sessionId: 'sess-timeout',
        },
        { type: 'mcp_unregister', server: 'local-files' },
      ]);
      expect(slowChannel.listeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
