/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractCookiePairs,
  startServer,
  type RunningHttpServer,
} from './dingtalk.test-helpers.js';

export { extractCookiePairs, startServer, type RunningHttpServer };

export interface FakeWeChatTokenRequest {
  accept?: string;
  userAgent?: string;
  query: Record<string, string>;
}

export interface FakeWeChatUserRequest {
  accept?: string;
  userAgent?: string;
  query: Record<string, string>;
}

export interface FakeWeChatServerOptions {
  tokenStatus?: number;
  tokenContentType?: string;
  tokenBody?: Record<string, unknown>;
  userStatus?: number;
  userContentType?: string;
  userBody?: Record<string, unknown>;
}

export function createFakeWeChatServer(options?: FakeWeChatServerOptions) {
  const tokenRequests: FakeWeChatTokenRequest[] = [];
  const userRequests: FakeWeChatUserRequest[] = [];

  const serverPromise = startServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const query = Object.fromEntries(parsed.searchParams.entries());

    if (
      req.method === 'GET' &&
      parsed.pathname === '/sns/oauth2/access_token'
    ) {
      tokenRequests.push({
        accept:
          typeof req.headers['accept'] === 'string'
            ? req.headers['accept']
            : undefined,
        userAgent:
          typeof req.headers['user-agent'] === 'string'
            ? req.headers['user-agent']
            : undefined,
        query,
      });
      res.statusCode = options?.tokenStatus ?? 200;
      res.setHeader(
        'Content-Type',
        options?.tokenContentType ?? 'text/plain; charset=utf-8',
      );
      res.end(
        JSON.stringify(
          options?.tokenBody ?? {
            access_token: 'wx-access-token-1',
            expires_in: 7200,
            refresh_token: 'wx-refresh-token-1',
            openid: 'wx-open-alice-1',
            scope: 'snsapi_login',
            unionid: 'wx-union-alice-1',
          },
        ),
      );
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/sns/userinfo') {
      userRequests.push({
        accept:
          typeof req.headers['accept'] === 'string'
            ? req.headers['accept']
            : undefined,
        userAgent:
          typeof req.headers['user-agent'] === 'string'
            ? req.headers['user-agent']
            : undefined,
        query,
      });
      res.statusCode = options?.userStatus ?? 200;
      res.setHeader(
        'Content-Type',
        options?.userContentType ?? 'text/plain; charset=utf-8',
      );
      res.end(
        JSON.stringify(
          options?.userBody ?? {
            openid: 'wx-open-alice-1',
            nickname: 'Alice WeChat',
            unionid: 'wx-union-alice-1',
          },
        ),
      );
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  return { serverPromise, tokenRequests, userRequests };
}
