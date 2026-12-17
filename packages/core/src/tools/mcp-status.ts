/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Enum representing the connection status of an MCP server
 */
export enum MCPServerStatus {
  /** Server is disconnected or experiencing errors */
  DISCONNECTED = 'disconnected',
  /** Server is in the process of connecting */
  CONNECTING = 'connecting',
  /** Server is connected and ready to use */
  CONNECTED = 'connected',
}

/**
 * Map to track the status of each MCP server within the core package
 */
const serverStatuses: Map<string, MCPServerStatus> = new Map();

/**
 * The most recent connect/discovery failure message per server. Discovery is
 * best-effort and swallows connect errors (logged only via `debugLogger`),
 * so the status enum alone cannot tell a consumer WHY a server is not
 * CONNECTED. Producers that fail a connect/discovery record the cause here;
 * consumers that observe a non-CONNECTED status (e.g. `qwen mcp reconnect`)
 * can read it back. Entries are dropped automatically when the server
 * reaches CONNECTED or is removed from the registry.
 */
const serverLastErrors: Map<string, string> = new Map();

/**
 * Record the most recent connect/discovery failure message for a server.
 */
export function recordMCPServerLastError(
  serverName: string,
  message: string,
): void {
  serverLastErrors.set(serverName, message);
}

/**
 * The most recently recorded connect/discovery failure message for a server,
 * or `undefined` when nothing is recorded (never failed, last attempt
 * succeeded, or the server was removed from the registry).
 */
export function getMCPServerLastError(serverName: string): string | undefined {
  return serverLastErrors.get(serverName);
}

/**
 * Servers whose owner is tearing them down on purpose: operator Disconnect,
 * Clear OAuth, `disableMcpServer`, pool eviction, session shutdown. A
 * deliberate teardown and abort damage both write `CONNECTED -> DISCONNECTED`,
 * so the transition alone cannot tell them apart; the owner records the
 * intent here BEFORE it starts closing the transport, and abort recovery
 * reads it back to stay out of the way. Cleared by `updateMCPServerStatus`
 * when the server next reaches `CONNECTED`, and by `removeMCPServerStatus`
 * when it leaves the registry, so the marker never outlives the teardown it
 * describes.
 */
const deliberateTeardownServers: Set<string> = new Set();

/**
 * Record that `serverName` is being torn down on purpose. Call this before
 * the transport actually closes: an abort repair that runs inside the status
 * notification otherwise sees the transition as unrequested damage. The
 * marker is dropped inside `updateMCPServerStatus` once the server reaches
 * `CONNECTED` again, and in `removeMCPServerStatus` when it leaves the
 * registry, so it never outlives the teardown it describes.
 */
export function markMCPServerTeardownIntent(serverName: string): void {
  deliberateTeardownServers.add(serverName);
}

/**
 * Transport generation of each connection marker, bumped every time that
 * marker reports `CONNECTED`. A marker can be reused across transport
 * lifetimes, so the generation tells the lifetime an invocation started in
 * apart from the one now live.
 */
const connectionGenerations: WeakMap<object, number> = new WeakMap();

/** The last generation of a connection that its owner stopped on purpose. */
const stoppedThroughGenerations: WeakMap<object, number> = new WeakMap();

/**
 * The transport generation `connection` is on, or 0 before its first
 * `CONNECTED`. An invocation captures this when it starts so a late rejection
 * can be attributed to the lifetime that actually produced it.
 */
export function getMCPConnectionGeneration(connection: object): number {
  return connectionGenerations.get(connection) ?? 0;
}

/**
 * Record that `connection` is being torn down on purpose by its owner. The
 * stop is filed against the generation live at this moment, so a later
 * `CONNECTED` on the same client starts a fresh lifetime that is repairable
 * again while pending work from the stopped one stays stopped.
 *
 * Only the newest stopped generation is kept. Generations only move forward,
 * so a single cutoff answers for every older one — and those older stops have
 * to keep answering: a call pending in g1 can outlive a g2 and a g3 on the
 * same client, and forgetting its stop would repair a cancelled invocation.
 */
export function markMCPConnectionTeardownIntent(connection: object): void {
  const generation = getMCPConnectionGeneration(connection);
  const stopped = stoppedThroughGenerations.get(connection);
  if (stopped === undefined || generation > stopped) {
    stoppedThroughGenerations.set(connection, generation);
  }
}

/**
 * Whether the transport `connection` was on at `generation` was stopped on
 * purpose. Defaults to the current generation. Passing the generation
 * captured at invocation start keeps a late rejection from a stopped old
 * lifetime suppressed after the connection has reconnected — the marker
 * alone cannot, because a restart keeps the same `Client`.
 */
export function isMCPConnectionTeardownIntent(
  connection: object,
  generation: number = getMCPConnectionGeneration(connection),
): boolean {
  const stopped = stoppedThroughGenerations.get(connection);
  return stopped !== undefined && generation <= stopped;
}

/** Whether `serverName` is currently being torn down on purpose. */
export function isMCPServerTeardownIntent(serverName: string): boolean {
  return deliberateTeardownServers.has(serverName);
}

/**
 * Per-connection status, keyed by the SDK `Client` instance that owns the
 * transport. The name-keyed registry above cannot tell two live connections
 * for the same server name apart — the pool intentionally keeps one entry per
 * `serverName + fingerprint` — so an abort repair reading only the name would
 * attribute a sibling connection's drop to the invocation that armed it.
 */
const connectionStatuses: WeakMap<object, MCPServerStatus> = new WeakMap();
const connectionStatusListeners = new WeakMap<
  object,
  Set<(status: MCPServerStatus) => void>
>();

// A failed pooled connection can affect sessions that made no cancelled call.
// The pool records weakly-owned recovery callbacks before detaching its views;
// they are invoked only if an abort repair actually observes this failure.
const pooledAbortRecoveries = new WeakMap<object, () => Promise<void>>();

export function rememberPooledAbortRecovery(
  connection: object,
  recover: () => Promise<void>,
): void {
  let pending: Promise<void> | undefined;
  pooledAbortRecoveries.set(connection, () => {
    pending ??= Promise.resolve().then(recover);
    return pending;
  });
}

export function recoverPooledSessionsAfterAbort(
  connection: object,
): Promise<void> | undefined {
  return pooledAbortRecoveries.get(connection)?.();
}

/** Observe one connection independently of other servers with the same name. */
export function subscribeMCPConnectionStatus(
  connection: object,
  listener: (status: MCPServerStatus) => void,
): () => void {
  const listeners = connectionStatusListeners.get(connection) ?? new Set();
  connectionStatusListeners.set(connection, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (
      listeners.size === 0 &&
      connectionStatusListeners.get(connection) === listeners
    ) {
      connectionStatusListeners.delete(connection);
    }
  };
}

/**
 * Record the status of one connection. Its owner writes this even for an
 * agent-scoped client that does not publish a name-keyed status, so consumers
 * holding the client can observe their own connection rather than a sibling.
 */
export function recordMCPConnectionStatus(
  connection: object,
  status: MCPServerStatus,
): void {
  connectionStatuses.set(connection, status);
  if (status === MCPServerStatus.CONNECTED) {
    pooledAbortRecoveries.delete(connection);
    // A reachable connection is a new transport lifetime on the same client:
    // bump it so the stop recorded against the old one no longer vetoes
    // repair. Stops filed against older generations stay, because a call
    // pending in one of them can still reject later and must stay cancelled.
    const generation = getMCPConnectionGeneration(connection) + 1;
    connectionGenerations.set(connection, generation);
  }
  for (const listener of [
    ...(connectionStatusListeners.get(connection) ?? []),
  ]) {
    listener(status);
  }
}

/**
 * The most recent status recorded for `connection`, or `undefined` when the
 * connection is not tracked (legacy single-connection paths).
 */
export function getMCPConnectionStatus(
  connection: object | undefined,
): MCPServerStatus | undefined {
  if (!connection) return undefined;
  return connectionStatuses.get(connection);
}

/**
 * Event listeners for MCP server status changes.
 * `status` is `undefined` when the server has been removed from the registry
 * (e.g. disabled via `/mcp`), so consumers can drop it from their snapshots
 * rather than continue to count it as `DISCONNECTED`.
 */
type StatusChangeListener = (
  serverName: string,
  status: MCPServerStatus | undefined,
) => void;
const statusChangeListeners: StatusChangeListener[] = [];

/**
 * Add a listener for MCP server status changes
 */
export function addMCPStatusChangeListener(
  listener: StatusChangeListener,
): void {
  statusChangeListeners.push(listener);
}

/**
 * Remove a listener for MCP server status changes
 */
export function removeMCPStatusChangeListener(
  listener: StatusChangeListener,
): void {
  const index = statusChangeListeners.indexOf(listener);
  if (index !== -1) {
    statusChangeListeners.splice(index, 1);
  }
}

/**
 * Update the status of an MCP server
 */
export function updateMCPServerStatus(
  serverName: string,
  status: MCPServerStatus,
): void {
  serverStatuses.set(serverName, status);
  if (status === MCPServerStatus.CONNECTED) {
    // A live connection invalidates any previously recorded failure cause;
    // keeping it would let a stale error shadow a recovered server.
    serverLastErrors.delete(serverName);
    // Same for a teardown marker: a server that answers again is not being
    // torn down, so a repair listener must not skip its next real drop.
    deliberateTeardownServers.delete(serverName);
  }
  // Snapshot the listener list so a listener that detaches itself (or
  // attaches a new one) during dispatch doesn't mutate the array we're
  // iterating.
  for (const listener of [...statusChangeListeners]) {
    listener(serverName, status);
  }
}

/**
 * Remove an MCP server from the status registry and notify listeners.
 * Used when a server is disabled or removed from configuration so it no
 * longer shows up in the Footer's MCP health pill as offline.
 */
export function removeMCPServerStatus(serverName: string): void {
  serverLastErrors.delete(serverName);
  deliberateTeardownServers.delete(serverName);
  if (!serverStatuses.has(serverName)) {
    return;
  }
  serverStatuses.delete(serverName);
  for (const listener of [...statusChangeListeners]) {
    listener(serverName, undefined);
  }
}

/**
 * Get the current status of an MCP server
 */
export function getMCPServerStatus(serverName: string): MCPServerStatus {
  return serverStatuses.get(serverName) || MCPServerStatus.DISCONNECTED;
}

/**
 * Get all MCP server statuses
 */
export function getAllMCPServerStatuses(): Map<string, MCPServerStatus> {
  return new Map(serverStatuses);
}
