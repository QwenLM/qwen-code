/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseGhPrList, parseGhPrView } from './github-prs.js';

function ghPrEntry(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: 'Fix login',
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    headRefName: 'fix/login',
    isDraft: false,
    updatedAt: '2026-07-20T12:00:00Z',
    author: { login: 'octocat' },
    ...overrides,
  };
}

function ghPrView(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://github.com/o/r/pull/7',
    title: 'Fix race',
    headRefOid: 'abc1234',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    isDraft: false,
    reviewDecision: 'APPROVED',
    state: 'OPEN',
    statusCheckRollup: [],
    ...overrides,
  };
}

describe('parseGhPrList branch refs', () => {
  const parse = (...entries: unknown[]) =>
    parseGhPrList(JSON.stringify(entries));

  it('carries the base branch and omits it when gh reports none', () => {
    const result = parse(
      ghPrEntry({ number: 1, baseRefName: 'feat/a' }),
      ghPrEntry({ number: 2, baseRefName: '' }),
      ghPrEntry({ number: 3 }),
    );

    expect(result.find((pr) => pr.number === 1)?.baseRefName).toBe('feat/a');
    expect(result.find((pr) => pr.number === 2)).not.toHaveProperty(
      'baseRefName',
    );
    expect(result.find((pr) => pr.number === 3)).not.toHaveProperty(
      'baseRefName',
    );
  });
});

describe('parseGhPrView branch refs', () => {
  const parse = (overrides: Record<string, unknown> = {}) =>
    parseGhPrView(JSON.stringify(ghPrView(overrides)));

  it('carries both branch refs when gh reports them', () => {
    expect(
      parse({ headRefName: 'feat/b', baseRefName: 'feat/a' }),
    ).toMatchObject({ headRefName: 'feat/b', baseRefName: 'feat/a' });
  });

  it('omits absent, empty and non-string branch refs', () => {
    for (const overrides of [
      {},
      { headRefName: '', baseRefName: '' },
      { headRefName: 7, baseRefName: null },
    ]) {
      const view = parse(overrides);
      expect(view).not.toHaveProperty('headRefName');
      expect(view).not.toHaveProperty('baseRefName');
    }
  });
});
