/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

export interface RunningHttpServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export interface FakeDingTalkTokenRequest {
  accept?: string;
  contentType?: string;
  userAgent?: string;
  body: Record<string, unknown>;
}

export interface FakeDingTalkUserRequest {
  accept?: string;
  accessTokenHeader?: string;
  userAgent?: string;
}

export interface FakeDingTalkServerOptions {
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
  userStatus?: number;
  userBody?: Record<string, unknown>;
}

export async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<RunningHttpServer> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function extractCookiePairs(setCookies: string[]): string[] {
  return setCookies
    .map((header) => header.split(';')[0]?.trim() ?? '')
    .filter((pair) => pair.includes('=') && !pair.endsWith('='));
}

export function createFakeDingTalkServer(options?: FakeDingTalkServerOptions) {
  const tokenRequests: FakeDingTalkTokenRequest[] = [];
  const userRequests: FakeDingTalkUserRequest[] = [];

  const serverPromise = startServer((req, res) => {
    void (async () => {
      if (req.method === 'POST' && req.url === '/v1.0/oauth2/userAccessToken') {
        const raw = await readBody(req);
        tokenRequests.push({
          accept:
            typeof req.headers['accept'] === 'string'
              ? req.headers['accept']
              : undefined,
          contentType: req.headers['content-type'],
          userAgent:
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : undefined,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.statusCode = options?.tokenStatus ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            options?.tokenBody ?? {
              accessToken: 'dt-access-token-1',
              refreshToken: 'dt-refresh-token-1',
              expireIn: 7200,
              corpId: 'ding-corp-1',
            },
          ),
        );
        return;
      }

      if (req.method === 'GET' && req.url === '/v1.0/contact/users/me') {
        const header = req.headers['x-acs-dingtalk-access-token'];
        userRequests.push({
          accept:
            typeof req.headers['accept'] === 'string'
              ? req.headers['accept']
              : undefined,
          accessTokenHeader: typeof header === 'string' ? header : undefined,
          userAgent:
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : undefined,
        });
        res.statusCode = options?.userStatus ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            options?.userBody ?? {
              unionId: 'union-alice-1',
              openId: 'open-alice-1',
              nick: 'Alice Ding',
              email: 'alice@example.com',
              visitor: false,
            },
          ),
        );
        return;
      }

      res.statusCode = 404;
      res.end('not found');
    })();
  });

  return { serverPromise, tokenRequests, userRequests };
}
