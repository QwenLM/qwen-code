/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  hashLiveSessions,
  projectListSummary,
} from './session-list-live-fingerprint.js';

const bridge = {} as AcpSessionBridge;

function summary(
  sessionId: string,
  extra: Record<string, unknown> = {},
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/project',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:01:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    ...extra,
  };
}

function fingerprint(sessions: readonly BridgeSessionSummary[]): string {
  return hashLiveSessions(bridge, sessions, true, false, 'active') as string;
}

describe('session list live fingerprint', () => {
  it('ignores runtime-only fields without weakening public-field invalidation', () => {
    const before = summary('session-a', { runtimeRevision: 1 });
    const after = summary('session-a', { runtimeRevision: 2 });
    expect(fingerprint([before])).toBe(fingerprint([after]));
    expect(fingerprint([before])).not.toBe(
      fingerprint([
        summary('session-a', {
          runtimeRevision: 1,
          updatedAt: '2026-12-01T00:02:00.000Z',
        }),
      ]),
    );
    expect(fingerprint([before])).not.toBe(
      fingerprint([
        summary('session-a', {
          runtimeRevision: 1,
          hasActivePrompt: true,
        }),
      ]),
    );
  });

  it('is independent of bridge enumeration order and excludes hidden sources', () => {
    const a = summary('session-a');
    const b = summary('session-b');
    expect(fingerprint([a, b])).toBe(fingerprint([b, a]));
    expect(fingerprint([a, b])).toBe(
      fingerprint([a, b, summary('agent-child', { sourceType: 'agent' })]),
    );
  });

  it('changes fingerprint when displayName changes', () => {
    const before = summary('session-a', { displayName: 'title-one' });
    const after = summary('session-a', { displayName: 'title-two' });
    expect(fingerprint([before])).not.toBe(fingerprint([after]));
  });

  it('changes fingerprint when retryStatus appears, updates, or clears', () => {
    const base = summary('session-a');
    const retrying = summary('session-a', {
      retryStatus: {
        attempt: 3,
        maxRetries: 10,
        delayMs: 60_000,
        retryAt: 1_800_000_000_000,
        statusCode: 503,
      },
    });
    const nextAttempt = summary('session-a', {
      retryStatus: {
        attempt: 4,
        maxRetries: 10,
        delayMs: 120_000,
        retryAt: 1_800_000_060_000,
        statusCode: 503,
      },
    });
    expect(fingerprint([base])).not.toBe(fingerprint([retrying]));
    expect(fingerprint([retrying])).not.toBe(fingerprint([nextAttempt]));
    expect(fingerprint([nextAttempt])).not.toBe(fingerprint([base]));
    expect(projectListSummary(retrying).retryStatus).toEqual(
      retrying.retryStatus,
    );
    expect(projectListSummary(base)).not.toHaveProperty('retryStatus');
  });

  it('projects response rows to the exact declared field set used by the fingerprint', () => {
    const raw = summary('session-a', {
      displayName: 'title',
      runtimeRevision: 'v1',
      internalBookkeeping: 42,
    });
    const projected = projectListSummary(raw);
    expect(projected.sessionId).toBe('session-a');
    expect(projected.displayName).toBe('title');
    expect(projected).not.toHaveProperty('runtimeRevision');
    expect(projected).not.toHaveProperty('internalBookkeeping');
    expect(fingerprint([raw])).toBe(fingerprint([projected]));
    expect(fingerprint([raw])).toBe(
      fingerprint([
        summary('session-a', { displayName: 'title', runtimeRevision: 'v2' }),
      ]),
    );
  });
});
