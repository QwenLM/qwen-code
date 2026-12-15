/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';

// ---------------------------------------------------------------------------
// JSON-RPC notification shape
// ---------------------------------------------------------------------------

/**
 * A JSON-RPC 2.0 notification (no `id` field). ACP transports receive
 * these on the wire and must convert them to `DaemonEvent`.
 */
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// AcpEventDenormalizer
// ---------------------------------------------------------------------------

/**
 * Monotonic id generator for ACP-sourced events. ACP notifications do
 * not carry a per-session monotonic id the way REST SSE frames do.
 * The denormalizer stamps a local monotonic id so the SDK's
 * `reduceDaemonSessionEvent` / `advanceLastEventId` contract is
 * satisfied. These ids are NOT compatible with the REST daemon's
 * `Last-Event-ID` replay — `AcpWsTransport.supportsReplay = false`
 * reflects this.
 */
let nextSyntheticId = 1;

/**
 * Convert an ACP JSON-RPC notification into a `DaemonEvent`.
 *
 * Mapping rules:
 *   - `session/update` notification → `DaemonEvent` with the `type`
 *     field read from `params.type`. The full `params` object becomes
 *     `data`.
 *   - `_qwen/notify` notification → `DaemonEvent` with `type` and
 *     `data` read from `params`.
 *   - Notifications with `method` matching a known daemon event type
 *     directly (e.g. `memory_changed`, `agent_changed`) are passed
 *     through with `params` as `data`.
 *
 * Returns `undefined` for notifications that don't map to any known
 * `DaemonEvent` shape (the caller silently drops them).
 */
export function denormalizeAcpNotification(
  notification: JsonRpcNotification,
): DaemonEvent | undefined {
  const params = notification.params ?? {};

  // Primary path: session/update carries the event payload inside
  // params.update.sessionUpdate.  The daemon's `translateEvent` sends:
  //   { method: "session/update", params: { sessionId, update: { sessionUpdate: "<type>", ...fields } } }
  // The `update` object (or `update.sessionUpdate` string for the type)
  // is the canonical event data.
  if (notification.method === 'session/update') {
    const rawUpdate = isRecord(params['update']) ? params['update'] : undefined;

    // New format (current daemon): type at update.sessionUpdate, data
    // is the update object itself.
    // Legacy format: type at params.type, data at params.data.
    const type = rawUpdate
      ? typeof rawUpdate['sessionUpdate'] === 'string'
        ? rawUpdate['sessionUpdate']
        : undefined
      : typeof params['type'] === 'string'
        ? params['type']
        : undefined;
    if (!type || type.length === 0) return undefined;

    // Both formats preserve the envelope sessionId in object payloads so
    // the WS transport's per-session filter (event.data.sessionId) works.
    // The legacy format uses params.data or falls back to params itself.
    let data: unknown;
    if (rawUpdate) {
      data = withEnvelopeSessionId(rawUpdate, params);
    } else {
      data = withEnvelopeSessionId(params['data'] ?? params, params);
    }

    // _meta may live inside the update object or at params level.
    const meta = rawUpdate
      ? isRecord(rawUpdate['_meta'])
        ? rawUpdate['_meta']
        : isRecord(params['_meta'])
          ? params['_meta']
          : undefined
      : isRecord(params['_meta'])
        ? params['_meta']
        : undefined;

    return {
      id: nextSyntheticId++,
      v: 1,
      type,
      data,
      _meta: meta,
      originatorClientId:
        typeof params['originatorClientId'] === 'string'
          ? params['originatorClientId']
          : undefined,
    };
  }

  // Extension path: _qwen/notify is a generic notification envelope. The
  // daemon's session-stream `translateEvent` stamps the event name under
  // `kind` (e.g. `state_resync_required`, `replay_complete`, `stream_error`),
  // while other producers use `type`. Accept either — preferring `type` — so a
  // `kind`-tagged notify isn't silently dropped (which would, e.g., starve the
  // SDK of the ring-overflow `state_resync_required` signal during a resume).
  if (notification.method === '_qwen/notify') {
    // Prefer a NON-EMPTY `type`; otherwise fall back to `kind`. An empty-string
    // `type` (e.g. a proxy that strips it to '') must not win over a valid
    // `kind` and drop the event on the length guard below — that would starve
    // the SDK of state_resync_required/replay_complete/stream_error on resume.
    const type =
      typeof params['type'] === 'string' && params['type'].length > 0
        ? params['type']
        : params['kind'];
    if (typeof type !== 'string' || type.length === 0) return undefined;
    let data: unknown = params['data'] ?? params;
    if (
      isRecord(params['data']) &&
      typeof params['sessionId'] === 'string' &&
      params['sessionId'].length > 0 &&
      // Approval changes carry the initiating session separately from the recipient.
      (typeof params['data']['sessionId'] !== 'string' ||
        (type === 'approval_mode_changed' &&
          typeof params['data']['originSessionId'] === 'string'))
    ) {
      data = { ...params['data'], sessionId: params['sessionId'] };
    }
    return {
      id: nextSyntheticId++,
      v: 1,
      type,
      data,
      _meta: isRecord(params['_meta']) ? params['_meta'] : undefined,
      originatorClientId:
        typeof params['originatorClientId'] === 'string'
          ? params['originatorClientId']
          : undefined,
    };
  }

  // Workspace events arrive as top-level methods matching the event
  // type name directly (e.g. `memory_changed`, `agent_changed`,
  // `auth_device_flow_started`).
  if (notification.method.includes('_') || notification.method.includes('/')) {
    // Extract the event type: for `namespace/event` use the event
    // part; for `snake_case` names use the full method.
    const type = notification.method.includes('/')
      ? notification.method.split('/').pop()!
      : notification.method;

    return {
      id: nextSyntheticId++,
      v: 1,
      type,
      data: params,
      _meta: isRecord(params['_meta']) ? params['_meta'] : undefined,
      originatorClientId:
        typeof params['originatorClientId'] === 'string'
          ? params['originatorClientId']
          : undefined,
    };
  }

  return undefined;
}

/**
 * Allocate the next local monotonic synthetic event id for non-replayable
 * ACP transports (such as WebSocket).
 */
export function allocateSyntheticEventId(): number {
  return nextSyntheticId++;
}

/**
 * Map a `session/request_permission` JSON-RPC request to a `permission_request`
 * DaemonEvent, mirroring the REST surface so consumers handle it identically.
 * The agent-stamped `requestId` (in `_meta.qwen.requestId`) is the correlator
 * the eventual vote must echo. Returns `undefined` if it cannot be read.
 */
export function permissionRequestToEvent(
  msg: Record<string, unknown>,
  busId: number | undefined,
): DaemonEvent | undefined {
  const params = isRecord(msg['params']) ? msg['params'] : {};
  const meta = isRecord(params['_meta']) ? params['_meta'] : undefined;
  const qwenMeta = meta && isRecord(meta['qwen']) ? meta['qwen'] : undefined;
  const requestId =
    qwenMeta && typeof qwenMeta['requestId'] === 'string'
      ? qwenMeta['requestId']
      : undefined;
  if (!requestId) return undefined;
  return {
    id: busId,
    v: 1,
    type: 'permission_request',
    data: {
      requestId,
      sessionId:
        typeof params['sessionId'] === 'string'
          ? params['sessionId']
          : undefined,
      toolCall: params['toolCall'],
      options: params['options'],
    },
    _meta: meta,
  };
}

/**
 * Filter a mixed stream of ACP notifications, yielding only
 * `DaemonEvent`s for the specified session. Events without a
 * `sessionId` field in their data are considered workspace-scoped
 * and are always yielded (they fan out to all sessions).
 */
export function* filterEventsBySession(
  events: Iterable<DaemonEvent>,
  sessionId: string,
): Generator<DaemonEvent> {
  for (const event of events) {
    if (eventMatchesSession(event, sessionId)) {
      yield event;
    }
  }
}

/** Shared by the iterable filter and the live WebSocket listener. @internal */
export function eventMatchesSession(
  event: DaemonEvent,
  sessionId: string,
): boolean {
  const eventSessionId = isRecord(event.data)
    ? event.data['sessionId']
    : undefined;
  return (
    typeof eventSessionId !== 'string' ||
    eventSessionId.length === 0 ||
    eventSessionId === sessionId
  );
}

/**
 * Reset the synthetic id counter. Exposed for testing only.
 * @internal
 */
export function _resetSyntheticIdCounter(): void {
  nextSyntheticId = 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function withEnvelopeSessionId(
  data: unknown,
  params: Record<string, unknown>,
): unknown {
  return isRecord(data) && typeof params['sessionId'] === 'string'
    ? { ...data, sessionId: params['sessionId'] }
    : data;
}
