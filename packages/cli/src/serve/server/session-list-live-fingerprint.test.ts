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
import { hashLiveSessions } from './session-list-live-fingerprint.js';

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
});
