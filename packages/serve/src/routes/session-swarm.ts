/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response } from 'express';
import { readSwarmSnapshot } from '@qwen-code/qwen-code-core/agents/swarm/swarm-store.js';
import type { ServeSessionSwarmQuery } from '@qwen-code/acp-bridge/status';
import type { WorkspaceRuntime } from '../workspace-registry.js';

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

function parseSwarmQuery(
  req: Request,
): ({ ok: true } & ServeSessionSwarmQuery) | { ok: false } {
  const rawSwarmId = req.query['swarmId'];
  const rawSinceSeq = req.query['sinceSeq'];
  const rawEtag = req.query['etag'];
  const rawRosterKey = req.query['rosterKey'];

  let swarmId: string | undefined;
  if (rawSwarmId !== undefined) {
    if (typeof rawSwarmId !== 'string' || !isValidSwarmId(rawSwarmId)) {
      return { ok: false };
    }
    swarmId = rawSwarmId.trim();
  }

  let sinceSeq: number | undefined;
  if (rawSinceSeq !== undefined) {
    if (
      typeof rawSinceSeq !== 'string' ||
      !/^(?:0|[1-9]\d*)$/.test(rawSinceSeq)
    ) {
      return { ok: false };
    }
    const parsed = Number(rawSinceSeq);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { ok: false };
    }
    sinceSeq = parsed;
  }

  let etag: string | undefined;
  if (rawEtag !== undefined) {
    if (
      typeof rawEtag !== 'string' ||
      rawEtag.trim().length === 0 ||
      rawEtag.length > MAX_ETAG_LENGTH ||
      CONTROL_CHAR_REGEX.test(rawEtag)
    ) {
      return { ok: false };
    }
    etag = rawEtag.trim();
  }

  let rosterKey: string | undefined;
  if (rawRosterKey !== undefined) {
    if (
      typeof rawRosterKey !== 'string' ||
      rawRosterKey.trim().length === 0 ||
      rawRosterKey.length > MAX_ROSTER_KEY_LENGTH ||
      CONTROL_CHAR_REGEX.test(rawRosterKey)
    ) {
      return { ok: false };
    }
    rosterKey = rawRosterKey.trim();
  }

  return {
    ok: true,
    ...(swarmId !== undefined ? { swarmId } : {}),
    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    ...(etag !== undefined ? { etag } : {}),
    ...(rosterKey !== undefined ? { rosterKey } : {}),
  };
}

export async function handleGetSessionSwarm(
  req: Request,
  res: Response,
  sessionId: string,
  runtime: WorkspaceRuntime,
): Promise<void> {
  const parsed = parseSwarmQuery(req);
  if (!parsed.ok) {
    res.status(400).json({
      error: 'Invalid swarm query parameters',
      code: 'invalid_swarm_query',
    });
    return;
  }

  // Verify the session is owned by this runtime (fail closed; never fall back
  // to the primary runtime).
  runtime.bridge.getSessionSummary(sessionId);

  const query: ServeSessionSwarmQuery = {
    ...(parsed.swarmId !== undefined ? { swarmId: parsed.swarmId } : {}),
    ...(parsed.sinceSeq !== undefined ? { sinceSeq: parsed.sinceSeq } : {}),
    ...(parsed.etag !== undefined ? { etag: parsed.etag } : {}),
    ...(parsed.rosterKey !== undefined ? { rosterKey: parsed.rosterKey } : {}),
  };

  if (typeof runtime.bridge.getSessionSwarmStatus === 'function') {
    try {
      const live = await runtime.bridge.getSessionSwarmStatus(sessionId, query);
      res.status(200).json(live.snapshot);
      return;
    } catch {
      // Fall back to persisted Swarm files on disk when the ACP child does not
      // implement `qwen/status/session/swarm` or is temporarily unavailable.
    }
  }

  const fallback = await readSwarmSnapshot(sessionId, query);
  res.status(200).json(fallback);
}
