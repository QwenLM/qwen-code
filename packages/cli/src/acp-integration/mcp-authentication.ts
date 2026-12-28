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
import { oauthRecoveryKey } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const MCP_OAUTH_START_TIMEOUT_MS = 30_000;
const debugLogger = createDebugLogger('ACP');

interface McpAuthenticationStart {
  authUrl: string;
  messages: string[];
}

function startMcpAuthentication(serverName: string, server: MCPServerConfig) {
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

type AuthenticationPhase =
  | { state: 'authorizing' | 'synchronizing' | 'succeeded' }
  | { state: 'failed'; error: string };

interface AuthenticationAttempt {
  started: Promise<McpAuthenticationStart>;
  phase: AuthenticationPhase;
}

function hasGrant(state: AuthenticationPhase['state'] | undefined): boolean {
  return state === 'synchronizing' || state === 'succeeded';
}

function isPending(state: AuthenticationPhase['state']): boolean {
  return state === 'authorizing' || state === 'synchronizing';
}

export class McpAuthentication {
  private readonly attempts = new Map<string, AuthenticationAttempt>();

  getStatus(serverName: string, server: MCPServerConfig) {
    const phase = this.attempts.get(
      oauthRecoveryKey(serverName, server),
    )?.phase;
    switch (phase?.state) {
      case 'authorizing':
      case 'synchronizing':
        return { authenticationState: 'pending' as const };
      case 'succeeded':
        return { authenticationState: 'succeeded' as const };
      case 'failed':
        return {
          authenticationState: 'failed' as const,
          authenticationError: phase.error,
        };
      default:
        return {};
    }
  }

  start(
    serverName: string,
    server: MCPServerConfig,
    synchronize: (isCurrent: () => boolean) => Promise<void>,
  ): Promise<McpAuthenticationStart> {
    const key = oauthRecoveryKey(serverName, server);
    const current = this.attempts.get(key);
    if (current && isPending(current.phase.state)) return current.started;

    const { started, completed } = startMcpAuthentication(serverName, server);
    const attempt: AuthenticationAttempt = {
      started,
      phase: { state: 'authorizing' },
    };
    this.attempts.set(key, attempt);
    const isAuthorizing = () =>
      this.attempts.get(key) === attempt &&
      attempt.phase.state === 'authorizing';
    const fail = (error: unknown) => {
      if (!isAuthorizing()) return;
      attempt.phase = {
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
      debugLogger.warn(
        `MCP OAuth authentication failed for ${serverName}:`,
        error,
      );
    };
    void completed.then(async () => {
      if (!isAuthorizing()) return;
      const synchronizing = { state: 'synchronizing' as const };
      attempt.phase = synchronizing;
      const isCurrent = () =>
        this.attempts.get(key) === attempt && attempt.phase === synchronizing;
      try {
        await synchronize(isCurrent);
      } catch (error) {
        debugLogger.warn(
          `MCP OAuth authenticated for ${serverName}, but tool synchronization failed:`,
          error,
        );
      }
      if (isCurrent()) {
        attempt.phase = { state: 'succeeded' };
      }
    }, fail);
    return started;
  }

  async clear(
    serverName: string,
    server: MCPServerConfig,
    disconnect: () => Promise<void>,
  ): Promise<boolean> {
    const key = oauthRecoveryKey(serverName, server);
    const previous = this.attempts.get(key);
    const previousHadGrant = hasGrant(previous?.phase.state);
    const changed = await new MCPOAuthProvider(
      new MCPOAuthTokenStorage(),
    ).revokeAndClearCredentialsForEndpoint(
      serverName,
      server.oauth,
      server.httpUrl ?? server.url,
    );
    if (!changed) return false;

    // The issuer can finish revoking the old grant after a new login has saved.
    const current = this.attempts.get(key);
    if (
      hasGrant(current?.phase.state) &&
      (current !== previous || !previousHadGrant)
    ) {
      return true;
    }
    if (current?.phase.state === 'synchronizing') {
      current.phase = {
        state: 'failed',
        error: 'MCP OAuth authentication was cleared',
      };
    } else if (current && !isPending(current.phase.state)) {
      this.attempts.delete(key);
    }
    await disconnect();
    return true;
  }
}
