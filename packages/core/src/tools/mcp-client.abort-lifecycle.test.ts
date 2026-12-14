/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  addMCPStatusChangeListener,
  getAllMCPServerStatuses,
  getMCPServerLastError,
  getMCPServerStatus,
  McpClient,
  MCPServerStatus,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-client.js';
import {
  getMCPConnectionStatus,
  isMCPServerTeardownIntent,
  subscribeMCPConnectionStatus,
} from './mcp-status.js';
import type { ToolRegistry } from './tool-registry.js';

const mockExistsSync = vi.hoisted(() => vi.fn(() => true));
vi.mock('node:fs', () => ({ existsSync: mockExistsSync }));
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('@google/genai');

type Obj = Record<string, unknown>;

function mockClient<T extends Obj>(extra: T) {
  const client = {
    connect: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getInstructions: vi.fn(),
    ...extra,
  };
  vi.mocked(ClientLib.Client).mockReturnValue(
    client as unknown as ClientLib.Client,
  );
  return client;
}

function mockStdioClient<T extends Obj>(extra: T, transport: Obj = {}) {
  vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
    transport as unknown as SdkClientStdioLib.StdioClientTransport,
  );
  return mockClient(extra);
}

function newClient(
  name: string,
  config: MCPServerConfig = { command: 'test-command' },
  tools = {} as ToolRegistry,
  prompts = {} as PromptRegistry,
  workspaceContext = {} as WorkspaceContext,
) {
  return new McpClient(name, config, tools, prompts, workspaceContext, false);
}

const clientInWorkspace = (name: string) =>
  newClient(name, undefined, undefined, undefined, {
    getDirectories: vi.fn().mockReturnValue([]),
  } as unknown as WorkspaceContext);
const closableClient = (transport: Obj, extra: Obj = {}) =>
  mockStdioClient({ close: vi.fn(), ...extra }, transport);

describe('McpClient abort-repair lifecycle', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    for (const name of getAllMCPServerStatuses().keys()) {
      removeMCPServerStatus(name);
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('a completion after a stop does not mark the stopped connect live', async () => {
    // A stop can run while `connect()` is still awaiting the SDK. The
    // completion that arrives afterwards belongs to a lifetime the owner
    // ended: it must not write CONNECTED back locally, into the
    // per-connection registry, or (via `getStatus()`) admit `discover()`.
    let finishConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    const sdkClient = mockStdioClient(
      { connect: vi.fn(() => connectGate), close: vi.fn() },
      { close: vi.fn(() => Promise.resolve()) },
    );
    const serverName = `late-connect-after-stop-${Date.now()}`;
    const client = newClient(serverName);

    const connecting = client.connect();
    await vi.waitFor(() => expect(sdkClient.connect).toHaveBeenCalledTimes(1));
    await client.disconnect();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);

    finishConnect();
    await connecting;

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPConnectionStatus(client['client'])).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.DISCONNECTED);
    removeMCPServerStatus(serverName);
  });

  it('keeps a stopped server removed when its pending SDK connect rejects', async () => {
    let rejectConnect!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, reject) => {
      rejectConnect = reject;
    });
    const sdkClient = mockStdioClient(
      { connect: vi.fn(() => gate), close: vi.fn() },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const serverName = 'late-connect-rejection-after-stop';
    const client = newClient(serverName);
    const connecting = client.connect();
    await vi.waitFor(() => expect(sdkClient.connect).toHaveBeenCalledOnce());
    await client.disconnect();
    removeMCPServerStatus(serverName);

    const failure = new Error('connection failed after stop');
    rejectConnect(failure);
    await expect(connecting).rejects.toBe(failure);

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPConnectionStatus(client['client'])).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(getAllMCPServerStatuses().has(serverName)).toBe(false);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  it('a stop during transport allocation discards the late transport', async () => {
    // `createTransport()` can await auth-module loading, so a stop can land
    // before the transport exists for `disconnect()` to close. The factory's
    // late result is unowned: it must not reach the SDK connect, and it must
    // be closed rather than left running.
    let finishTransport!: (transport: Obj) => void;
    const factoryGate = new Promise<Obj>((resolve) => {
      finishTransport = resolve;
    });
    const transport = { close: vi.fn(() => Promise.resolve()) };
    const sdkClient = mockClient({ close: vi.fn() });
    const serverName = `stop-during-allocation-${Date.now()}`;
    const client = newClient(serverName);
    const createTransportSpy = vi
      .spyOn(
        client as unknown as { createTransport: () => Promise<Obj> },
        'createTransport',
      )
      .mockReturnValue(factoryGate);

    const connecting = client.connect();
    await vi.waitFor(() => expect(createTransportSpy).toHaveBeenCalledTimes(1));
    await client.disconnect();

    finishTransport(transport);
    await connecting;

    expect(sdkClient.connect).not.toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPConnectionStatus(client['client'])).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    removeMCPServerStatus(serverName);
  });

  it('discards a stopped transport allocation after a newer connect starts', async () => {
    let finishOld!: (transport: Obj) => void;
    const oldAllocation = new Promise<Obj>((resolve) => {
      finishOld = resolve;
    });
    const oldTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const newTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const sdkClient = mockClient({
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    });
    const client = newClient('stale-allocation-after-restart');
    vi.spyOn(
      client as unknown as { createTransport: () => Promise<Obj> },
      'createTransport',
    )
      .mockReturnValueOnce(oldAllocation)
      .mockResolvedValueOnce(newTransport);

    const oldConnect = client.connect();
    await client.disconnect();
    await client.connect();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    finishOld(oldTransport);
    await oldConnect;
    expect(oldTransport.close).toHaveBeenCalledOnce();
    expect(sdkClient.connect).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    await client.disconnect();
  });

  it('ignores a stopped SDK connect rejection after a newer connect succeeds', async () => {
    let rejectOld!: (error: Error) => void;
    const oldPending = new Promise<void>((_resolve, reject) => {
      rejectOld = reject;
    });
    const sdkClient = mockStdioClient(
      {
        connect: vi
          .fn()
          .mockReturnValueOnce(oldPending)
          .mockResolvedValueOnce(undefined),
        close: vi.fn(),
      },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const serverName = 'stale-sdk-rejection-after-restart';
    const client = newClient(serverName);
    const oldConnect = client.connect();
    await vi.waitFor(() => expect(sdkClient.connect).toHaveBeenCalledOnce());
    await client.disconnect();
    await client.connect();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    const failure = new Error('old connect failed');
    rejectOld(failure);
    await expect(oldConnect).rejects.toBe(failure);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
    await client.disconnect();
  });

  it('keeps a newer pending SDK connect separate from an old completion', async () => {
    let finishOld = () => {};
    let finishNew = () => {};
    const oldPending = new Promise<void>((resolve) => {
      finishOld = resolve;
    });
    const newPending = new Promise<void>((resolve) => {
      finishNew = resolve;
    });
    const sdkClient = mockStdioClient(
      {
        connect: vi
          .fn()
          .mockReturnValueOnce(oldPending)
          .mockReturnValueOnce(newPending),
        close: vi.fn(),
      },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const client = newClient('stale-sdk-completion-after-restart');
    const oldConnect = client.connect();
    await vi.waitFor(() => expect(sdkClient.connect).toHaveBeenCalledOnce());
    await client.disconnect();
    const newConnect = client.connect();
    await vi.waitFor(() => expect(sdkClient.connect).toHaveBeenCalledTimes(2));

    finishOld();
    await oldConnect;
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTING);
    await client.disconnect();
    finishNew();
    await newConnect;
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
  });

  it('finishes an old disconnect without closing a newer transport', async () => {
    let finishTermination = () => {};
    const termination = new Promise<void>((resolve) => {
      finishTermination = resolve;
    });
    const oldTransport = {
      terminateSession: vi.fn(() => termination),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const newTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const sdkClient = mockClient({
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    });
    const client = newClient('disconnect-overlaps-new-connect');
    vi.spyOn(
      client as unknown as { createTransport: () => Promise<Obj> },
      'createTransport',
    )
      .mockResolvedValueOnce(oldTransport)
      .mockResolvedValueOnce(newTransport);
    await client.connect();

    const stopping = client.disconnect();
    await vi.waitFor(() =>
      expect(oldTransport.terminateSession).toHaveBeenCalledOnce(),
    );
    await client.connect();
    finishTermination();
    await stopping;

    expect(oldTransport.close).toHaveBeenCalledOnce();
    expect(newTransport.close).not.toHaveBeenCalled();
    expect(sdkClient.close).not.toHaveBeenCalled();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    await client.disconnect();
  });

  it('does not mark a transport connected if it closed during SDK connect', async () => {
    let finishConnect = () => {};
    const gate = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    const previousOnClose = vi.fn();
    const transport = {
      close: vi.fn().mockResolvedValue(undefined),
      onclose: previousOnClose as (() => void) | undefined,
    };
    const sdkClient = mockStdioClient(
      { connect: vi.fn(() => gate), close: vi.fn() },
      transport,
    );
    const client = newClient('transport-closed-during-connect');
    const connecting = client.connect();
    await vi.waitFor(() => expect(sdkClient.connect).toHaveBeenCalledOnce());
    transport.onclose?.();
    finishConnect();

    await expect(connecting).rejects.toThrow(/closed during connect/);
    expect(previousOnClose).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    await client.disconnect();
  });

  it('does not let an old transport close change a newer status', async () => {
    const oldTransport = {
      close: vi.fn().mockResolvedValue(undefined),
      onclose: undefined as (() => void) | undefined,
    };
    const newTransport = {
      close: vi.fn().mockResolvedValue(undefined),
      onclose: undefined as (() => void) | undefined,
    };
    mockClient({
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    });
    const client = newClient('old-transport-close-after-restart');
    vi.spyOn(
      client as unknown as { createTransport: () => Promise<Obj> },
      'createTransport',
    )
      .mockResolvedValueOnce(oldTransport)
      .mockResolvedValueOnce(newTransport);
    await client.connect();
    await client.disconnect();
    await client.connect();

    oldTransport.onclose?.();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    newTransport.onclose?.();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    await client.disconnect();
  });

  it('does not tear down a reconnect started by a status observer', async () => {
    const oldTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const newTransport = { close: vi.fn().mockResolvedValue(undefined) };
    mockClient({
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    });
    const serverName = 'reentrant-disconnect-observer';
    const client = newClient(serverName);
    vi.spyOn(
      client as unknown as { createTransport: () => Promise<Obj> },
      'createTransport',
    )
      .mockResolvedValueOnce(oldTransport)
      .mockResolvedValueOnce(newTransport);
    await client.connect();
    let reconnect: Promise<void> | undefined;
    const listener = (name: string, status: MCPServerStatus | undefined) => {
      if (
        name === serverName &&
        status === MCPServerStatus.DISCONNECTED &&
        !reconnect
      ) {
        reconnect = client.connect();
      }
    };
    addMCPStatusChangeListener(listener);
    try {
      await client.disconnect();
      await reconnect;
    } finally {
      removeMCPStatusChangeListener(listener);
    }
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(oldTransport.close).toHaveBeenCalledOnce();
    expect(newTransport.close).not.toHaveBeenCalled();
    await client.disconnect();
  });

  it('does not publish an old disconnect after a connection observer reconnects', async () => {
    const oldTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const newTransport = { close: vi.fn().mockResolvedValue(undefined) };
    mockClient({
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    });
    const serverName = 'connection-observer-reconnect';
    const client = newClient(serverName);
    vi.spyOn(
      client as unknown as { createTransport: () => Promise<Obj> },
      'createTransport',
    )
      .mockResolvedValueOnce(oldTransport)
      .mockResolvedValueOnce(newTransport);
    await client.connect();
    let reconnect: Promise<void> | undefined;
    const statuses: Array<MCPServerStatus | undefined> = [];
    const listener = (name: string, status: MCPServerStatus | undefined) => {
      if (name === serverName) statuses.push(status);
    };
    addMCPStatusChangeListener(listener);
    const unsubscribe = subscribeMCPConnectionStatus(
      client['client'],
      (status) => {
        if (status === MCPServerStatus.DISCONNECTED && !reconnect) {
          reconnect = client.connect();
        }
      },
    );
    try {
      await client.disconnect();
      await reconnect;
    } finally {
      unsubscribe();
      removeMCPStatusChangeListener(listener);
    }
    expect(statuses).toEqual([
      MCPServerStatus.CONNECTING,
      MCPServerStatus.CONNECTED,
    ]);
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
    await client.disconnect();
  });

  it('does not publish a stale connected status after an observer stops it', async () => {
    mockStdioClient(
      { connect: vi.fn().mockResolvedValue(undefined), close: vi.fn() },
      { close: vi.fn().mockResolvedValue(undefined) },
    );
    const serverName = 'connection-observer-stop';
    const client = newClient(serverName);
    let stopped: Promise<void> | undefined;
    const unsubscribe = subscribeMCPConnectionStatus(
      client['client'],
      (status) => {
        if (status === MCPServerStatus.CONNECTED && !stopped) {
          stopped = client.disconnect();
        }
      },
    );
    try {
      await client.connect();
      await stopped;
    } finally {
      unsubscribe();
    }
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.DISCONNECTED);
  });

  it.each([true, false])(
    'keeps stale discovery from affecting a newer connection (found: %s)',
    async (found) => {
      let finishPrompts!: (value: { prompts: Array<{ name: string }> }) => void;
      const promptGate = new Promise<{ prompts: Array<{ name: string }> }>(
        (resolve) => {
          finishPrompts = resolve;
        },
      );
      const sdkClient = mockStdioClient(
        {
          connect: vi.fn().mockResolvedValue(undefined),
          close: vi.fn(),
          request: vi.fn((request: { method: string }) =>
            request.method === 'prompts/list'
              ? promptGate
              : Promise.resolve({ resources: [] }),
          ),
        },
        { close: vi.fn().mockResolvedValue(undefined) },
      );
      const registerPrompt = vi.fn();
      const prompts = { registerPrompt } as unknown as PromptRegistry;
      const config = {
        getResourceRegistry: () => ({
          removeResourcesByServer: vi.fn(),
          registerResource: vi.fn(),
        }),
      } as unknown as Config;
      const serverName = 'stale-discovery-after-restart';
      const client = newClient(serverName, undefined, undefined, prompts);
      await client.connect();
      const oldDiscovery = client.discover(config);
      await vi.waitFor(() =>
        expect(sdkClient.request).toHaveBeenCalledWith(
          expect.objectContaining({ method: 'prompts/list' }),
          expect.anything(),
        ),
      );
      await client.disconnect();
      await client.connect();
      finishPrompts({ prompts: found ? [{ name: 'old' }] : [] });

      await expect(oldDiscovery).rejects.toThrow(/superseded|disconnected/i);
      expect(registerPrompt).not.toHaveBeenCalled();
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
      expect(getMCPServerLastError(serverName)).toBeUndefined();
      await client.disconnect();
    },
  );

  it('disconnect() records the teardown intent before it writes DISCONNECTED', async () => {
    // The abort repair reads this marker inside the status notification, so
    // the ordering is the contract: writing the status first would let a
    // listener resurrect a server the operator just stopped.
    closableClient({ close: vi.fn().mockResolvedValue(undefined) });
    const client = clientInWorkspace('healthy-server');

    await client.connect();
    expect(getMCPServerStatus('healthy-server')).toBe(
      MCPServerStatus.CONNECTED,
    );

    const seen: boolean[] = [];
    const listener = (
      serverName: string,
      status: MCPServerStatus | undefined,
    ) => {
      if (serverName !== 'healthy-server') return;
      if (status !== MCPServerStatus.DISCONNECTED) return;
      seen.push(isMCPServerTeardownIntent('healthy-server'));
    };
    addMCPStatusChangeListener(listener);
    try {
      await client.disconnect();
    } finally {
      removeMCPStatusChangeListener(listener);
    }

    expect(seen).toEqual([true]);
    expect(getMCPServerStatus('healthy-server')).toBe(
      MCPServerStatus.DISCONNECTED,
    );

    // Cleanup the registry entry so this test doesn't leak.
    removeMCPServerStatus('healthy-server');
  });

  it('disconnect() leaves the name-keyed stop clear when it is not deliberate', async () => {
    // Disposing of a failed acquire closes this transport but is not an
    // owner stop: minting the name-wide marker would veto recovery for a
    // live sibling connection registered under the same name.
    closableClient({ close: vi.fn().mockResolvedValue(undefined) });
    const client = clientInWorkspace('healthy-server');

    await client.connect();
    const seen: boolean[] = [];
    const listener = (
      serverName: string,
      status: MCPServerStatus | undefined,
    ) => {
      if (serverName !== 'healthy-server') return;
      if (status !== MCPServerStatus.DISCONNECTED) return;
      seen.push(isMCPServerTeardownIntent('healthy-server'));
    };
    addMCPStatusChangeListener(listener);
    try {
      await client.disconnect({ deliberate: false });
    } finally {
      removeMCPStatusChangeListener(listener);
    }

    expect(seen).toEqual([false]);
    expect(isMCPServerTeardownIntent('healthy-server')).toBe(false);
    // The status still reaches the registry; only the owner stop is absent.
    expect(getMCPServerStatus('healthy-server')).toBe(
      MCPServerStatus.DISCONNECTED,
    );

    // Cleanup the registry entry so this test doesn't leak.
    removeMCPServerStatus('healthy-server');
  });
});
