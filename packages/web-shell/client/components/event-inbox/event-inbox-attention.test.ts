/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getSessionIdentity } from '../overview/overview-model';
import {
  deriveEventInboxAttentionCount,
  type EventInboxAttentionSession,
} from './event-inbox-attention';
import { makeEventInboxId } from './event-inbox-model';

function session(
  overrides: Partial<EventInboxAttentionSession> = {},
): EventInboxAttentionSession {
  return {
    sessionId: 'session-1',
    workspaceCwd: '/tmp/project',
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    ...overrides,
  };
}

describe('deriveEventInboxAttentionCount', () => {
  it('returns zero when there are no actionable signals', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [session(), session({ sessionId: 'session-2' })],
        ackMap: {},
      }),
    ).toBe(0);
  });

  it('counts blocking sessions and dedupes repeated identities', () => {
    const blocked = session({ isWaitingForPermission: true });
    expect(
      deriveEventInboxAttentionCount({
        sessions: [
          blocked,
          { ...blocked },
          session({
            sessionId: 'session-2',
            isWaitingForUserQuestion: true,
          }),
        ],
        ackMap: {},
      }),
    ).toBe(2);
  });

  it('counts unacknowledged turn errors and skips acknowledged fingerprints', () => {
    const error = session({
      sessionId: 'error-session',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    const ackId = makeEventInboxId(getSessionIdentity(error), 'turn_errored');
    expect(
      deriveEventInboxAttentionCount({ sessions: [error], ackMap: {} }),
    ).toBe(1);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [error],
        ackMap: {
          [ackId]: {
            fingerprint: `err:${error.updatedAt}`,
            ackedAt: 1,
          },
        },
      }),
    ).toBe(0);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [error],
        ackMap: {
          [ackId]: { fingerprint: 'err:stale', ackedAt: 1 },
        },
      }),
    ).toBe(1);
  });

  it('adds daemon issues and PR watches needing human decisions', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [session({ isWaitingForUserQuestion: true })],
        daemonIssueCount: 2,
        prWatchNeedsHumanCount: 3,
        ackMap: {},
      }),
    ).toBe(6);
  });

  it('ignores completed and running-only sessions', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [
          session({ sessionId: 'done' }),
          session({ sessionId: 'running' }),
        ],
        ackMap: {},
      }),
    ).toBe(0);
  });
});
