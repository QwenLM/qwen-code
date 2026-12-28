/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { describe, expect, it } from 'vitest';
import { InboxEvents } from './events.js';

const visible = new Set(['a']);
const observedAt = '2026-12-01T01:00:00Z';
const snapshot = {
  headSha: 'head-a',
  observedAt,
  validUntil: '2026-12-01T01:10:00Z',
  complete: true,
};
const pr = {
  url: 'https://example.org/secret/pull/1',
  number: 1,
  state: 'open',
} as const;

describe('InboxEvents PR attention', () => {
  it('changes PR attention versions when a stable reason key changes', () => {
    const inbox = new InboxEvents();
    const failing = (key: string): SessionPrInfo => ({
      ...pr,
      activity: {
        observedAt,
        headSha: snapshot.headSha,
        checks: 'failing',
        inboxAttention: {
          ...snapshot,
          reasons: [
            { kind: 'ci', key, state: 'action', evidence: 'checks_failed' },
          ],
        },
      },
    });
    inbox.prs('a', 's', [failing('run-1')]);
    const first = inbox.current(visible, inbox.highWater)[0]!;
    const firstFingerprint = inbox.fingerprintOf(first.id);
    inbox.prs('a', 's', [failing('run-2')]);
    const second = inbox.current(visible, inbox.highWater)[0]!;
    expect(second.version).not.toBe(first.version);
    expect(inbox.fingerprintOf(second.id)).not.toBe(firstFingerprint);
  });

  it('does not create an attention row for a complete waiting-only snapshot', () => {
    const inbox = new InboxEvents();
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          headSha: snapshot.headSha,
          checks: 'passing',
          mergeStateStatus: 'clean',
          observedAt,
          commentsObservedAt: observedAt,
          reviewDecision: 'changes_requested',
          inboxAttention: {
            ...snapshot,
            reasons: [
              {
                kind: 'review',
                key: 'review-1',
                state: 'waiting',
                evidence: 'rerequested',
              },
            ],
          },
        },
      },
    ]);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
  });
});
