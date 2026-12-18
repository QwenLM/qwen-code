import type { Page, Route } from '@playwright/test';
import { getPlaywrightBaseURL } from './mockDaemon';

export interface TurnIndexMock {
  sessionId: string;
  totalTurns: number;
  /** The record id of the prompt that starts a turn. */
  turnId: (ordinal: number) => string;
  label: (ordinal: number) => string;
  snapshot?: string;
}

/** The daemon's `SESSION_TRANSCRIPT_DEFAULT_LIMIT` and `SESSION_TRANSCRIPT_MAX_LIMIT`. */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/**
 * Answers a `/turn-index` request the way the daemon route does: the newest
 * page when no `start` is given, the daemon's default page size when no
 * `limit` is given, a 400 for a `limit` that is not an integer from 1 to 500,
 * and a 400 for a `start` without the `snapshot` of the page it continues.
 */
export function fulfillTurnIndex(
  route: Pick<Route, 'fulfill'>,
  url: URL,
  mock: TurnIndexMock,
) {
  const limits = url.searchParams.getAll('limit');
  const rawLimit = limits[0];
  if (
    limits.length > 1 ||
    (rawLimit !== undefined && !/^\d+$/.test(rawLimit))
  ) {
    return route.fulfill({
      status: 400,
      json: { error: '`limit` must be a positive integer' },
    });
  }
  const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
  if (limit < 1 || limit > MAX_LIMIT) {
    return route.fulfill({
      status: 400,
      json: { error: `\`limit\` must be between 1 and ${MAX_LIMIT}` },
    });
  }
  const snapshots = url.searchParams.getAll('snapshot');
  const snapshot = snapshots[0];
  if (snapshots.length > 1 || (snapshot !== undefined && !snapshot.trim())) {
    return route.fulfill({
      status: 400,
      json: { error: '`snapshot` must be a non-empty string' },
    });
  }
  if (snapshot && new TextEncoder().encode(snapshot).length > 64 * 1024) {
    return route.fulfill({
      status: 400,
      json: { error: '`snapshot` exceeds the maximum size' },
    });
  }
  const starts = url.searchParams.getAll('start');
  const rawStart = starts[0];
  if (
    starts.length > 1 ||
    (rawStart !== undefined && !/^\d+$/.test(rawStart))
  ) {
    return route.fulfill({
      status: 400,
      json: { error: '`start` must be a non-negative integer' },
    });
  }
  const start =
    rawStart === undefined
      ? Math.max(0, mock.totalTurns - limit)
      : Number(rawStart);
  if (!Number.isSafeInteger(start)) {
    return route.fulfill({
      status: 400,
      json: { error: '`start` must be a non-negative safe integer' },
    });
  }
  if (rawStart !== undefined && snapshot === undefined) {
    return route.fulfill({
      status: 400,
      json: { error: '`start` requires `snapshot`' },
    });
  }
  if (start > mock.totalTurns) {
    return route.fulfill({
      status: 400,
      json: {
        error: 'Invalid transcript cursor',
        code: 'invalid_transcript_cursor',
        sessionId: mock.sessionId,
      },
    });
  }
  return route.fulfill({
    json: {
      v: 1,
      sessionId: mock.sessionId,
      snapshot: mock.snapshot ?? 'mock-snapshot',
      totalTurns: mock.totalTurns,
      start,
      turns: Array.from(
        { length: Math.min(limit, mock.totalTurns - start) },
        (_, index) => ({
          ordinal: start + index,
          turnId: mock.turnId(start + index),
          kind: 'prompt',
          label: mock.label(start + index),
        }),
      ),
    },
  });
}

/** Routes the mock daemon's `/turn-index` requests to `fulfillTurnIndex`. */
export function installTurnIndexRoute(
  page: Page,
  baseURL: string | undefined,
  mock: TurnIndexMock,
) {
  return page.route(`${baseURL ?? getPlaywrightBaseURL()}/**`, (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/turn-index')) return route.fallback();
    return fulfillTurnIndex(route, url, mock);
  });
}
