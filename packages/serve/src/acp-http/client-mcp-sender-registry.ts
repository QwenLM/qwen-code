/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reverse tool channel — parent-side sender registry + provider (issue #5626,
 * Phase 2).
 *
 * The daemon WS (parent process) holds a per-connection `ClientMcpRegistrar`
 * that carries `mcp_message` JSON-RPC frames down to the extension. But the
 * agent's `McpClientManager` — where the matching `sendSdkMcpMessage` binds —
 * runs in the `qwen --acp` CHILD process. The child reaches back up via the
 * `qwen/control/client_mcp/message` ext-method, which `BridgeClient.extMethod`
 * answers by looking up a sender for the named server.
 *
 * This module is the glue:
 *   - `ClientMcpSenderRegistry` is the process-scoped map `serverName →
 *     sendSdkMcpMessage` shared between the bridge (`clientMcpSender` option)
 *     and the WS provider (below). The serve layer creates ONE per daemon.
 *   - `createClientMcpServerProvider` builds the `ClientMcpServerProvider` the
 *     WS connection injects. On `mcp_register` it (1) records the WS
 *     registrar's `sendSdkMcpMessage` in the registry, then (2) asks the bridge
 *     to add an SDK-type runtime MCP server in the child. The child's manager
 *     spawns an `SdkControlClientTransport` whose `sendMcpMessage` is the
 *     session-scoped `client_mcp/message` ext-method — which the bridge routes
 *     back through the registry to the WS. Tool discovery happens entirely
 *     inside that handshake; the returned `toolCount` is what the child
 *     reported.
 *
 * Wire (full round-trip):
 *   extension --WS--> daemon: mcp_register{server}
 *   provider: registry.set(server, wsRegistrar.sendSdkMcpMessage)
 *   provider: bridge.addRuntimeMcpServer(server, {type:'sdk', __clientMcpOverWs}, clientId)
 *     -> parent->child ext: workspaceMcpRuntimeAdd
 *     -> child: addRuntimeMcpServer(sdk-type) -> SdkControlClientTransport
 *     -> child agent runs MCP initialize/tools/list:
 *          child: sendSdkMcpMessage(server, jsonrpc)
 *          -> child->parent ext: client_mcp/message{server, payload}
 *          -> BridgeClient.extMethod -> registry.get(server) -> wsRegistrar
 *          -> daemon --WS--> extension: mcp_message{id, server, payload}
 *          -> extension --WS--> daemon: mcp_message{id, payload: result}
 *          -> wsRegistrar.resolveMessage -> ext result -> child agent
 *     -> child returns toolCount -> provider acks `mcp_registered`
 */

import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { ClientMcpMessageSender } from '@qwen-code/acp-bridge/bridgeOptions';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  type ClientMcpOverWsRuntimeConfig,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { ClientMcpServerProvider } from './client-mcp-ws.js';

/** The `sendSdkMcpMessage`-shaped callback a WS connection registers. */
export type WsClientMcpSender = (
  serverName: string,
  message: JSONRPCMessage,
) => Promise<JSONRPCMessage>;

interface SessionSender {
  sender: (payload: unknown) => Promise<unknown>;
  owner: string;
  registration?: object;
  release?: () => void;
  firstParty?: boolean;
  pending?: boolean;
  detached?: boolean;
}

// Registration order, not reply order. At most one confirmed sender at
// the bottom, followed by outstanding adds. Discovery uses the newest.
type SessionRoute = SessionSender[];

function currentSender(route?: SessionRoute): SessionSender | undefined {
  const latest = route?.at(-1);
  return latest?.detached ? undefined : latest;
}

/**
 * Process-scoped registry mapping an advertised client-hosted MCP server name
 * to the WS connection's `sendSdkMcpMessage`. One instance per daemon, shared
 * by the bridge (read side, via {@link ClientMcpSenderRegistry.lookup}) and the
 * WS provider (write side).
 *
 * A name can be workspace-wide or shared by independent sessions, never
 * both at once. Within a scope, workspace senders are last-writer-wins and
 * session replacements keep their predecessors until admission settles.
 *
 * Each entry remembers its OWNER (the registering connection's stable client
 * id). `delete` is ownership-scoped: a disconnecting connection only removes
 * the entry if it still owns it. Otherwise connection A's teardown could delete
 * a same-named entry that connection B re-registered after A — silently
 * breaking B's live tools.
 */
export class ClientMcpSenderRegistry {
  private readonly senders = new Map<
    string,
    { sender: WsClientMcpSender; owner: string }
  >();
  private readonly sessionSenders = new Map<
    string,
    Map<string, SessionRoute>
  >();
  private readonly sessionScopedServerNames = new Set<string>();
  private readonly inFlight = new Map<
    string,
    { scope: 'workspace' | 'session'; count: number }
  >();

  /**
   * Record a server's WS sender, owned by `owner` (the registering
   * connection's stable client id). Idempotent; last writer wins and takes
   * ownership, so the new owner's `delete` is the one that takes effect.
   */
  set(serverName: string, sender: WsClientMcpSender, owner: string): void {
    this.senders.set(serverName, { sender, owner });
  }

  /**
   * Forget a server's WS sender — but only when `owner` still owns the entry.
   * Idempotent. The ownership guard stops a disconnecting connection from
   * clobbering an entry a later connection re-registered under the same name.
   */
  delete(serverName: string, owner: string): void {
    if (this.senders.get(serverName)?.owner === owner) {
      this.senders.delete(serverName);
    }
  }

  /** Whether `owner` currently owns the entry for `serverName`. */
  owns(serverName: string, owner: string): boolean {
    return this.senders.get(serverName)?.owner === owner;
  }

  // Workspace adds fan out to every session. The child keys tools by name,
  // so a mixed-scope add could redirect calls even during discovery. Keep
  // the scope reserved across superseded adds and queued name-based removes
  // even when there is no longer a sender to look up.
  tryReserveScope(
    serverName: string,
    sessionId?: string,
  ): (() => void) | undefined {
    const scope = sessionId === undefined ? 'workspace' : 'session';
    const active = this.inFlight.get(serverName) ?? { scope, count: 0 };
    const conflict =
      scope === 'workspace'
        ? this.sessionSenders.has(serverName)
        : this.senders.has(serverName);
    if (conflict || active.scope !== scope) return undefined;
    active.count++;
    this.inFlight.set(serverName, active);
    return () => {
      if (--active.count === 0) this.inFlight.delete(serverName);
    };
  }

  reserveScope(serverName: string, sessionId?: string): () => void {
    const release = this.tryReserveScope(serverName, sessionId);
    if (!release) {
      throw new Error(
        `client MCP server '${serverName}' is already in use in another scope`,
      );
    }
    return release;
  }

  setSession(
    serverName: string,
    sessionId: string,
    sender: (payload: unknown) => Promise<unknown>,
    owner: string,
    registration?: object,
    release?: () => void,
    options?: { firstParty?: boolean; pending?: boolean },
  ): void {
    let bySession = this.sessionSenders.get(serverName);
    const existing = bySession?.get(sessionId);
    if (currentSender(existing)?.firstParty && options?.firstParty !== true) {
      throw new Error(
        `client MCP server '${serverName}' is bound as a first-party runtime server and cannot be replaced`,
      );
    }
    if (!bySession) {
      bySession = new Map();
      this.sessionSenders.set(serverName, bySession);
    }
    const pending = options?.pending === true && registration !== undefined;
    const route = existing ?? [];
    if (!pending) {
      for (const entry of route.splice(0)) entry.release?.();
    }
    route.push({
      sender,
      owner,
      registration,
      release,
      firstParty: options?.firstParty,
      pending,
    });
    bySession.set(sessionId, route);
    this.sessionScopedServerNames.add(serverName);
  }

  settleSessionRegistration(
    serverName: string,
    sessionId: string,
    registration: object,
    outcome: 'accepted' | 'refused' | 'failed',
  ): 'accepted' | 'keep' | 'remove' {
    const route = this.sessionSenders.get(serverName)?.get(sessionId);
    // A later failure may have dropped the route before this add succeeded.
    // A workspace registration can now own the name in this session too.
    if (!route) {
      return outcome === 'accepted' && !this.senders.has(serverName)
        ? 'remove'
        : 'keep';
    }
    const index = route.findIndex(
      (entry) => entry.registration === registration && entry.pending,
    );
    if (index < 0) return 'keep';
    const candidate = route[index];

    // Only a refusal proves that earlier transports are still usable.
    // A newer add may still be pending when this reply arrives.
    if (outcome !== 'refused') {
      for (const prior of route.splice(0, index)) prior.release?.();
      if (
        outcome === 'accepted' &&
        !candidate.detached &&
        !route.some(
          (entry) => entry !== candidate && entry.owner === candidate.owner,
        )
      ) {
        candidate.pending = false;
        return 'accepted';
      }
    }
    route.splice(outcome === 'refused' ? index : 0, 1);
    candidate.release?.();
    if (route.length) return 'keep';
    this.dropRoute(serverName, sessionId);
    return 'remove';
  }

  ownsSession(serverName: string, sessionId: string, owner: string): boolean {
    return (
      currentSender(this.sessionSenders.get(serverName)?.get(sessionId))
        ?.owner === owner
    );
  }

  /** Whether any connection currently owns a sender route for the session. */
  hasSession(serverName: string, sessionId: string): boolean {
    return (
      currentSender(this.sessionSenders.get(serverName)?.get(sessionId)) !==
      undefined
    );
  }

  hasFirstPartySession(serverName: string, sessionId: string): boolean {
    return (
      currentSender(this.sessionSenders.get(serverName)?.get(sessionId))
        ?.firstParty === true
    );
  }

  deleteSession(
    serverName: string,
    sessionId: string,
    owner: string,
    registration?: object,
  ): boolean {
    return (
      this.releaseSessionRegistration(
        serverName,
        sessionId,
        owner,
        registration,
      ) === 'remove'
    );
  }

  releaseSessionRegistration(
    serverName: string,
    sessionId: string,
    owner: string,
    registration?: object,
  ): 'missing' | 'keep' | 'remove' {
    const route = this.sessionSenders.get(serverName)?.get(sessionId);
    if (!route) return 'missing';
    const index = route.findLastIndex(
      (entry) =>
        !entry.detached &&
        entry.owner === owner &&
        (registration === undefined || entry.registration === registration),
    );
    if (index < 0) return 'missing';
    const entry = route[index];
    entry.release?.();
    if (entry.pending) {
      // The child can already have replaced the old transport. Keep the
      // attempt until its reply, without forwarding to a disconnected peer
      // or removing the still-live predecessor by name.
      entry.detached = true;
      delete entry.release;
      return 'keep';
    }
    route.splice(index, 1);
    if (route.length) return 'keep';
    this.dropRoute(serverName, sessionId);
    return 'remove';
  }

  private dropRoute(serverName: string, sessionId: string): void {
    const bySession = this.sessionSenders.get(serverName)!;
    bySession.delete(sessionId);
    if (bySession.size === 0) {
      this.sessionSenders.delete(serverName);
      // Release the reservation too: keeping it would reject every later
      // workspace-wide registration of the name for the daemon's lifetime
      // while acking nothing, and the reservation's only purpose (blocking
      // cross-scope collisions) ends with the last session entry.
      this.sessionScopedServerNames.delete(serverName);
    }
  }

  /** Currently-registered server names (tests / accounting). */
  serverNames(): string[] {
    return [...this.senders.keys()];
  }

  /**
   * The {@link ClientMcpMessageSender} the bridge consumes. Returns a
   * `(payload) => Promise<payload>` bound to the named server, or `undefined`
   * when no client currently hosts it. The bridge passes a `JSONRPCMessage` as
   * `payload`; we keep the public type `unknown` to match the bridge's
   * SDK-free contract.
   */
  readonly lookup: ClientMcpMessageSender = (serverName: string) => {
    const entry = this.senders.get(serverName);
    const sessionEntries = this.sessionSenders.get(serverName);
    if (!entry && !sessionEntries) return undefined;
    return (payload, context) => {
      if (context?.sessionId) {
        const sessionEntry = currentSender(
          sessionEntries?.get(context.sessionId),
        );
        if (sessionEntry) return sessionEntry.sender(payload);
        if (this.sessionScopedServerNames.has(serverName)) {
          return Promise.reject(
            new Error(
              `No session-scoped MCP sender for '${serverName}' in session '${context.sessionId}'.`,
            ),
          );
        }
      }
      if (this.sessionScopedServerNames.has(serverName)) {
        return Promise.reject(
          new Error(
            `Session-scoped MCP server '${serverName}' requires a session context.`,
          ),
        );
      }
      if (!entry) {
        return Promise.reject(
          new Error(`No client MCP sender for '${serverName}'.`),
        );
      }
      return entry.sender(
        serverName,
        payload as JSONRPCMessage,
      ) as Promise<unknown>;
    };
  };
}

/**
 * Minimal slice of the bridge the provider needs: add / remove a runtime MCP
 * server in the live ACP child. Mirrors `HttpAcpBridge.addRuntimeMcpServer` /
 * `removeRuntimeMcpServer` so the provider stays decoupled from the full
 * bridge surface (and easy to fake in tests).
 */
export interface ClientMcpBridge {
  subscribeEvents?(
    sessionId: string,
    options: { signal: AbortSignal },
  ): AsyncIterable<unknown>;
  detachClient?(sessionId: string): Promise<void>;
  addRuntimeMcpServer(
    name: string,
    config: Record<string, unknown>,
    originatorClientId: string,
  ): Promise<
    | { toolCount: number; [k: string]: unknown }
    | { skipped: true; reason: string; [k: string]: unknown }
  >;
  removeRuntimeMcpServer(
    name: string,
    originatorClientId: string,
  ): Promise<unknown>;
  /**
   * Session-scoped twins of the two above: add/remove a runtime MCP server in
   * ONE live session, without touching workspace bootstrap state, sibling
   * sessions, or sessions created later.
   */
  addSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ): Promise<
    | { toolCount: number; [k: string]: unknown }
    | { skipped: true; reason: string; [k: string]: unknown }
  >;
  removeSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    originatorClientId?: string,
  ): Promise<unknown>;
}

async function removeClientMcpServer(
  registry: ClientMcpSenderRegistry,
  bridge: ClientMcpBridge,
  serverName: string,
  owner: string,
  sessionId?: string,
): Promise<void> {
  const release = registry.tryReserveScope(serverName, sessionId);
  // Never remove a name now in use by the other scope.
  if (!release) return;
  try {
    if (sessionId === undefined) {
      await bridge.removeRuntimeMcpServer(serverName, owner);
    } else {
      await bridge.removeSessionRuntimeMcpServer(sessionId, serverName, owner);
    }
  } catch {
    // Best effort when the bridge is already closed.
  } finally {
    release();
  }
}

/**
 * Register a client-hosted server into ONE live session. Mirrors the channel
 * worker's production sequence (`serve/channel-worker-group.ts`): record the
 * session sender, add the session-scoped runtime server, then confirm this
 * connection still owns the route.
 *
 * Session scope is what keeps a browser-connected filesystem (or any other
 * client-hosted capability) out of sibling sessions: the workspace-scoped add
 * fans out to every active session AND is copied onto every session created
 * later (`acp-integration/acpAgent.ts`), so a channel-driven or background
 * session would otherwise inherit tools that read the connecting user's
 * machine. `ClientMcpSenderRegistry.lookup` additionally hard-rejects a call
 * whose `context.sessionId` has no sender for a session-scoped name.
 */
async function registerSessionScopedClientMcpServer(
  registry: ClientMcpSenderRegistry,
  bridge: ClientMcpBridge,
  originatorClientId: string,
  serverName: string,
  sendSdkMcpMessage: WsClientMcpSender,
  sessionId: string,
  onSessionClosed?: () => void,
): Promise<{ toolCount: number }> {
  if (registry.hasFirstPartySession(serverName, sessionId)) {
    throw new Error(
      `client MCP server '${serverName}' is bound as a first-party runtime server and cannot be replaced`,
    );
  }
  // Identity of THIS registration attempt, so the rollback below cannot tear
  // down a newer registration of the same (server, session) on this
  // connection: register frames dispatch off-queue, so a slow add can reject
  // after a reconnect's register already re-installed the route.
  const registration = {};
  const controller = new AbortController();
  // A subscriber holds this live session without becoming a permission voter.
  // Keep the hold with the sender owner so supersession releases the old one.
  const events = bridge.subscribeEvents?.(sessionId, {
    signal: controller.signal,
  });
  registry.setSession(
    serverName,
    sessionId,
    (payload) =>
      sendSdkMcpMessage(
        serverName,
        payload as JSONRPCMessage,
      ) as Promise<unknown>,
    originatorClientId,
    registration,
    () => {
      controller.abort();
      void bridge.detachClient?.(sessionId).catch(() => {});
    },
    { pending: true },
  );
  const remove = () =>
    removeClientMcpServer(
      registry,
      bridge,
      serverName,
      originatorClientId,
      sessionId,
    );
  if (events) {
    void (async () => {
      let current = events;
      let sessionClosed = false;
      try {
        while (!controller.signal.aborted) {
          let evicted = false;
          for await (const event of current) {
            const type =
              event !== null && typeof event === 'object'
                ? (event as { type?: unknown }).type
                : undefined;
            if (type === 'session_closed') {
              sessionClosed = true;
              break;
            }
            if (type === 'client_evicted') evicted = true;
          }
          if (sessionClosed || controller.signal.aborted) break;
          if (!evicted) {
            sessionClosed = true;
            break;
          }
          let replacement: typeof current | undefined;
          try {
            replacement = bridge.subscribeEvents?.(sessionId, {
              signal: controller.signal,
            });
          } catch {
            sessionClosed = true;
            break;
          }
          if (!replacement) break;
          current = replacement;
        }
      } finally {
        if (sessionClosed && !controller.signal.aborted) {
          const action = registry.releaseSessionRegistration(
            serverName,
            sessionId,
            originatorClientId,
            registration,
          );
          // Each matching WS must forget the name, even with other adds in flight.
          if (action !== 'missing') onSessionClosed?.();
          if (action === 'remove') await remove();
        }
      }
    })().catch(() => {});
  }
  let skipped = false;
  let toolCount: number;
  try {
    const runtimeConfig: ClientMcpOverWsRuntimeConfig = {
      type: 'sdk',
      [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
      // The user connected this server on purpose, for this session. Left
      // deferred, its tools sit behind tool_search and the agent has to guess
      // their names before it can use the bridge at all. The daemon's
      // chrome-devtools registration sets the same flag for the same reason.
      alwaysLoadTools: true,
    };
    const result = await bridge.addSessionRuntimeMcpServer(
      sessionId,
      serverName,
      runtimeConfig,
      originatorClientId,
    );
    if ((result as { skipped?: boolean }).skipped) {
      skipped = true;
      throw new Error(
        `runtime MCP add skipped: ${(result as { reason?: string }).reason ?? 'unknown'}`,
      );
    }
    // Refuse to let a browser-hosted client shadow a server the user configured
    // in settings: the runtime overlay would otherwise reroute that server's
    // discovery and tool calls back through this WS client.
    if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
      throw new Error(
        `client MCP server '${serverName}' conflicts with a configured MCP server`,
      );
    }
    toolCount = (result as { toolCount: number }).toolCount;
  } catch (err) {
    const data = (
      err as {
        data?: {
          priorIntact?: unknown;
          errorKind?: unknown;
          restoredDynamic?: unknown;
        };
      }
    )?.data;
    // A restored non-SDK server needs no WS sender. Removing by name
    // would tear down the very server the child just recovered.
    const restoredDynamic = data?.restoredDynamic === true;
    const refused =
      skipped ||
      data?.priorIntact === true ||
      // Older ACP children only sent the error kind.
      (data?.priorIntact === undefined &&
        (data?.errorKind === 'invalid_config' ||
          data?.errorKind === 'mcp_budget_would_exceed'));
    const result = registry.settleSessionRegistration(
      serverName,
      sessionId,
      registration,
      refused && !restoredDynamic ? 'refused' : 'failed',
    );
    if (result === 'remove' && !restoredDynamic) await remove();
    throw err;
  }
  const result = registry.settleSessionRegistration(
    serverName,
    sessionId,
    registration,
    'accepted',
  );
  if (result === 'accepted') return { toolCount };
  // Removal is keyed by name and would also kill a surviving peer's server.
  if (result === 'remove') await remove();
  throw new Error(`client MCP registration for '${serverName}' was superseded`);
}

/**
 * Build the `ClientMcpServerProvider` the WS connection injects. Wires the
 * per-connection registrar's sender into the shared registry and drives the
 * child-side runtime MCP add/remove through the bridge.
 *
 * @param registry shared process-scoped sender registry (also passed to the
 *        bridge as `clientMcpSender`).
 * @param bridge the live ACP bridge (add/remove runtime MCP server).
 * @param originatorClientId stable client id for this WS connection — used as
 *        the runtime-MCP mutation originator (audit / event attribution).
 */
export function createClientMcpServerProvider(
  registry: ClientMcpSenderRegistry,
  bridge: ClientMcpBridge,
  originatorClientId: string,
): ClientMcpServerProvider {
  return {
    async registerClientMcpServer(
      serverName,
      sendSdkMcpMessage,
      scope,
      onSessionClosed,
    ) {
      const release = registry.reserveScope(serverName, scope?.sessionId);
      if (scope?.sessionId !== undefined) {
        return registerSessionScopedClientMcpServer(
          registry,
          bridge,
          originatorClientId,
          serverName,
          sendSdkMcpMessage,
          scope.sessionId,
          onSessionClosed,
        ).finally(release);
      }
      // Record the sender FIRST so the child's discovery handshake — which the
      // bridge add triggers synchronously — can route `client_mcp/message`
      // frames back to this WS. Owned by this connection's client id so a peer
      // re-registering the same name can't be deleted by our teardown.
      registry.set(serverName, sendSdkMcpMessage, originatorClientId);
      try {
        const runtimeConfig: ClientMcpOverWsRuntimeConfig = {
          // SDK-type so the child binds `SdkControlClientTransport`
          // (`isSdkMcpServerConfig`); the flag tells the child to KEEP the
          // type and bind `sendSdkMcpMessage` to the reverse ext-method.
          type: 'sdk',
          [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
        };
        const result = await bridge.addRuntimeMcpServer(
          serverName,
          runtimeConfig,
          originatorClientId,
        );
        if ((result as { skipped?: boolean }).skipped) {
          registry.delete(serverName, originatorClientId);
          throw new Error(
            `runtime MCP add skipped: ${(result as { reason?: string }).reason ?? 'unknown'}`,
          );
        }
        // Refuse to let a browser-hosted client shadow a server the user
        // configured in settings: the runtime overlay would otherwise reroute
        // that server's discovery and tool calls back through this WS client.
        // Roll back the child-side add (the catch below drops the sender route).
        if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
          await bridge
            .removeRuntimeMcpServer(serverName, originatorClientId)
            .catch(() => {});
          throw new Error(
            `client MCP server '${serverName}' conflicts with a configured MCP server`,
          );
        }
        return { toolCount: (result as { toolCount: number }).toolCount };
      } catch (err) {
        // Roll back the sender on any failure so a half-registered name can't
        // leak a dangling route.
        registry.delete(serverName, originatorClientId);
        throw err;
      } finally {
        release();
      }
    },
    async unregisterClientMcpServer(serverName, scope) {
      const sessionId = scope?.sessionId;
      if (sessionId !== undefined) {
        // A peer that re-registered this (server, session) owns the tools now.
        if (
          !registry.deleteSession(serverName, sessionId, originatorClientId)
        ) {
          return;
        }
      } else {
        if (!registry.owns(serverName, originatorClientId)) return;
        registry.delete(serverName, originatorClientId);
      }
      await removeClientMcpServer(
        registry,
        bridge,
        serverName,
        originatorClientId,
        sessionId,
      );
    },
  };
}
