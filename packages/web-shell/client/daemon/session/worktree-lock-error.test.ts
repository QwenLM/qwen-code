/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n.js';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs.js';
import {
  formatGitLockAgeCompact,
  formatWorktreeGitLockedMessage,
} from './worktree-lock-error.js';
import * as worktreeLockReal from '../../components/dialogs/worktree-lock-messages.js';
import * as worktreeLockStub from '../../components/dialogs/worktree-lock-messages.transcript-stub.js';

const VITE_LIB_CONFIG_PATH = resolve(
  import.meta.dirname,
  '../../../vite.lib.config.ts',
);
const MESSAGES_MODULE = './client/components/dialogs/worktree-lock-messages.ts';
const MESSAGES_STUB =
  './client/components/dialogs/worktree-lock-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(VITE_LIB_CONFIG_PATH, 'utf8').replace(
    /^\s*\/\/.*$/gm,
    '',
  );
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

describe('formatGitLockAgeCompact', () => {
  it('formats sub-minute, minute, hour, and day durations', () => {
    expect(formatGitLockAgeCompact(-1)).toBe('<1m');
    expect(formatGitLockAgeCompact(45_000)).toBe('<1m');
    expect(formatGitLockAgeCompact(15 * 60_000)).toBe('15m');
    expect(formatGitLockAgeCompact(6 * 3_600_000)).toBe('6h');
    expect(formatGitLockAgeCompact(45 * 3_600_000)).toBe('45h');
    expect(formatGitLockAgeCompact(48 * 3_600_000)).toBe('2d');
  });
});

describe('formatWorktreeGitLockedMessage', () => {
  it('formats live, stale (hedged), and bare-locator locks in English', () => {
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
    expect(staleWithAge).toContain('appears to be stale');
    expect(staleWithAge).toContain(
      'Verify no git process or other tool is using it',
    );
    expect(staleWithAge).toContain('remove the lock file');

    const staleNoAge = formatWorktreeGitLockedMessage(t, {
      stale: true,
      lockPath: '.git/index.lock',
    });
    expect(staleNoAge).toContain('.git/index.lock');
    expect(staleNoAge).toContain('appears to be stale');
    expect(staleNoAge).not.toContain('old');

    const bare = formatWorktreeGitLockedMessage(t, {
      stale: true,
      lockPath: 'index.lock',
    });
    expect(bare).toContain('index.lock (full path in daemon log)');
  });

  it('formats localized messages across all shipped Web Shell locales', async () => {
    for (const lang of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      await loadLanguage(lang);
      const t = getTranslator(lang);
      const live = formatWorktreeGitLockedMessage(t, {
        stale: false,
        lockPath: '.git/worktrees/wt/index.lock',
      });
      const stale = formatWorktreeGitLockedMessage(t, {
        stale: true,
        lockPath: '.git/worktrees/wt/index.lock',
        ageMs: 2 * 3_600_000,
      });
      const bare = formatWorktreeGitLockedMessage(t, {
        stale: true,
        lockPath: 'index.lock',
      });
      expect(live).toContain('.git/worktrees/wt/index.lock');
      expect(stale).toContain('.git/worktrees/wt/index.lock');
      expect(stale).toContain('2h');
      expect(bare).toContain('daemon');
      expect(live).not.toBe(stale);
    }
  });

  it('stubs all five locale maps to empty objects and wires TRANSCRIPT_STUBS in vite.lib.config.ts (R1-5)', () => {
    expect(Object.keys(worktreeLockStub).sort()).toEqual(
      Object.keys(worktreeLockReal).sort(),
    );
    for (const value of Object.values(worktreeLockStub)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MESSAGES_MODULE)).toEqual([
      [MESSAGES_MODULE, MESSAGES_STUB],
    ]);
  });

  it('maintains five-locale parity, non-default lockPath interpolation, and zh-TW glyph hygiene', async () => {
    const keys = [
      'daemon.worktree.gitLockPathInDaemonLog',
      'daemon.worktree.gitLockedLive',
      'daemon.worktree.gitLockedStale',
      'daemon.worktree.gitLockedStaleWithAge',
    ] as const;
    const vars = { lockPath: '.git/worktrees/wt/index.lock', age: '2h' };
    for (const key of keys) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      expect(en).toContain('.git/worktrees/wt/index.lock');
      if (
        key === 'daemon.worktree.gitLockedStale' ||
        key === 'daemon.worktree.gitLockedStaleWithAge'
      ) {
        expect(en).toContain('appears');
      }
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        await loadLanguage(language);
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        expect(translated).toContain('.git/worktrees/wt/index.lock');
        if (key === 'daemon.worktree.gitLockedStaleWithAge') {
          expect(translated).toContain('2h');
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
