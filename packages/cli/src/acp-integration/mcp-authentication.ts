/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import {
  MCPOAuthProvider,
  OAUTH_AUTH_URL_EVENT,
  OAUTH_DISPLAY_MESSAGE_EVENT,
} from '@qwen-code/qwen-code-core/mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core/config/config.js';

const MCP_OAUTH_START_TIMEOUT_MS = 30_000;

interface McpAuthenticationStart {
  authUrl: string;
  messages: string[];
}

export function startMcpAuthentication(
  serverName: string,
  server: MCPServerConfig,
) {
  const events = new EventEmitter();
  const messages: string[] = [];
  events.on(OAUTH_DISPLAY_MESSAGE_EVENT, (message: unknown) => {
    if (typeof message === 'string') messages.push(message);
    else if (message && typeof message === 'object' && 'key' in message) {
      if (typeof message.key === 'string') messages.push(message.key);
    }
  });

  let rejectStarted!: (reason: unknown) => void;
  const started = new Promise<McpAuthenticationStart>((resolve, reject) => {
    const timer = setTimeout(() => {
      rejectStarted(
        new Error(
          `MCP OAuth authentication did not provide a URL within ${MCP_OAUTH_START_TIMEOUT_MS / 1000} seconds`,
        ),
      );
    }, MCP_OAUTH_START_TIMEOUT_MS);
    timer.unref();
    rejectStarted = (reason) => {
      clearTimeout(timer);
      reject(reason);
    };
    events.on(OAUTH_AUTH_URL_EVENT, (authUrl: unknown) => {
      if (typeof authUrl !== 'string') return;
      clearTimeout(timer);
      resolve({ authUrl, messages: [...messages] });
    });
  });
  const completed = new MCPOAuthProvider(new MCPOAuthTokenStorage())
    .authenticate(
      serverName,
      server.oauth ?? { enabled: false },
      server.httpUrl ?? server.url,
      events,
    )
    .catch((error: unknown) => {
      rejectStarted(error);
      throw error;
    });
  return { started, completed };
}
