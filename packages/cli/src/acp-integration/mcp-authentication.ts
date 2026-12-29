/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  MCP_OAUTH_CLEAR_PARTIAL_MESSAGE,
  type WorkspaceMcpOAuthOutcome,
} from '@qwen-code/acp-protocol/child/families/mcp.js';
import {
  MCPOAuthProvider,
  OAUTH_AUTH_URL_EVENT,
  OAUTH_DISPLAY_MESSAGE_EVENT,
} from '@qwen-code/qwen-code-core/mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import {
  credentialsBindToConfiguredUrl,
  normalizeMcpEndpointUrl,
} from '@qwen-code/qwen-code-core/mcp/oauth-utils.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core/config/config.js';
import {
  isMcpOAuthRequired,
  oauthRecoveryKey,
} from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const MCP_OAUTH_START_TIMEOUT_MS = 30_000;
const debugLogger = createDebugLogger('ACP');

interface McpAuthenticationStart {
  authUrl: string;
  messages: string[];
}

export function workspaceMcpClearResponse(
  serverName: string,
  result: { changed: boolean; endpointId?: string },
  parent: { trusted: boolean; scoped: boolean },
) {
  return {
    serverName,
    action: 'clear-auth' as const,
    ok: true as const,
    changed: result.changed,
    // Null tells the parent no sibling work is needed, for example when a
    // newer login already replaced the grant that was cleared.
    ...(parent.scoped ? { oauthEndpointId: result.endpointId ?? null } : {}),
    ...(parent.trusted && !parent.scoped && result.endpointId
      ? { messages: [MCP_OAUTH_CLEAR_PARTIAL_MESSAGE] }
      : {}),
  };
}

function startMcpAuthentication(
  serverName: string,
  server: MCPServerConfig,
  signal: AbortSignal,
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
      signal,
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
  id: string;
  endpointId?: string;
  controller: AbortController;
  started: Promise<McpAuthenticationStart>;
  phase: AuthenticationPhase;
}

export function mcpEndpointId(
  server: Pick<MCPServerConfig, 'httpUrl' | 'url'>,
): string | undefined {
  const endpoint = normalizeMcpEndpointUrl(server.httpUrl ?? server.url);
  return endpoint
    ? createHash('sha256').update(endpoint).digest('hex')
    : undefined;
}

export function checkMcpOAuthChange(
  serverName: string,
  endpointId: string,
  operation: 'discover' | 'disconnect',
  isCurrent: () => boolean = () => true,
): () => Promise<boolean> {
  const storage = new MCPOAuthTokenStorage();
  return async () => {
    if (!isCurrent()) return false;
    const credential = await storage.getSavedCredentials(serverName);
    const matchesEndpoint =
      mcpEndpointId({ httpUrl: credential?.mcpServerUrl }) === endpointId;
    // The notification can arrive after another workspace saved or cleared this grant.
    return isCurrent() && matchesEndpoint === (operation === 'discover');
  };
}

export async function requiresMcpLogin(
  serverName: string,
  server: MCPServerConfig,
): Promise<boolean> {
  if (isMcpOAuthRequired(serverName, server)) return true;
  if (server.oauth?.enabled !== true) return false;
  try {
    const credentials = await new MCPOAuthTokenStorage().getCredentials(
      serverName,
    );
    return !credentials || !credentialsBindToConfiguredUrl(credentials, server);
  } catch {
    // A token-storage read failure is not proof that authentication is
    // required; let reconnect surface the underlying connection error.
    return false;
  }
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

  getOutcomes(ids: readonly unknown[]): WorkspaceMcpOAuthOutcome[] {
    return [...this.attempts.values()]
      .filter((attempt) => ids.includes(attempt.id))
      .map(({ id, endpointId, phase }) => ({
        id,
        state:
          phase.state === 'failed' || phase.state === 'succeeded'
            ? phase.state
            : 'pending',
        ...(phase.state === 'succeeded' && endpointId ? { endpointId } : {}),
      }));
  }

  start(
    serverName: string,
    server: MCPServerConfig,
    synchronize: (isCurrent: () => boolean) => Promise<void>,
  ): { id: string; started: Promise<McpAuthenticationStart> } {
    const key = oauthRecoveryKey(serverName, server);
    const current = this.attempts.get(key);
    if (current && isPending(current.phase.state)) return current;

    // A timed-out start can still finish until it is replaced.
    current?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const { started, completed } = startMcpAuthentication(
      serverName,
      server,
      signal,
    );
    const attempt: AuthenticationAttempt = {
      id: randomUUID(),
      endpointId: mcpEndpointId(server),
      controller,
      started,
      phase: { state: 'authorizing' },
    };
    this.attempts.set(key, attempt);
    const fail = (error: unknown) => {
      if (signal.aborted || attempt.phase.state !== 'authorizing') return;
      attempt.phase = {
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
      debugLogger.warn(
        `MCP OAuth authentication failed for ${serverName}:`,
        error,
      );
    };
    // Without this, a start that timed out would answer every later login.
    void started.catch(fail);
    void completed.then(async () => {
      if (signal.aborted) return;
      const synchronizing = { state: 'synchronizing' as const };
      attempt.phase = synchronizing;
      const isCurrent = () =>
        !signal.aborted && attempt.phase === synchronizing;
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
    return attempt;
  }

  async clear(
    serverName: string,
    server: MCPServerConfig,
    disconnect: () => Promise<void>,
  ): Promise<{ changed: boolean; endpointId?: string }> {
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
    if (!changed) return { changed };

    // The issuer can finish revoking the old grant after a new login has saved.
    const current = this.attempts.get(key);
    if (
      hasGrant(current?.phase.state) &&
      (current !== previous || !previousHadGrant)
    ) {
      return { changed };
    }
    if (current && current === previous) {
      if (current.phase.state === 'synchronizing') {
        current.phase = {
          state: 'failed',
          error: 'MCP OAuth authentication was cleared',
        };
      } else if (!isPending(current.phase.state)) {
        current.controller.abort();
        this.attempts.delete(key);
      }
    }
    await disconnect();
    return { changed, endpointId: mcpEndpointId(server) };
  }
}
