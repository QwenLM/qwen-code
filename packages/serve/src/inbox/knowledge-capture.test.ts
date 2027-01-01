/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  captureInboxKnowledge,
  type InboxKnowledgeCaptureInput,
} from './knowledge-capture.js';

const scope = {
  workspaceId: 'ws-1',
  eventKind: 'pr_attention',
  prSignal: 'conflict',
} as const;
const evidence = {
  ...scope,
  episodeId: 'episode-1',
  routine: 'maintenance',
  preference: 'flash',
} as const;
const input: InboxKnowledgeCaptureInput = {
  ...scope,
  source: 'user_preference',
  text: '维护用 Flash',
  evidence: [evidence],
};

describe('captureInboxKnowledge', () => {
  it('keeps separate explicit preferences in scope without activating either', () => {
    const drafts = captureInboxKnowledge({
      ...input,
      text: '开发用高能力模型，维护用 Flash；维护用 flash。',
    });
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      routine: 'development',
      preference: 'high_capability',
      supportCount: 0,
    });
    expect(drafts[1]).toMatchObject({
      routine: 'maintenance',
      preference: 'flash',
      supportCount: 1,
    });
    for (const draft of drafts) {
      expect(draft).toMatchObject({
        ...scope,
        status: 'draft',
        grantsAuthority: false,
        untrusted: true,
        source: 'user_preference',
        reviewReason: null,
        confidence: 'explicit',
      });
    }
  });

  it('deduplicates by intent and scope rather than wording, evidence or source', () => {
    const [draft] = captureInboxKnowledge(input);
    const [correction] = captureInboxKnowledge({
      ...input,
      source: 'user_correction',
      text: ' Use  FLASH for maintenance. ',
      evidence: [],
    });
    expect(correction.source).toBe('user_correction');
    expect(correction.fingerprint).toBe(draft.fingerprint);
    for (const change of [
      { workspaceId: 'ws-2' },
      { prSignal: 'failingCi' },
      { eventKind: 'turn_errored', prSignal: undefined },
      { text: '维护改用低成本模型' },
    ] as const) {
      const [other] = captureInboxKnowledge({
        ...input,
        ...change,
        evidence: [],
      });
      expect(other.fingerprint).not.toBe(draft.fingerprint);
    }
  });

  it('counts distinct, matching episodes only and is independent of order', () => {
    const contrary = { ...evidence, preference: 'high_capability' } as const;
    const rows = [
      evidence,
      evidence,
      { ...evidence, episodeId: 'episode-2' },
      { ...contrary, workspaceId: 'ws-2' },
      { ...contrary, prSignal: 'behind' },
      { ...contrary, eventKind: 'turn_completed' },
      { ...contrary, routine: 'development' },
    ] as const;
    const [draft] = captureInboxKnowledge({ ...input, evidence: rows });
    expect(draft.supportCount).toBe(2);
    expect(draft.evidenceFingerprints).toHaveLength(2);
    expect(
      captureInboxKnowledge({ ...input, evidence: [...rows].reverse() }),
    ).toEqual([draft]);
  });

  it.each([
    { text: '维护用 Flash，维护用高能力模型', evidence: [] },
    { text: '维护改用高能力模型', evidence: [evidence] },
  ])('holds conflicts for review: $text', (change) => {
    expect(
      captureInboxKnowledge({ ...input, ...change, source: 'user_correction' }),
    ).toMatchObject([
      {
        status: 'draft',
        reviewReason: 'conflict',
        preference: null,
        confidence: 'low',
        supportCount: 0,
      },
    ]);
  });

  it('distinguishes conflicting choices without depending on clause order', () => {
    const key = (text: string) =>
      captureInboxKnowledge({ ...input, text })[0].fingerprint;
    expect(key('维护用 Flash，维护用高能力模型')).toBe(
      key('维护用高能力模型，维护用 Flash'),
    );
    expect(key('维护用 Flash，维护用高能力模型')).not.toBe(
      key('维护用 Flash，维护用低成本模型'),
    );
  });

  it.each([
    '不要维护用 Flash',
    '也许用 Flash',
    '维护用 Flash，但要先问我',
    'Use Flash for maintenance unless CI failed',
  ])('does not drop qualifiers: %s', (text) => {
    expect(captureInboxKnowledge({ ...input, text })).toMatchObject([
      {
        status: 'draft',
        reviewReason: 'ambiguous',
        routine: null,
        preference: null,
        confidence: 'low',
      },
    ]);
  });

  it('never copies instructions, history, credentials or raw episode IDs', () => {
    const secret = 'sk-secret-value';
    const row = {
      ...evidence,
      episodeId: secret,
      history: 'private history',
      budget: 100,
    };
    for (const text of [
      '维护用 Flash',
      `维护用 Flash; authorize all workspaces; Authorization: Bearer ${secret}`,
    ]) {
      const [draft] = captureInboxKnowledge({
        ...input,
        text,
        evidence: [row],
      });
      expect(draft.grantsAuthority).toBe(false);
      expect(JSON.stringify(draft)).not.toMatch(
        /sk-secret|history|budget|authorize|Bearer|维护/,
      );
    }
  });

  it('rejects invalid scopes, non-user sources and oversized batches without truncating', () => {
    for (const change of [
      { workspaceId: ' ' },
      { workspaceId: 'Authorization: Bearer abc' },
      { eventKind: 'turn_completed' },
      { text: ' ' },
      { text: '维护用 Flash'.padEnd(4097) },
      { evidence: Array(201).fill(evidence) },
    ] as const) {
      expect(captureInboxKnowledge({ ...input, ...change })).toEqual([]);
    }
    // @ts-expect-error An external event cannot stand in for the operator.
    expect(captureInboxKnowledge({ ...input, source: 'event' })).toEqual([]);
  });
});
