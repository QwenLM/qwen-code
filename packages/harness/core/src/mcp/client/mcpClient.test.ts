/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpClientContext } from '../mcpClientContext.js';
import type { McpElicitationHandler } from '../elicitation.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpConnector } from '../connector/types.js';
import { mcpServerKey } from '../server-key.js';
import { McpClient } from './mcpClient.js';
import { mcpClientRequiresOAuth, mcpServerRequiresOAuth } from '../oauthState.js';
import { mcpServerKeyId } from '../server-key.js';
import { McpAuthorizationRequiredError } from '../authorization.js';
import { McpOAuthMissingIssuerError } from '../authError.js';
import { UnauthorizedError } from '../../utils/errors.js';
import { type Client, UnauthorizedError as SdkUnauthorizedError } from '@modelcontextprotocol/client';
import type { McpClientEvent } from './types.js';

const mocks = vi.hoisted(() => ({
  connectToMcpServer: vi.fn(),
  discoverTools: vi.fn(),
  discoverPrompts: vi.fn(),
  discoverResources: vi.fn(),
  invokeMcpPrompt: vi.fn(),
}));

vi.mock('../connector/connectMcpServer.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    connectToMcpServer: mocks.connectToMcpServer,
  };
});

vi.mock('../tools/mcp-tool.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverTools: mocks.discoverTools };
});

vi.mock('../tools/mcp-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    discoverPrompts: mocks.discoverPrompts,
    invokeMcpPrompt: mocks.invokeMcpPrompt,
  };
});

vi.mock('../tools/mcp-resource.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverResources: mocks.discoverResources };
});

// Imported after the mock so MCPServerStatus is the real enum (spread above).
const { MCPServerStatus } = await import('./mcpClient.js');

interface FakeClient {
  client: Client;
  handlers: Map<unknown, (n: unknown) => Promise<void>>;
  callTool: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
  notification: ReturnType<typeof vi.fn>;
  subscribeResource: ReturnType<typeof vi.fn>;
  unsubscribeResource: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function createFakeClient(
  capabilities: Record<string, unknown> = {
    tools: {},
    prompts: {},
    resources: {},
  },
): FakeClient {
  const handlers = new Map<unknown, (n: unknown) => Promise<void>>();
  const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const request = vi.fn(async () => ({ contents: [{ uri: 'u', text: 'body' }] }));
  const notification = vi.fn(async () => {});
  const subscribeResource = vi.fn(async () => ({}));
  const unsubscribeResource = vi.fn(async () => ({}));
  const close = vi.fn(async () => {});
  const client = {
    getServerCapabilities: () => capabilities,
    getProtocolEra: () => 'legacy',
    setNotificationHandler: (schema: unknown, handler: (n: unknown) => Promise<void>) => {
      handlers.set(schema, handler);
    },
    getInstructions: () => 'server-instructions',
    callTool,
    request,
    notification,
    subscribeResource,
    unsubscribeResource,
    close,
    onclose: undefined,
    onerror: undefined,
  } as unknown as Client;
  return {
    client,
    handlers,
    callTool,
    request,
    notification,
    subscribeResource,
    unsubscribeResource,
    close,
  };
}

const serverConfig = { command: 'node', args: ['server.js'] } as MCPServerConfig;
const httpConfig: MCPServerConfig = {
  type: 'http',
  url: 'https://example.test/mcp',
};

/** Fires the wrapped onclose as the SDK does when the socket drops. */
function dropConnection(fake: FakeClient): void {
  (fake.client as unknown as { onclose?: () => void }).onclose?.();
}

function createHostContext(): McpClientContext {
  return {
    sanitizationConfig: {
      enableEnvironmentVariableRedaction: false,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
    },
    emitMcpDiagnostic: vi.fn(),
    isTrustedFolder: () => true,
  } as unknown as McpClientContext;
}

const connector: McpConnector = {
  connect: vi.fn(async () => ({ transport: {} as never })),
};

function createClient(overrides: {
  listener?: (e: McpClientEvent) => void | Promise<void>;
  callMetadataProvider?: (c: McpClient) => Record<string, unknown> | undefined;
  elicitationHandler?: McpElicitationHandler;
  serverConfig?: MCPServerConfig;
} = {}) {
  const events: McpClientEvent[] = [];
  const listener =
    overrides.listener ??
    ((e: McpClientEvent) => {
      events.push(e);
    });
  const client = new McpClient({
    serverKey: mcpServerKey('sdk', 'test-server'),
    serverName: 'test-server',
    serverConfig: overrides.serverConfig ?? serverConfig,
    clientVersion: '1.0.0',
    debugMode: false,
    hostContext: createHostContext(),
    listener,
    elicitationHandler: overrides.elicitationHandler,
    callMetadataProvider: overrides.callMetadataProvider,
  });
  return { client, events };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.discoverTools.mockResolvedValue([]);
  mocks.discoverPrompts.mockResolvedValue([]);
  mocks.discoverResources.mockResolvedValue([]);
});

describe('McpClient connect lifecycle', () => {
  it('shares one in-flight connect across concurrent callers', async () => {
    const fake = createFakeClient();
    let release!: () => void;
    mocks.connectToMcpServer.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(fake.client);
        }),
    );
    const { client } = createClient();

    const first = client.connect(connector);
    const second = client.connect(connector);
    await vi.waitFor(() =>
      expect(mocks.connectToMcpServer).toHaveBeenCalledOnce(),
    );
    release();
    await Promise.all([first, second]);

    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
  });

  it('parks in AUTH_REQUIRED when an auth attempt fails without a typed error', async () => {
    mocks.connectToMcpServer.mockRejectedValueOnce(
      new Error('Failed to handle automatic OAuth'),
    );
    const oauthStateKey = mcpServerKeyId(mcpServerKey('sdk', 'test-server'));
    mcpClientRequiresOAuth.set(oauthStateKey, true);
    const { client } = createClient();

    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    mcpClientRequiresOAuth.delete(oauthStateKey);
  });

  it('drops a previous attempt action when a new connection attempt starts', async () => {
    const authorizationError = new McpAuthorizationRequiredError({
      type: 'open_url',
      serverId: 'user:apphub',
      connectionId: 'conn-1',
      authorizationRequestId: 'auth-1',
      url: new URL('https://auth.example.test/start'),
      expiresAtMs: Date.now() + 60_000,
    });
    mocks.connectToMcpServer.mockRejectedValueOnce(authorizationError);
    const { client } = createClient();
    await client.connect(connector);
    expect(client.getAuthorizationRequiredError()).toBe(authorizationError);

    mocks.connectToMcpServer.mockRejectedValueOnce(
      new UnauthorizedError('MCP server requires authentication'),
    );
    await client.disconnect();
    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(client.getAuthorizationRequiredError()).toBeUndefined();
  });

  it('keeps a brokered action wrapped by a generic auth failure', async () => {
    const authorizationError = new McpAuthorizationRequiredError({
      type: 'open_url',
      serverId: 'user:apphub',
      connectionId: 'conn-1',
      authorizationRequestId: 'auth-1',
      url: new URL('https://auth.example.test/start'),
      expiresAtMs: Date.now() + 60_000,
    });
    const wrapped = new UnauthorizedError('MCP server requires authentication');
    (wrapped as Error & { cause?: unknown }).cause = authorizationError;
    mocks.connectToMcpServer.mockRejectedValueOnce(wrapped);
    const { client } = createClient();

    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(client.getAuthorizationRequiredError()).toBe(authorizationError);
  });

  it('serializes status events for each listener', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = createClient({
      listener: async (event) => {
        if (
          event.type === 'status' &&
          event.status === MCPServerStatus.CONNECTING
        ) {
          await gate;
        }
        if (event.type === 'status') seen.push(event.status);
      },
    });

    await client.connect(connector);
    release();

    await vi.waitFor(() =>
      expect(seen).toEqual([
        MCPServerStatus.CONNECTING,
        MCPServerStatus.CONNECTED,
      ]),
    );
  });

  it('connects through the supplied connector and reports status transitions', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();

    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(client.isConnected()).toBe(true);
    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
    const options = mocks.connectToMcpServer.mock.calls[0][0];
    expect(options.connector).toBe(connector);
    await vi.waitFor(() =>
      expect(
        events.filter((e) => e.type === 'status').map((e) => e.status),
      ).toEqual([
        MCPServerStatus.CONNECTING,
        MCPServerStatus.CONNECTED,
      ]),
    );
  });

  it('lets the connector contribute handshake extensions', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const extendedConnector: McpConnector = {
      ...connector,
      clientExtensions: () => ['ext-a'],
    };
    const { client } = createClient();

    await client.connect(extendedConnector);

    const options = mocks.connectToMcpServer.mock.calls[0][0];
    expect(
      options.connector.clientExtensions?.({
        serverName: 'test-server',
        config: serverConfig,
      }),
    ).toEqual(['ext-a']);
  });

  it('passes the session elicitation handler through to the connection', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client: withoutHandler } = createClient();
    await withoutHandler.connect(connector);
    expect(
      mocks.connectToMcpServer.mock.calls[0][0].elicitationHandler,
    ).toBeUndefined();

    vi.clearAllMocks();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const handler: McpElicitationHandler = {
      request: async () => ({ action: 'cancel' }),
    };
    const { client: withHandler } = createClient({
      elicitationHandler: handler,
    });
    await withHandler.connect(connector);
    expect(mocks.connectToMcpServer.mock.calls[0][0].elicitationHandler).toBe(
      handler,
    );
  });

  it('refuses to connect twice', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await expect(client.connect(connector)).rejects.toThrow(/disconnected/);
  });

  it('returns to DISCONNECTED and clears the client when connect fails', async () => {
    mocks.connectToMcpServer.mockRejectedValue(new Error('handshake failed'));
    const { client, events } = createClient();

    await expect(client.connect(connector)).rejects.toThrow('handshake failed');
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === 'status' &&
            e.status === MCPServerStatus.DISCONNECTED &&
            e.reason === 'connect_failed',
        ),
      ).toBe(true),
    );
  });

  it('disconnect cancels the handshake even when its caller supplied a signal', async () => {
    const { client } = createClient();
    const caller = new AbortController();
    const fake = createFakeClient();
    let release!: () => void;
    mocks.connectToMcpServer.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(fake.client);
    }));
    const attempt = client.connect(connector, { signal: caller.signal });
    const signal: AbortSignal = mocks.connectToMcpServer.mock.calls[0][0].signal;
    try {
      await client.disconnect();
      expect(signal.aborted).toBe(true);
      expect(caller.signal.aborted).toBe(false);
    } finally {
      release();
      await expect(attempt).rejects.toThrow();
    }
  });

  it('disconnect closes the client and marks an intentional disconnect', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.disconnect();

    expect(fake.close).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(client.isConnected()).toBe(false);
  });

  it('drops to DISCONNECTED when the transport closes underneath it', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);

    // The client wrapped onclose; fire it as the SDK would on a socket drop.
    dropConnection(fake);

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === 'status' &&
            e.status === MCPServerStatus.DISCONNECTED &&
            e.reason === 'network',
        ),
      ).toBe(true),
    );
  });

  it('coalesces concurrent network recovery and refreshes the catalog once', async () => {
    const initial = createFakeClient();
    const recovered = createFakeClient();
    let resolveRecovery: ((client: Client) => void) | undefined;
    const recovery = new Promise<Client>((resolve) => {
      resolveRecovery = resolve;
    });
    mocks.connectToMcpServer
      .mockResolvedValueOnce(initial.client)
      .mockReturnValueOnce(recovery);
    const { client } = createClient({
      serverConfig: httpConfig,
    });
    await client.connect(connector);
    dropConnection(initial);

    const first = client.ensureConnected();
    const second = client.ensureConnected();
    resolveRecovery?.(recovered.client);
    await Promise.all([first, second]);

    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    expect(mocks.discoverTools).toHaveBeenCalledOnce();
    expect(mocks.discoverPrompts).toHaveBeenCalledOnce();
    expect(mocks.discoverResources).toHaveBeenCalledOnce();
  });

  it('does not lazily recover a dropped stdio connection', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);
    dropConnection(fake);

    await expect(client.ensureConnected()).rejects.toThrow(/not connected/);
  });
});

describe('McpClient discovery and cache', () => {
  it('discover() populates and caches all three catalogs', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const tool = { name: 'mcp__test-server__t' } as never;
    const prompt = { name: 'p', originalName: 'p', serverName: 'test-server' } as never;
    const resource = { uri: 'r://x' } as never;
    mocks.discoverTools.mockResolvedValue([tool]);
    mocks.discoverPrompts.mockResolvedValue([prompt]);
    mocks.discoverResources.mockResolvedValue([resource]);
    const { client } = createClient();
    await client.connect(connector);

    await client.discover();

    expect(client.getDiscoveredTools()).toEqual([tool]);
    expect(client.getDiscoveredPrompts()).toEqual([prompt]);
    expect(client.getDiscoveredResources()).toEqual([resource]);
  });

  it('getPrompt caches by name+args and invalidates on prompt list change', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    mocks.invokeMcpPrompt.mockResolvedValue({ messages: [] });
    const { client } = createClient();
    await client.connect(connector);

    await client.getPrompt('p', { a: '1' });
    await client.getPrompt('p', { a: '1' });
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledOnce();

    await client.getPrompt('p', { a: '2' });
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledTimes(2);
  });

  it('getResource caches by uri', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.getResource('r://x');
    await client.getResource('r://x');
    expect(fake.request).toHaveBeenCalledOnce();
  });
});

describe('McpClient tool calls', () => {
  it('merges contributed _meta over caller-supplied keys', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient({
      callMetadataProvider: () => ({ 'qwen/session': { token: 'sec' }, keep: 1 }),
    });
    await client.connect(connector);

    await client.callMcpTool({
      name: 't',
      arguments: { x: 1 },
      _meta: { 'qwen/session': { token: 'spoofed' }, other: 2 },
    });

    const sent = fake.callTool.mock.calls[0][0];
    expect(sent._meta['qwen/session']).toEqual({ token: 'sec' });
    expect(sent._meta.other).toBe(2);
    expect(sent._meta.keep).toBe(1);
  });

  it.each(['call', 'transport'] as const)(
    'updates authentication state only for a %s missing-issuer failure',
    async (source) => {
      const fake = createFakeClient();
      mocks.connectToMcpServer.mockResolvedValue(fake.client);
      const { client } = createClient({ serverConfig: httpConfig });
      await client.connect(connector);
      for (const otherError of [
        new Error('Record 401 was not found'),
        new UnauthorizedError('Rejected static credential'),
        new SdkUnauthorizedError('Other OAuth recovery failure'),
      ]) {
        if (source === 'call') {
          fake.callTool.mockRejectedValueOnce(otherError);
          await expect(client.callMcpTool({ name: 't' })).rejects.toBe(otherError);
        } else {
          fake.client.onerror?.(otherError);
        }
        expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      }
      const migrationError = new McpOAuthMissingIssuerError(
        'Reauthenticate via /mcp',
      );
      const error =
        source === 'call'
          ? new Error('Wrapped transport failure', { cause: migrationError })
          : migrationError;
      if (source === 'call') {
        fake.callTool.mockRejectedValueOnce(error);
        await expect(client.callMcpTool({ name: 't' })).rejects.toBe(error);
      } else {
        fake.client.onerror?.(error);
      }
      expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
      expect(client.getLastConnectError()).toBe(error);
      expect(mcpServerRequiresOAuth.has('test-server')).toBe(true);
      expect(
        mcpClientRequiresOAuth.has(mcpServerKeyId(client.getServerKey())),
      ).toBe(true);
      await client.disconnect();
      await client.connect(connector);
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(mcpServerRequiresOAuth.has('test-server')).toBe(false);
    },
  );

  it('passes per-call _meta through as a sibling of arguments, overrides session requestMeta, and omits _meta when absent', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.callMcpTool({
      name: 't',
      arguments: { x: 1 },
    });
    expect(fake.callTool.mock.calls[0][0]).toEqual({
      name: 't',
      arguments: { x: 1 },
    });
    expect('_meta' in fake.callTool.mock.calls[0][0]).toBe(false);

    await client.callMcpTool({
      name: 't',
      arguments: { x: 1 },
      _meta: { 'qoder/resource': { path: '/workspace/file.ts' } },
    });
    expect(fake.callTool.mock.calls[1][0]).toEqual({
      name: 't',
      arguments: { x: 1 },
      _meta: { 'qoder/resource': { path: '/workspace/file.ts' } },
    });

    await client.callMcpTool(
      {
        name: 't',
        arguments: { x: 1 },
        _meta: { 'qoder/resource': { path: '/workspace/override.ts' } },
      },
      {
        requestMeta: {
          'qoder/resource': { path: '/workspace/default.ts' },
          'qoder/session': 's-1',
        },
      },
    );
    expect(fake.callTool.mock.calls[2][0]).toEqual({
      name: 't',
      arguments: { x: 1 },
      _meta: {
        'qoder/resource': { path: '/workspace/override.ts' },
        'qoder/session': 's-1',
      },
    });
  });

  it('rejects a tool call when not connected', async () => {
    const { client } = createClient();
    await expect(client.callMcpTool({ name: 't' })).rejects.toThrow(/not connected/);
  });

  it('recovers a dropped network connection once for concurrent tool calls; a cancelled call only stops its own wait', async () => {
    const initial = createFakeClient();
    const recovered = createFakeClient();
    let resolveRecovery: ((client: Client) => void) | undefined;
    const recovery = new Promise<Client>((resolve) => {
      resolveRecovery = resolve;
    });
    mocks.connectToMcpServer
      .mockResolvedValueOnce(initial.client)
      .mockReturnValueOnce(recovery);
    const { client } = createClient({
      serverConfig: httpConfig,
    });
    await client.connect(connector);
    dropConnection(initial);

    const controller = new AbortController();
    const cancelled = client.callMcpTool(
      { name: 't' },
      { signal: controller.signal },
    );
    const waiting = [
      client.callMcpTool({ name: 't' }),
      client.callMcpTool({ name: 't' }),
    ];
    controller.abort(new Error('cancelled by caller'));
    await expect(cancelled).rejects.toThrow('cancelled by caller');

    resolveRecovery?.(recovered.client);
    await Promise.all(waiting);
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    expect(initial.callTool).not.toHaveBeenCalled();
    expect(recovered.callTool).toHaveBeenCalledTimes(2);
  });

  it('does not recover a dropped stdio connection or an intentional disconnect for a tool call', async () => {
    const stdio = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(stdio.client);
    const dropped = createClient().client;
    await dropped.connect(connector);
    dropConnection(stdio);
    await expect(dropped.callMcpTool({ name: 't' })).rejects.toThrow(
      /not connected/,
    );

    const disabled = createClient({
      serverConfig: httpConfig,
    }).client;
    await disabled.connect(connector);
    await disabled.disconnect();
    await expect(disabled.callMcpTool({ name: 't' })).rejects.toThrow(
      /was disconnected/,
    );
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
  });
});

describe('McpClient change refresh', () => {
  it('re-discovers tools and notifies on tools/list_changed', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);
    mocks.discoverTools.mockResolvedValue([{ name: 't2' } as never]);

    const handler = fake.handlers.get('notifications/tools/list_changed');
    expect(handler).toBeDefined();
    await handler!({});

    expect(client.getDiscoveredTools()).toEqual([{ name: 't2' }]);
    expect(events.some((e) => e.type === 'tools')).toBe(true);
  });

  it('re-discovers prompts and clears the prompt cache on prompts/list_changed', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    mocks.invokeMcpPrompt.mockResolvedValue({ messages: [] });
    const { client } = createClient();
    await client.connect(connector);
    await client.getPrompt('p');
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledOnce();

    await fake.handlers.get('notifications/prompts/list_changed')!({});
    await client.getPrompt('p');
    // Cache was cleared by the refresh, so the prompt is fetched again.
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledTimes(2);
  });

  it('re-discovers resources on resources/list_changed', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);
    mocks.discoverResources.mockResolvedValue([{ uri: 'r://new' } as never]);

    await fake.handlers.get('notifications/resources/list_changed')!({});

    expect(client.getDiscoveredResources()).toEqual([{ uri: 'r://new' }]);
    expect(events.some((e) => e.type === 'resources')).toBe(true);
  });

  it('routes progress through the connector reporter', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const handleProgress = vi.fn();
    const progressConnector: McpConnector = {
      ...connector,
      progressReporter: {
        registerProgressToken: vi.fn(),
        unregisterProgressToken: vi.fn(),
        handleProgress,
      },
    };
    const { client } = createClient();

    await client.connect(progressConnector);
    await client.discoverTools();

    expect(mocks.discoverTools.mock.calls[0][5].progressReporter).toBe(
      progressConnector.progressReporter,
    );
    const notification = {
      params: { progressToken: 'p', progress: 1 },
    };
    await fake.handlers.get('notifications/progress')!(notification);
    expect(handleProgress).toHaveBeenCalledWith(notification);
  });
});

describe('McpClient tool discovery retry', () => {
  it('re-discovers after a failed first tools/list and announces the catalog', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeClient();
      mocks.connectToMcpServer.mockResolvedValue(fake.client);
      mocks.discoverTools.mockImplementationOnce(
        async (...args: unknown[]) => {
          (args[5] as { onError?: (error: unknown) => void }).onError?.(
            new Error('MCP error -32001: Request timed out'),
          );
          return [];
        },
      );
      const { client, events } = createClient();
      await client.connect(connector);
      await client.discoverTools();
      expect(client.getDiscoveredTools()).toEqual([]);
      expect(client.getToolDiscoveryError()).toBeInstanceOf(Error);

      mocks.discoverTools.mockResolvedValue([
        { serverToolName: 'recovered' } as never,
      ]);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() =>
        expect(client.getDiscoveredTools()).toEqual([
          { serverToolName: 'recovered' },
        ]),
      );

      expect(client.getToolDiscoveryError()).toBeUndefined();
      expect(events.some((e) => e.type === 'tools')).toBe(true);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the reported catalog when a refresh fails', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    mocks.discoverTools.mockResolvedValue([
      { serverToolName: 'kept' } as never,
    ]);
    const { client, events } = createClient();
    await client.connect(connector);
    await client.discoverTools();
    expect(client.getDiscoveredTools()).toEqual([{ serverToolName: 'kept' }]);

    mocks.discoverTools.mockImplementationOnce(
      async (...args: unknown[]) => {
        (args[5] as { onError?: (error: unknown) => void }).onError?.(
          new Error('MCP error -32001: Request timed out'),
        );
        return [];
      },
    );
    const handler = fake.handlers.get('notifications/tools/list_changed')!;
    await handler({});

    expect(client.getDiscoveredTools()).toEqual([{ serverToolName: 'kept' }]);
    expect(client.getToolDiscoveryError()).toBeInstanceOf(Error);
    expect(events.filter((e) => e.type === 'tools')).toHaveLength(0);
    await client.disconnect();
  });

  it('re-discovers a bounded number of times after repeated failures', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeClient();
      mocks.connectToMcpServer.mockResolvedValue(fake.client);
      mocks.discoverTools.mockImplementation(async (...args: unknown[]) => {
        (args[5] as { onError?: (error: unknown) => void }).onError?.(
          new Error('MCP error -32001: Request timed out'),
        );
        return [];
      });
      const { client } = createClient();
      await client.connect(connector);
      await client.discoverTools();
      expect(mocks.discoverTools).toHaveBeenCalledTimes(1);

      // The five backoff delays, then a long silence.
      await vi.advanceTimersByTimeAsync(
        5_000 + 20_000 + 60_000 + 180_000 + 300_000 + 10_000,
      );
      expect(mocks.discoverTools).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(mocks.discoverTools).toHaveBeenCalledTimes(6);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('McpClient notifications and extensions', () => {
  it('sends a protocol notification on the live connection', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.sendNotification('qwen/session-state-changed', { state: 'anonymous' });

    expect(fake.notification).toHaveBeenCalledOnce();
    expect(fake.notification.mock.calls[0][0]).toMatchObject({
      method: 'qwen/session-state-changed',
    });
  });

  it('refuses to send a notification when not connected', async () => {
    const { client } = createClient();
    await expect(client.sendNotification('m', {})).rejects.toThrow(/not connected/);
  });

  it('reports extension support from server capabilities', async () => {
    const fake = createFakeClient({
      tools: {},
      extensions: { 'qwen/session-state-v1': {} },
    });
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    expect(client.supportsExtension('qwen/session-state-v1')).toBe(true);
    expect(client.supportsExtension('other')).toBe(false);
  });

  it('exposes server instructions and identity', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    expect(client.getInstructions()).toBe('server-instructions');
    expect(client.getServerName()).toBe('test-server');
    expect(client.getServerKey()).toEqual(mcpServerKey('sdk', 'test-server'));
    expect(client.getServerConfig()).toBe(serverConfig);
  });

  it('subscribes/unsubscribes resources and invalidates cached resource on notifications/resources/updated', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);

    await client.subscribeResource('ui://app/index.html');
    expect(fake.subscribeResource).toHaveBeenCalledWith(
      { uri: 'ui://app/index.html' },
      expect.objectContaining({ timeout: expect.any(Number) }),
    );

    await client.getResource('ui://app/index.html');
    await client.getResource('ui://app/index.html');
    expect(fake.request).toHaveBeenCalledTimes(1);

    const updatedHandler = fake.handlers.get('notifications/resources/updated');
    expect(updatedHandler).toBeDefined();
    await updatedHandler!({ params: { uri: 'ui://app/index.html' } });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'resource_updated',
        uri: 'ui://app/index.html',
      }),
    );

    // Cache for ui://app/index.html was invalidated by notifications/resources/updated.
    await client.getResource('ui://app/index.html');
    expect(fake.request).toHaveBeenCalledTimes(2);

    await client.unsubscribeResource('ui://app/index.html');
    expect(fake.unsubscribeResource).toHaveBeenCalledWith(
      { uri: 'ui://app/index.html' },
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  it('delivers inbound messages into the active transport when supported', async () => {
    const fake = createFakeClient();
    const receive = vi.fn();
    mocks.connectToMcpServer.mockImplementationOnce(
      async (opts: { onTransport?: (t: unknown) => void }) => {
        opts.onTransport?.({ receive });
        return fake.client;
      },
    );
    const { client } = createClient();
    await client.connect(connector);

    const msg = {
      jsonrpc: '2.0' as const,
      method: 'notifications/tools/list_changed',
    };
    expect(client.deliverInboundMessage(msg)).toBe(true);
    expect(receive).toHaveBeenCalledWith(msg);

    await client.disconnect();
    expect(client.deliverInboundMessage(msg)).toBe(false);
  });
});
