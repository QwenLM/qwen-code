/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type {
  ServeSessionStatsStatus,
  ServeSessionTasksStatus,
} from '@qwen-code/acp-bridge/status';
import { matchesIfNoneMatch } from './if-none-match.js';

type TaskWithOptionalTiming = {
  endTime?: number;
  runtimeMs?: number;
};

export type SessionTasksConditionalPayload = ServeSessionTasksStatus & {
  subSessions?: readonly TaskWithOptionalTiming[];
};

function stripVolatileRuntime<T extends TaskWithOptionalTiming>(
  item: T,
): Omit<T, 'runtimeMs'> | T {
  if (item.endTime !== undefined) {
    return item;
  }
  const { runtimeMs: _runtimeMs, ...stable } = item;
  return stable;
}

function weakDigestEtag(prefix: string, stablePayload: unknown): string {
  const hash = createHash('sha256')
    .update(JSON.stringify(stablePayload))
    .digest('base64url')
    .slice(0, 22);
  return `W/"${prefix}-${hash}"`;
}

export function computeSessionStatsEtag(
  stats: ServeSessionStatsStatus,
): string {
  const { durationMs: _durationMs, ...stable } = stats;
  return weakDigestEtag('ss', stable);
}

export function computeSessionTasksEtag(
  payload: SessionTasksConditionalPayload,
): string {
  const { now: _now, tasks, subSessions, ...rest } = payload;
  const stable = {
    ...rest,
    // Running task runtimeMs participates in the validator: a 304 must not
    // replay a frozen baseline to a freshly mounted elapsed-time view.
    tasks,
    ...(subSessions !== undefined
      ? { subSessions: subSessions.map(stripVolatileRuntime) }
      : {}),
  };
  return weakDigestEtag('st', stable);
}

function sendConditionalJson(
  req: Request,
  res: Response,
  etag: string,
  body: unknown,
): void {
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  if (matchesIfNoneMatch(req.header('if-none-match'), etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).json(body);
}

export function sendSessionStatsConditional(
  req: Request,
  res: Response,
  stats: ServeSessionStatsStatus,
): void {
  sendConditionalJson(req, res, computeSessionStatsEtag(stats), stats);
}

export function sendSessionTasksConditional(
  req: Request,
  res: Response,
  payload: SessionTasksConditionalPayload,
): void {
  sendConditionalJson(req, res, computeSessionTasksEtag(payload), payload);
}
