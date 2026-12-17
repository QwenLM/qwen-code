/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ToolRegistry } from './tool-registry.js';
import {
  type Unsubscribe,
  WorkspaceContext,
} from '../utils/workspaceContext.js';
import {
  connectToMcpServer,
  McpClient,
  removeMCPServerStatus,
} from './mcp-client.js';
import { bindWorkspaceRoots } from './mcp-roots.js';

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(),
}));

async function waitFor<T>(
  check: () => T | undefined,
  timeoutMs = 2_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('bindWorkspaceRoots', () => {
  it('registers roots capability with listChanged: true and serves current directories', async () => {
    let rootsHandler:
      | (() => Promise<{ roots: Array<{ uri: string; name: string }> }>)
      | undefined;
    const dirs = ['/tmp/project-a', '/tmp/project-b'];
    const registerCapabilities = vi.fn();
    const setRequestHandler = vi.fn((method, handler) => {
      if (method === 'roots/list') {
        rootsHandler = handler;
      }
    });
    const client = {
      registerCapabilities,
      setRequestHandler,
      notification: vi.fn().mockResolvedValue(undefined),
      onclose: undefined as (() => void) | undefined,
    } as unknown as Client;
    const workspaceContext = {
      getDirectories: () => dirs,
      onDirectoriesChanged: vi.fn().mockReturnValue(vi.fn()),
    } as unknown as WorkspaceContext;

    const unsubscribe = bindWorkspaceRoots(client, workspaceContext);

    expect(registerCapabilities).toHaveBeenCalledWith({
      roots: { listChanged: true },
    });
    expect(rootsHandler).toBeDefined();
    expect(await rootsHandler!()).toEqual({
      roots: [
        { uri: pathToFileURL('/tmp/project-a').toString(), name: 'project-a' },
        { uri: pathToFileURL('/tmp/project-b').toString(), name: 'project-b' },
      ],
    });

    dirs.push('/tmp/project-c');
    expect(await rootsHandler!()).toEqual({
      roots: [
        { uri: pathToFileURL('/tmp/project-a').toString(), name: 'project-a' },
        { uri: pathToFileURL('/tmp/project-b').toString(), name: 'project-b' },
        { uri: pathToFileURL('/tmp/project-c').toString(), name: 'project-c' },
      ],
    });

    unsubscribe();
  });

  it('catches notification errors and unsubscribes automatically without unhandled rejections', async () => {
    let listener: (() => void) | undefined;
    const rawUnsub = vi.fn();
    const notification = vi
      .fn()
      .mockRejectedValueOnce(new Error('Transport closed'));
    const client = {
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      notification,
      onclose: undefined as (() => void) | undefined,
    } as unknown as Client;
    const workspaceContext = {
      getDirectories: () => [],
      onDirectoriesChanged: vi.fn((cb: () => void) => {
        listener = cb;
        return rawUnsub;
      }),
    } as unknown as WorkspaceContext;

    const unsubscribe = bindWorkspaceRoots(client, workspaceContext);
    expect(listener).toBeDefined();

    listener!();
    await waitFor(() => (rawUnsub.mock.calls.length === 1 ? true : undefined));

    expect(notification).toHaveBeenCalledTimes(1);
    expect(notification).toHaveBeenCalledWith({
      method: 'notifications/roots/list_changed',
    });

    // Subsequent calls after auto-unsubscribe are no-ops.
    listener!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notification).toHaveBeenCalledTimes(1);

    // Explicit unsubscribe after auto-unsubscribe is idempotent.
    unsubscribe();
    expect(rawUnsub).toHaveBeenCalledTimes(1);
  });

  it('preserves existing client.onclose chain, restores it on unsubscribe, and stays idempotent', () => {
    const events: string[] = [];
    const rawUnsub = vi.fn(() => events.push('unsub'));
    const previousOnClose = vi.fn(() => events.push('prev-close'));
    const client = {
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      notification: vi.fn().mockResolvedValue(undefined),
      onclose: previousOnClose as (() => void) | undefined,
    } as unknown as Client;
    const workspaceContext = {
      getDirectories: () => [],
      onDirectoriesChanged: vi.fn().mockReturnValue(rawUnsub),
    } as unknown as WorkspaceContext;

    const unsubscribe = bindWorkspaceRoots(client, workspaceContext);
    expect(client.onclose).not.toBe(previousOnClose);

    // Triggering client.onclose runs both previousOnClose and unsubscribe.
    client.onclose?.();
    expect(events).toEqual(['prev-close', 'unsub']);
    expect(client.onclose).toBe(previousOnClose);

    // Re-invoking unsubscribe is a no-op.
    unsubscribe();
    expect(rawUnsub).toHaveBeenCalledTimes(1);
  });

  it('still unsubscribes in onclose even when previous onclose throws', () => {
    const rawUnsub = vi.fn();
    const throwingOnClose = vi.fn(() => {
      throw new Error('previous close error');
    });
    const client = {
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      notification: vi.fn().mockResolvedValue(undefined),
      onclose: throwingOnClose as (() => void) | undefined,
    } as unknown as Client;
    const workspaceContext = {
      getDirectories: () => [],
      onDirectoriesChanged: vi.fn().mockReturnValue(rawUnsub),
    } as unknown as WorkspaceContext;

    bindWorkspaceRoots(client, workspaceContext);

    expect(() => client.onclose?.()).toThrow('previous close error');
    expect(rawUnsub).toHaveBeenCalledTimes(1);
    expect(client.onclose).toBe(throwingOnClose);
  });
});

describe('McpClient and connectToMcpServer dynamic roots synchronization', () => {
  const tempDirs: string[] = [];
  const serversToClose: Server[] = [];
  const statusNamesToClean: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `mcp-roots-${prefix}-`)),
    );
    tempDirs.push(dir);
    return dir;
  }

  async function createInMemoryServer() {
    const server = new Server(
      { name: 'roots-test-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    let listChangedCount = 0;
    const observedRoots: Array<Array<{ uri: string; name?: string }>> = [];

    server.setNotificationHandler(
      RootsListChangedNotificationSchema,
      async () => {
        listChangedCount += 1;
        const result = await server.listRoots();
        observedRoots.push(result.roots);
      },
    );

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    serversToClose.push(server);

    return {
      server,
      clientTransport,
      getListChangedCount: () => listChangedCount,
      observedRoots,
    };
  }

  afterEach(async () => {
    vi.mocked(StdioClientTransport).mockReset();
    for (const server of serversToClose.splice(0)) {
      await server.close().catch(() => {});
    }
    for (const name of statusNamesToClean.splice(0)) {
      removeMCPServerStatus(name);
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('advertises roots.listChanged: true and pushes dynamic roots updates over McpClient.connect()', async () => {
    const dirA = makeTempDir('a');
    const dirB = makeTempDir('b');
    const workspaceContext = new WorkspaceContext(dirA);
    const { server, clientTransport, getListChangedCount, observedRoots } =
      await createInMemoryServer();

    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => clientTransport as unknown as StdioClientTransport,
    );

    const serverName = 'roots-live-mcp-client';
    statusNamesToClean.push(serverName);
    const mcpClient = new McpClient(
      serverName,
      { command: 'in-memory-roots-server' },
      { registerTool: vi.fn() } as unknown as ToolRegistry,
      { registerPrompt: vi.fn() } as unknown as PromptRegistry,
      workspaceContext,
      false,
    );

    await mcpClient.connect();

    expect(server.getClientCapabilities()?.roots).toEqual({
      listChanged: true,
    });
    expect(await server.listRoots()).toEqual({
      roots: [
        { uri: pathToFileURL(dirA).toString(), name: path.basename(dirA) },
      ],
    });

    workspaceContext.addDirectory(dirB);

    await waitFor(() => (observedRoots.length === 1 ? true : undefined));
    expect(getListChangedCount()).toBe(1);
    expect(observedRoots[0]).toEqual([
      { uri: pathToFileURL(dirA).toString(), name: path.basename(dirA) },
      { uri: pathToFileURL(dirB).toString(), name: path.basename(dirB) },
    ]);

    await mcpClient.disconnect();
  });

  it('emits exactly one notification after connect() -> disconnect() -> connect()', async () => {
    const dirA = makeTempDir('r1');
    const dirB = makeTempDir('r2');
    const dirC = makeTempDir('r3');
    const workspaceContext = new WorkspaceContext(dirA);

    const first = await createInMemoryServer();
    const second = await createInMemoryServer();

    vi.mocked(StdioClientTransport)
      .mockImplementationOnce(
        () => first.clientTransport as unknown as StdioClientTransport,
      )
      .mockImplementationOnce(
        () => second.clientTransport as unknown as StdioClientTransport,
      );

    const serverName = 'roots-reconnect-mcp-client';
    statusNamesToClean.push(serverName);
    const mcpClient = new McpClient(
      serverName,
      { command: 'in-memory-roots-reconnect' },
      { registerTool: vi.fn() } as unknown as ToolRegistry,
      { registerPrompt: vi.fn() } as unknown as PromptRegistry,
      workspaceContext,
      false,
    );

    await mcpClient.connect();
    await mcpClient.disconnect();

    // Directory change while disconnected must not trigger notifications.
    workspaceContext.addDirectory(dirB);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(first.getListChangedCount()).toBe(0);

    await mcpClient.connect();
    expect(second.server.getClientCapabilities()?.roots).toEqual({
      listChanged: true,
    });

    workspaceContext.addDirectory(dirC);
    await waitFor(() => (second.observedRoots.length === 1 ? true : undefined));
    // Give any duplicate listener a chance to fire before asserting count === 1.
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(first.getListChangedCount()).toBe(0);
    expect(second.getListChangedCount()).toBe(1);
    expect(second.observedRoots[0]).toEqual([
      { uri: pathToFileURL(dirA).toString(), name: path.basename(dirA) },
      { uri: pathToFileURL(dirB).toString(), name: path.basename(dirB) },
      { uri: pathToFileURL(dirC).toString(), name: path.basename(dirC) },
    ]);

    await mcpClient.disconnect();
  });

  it('detaches directory listener on disconnect() and on connect() failure', async () => {
    const dirA = makeTempDir('d1');
    const dirB = makeTempDir('d2');
    const dirC = makeTempDir('d3');
    const workspaceContext = new WorkspaceContext(dirA);

    const unsubSpies: Array<ReturnType<typeof vi.fn>> = [];
    const origOnChanged =
      workspaceContext.onDirectoriesChanged.bind(workspaceContext);
    vi.spyOn(workspaceContext, 'onDirectoriesChanged').mockImplementation(
      (listener) => {
        const realUnsub: Unsubscribe = origOnChanged(listener);
        const spy = vi.fn(() => realUnsub());
        unsubSpies.push(spy);
        return spy;
      },
    );

    // 1. Successful connect followed by disconnect() detaches the listener.
    const live = await createInMemoryServer();
    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => live.clientTransport as unknown as StdioClientTransport,
    );
    const serverName = 'roots-cleanup-mcp-client';
    statusNamesToClean.push(serverName);
    const mcpClient = new McpClient(
      serverName,
      { command: 'in-memory-roots-cleanup' },
      { registerTool: vi.fn() } as unknown as ToolRegistry,
      { registerPrompt: vi.fn() } as unknown as PromptRegistry,
      workspaceContext,
      false,
    );

    await mcpClient.connect();
    expect(unsubSpies).toHaveLength(1);
    expect(unsubSpies[0]).not.toHaveBeenCalled();

    await mcpClient.disconnect();
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1);

    workspaceContext.addDirectory(dirB);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(live.getListChangedCount()).toBe(0);

    // 2. Failed connect() detaches the listener immediately in its catch path.
    const failingTransport = {
      start: vi.fn().mockRejectedValue(new Error('spawn failed')),
      send: vi.fn().mockRejectedValue(new Error('not started')),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => failingTransport as unknown as StdioClientTransport,
    );

    await expect(mcpClient.connect()).rejects.toThrow('spawn failed');
    expect(unsubSpies).toHaveLength(2);
    expect(unsubSpies[1]).toHaveBeenCalledTimes(1);

    workspaceContext.addDirectory(dirC);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(failingTransport.send).not.toHaveBeenCalled();
  });

  it('connectToMcpServer() shares bindWorkspaceRoots for handshake, notifications, and close cleanup', async () => {
    const dirA = makeTempDir('c1');
    const dirB = makeTempDir('c2');
    const dirC = makeTempDir('c3');
    const workspaceContext = new WorkspaceContext(dirA);
    const { server, clientTransport, getListChangedCount, observedRoots } =
      await createInMemoryServer();

    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => clientTransport as unknown as StdioClientTransport,
    );

    const client = await connectToMcpServer(
      'roots-legacy-connect',
      { command: 'in-memory-legacy' },
      false,
      workspaceContext,
    );

    expect(server.getClientCapabilities()?.roots).toEqual({
      listChanged: true,
    });

    workspaceContext.addDirectory(dirB);
    await waitFor(() => (observedRoots.length === 1 ? true : undefined));
    expect(getListChangedCount()).toBe(1);
    expect(observedRoots[0]).toEqual([
      { uri: pathToFileURL(dirA).toString(), name: path.basename(dirA) },
      { uri: pathToFileURL(dirB).toString(), name: path.basename(dirB) },
    ]);

    await client.close();
    workspaceContext.addDirectory(dirC);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getListChangedCount()).toBe(1);
  });

  it('keeps onclose chain bounded when reconnecting the same Client repeatedly', () => {
    const baseOnClose = vi.fn();
    const client = {
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      notification: vi.fn().mockResolvedValue(undefined),
      onclose: baseOnClose as (() => void) | undefined,
    } as unknown as Client;
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    const workspaceContext = {
      getDirectories: () => [],
      onDirectoriesChanged: vi.fn(() => {
        const u = vi.fn();
        unsubs.push(u);
        return u;
      }),
    } as unknown as WorkspaceContext;

    for (let i = 0; i < 3; i++) {
      const unlisten = bindWorkspaceRoots(client, workspaceContext);
      unlisten();
      expect(client.onclose).toBe(baseOnClose);
    }

    expect(unsubs).toHaveLength(3);
    for (const u of unsubs) {
      expect(u).toHaveBeenCalledTimes(1);
    }
  });
});
