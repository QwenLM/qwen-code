/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

interface RpcMessage {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

/** The page of an MCP App. */
export const APP_URI = 'ui://fake/page';

/** `echo` returns its arguments, `page` shows the App, `wait` never ends. */
export const TOOLS = [
  {
    name: 'echo',
    description: 'Returns its arguments',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'page',
    description: 'Shows a page',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri: APP_URI } },
  },
  {
    name: 'wait',
    description: 'Never ends',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

export const RESOURCES = [
  { uri: 'fake://notes', name: 'notes', mimeType: 'text/plain' },
  { uri: APP_URI, name: 'page', mimeType: 'text/html;profile=mcp-app' },
];

const PROMPTS = [{ name: 'greet', description: 'Greets' }];

const results: Record<string, (params: Record<string, unknown>) => object> = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {}, resources: {}, prompts: {} },
    serverInfo: { name: 'fake-mcp-server', version: '1.0.0' },
  }),
  ping: () => ({}),
  'tools/list': () => ({ tools: TOOLS }),
  'tools/call': ({ arguments: input }) => ({
    content: [{ type: 'text', text: JSON.stringify(input) }],
  }),
  'resources/list': () => ({ resources: RESOURCES }),
  'resources/read': ({ uri }) => ({
    contents: RESOURCES.filter((resource) => resource.uri === uri).map(
      ({ mimeType }) => ({ uri, mimeType, text: '<p>fake</p>' }),
    ),
  }),
  'prompts/list': () => ({ prompts: PROMPTS }),
};

/** The answer of an MCP server; none for a notification or an endless call. */
export function answerMcp(message: object): object | undefined {
  const { id, method = '', params = {} } = message as RpcMessage;
  if (id === undefined) return undefined;
  if (method === 'tools/call' && params['name'] === 'wait') return undefined;
  const result = results[method];
  return {
    jsonrpc: '2.0',
    id,
    ...(result
      ? { result: result(params) }
      : { error: { code: -32601, message: `Method not found: ${method}` } }),
  };
}

export interface FakeMcpServer {
  /** Every path is a server of its own. */
  url(name: string): string;
  /** How often a client connected to it. */
  connections(name: string): number;
  close(): Promise<void>;
}

/** The same server over HTTP. */
export async function startFakeMcpServer(): Promise<FakeMcpServer> {
  const connections = new Map<string, number>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      // It offers no stream and keeps no sessions.
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body) as RpcMessage;
      const name = req.url!.slice(1);
      if (message.method === 'initialize') {
        connections.set(name, (connections.get(name) ?? 0) + 1);
      }
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const answer = answerMcp(message);
      if (!answer) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    connections: (name) => connections.get(name) ?? 0,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
