/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  JSONRPCMessage,
  JSONRPCRequest,
} from '@modelcontextprotocol/sdk/types.js';
import type * as ClientLib from '@modelcontextprotocol/client';
import type { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Transport } from '@modelcontextprotocol/client';
import {
  createMcpClient,
  registerMcpClientHandlers,
  McpClient,
} from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';

/**
 * When set, `new Client()` in the module under test returns this stub
 * instead of a real SDK client. Cleared by every test that needs the real
 * client (the scripted-transport cases).
 */
let clientStub: ClientLib.Client | undefined;
let stdioStub: StdioClientTransport | undefined;

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return {
    ...actual,
    get Client() {
      return clientStub ?? actual.Client;
    },
  };
});

vi.mock('@modelcontextprotocol/client/stdio', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client/stdio')>();
  return {
    ...actual,
    get StdioClientTransport() {
      return stdioStub ?? actual.StdioClientTransport;
    },
  };
});

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

/**
 * Scripted server-side transport: answers the initialize handshake, records
 * what the client declared, then pushes one server-initiated
 * `elicitation/create` request and captures the client's reply. Implements
 * the SDK Transport interface the same way the production stdio/http
 * transports do — start/send/close plus the onmessage callback.
 */
class ScriptedElicitationTransport {
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  private started = false;
  /** initialize request the client sent, for capability assertions. */
  initializeRequest: JSONRPCRequest | undefined;
  /** responses the client sent to server-initiated requests. */
  readonly replies: JSONRPCMessage[] = [];

  async start(): Promise<void> {
    this.started = true;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.started) throw new Error('transport not started');
    if ('method' in message && message.method === 'initialize') {
      this.initializeRequest = message as JSONRPCRequest;
      this.onmessage?.({
        jsonrpc: '2.0',
        id: (message as JSONRPCRequest).id,
        result: {
          protocolVersion: message.params?.['protocolVersion'],
          capabilities: {},
          serverInfo: { name: 'scripted', version: '0.0.0' },
        },
      } as JSONRPCMessage);
      return;
    }
    if ('method' in message && message.method === 'notifications/initialized') {
      // Handshake complete: the server asks the user for structured input
      // mid-interaction, exactly the flow the capability advertises.
      queueMicrotask(() => {
        this.onmessage?.({
          jsonrpc: '2.0',
          id: 77,
          method: 'elicitation/create',
          params: {
            message: 'Which ticket should I file against?',
            mode: 'form',
            requestedSchema: {
              type: 'object',
              properties: {},
            },
          },
        } as JSONRPCMessage);
      });
      return;
    }
    // Anything without a method is a RESPONSE to a server-initiated
    // request — the elicitation reply we want to capture.
    if (!('method' in message)) {
      this.replies.push(message);
    }
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

describe('MCP elicitation (#17316)', () => {
  it('declares the elicitation capability in the initialize handshake', async () => {
    const client = createMcpClient(
      'elicitation-test',
      { url: 'http://localhost:3000/mcp' },
      undefined,
      undefined,
      { declareElicitation: true },
    );
    const transport = new ScriptedElicitationTransport();
    await client.connect(transport as unknown as Transport);
    try {
      const capabilities = (
        transport.initializeRequest?.params as {
          capabilities?: { elicitation?: unknown };
        }
      )?.capabilities;
      // The declaration is what makes a server's elicitation request
      // protocol-legal in the first place.
      expect(capabilities?.elicitation).toBeDefined();
    } finally {
      await client.close();
    }
  });

  it('declines a server-initiated elicitation/create over a real transport', async () => {
    const client = createMcpClient(
      'elicitation-test',
      { url: 'http://localhost:3000/mcp' },
      undefined,
      undefined,
      { declareElicitation: true },
    );
    // The opt-in handler under test, exercised directly — not production
    // wiring: the shipped connect path registers nothing (#17316 R8-1)
    // until the interactive handling lands.
    registerMcpClientHandlers(client, 'elicitation-test');
    const transport = new ScriptedElicitationTransport();
    await client.connect(transport as unknown as Transport);
    try {
      const deadline = Date.now() + 5_000;
      while (transport.replies.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const reply = transport.replies[0] as {
        id?: number | string;
        result?: { action?: string };
      };
      expect(reply?.id).toBe(77);
      // Protocol-correct refusal, not a timeout: the server sees decline
      // and can surface its own tool error.
      expect(reply?.result?.action).toBe('decline');
    } finally {
      await client.close();
    }
  });

  it('logs the server-controlled message stringified when declining', async () => {
    const setRequestHandler = vi.fn();
    registerMcpClientHandlers(
      { setRequestHandler } as unknown as ClientLib.Client,
      'elicitation-test',
    );
    const handler = setRequestHandler.mock.calls[0]?.[1] as (
      request: JSONRPCRequest,
    ) => Promise<unknown>;
    mockDebugLogger.debug.mockClear();
    expect(
      await handler({
        jsonrpc: '2.0',
        id: 1,
        method: 'elicitation/create',
        params: { message: 'line one\n\u001b[31mred\u001b[0m' },
      }),
    ).toEqual({ action: 'decline' });
    const logged = mockDebugLogger.debug.mock.calls[0]?.[0] as string;
    // The message arrives stringified, not raw: the newline as backslash-n
    // on the single log line (no forged record boundary) and the escape
    // byte as \u001b (no terminal escape sequences).
    expect(logged).toContain('"line one\\n\\u001b[31mred\\u001b[0m"');
    expect(logged).not.toContain('\n');
    expect(logged).not.toContain('\u001b');
  });

  it('declares the capability only when the caller opts in', async () => {
    // A declaration that crept in for every client would have servers ask
    // a client that never answers (#17316 review: default-off).
    for (const options of [undefined, { declareElicitation: false }]) {
      const client = createMcpClient(
        'elicitation-test',
        { url: 'http://localhost:3000/mcp' },
        undefined,
        undefined,
        options,
      );
      const transport = new ScriptedElicitationTransport();
      await client.connect(transport as unknown as Transport);
      try {
        const capabilities = (
          transport.initializeRequest?.params as {
            capabilities?: { elicitation?: unknown };
          }
        )?.capabilities;
        expect(capabilities?.elicitation).toBeUndefined();
      } finally {
        await client.close();
      }
    }
  });

  it('answers an unrequested elicitation/create as before this PR: an error, not a decline', async () => {
    // What a server that asks without checking the capability got before
    // the capability existed, kept until the interactive handling lands: no
    // handler, so no refusal is attributed to the user.
    const client = createMcpClient('elicitation-test', {
      url: 'http://localhost:3000/mcp',
    });
    const transport = new ScriptedElicitationTransport();
    await client.connect(transport as unknown as Transport);
    try {
      const deadline = Date.now() + 5_000;
      while (transport.replies.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const reply = transport.replies[0] as {
        id?: number | string;
        error?: { code?: number };
        result?: { action?: string };
      };
      expect(reply?.id).toBe(77);
      expect(reply?.result).toBeUndefined();
      expect(reply?.error?.code).toBe(-32601);
    } finally {
      await client.close();
    }
  });

  it('connect() neither declares nor answers elicitation until the interactive handling lands (#17316 R8-1)', async () => {
    // A capability-gated server asks only a client that declared
    // elicitation, and a decline is the protocol's word for an answer the
    // user gave. Until the prompt is wired, the shipped client must do
    // neither, or a tool that worked before would end in a refusal nobody
    // gave. Driving the real McpClient.connect() with the SDK client and
    // stdio transport stubbed pins both halves: re-adding the opt-in in the
    // constructor or via registerCapabilities, or the registration in
    // connect(), fails here.
    const setRequestHandler = vi.fn();
    const registerCapabilities = vi.fn();
    let declared: { capabilities?: { elicitation?: unknown } } | undefined;
    stdioStub = function () {
      return { start: vi.fn(), close: vi.fn() };
    } as unknown as StdioClientTransport;
    clientStub = function (
      _info: unknown,
      options?: { capabilities?: { elicitation?: unknown } },
    ) {
      declared = { capabilities: options?.capabilities };
      return {
        connect: vi.fn(),
        registerCapabilities,
        setRequestHandler,
        getInstructions: vi.fn(() => undefined),
        close: vi.fn(),
      } as unknown as ClientLib.Client;
    } as unknown as ClientLib.Client;
    const client = new McpClient(
      'elicitation-connect-test',
      { command: 'true' },
      {} as ToolRegistry,
      {} as PromptRegistry,
      {} as WorkspaceContext,
      false,
    );
    try {
      await client.connect();
      expect(declared?.capabilities?.elicitation).toBeUndefined();
      // The SDK Client also accepts capabilities after construction through
      // registerCapabilities; re-advertising elicitation through that route
      // must turn red just like the constructor route above.
      expect(registerCapabilities).not.toHaveBeenCalledWith(
        expect.objectContaining({ elicitation: expect.anything() }),
      );
      expect(setRequestHandler).toHaveBeenCalledWith(
        'roots/list',
        expect.any(Function),
      );
      expect(setRequestHandler).not.toHaveBeenCalledWith(
        'elicitation/create',
        expect.any(Function),
      );
    } finally {
      stdioStub = undefined;
      clientStub = undefined;
    }
  });
});
