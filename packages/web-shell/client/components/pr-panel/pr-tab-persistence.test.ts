/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  makePrTabId,
  parsePersistedPrTab,
  serializePersistedPrTab,
  upsertPrTab,
  type PrPanelTabData,
  type PrTabState,
} from './pr-tab-persistence';

describe('pr-tab-persistence', () => {
  const common = { id: 'pr:qwenlm/qwen-code#21419', title: 'PR #21419' };
  const validRaw = {
    kind: 'pr',
    workspaceCwd: '/repo/qwen-code',
    prNumber: 21419,
    prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
  };

  it('builds deterministic ids and parses valid minimal & optional fields while dropping transient fields', () => {
    expect(makePrTabId(21419, '  qwenlm/QWEN-CODE  ')).toBe(
      'pr:qwenlm/qwen-code#21419',
    );
    expect(makePrTabId(42)).toBe('pr:#42');
    expect(makePrTabId(42, '')).toBe('pr:#42');

    expect(
      parsePersistedPrTab(
        {
          ...validRaw,
          workspaceId: '',
          repo: '',
          gitCwd: '',
          gitSessionId: '',
        },
        common,
      ),
    ).toEqual({
      ...common,
      kind: 'pr',
      workspaceCwd: '/repo/qwen-code',
      prNumber: 21419,
      prUrl: validRaw.prUrl,
    });

    expect(
      parsePersistedPrTab({ ...validRaw, initialSection: 'guide' }, common),
    ).toEqual({
      ...common,
      kind: 'pr',
      workspaceCwd: '/repo/qwen-code',
      prNumber: 21419,
      prUrl: validRaw.prUrl,
      initialSection: 'guide',
    });

    for (const prState of [
      'open',
      'draft',
      'merged',
      'closed',
    ] as PrTabState[]) {
      const parsed = parsePersistedPrTab(
        {
          ...validRaw,
          workspaceId: 'ws-1',
          repo: 'QwenLM/qwen-code',
          prState,
          initialSection: 'changes',
          initialFragment: 'issuecomment-99',
          gitCwd: '/repo/wt',
          gitSessionId: 's-1',
        },
        common,
      );
      expect(parsed).toEqual({
        ...common,
        kind: 'pr',
        workspaceCwd: '/repo/qwen-code',
        workspaceId: 'ws-1',
        prNumber: 21419,
        prUrl: validRaw.prUrl,
        repo: 'QwenLM/qwen-code',
        prState,
        initialSection: 'changes',
      });
      expect(parsed?.initialFragment).toBeUndefined();
      expect('gitCwd' in (parsed ?? {})).toBe(false);
      expect('gitSessionId' in (parsed ?? {})).toBe(false);
    }
  });

  it('rejects malformed persisted PR tab payloads', () => {
    expect(
      parsePersistedPrTab(validRaw, { id: '', title: 'PR' }),
    ).toBeUndefined();
    const patches: Array<Record<string, unknown>> = [
      { kind: 'file' },
      { workspaceCwd: undefined },
      { workspaceCwd: '   ' },
      { workspaceCwd: 123 },
      { prNumber: 0 },
      { prNumber: -5 },
      { prNumber: 12.5 },
      { prNumber: '21419' },
      { prNumber: Number.NaN },
      { prUrl: 'javascript:alert(1)' },
      { prUrl: 'data:text/html,hi' },
      { prUrl: 'file:///etc/passwd' },
      { prUrl: 'https://user:pass@github.com/o/r/pull/1' },
      { prUrl: 'https://github.com/o/r/pull/1\nforged' },
      { prUrl: 'https://github.com/o/r/pull/1 extra' },
      { prUrl: 'not-a-url' },
      { repo: 42 },
      { workspaceId: true },
      { gitCwd: {} },
      { gitSessionId: [] },
      { prState: 'archived' },
      { initialSection: 'checks' },
    ];
    for (const p of patches) {
      expect(
        parsePersistedPrTab({ ...validRaw, ...p }, common),
      ).toBeUndefined();
    }
  });

  it('serializes without transient fields and upserts in place or appends', () => {
    const tab: PrPanelTabData = {
      ...common,
      kind: 'pr',
      workspaceCwd: '/repo/qwen-code',
      workspaceId: 'ws-1',
      prNumber: 21419,
      prUrl: validRaw.prUrl,
      repo: 'QwenLM/qwen-code',
      prState: 'open',
      initialSection: 'summary',
      initialFragment: 'discussion_r999',
      navigationSeq: 3,
    };
    const serialized = serializePersistedPrTab({
      ...tab,
      gitCwd: '/repo/wt',
      gitSessionId: 's-9',
    } as PrPanelTabData);
    expect('initialFragment' in serialized).toBe(false);
    expect('navigationSeq' in serialized).toBe(false);
    expect('gitCwd' in serialized).toBe(false);
    expect('gitSessionId' in serialized).toBe(false);
    expect(
      parsePersistedPrTab(
        JSON.parse(JSON.stringify(serialized)) as Record<string, unknown>,
        common,
      ),
    ).toEqual(serialized);

    const a = { id: 'a', label: 'A' };
    const b = { id: 'b', label: 'B' };
    expect(upsertPrTab([a], b)).toEqual([a, b]);
    expect(upsertPrTab([a, b], { id: 'a', label: 'A2' })).toEqual([
      { id: 'a', label: 'A2' },
      b,
    ]);
  });
});
