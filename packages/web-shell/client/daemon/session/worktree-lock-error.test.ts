/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n.js';
import {
  formatGitLockAgeCompact,
  formatWorktreeGitLockedMessage,
} from './worktree-lock-error.js';
import * as worktreeLockStub from './worktree-lock-messages.transcript-stub.js';

describe('formatGitLockAgeCompact', () => {
  it('formats sub-minute, minute, hour, and day durations', () => {
    expect(formatGitLockAgeCompact(-1)).toBe('<1m');
    expect(formatGitLockAgeCompact(45_000)).toBe('<1m');
    expect(formatGitLockAgeCompact(15 * 60_000)).toBe('15m');
    expect(formatGitLockAgeCompact(6 * 3_600_000)).toBe('6h');
    expect(formatGitLockAgeCompact(48 * 3_600_000)).toBe('2d');
  });
});

describe('formatWorktreeGitLockedMessage', () => {
  it('formats live lock and stale lock (with and without age) in English', () => {
    const t = getTranslator('en');
    const live = formatWorktreeGitLockedMessage(t, {
      stale: false,
      lockPath: '.git/index.lock',
      ageMs: 2_000,
    });
    expect(live).toContain('.git/index.lock');
    expect(live).toContain('Wait for it to finish');

    const staleWithAge = formatWorktreeGitLockedMessage(t, {
      stale: true,
      lockPath: '.git/worktrees/wt/index.lock',
      ageMs: 3 * 3_600_000,
    });
    expect(staleWithAge).toContain('.git/worktrees/wt/index.lock');
    expect(staleWithAge).toContain('3h old');
    expect(staleWithAge).toContain('remove the lock file');

    const staleNoAge = formatWorktreeGitLockedMessage(t, {
      stale: true,
      lockPath: '.git/index.lock',
    });
    expect(staleNoAge).toContain('.git/index.lock');
    expect(staleNoAge).toContain('Verify no git process is running');
    expect(staleNoAge).not.toContain('old');
  });

  it('formats localized messages across all shipped Web Shell locales', async () => {
    for (const lang of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
      await loadLanguage(lang);
      const t = getTranslator(lang);
      const live = formatWorktreeGitLockedMessage(t, {
        stale: false,
        lockPath: '.git/index.lock',
      });
      const stale = formatWorktreeGitLockedMessage(t, {
        stale: true,
        lockPath: '.git/index.lock',
        ageMs: 2 * 3_600_000,
      });
      expect(live).toContain('.git/index.lock');
      expect(stale).toContain('.git/index.lock');
      expect(stale).toContain('2h');
      expect(live).not.toBe(stale);
    }
  });

  it('stubs all five locale maps to empty objects in the transcript build', () => {
    expect(worktreeLockStub.WORKTREE_LOCK_MESSAGES_EN).toEqual({});
    expect(worktreeLockStub.WORKTREE_LOCK_MESSAGES_ZH).toEqual({});
    expect(worktreeLockStub.WORKTREE_LOCK_MESSAGES_ZH_TW).toEqual({});
    expect(worktreeLockStub.WORKTREE_LOCK_MESSAGES_RU).toEqual({});
    expect(worktreeLockStub.WORKTREE_LOCK_MESSAGES_AR).toEqual({});
  });
});
