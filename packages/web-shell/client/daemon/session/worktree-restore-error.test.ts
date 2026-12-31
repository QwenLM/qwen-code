/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n.js';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs.js';
import {
  getWorktreeRestoreIntegrityError,
  isRetainedWorktreeLoadError,
  isWorktreeRestoreIntegrityCode,
} from './httpErrors.js';
import {
  buildWorktreeRestoreIntegrityNoticeOverride,
  formatWorktreeRestoreIntegrityMessage,
} from './worktree-restore-error.js';
import {
  WORKTREE_LOCK_MESSAGES_AR,
  WORKTREE_LOCK_MESSAGES_EN,
  WORKTREE_LOCK_MESSAGES_JA,
  WORKTREE_LOCK_MESSAGES_RU,
  WORKTREE_LOCK_MESSAGES_ZH,
  WORKTREE_LOCK_MESSAGES_ZH_TW,
} from '../../components/dialogs/worktree-lock-messages.js';

it.each([
  [409, 'worktree_restore_unavailable', 'a', true],
  [409, 'restore_in_progress', 'a', false],
  [409, 'worktree_checkout_missing', 'a', false],
  [409, 'worktree_restore_unavailable', 'b', false],
  [409, 'worktree_restore_unavailable', undefined, false],
  [500, 'worktree_restore_unavailable', 'a', false],
] as const)(
  'matches retained load %s %s %s',
  (status, code, sessionId, expected) => {
    const error = new DaemonHttpError(status, { code, sessionId }, 'retained');
    expect(isRetainedWorktreeLoadError(error, 'a')).toBe(expected);
  },
);

const CODES = [
  'worktree_checkout_missing',
  'worktree_sidecar_missing',
  'worktree_sidecar_foreign_workspace',
  'worktree_sidecar_invalid',
  'worktree_sidecar_path_invalid',
  'worktree_marker_invalid',
] as const;

const MESSAGE_KEYS = [
  'daemon.worktree.restoreCheckoutMissing',
  'daemon.worktree.restoreSidecarMissing',
  'daemon.worktree.restoreSidecarForeignWorkspace',
  'daemon.worktree.restoreInvalid',
] as const;

describe('worktree restore integrity errors in Web Shell', () => {
  it('recognizes typed restore-integrity 409 bodies and ignores other errors', () => {
    for (const code of CODES) {
      expect(isWorktreeRestoreIntegrityCode(code)).toBe(true);
      const error = new DaemonHttpError(
        409,
        {
          error: 'server message',
          code,
          sessionId: 'session-1',
          path: '.qwen/worktrees/task',
        },
        'label',
      );
      expect(getWorktreeRestoreIntegrityError(error)).toEqual({
        code,
        sessionId: 'session-1',
        path: '.qwen/worktrees/task',
      });
      expect(buildWorktreeRestoreIntegrityNoticeOverride(error)).toEqual({
        severity: 'error',
        code,
      });
    }
    expect(isWorktreeRestoreIntegrityCode('session_archived')).toBe(false);
    expect(
      getWorktreeRestoreIntegrityError(
        new DaemonHttpError(500, { code: 'worktree_checkout_missing' }, 'x'),
      ),
    ).toBeUndefined();
    expect(
      buildWorktreeRestoreIntegrityNoticeOverride(new Error('plain')),
    ).toBeUndefined();
    expect(
      formatWorktreeRestoreIntegrityMessage(getTranslator('en'), 'plain'),
    ).toBeUndefined();
  });

  it('formats localized actionable messages across all shipped locales', async () => {
    const en = getTranslator('en');
    expect(
      formatWorktreeRestoreIntegrityMessage(en, 'worktree_checkout_missing'),
    ).toContain('worktree no longer exists');
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      await loadLanguage(language);
      const t = getTranslator(language);
      for (const code of CODES) {
        const message = formatWorktreeRestoreIntegrityMessage(t, code);
        expect(message).toBeTruthy();
        expect(message).not.toBe(code);
        expect(message).not.toBe(
          formatWorktreeRestoreIntegrityMessage(en, code),
        );
      }
    }
  });

  it('keeps five-locale catalog parity and zh-TW glyph hygiene', async () => {
    const maps = [
      WORKTREE_LOCK_MESSAGES_EN,
      WORKTREE_LOCK_MESSAGES_ZH,
      WORKTREE_LOCK_MESSAGES_ZH_TW,
      WORKTREE_LOCK_MESSAGES_RU,
      WORKTREE_LOCK_MESSAGES_AR,
      WORKTREE_LOCK_MESSAGES_JA,
    ];
    for (const map of maps) {
      for (const key of MESSAGE_KEYS) {
        expect(typeof map[key]).toBe('string');
        expect(String(map[key]).length).toBeGreaterThan(0);
      }
    }
    const en = getTranslator('en');
    for (const key of MESSAGE_KEYS) {
      const english = en(key);
      expect(english).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        await loadLanguage(language);
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(english);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
