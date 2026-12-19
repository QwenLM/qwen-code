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

describe('makePrTabId', () => {
  it('builds a deterministic lowercase id with repo slug', () => {
    expect(makePrTabId(21419, 'QwenLM/qwen-code')).toBe(
      'pr:qwenlm/qwen-code#21419',
    );
    expect(makePrTabId(21419, '  qwenlm/QWEN-CODE  ')).toBe(
      'pr:qwenlm/qwen-code#21419',
    );
  });

  it('builds a deterministic id when repo is omitted', () => {
    expect(makePrTabId(42)).toBe('pr:#42');
    expect(makePrTabId(42, '')).toBe('pr:#42');
  });
});

describe('parsePersistedPrTab', () => {
  const common = { id: 'pr:qwenlm/qwen-code#21419', title: 'PR #21419' };
  const validRaw = {
    kind: 'pr',
    workspaceCwd: '/repo/qwen-code',
    prNumber: 21419,
    prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
  };

  it('parses a minimal valid persisted PR tab', () => {
    expect(parsePersistedPrTab(validRaw, common)).toEqual({
      id: common.id,
      kind: 'pr',
      title: common.title,
      workspaceCwd: '/repo/qwen-code',
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
    });
  });

  it.each<PrTabState>(['open', 'draft', 'merged', 'closed'])(
    'accepts prState=%s and all valid optional fields while dropping transient initialFragment',
    (prState) => {
      const parsed = parsePersistedPrTab(
        {
          ...validRaw,
          workspaceId: 'ws-1',
          repo: 'QwenLM/qwen-code',
          prState,
          initialSection: 'changes',
          initialFragment: 'issuecomment-99',
          gitCwd: '/repo/worktree',
          gitSessionId: 'sess-1',
        },
        common,
      );
      expect(parsed).toEqual({
        id: common.id,
        kind: 'pr',
        title: common.title,
        workspaceCwd: '/repo/qwen-code',
        workspaceId: 'ws-1',
        prNumber: 21419,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
        repo: 'QwenLM/qwen-code',
        prState,
        initialSection: 'changes',
        gitCwd: '/repo/worktree',
        gitSessionId: 'sess-1',
      });
      expect(parsed?.initialFragment).toBeUndefined();
    },
  );

  it('omits empty optional string fields without rejecting the tab', () => {
    const parsed = parsePersistedPrTab(
      {
        ...validRaw,
        workspaceId: '',
        repo: '',
        gitCwd: '',
        gitSessionId: '',
      },
      common,
    );
    expect(parsed).toEqual({
      id: common.id,
      kind: 'pr',
      title: common.title,
      workspaceCwd: '/repo/qwen-code',
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
    });
  });

  it.each([
    ['wrong kind', { ...validRaw, kind: 'file' }],
    ['missing workspaceCwd', { ...validRaw, workspaceCwd: undefined }],
    ['blank workspaceCwd', { ...validRaw, workspaceCwd: '   ' }],
    ['non-string workspaceCwd', { ...validRaw, workspaceCwd: 123 }],
    ['zero prNumber', { ...validRaw, prNumber: 0 }],
    ['negative prNumber', { ...validRaw, prNumber: -5 }],
    ['fractional prNumber', { ...validRaw, prNumber: 12.5 }],
    ['string prNumber', { ...validRaw, prNumber: '21419' }],
    ['NaN prNumber', { ...validRaw, prNumber: Number.NaN }],
    ['javascript prUrl', { ...validRaw, prUrl: 'javascript:alert(1)' }],
    ['data prUrl', { ...validRaw, prUrl: 'data:text/html,hi' }],
    ['file prUrl', { ...validRaw, prUrl: 'file:///etc/passwd' }],
    [
      'credentialed prUrl',
      { ...validRaw, prUrl: 'https://user:pass@github.com/o/r/pull/1' },
    ],
    [
      'control char prUrl',
      { ...validRaw, prUrl: 'https://github.com/o/r/pull/1\nforged' },
    ],
    [
      'whitespace prUrl',
      { ...validRaw, prUrl: 'https://github.com/o/r/pull/1 extra' },
    ],
    ['non-url prUrl', { ...validRaw, prUrl: 'not-a-url' }],
    ['non-string repo', { ...validRaw, repo: 42 }],
    ['non-string workspaceId', { ...validRaw, workspaceId: true }],
    ['non-string gitCwd', { ...validRaw, gitCwd: {} }],
    ['non-string gitSessionId', { ...validRaw, gitSessionId: [] }],
    ['invalid prState', { ...validRaw, prState: 'archived' }],
    ['invalid initialSection', { ...validRaw, initialSection: 'checks' }],
  ])('rejects invalid payload (%s)', (_label, raw) => {
    expect(parsePersistedPrTab(raw, common)).toBeUndefined();
  });

  it('rejects empty common.id', () => {
    expect(
      parsePersistedPrTab(validRaw, { id: '', title: 'PR' }),
    ).toBeUndefined();
  });
});

describe('serializePersistedPrTab', () => {
  it('strips transient initialFragment and round-trips cleanly', () => {
    const tab: PrPanelTabData = {
      id: 'pr:qwenlm/qwen-code#21419',
      kind: 'pr',
      title: 'PR #21419',
      workspaceCwd: '/repo/qwen-code',
      workspaceId: 'ws-1',
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      repo: 'QwenLM/qwen-code',
      prState: 'open',
      initialSection: 'summary',
      initialFragment: 'discussion_r999',
      gitCwd: '/repo/qwen-code/.worktrees/pr',
      gitSessionId: 'sess-9',
    };

    const serialized = serializePersistedPrTab(tab);
    expect(serialized.initialFragment).toBeUndefined();
    expect('initialFragment' in serialized).toBe(false);

    const roundTripped = JSON.parse(JSON.stringify(serialized)) as Record<
      string,
      unknown
    >;
    expect(
      parsePersistedPrTab(roundTripped, { id: tab.id, title: tab.title }),
    ).toEqual(serialized);
  });
});

describe('upsertPrTab', () => {
  it('appends a new tab without mutating the input array', () => {
    const existing = [{ id: 'files', title: 'Files' }];
    const next = upsertPrTab(existing, {
      id: 'pr:qwenlm/qwen-code#1',
      title: 'PR #1',
    });
    expect(existing).toHaveLength(1);
    expect(next).toEqual([
      { id: 'files', title: 'Files' },
      { id: 'pr:qwenlm/qwen-code#1', title: 'PR #1' },
    ]);
  });

  it('updates an existing tab in place while preserving position', () => {
    const existing = [
      { id: 'files', title: 'Files' },
      { id: 'pr:qwenlm/qwen-code#1', title: 'PR #1 (old)' },
      { id: 'terminal', title: 'Terminal' },
    ];
    const next = upsertPrTab(existing, {
      id: 'pr:qwenlm/qwen-code#1',
      title: 'PR #1 (new)',
    });
    expect(existing[1]?.title).toBe('PR #1 (old)');
    expect(next).toEqual([
      { id: 'files', title: 'Files' },
      { id: 'pr:qwenlm/qwen-code#1', title: 'PR #1 (new)' },
      { id: 'terminal', title: 'Terminal' },
    ]);
  });
});
