/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_HOSTED_ADMISSIONS,
  rememberHostedAdmission,
  type HostedSession,
} from './session-state.js';

function fakeSession(overrides: Partial<HostedSession> = {}): HostedSession {
  return {
    admissions: new Map(),
    ...overrides,
  } as HostedSession;
}

describe('rememberHostedAdmission', () => {
  it('caps admissions at MAX_HOSTED_ADMISSIONS while retaining active and recovered prompts', () => {
    const session = fakeSession({
      active: {
        promptId: 'p-0',
        digest: 'sha256:0',
        abort: new AbortController(),
      },
      recoveredTurn: 'p-1',
    });

    for (let i = 0; i < MAX_HOSTED_ADMISSIONS + 20; i++) {
      rememberHostedAdmission(session, `p-${i}`, {
        digest: `sha256:${i}`,
        lastEventId: i + 1,
      });
    }

    expect(session.admissions.size).toBe(MAX_HOSTED_ADMISSIONS);
    expect(session.admissions.has('p-0')).toBe(true);
    expect(session.admissions.has('p-1')).toBe(true);
    expect(session.admissions.has('p-2')).toBe(false);
    expect(session.admissions.has(`p-${MAX_HOSTED_ADMISSIONS + 19}`)).toBe(
      true,
    );
  });

  it('refreshes recency when an existing prompt is re-recorded', () => {
    const session = fakeSession();
    for (let i = 0; i < MAX_HOSTED_ADMISSIONS; i++) {
      rememberHostedAdmission(session, `p-${i}`, {
        digest: `sha256:${i}`,
        lastEventId: i + 1,
      });
    }
    rememberHostedAdmission(session, 'p-0', {
      digest: 'sha256:0',
      lastEventId: 1,
    });
    rememberHostedAdmission(session, 'p-new', {
      digest: 'sha256:new',
      lastEventId: 999,
    });

    expect(session.admissions.size).toBe(MAX_HOSTED_ADMISSIONS);
    expect(session.admissions.has('p-0')).toBe(true);
    expect(session.admissions.has('p-1')).toBe(false);
    expect(session.admissions.has('p-new')).toBe(true);
  });
});
