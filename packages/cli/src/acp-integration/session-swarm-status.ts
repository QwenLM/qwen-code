/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { readSwarmSnapshot } from '@qwen-code/qwen-code-core/agents/swarm/swarm-store.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionSwarmQuery,
  type ServeSessionSwarmSnapshotResponse,
  type ServeSessionSwarmStatus,
} from '@qwen-code/acp-bridge/status';
import type { Session } from './session/Session.js';

const MAX_SWARM_ID_LENGTH = 128;
const MAX_ETAG_LENGTH = 256;
const MAX_ROSTER_KEY_LENGTH = 256;
// eslint-disable-next-line no-control-regex -- rejecting C0 control chars
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

function isValidSwarmId(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_SWARM_ID_LENGTH &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !/[/\\]/.test(trimmed) &&
    !CONTROL_CHAR_REGEX.test(trimmed)
  );
}

/**
 * Handles `qwen/status/session/swarm` on the ACP child.
 *
 * Strictly read-only: queries live in-memory `SwarmManager.getSnapshot()` when
 * the requested swarm is active in this session, otherwise reads persisted
 * state via `readSwarmSnapshot()`. Neither path mutates `lastReadSeq`,
 * `lastNudgedSeq`, or `waitSince`.
 */
export async function handleSessionSwarmStatusExtMethod(
  params: Record<string, unknown>,
  sessionOrThrow: (sessionId: string) => Session,
): Promise<ServeSessionSwarmStatus> {
  const sessionId = params['sessionId'];
  const rawSwarmId = params['swarmId'];
  const rawSinceSeq = params['sinceSeq'];
  const rawEtag = params['etag'];
  const rawRosterKey = params['rosterKey'];

  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (
    rawSwarmId !== undefined &&
    (typeof rawSwarmId !== 'string' || !isValidSwarmId(rawSwarmId))
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid swarmId parameter');
  }
  if (
    rawSinceSeq !== undefined &&
    (typeof rawSinceSeq !== 'number' ||
      !Number.isSafeInteger(rawSinceSeq) ||
      rawSinceSeq < 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid sinceSeq parameter');
  }
  if (
    rawEtag !== undefined &&
    (typeof rawEtag !== 'string' ||
      rawEtag.trim().length === 0 ||
      rawEtag.length > MAX_ETAG_LENGTH ||
      CONTROL_CHAR_REGEX.test(rawEtag))
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid etag parameter');
  }
  if (
    rawRosterKey !== undefined &&
    (typeof rawRosterKey !== 'string' ||
      rawRosterKey.trim().length === 0 ||
      rawRosterKey.length > MAX_ROSTER_KEY_LENGTH ||
      CONTROL_CHAR_REGEX.test(rawRosterKey))
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid rosterKey parameter');
  }

  const query: ServeSessionSwarmQuery = {
    ...(rawSwarmId !== undefined ? { swarmId: rawSwarmId.trim() } : {}),
    ...(rawSinceSeq !== undefined ? { sinceSeq: rawSinceSeq } : {}),
    ...(rawEtag !== undefined ? { etag: rawEtag.trim() } : {}),
    ...(rawRosterKey !== undefined ? { rosterKey: rawRosterKey.trim() } : {}),
  };

  const session = sessionOrThrow(sessionId);
  const config = session.getConfig();
  const manager = config.getSwarmManager?.() ?? null;

  let snapshot: ServeSessionSwarmSnapshotResponse;
  if (
    manager &&
    (query.swarmId === undefined || manager.getSwarmId() === query.swarmId)
  ) {
    snapshot = (await manager.getSnapshot(
      query,
    )) as ServeSessionSwarmSnapshotResponse;
  } else {
    snapshot = (await readSwarmSnapshot(
      config.getSessionId(),
      query,
    )) as ServeSessionSwarmSnapshotResponse;
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    snapshot,
  };
}
