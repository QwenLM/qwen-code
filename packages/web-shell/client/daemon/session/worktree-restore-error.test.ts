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
  WorktreeSnapshotUnavailableError,
  buildWorktreeRestoreIntegrityNoticeOverride,
  formatWorktreeRestoreFailure,
  formatWorktreeRestoreIntegrityMessage,
  isRetryableWorktreeRestoreFailure,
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

describe('snapshot restore guidance', () => {
  const cases = [
    [409, 'worktree_restore_unavailable', 'unavailable'],
    [409, 'worktree_restore_active', 'busy'],
    [409, 'restore_in_progress', 'busy'],
    [409, 'worktree_reset_active', 'busy'],
    [409, 'session_archiving', 'busy'],
    [409, 'session_retirement_fenced', 'busy'],
    [404, 'session_closing', 'busy'],
    [503, 'system_overloaded', 'overloaded'],
    [503, 'session_limit_exceeded', 'capacity'],
    [503, 'acp_child_capacity_exhausted', 'capacity'],
    [400, 'unsupported_action', 'unsupported'],
    [501, 'ssh_workspace_operation_unsupported', 'unsupported'],
    [403, 'untrusted_workspace', 'untrusted'],
    [503, 'workspace_runtime_unavailable', 'runtime'],
    [503, 'runtime_still_starting', 'runtime'],
    [503, 'runtime_initialization_failed', 'runtime'],
    [400, 'workspace_mismatch', 'workspace'],
    [404, 'workspace_not_found', 'workspace'],
    [409, 'session_workspace_conflict', 'workspace'],
    [500, 'ambiguous_session_owner', 'workspace'],
    [409, 'workspace_changed', 'workspace'],
    [409, 'session_cwd_changed', 'workspace'],
    [409, 'worktree_sidecar_foreign_workspace', 'workspace'],
    [409, 'session_conflict', 'session'],
    [409, 'session_archived', 'session'],
    [404, 'session_not_found', 'session'],
    [409, 'worktree_session_superseded', 'superseded'],
    [409, 'worktree_checkout_missing', 'checkout'],
    [409, 'worktree_marker_missing', 'integrity'],
    [409, 'worktree_reset_interrupted', 'integrity'],
    [409, 'worktree_sidecar_missing', 'integrity'],
    [409, 'worktree_marker_invalid', 'integrity'],
  ] as const;
  const key = (name: string) => name;

  it.each(cases)('recognizes %d %s', (status, code, reason) => {
    const error = new DaemonHttpError(
      status,
      { code, error: 'private path' },
      'POST',
    );
    expect(formatWorktreeRestoreFailure(key, error)).toBe(
      `worktreeRestore.${reason}`,
    );
  });

  it('only classifies transient restore failures as retryable', () => {
    const transient = new Set([
      '409:worktree_restore_unavailable',
      '409:worktree_restore_active',
      '409:restore_in_progress',
      '409:worktree_reset_active',
      '409:session_archiving',
      '409:session_retirement_fenced',
      '404:session_closing',
      '503:system_overloaded',
      '503:session_limit_exceeded',
      '503:acp_child_capacity_exhausted',
      '503:workspace_runtime_unavailable',
      '503:runtime_still_starting',
      '503:runtime_initialization_failed',
    ]);
    for (const [status, code] of cases) {
      const error = new DaemonHttpError(status, { code }, 'POST');
      expect(isRetryableWorktreeRestoreFailure(error)).toBe(
        transient.has(`${status}:${code}`),
      );
    }
    expect(isRetryableWorktreeRestoreFailure(new Error('network'))).toBe(true);
    expect(
      isRetryableWorktreeRestoreFailure(
        new DaemonHttpError(
          503,
          { data: { errorKind: 'system_overloaded' } },
          'POST',
        ),
      ),
    ).toBe(true);
    expect(
      isRetryableWorktreeRestoreFailure(new DaemonHttpError(500, null, 'POST')),
    ).toBe(true);
    expect(
      isRetryableWorktreeRestoreFailure(new DaemonHttpError(400, null, 'POST')),
    ).toBe(false);
    expect(
      isRetryableWorktreeRestoreFailure(
        new DaemonHttpError(503, { code: 'acp_channel_unavailable' }, 'POST'),
      ),
    ).toBe(true);
    expect(
      isRetryableWorktreeRestoreFailure(
        new DaemonHttpError(503, { code: 'workspace_draining' }, 'POST'),
      ),
    ).toBe(true);
    expect(
      isRetryableWorktreeRestoreFailure(
        new DaemonHttpError(500, { code: 'future_failure' }, 'POST'),
      ),
    ).toBe(true);
    expect(
      isRetryableWorktreeRestoreFailure(
        new DaemonHttpError(500, { code: 'ambiguous_session_owner' }, 'POST'),
      ),
    ).toBe(false);
  });

  it('maps missing snapshots and nested overload responses', () => {
    expect(
      formatWorktreeRestoreFailure(key, new WorktreeSnapshotUnavailableError()),
    ).toBe('worktreeRestore.unavailable');
    expect(
      formatWorktreeRestoreFailure(
        key,
        new DaemonHttpError(
          503,
          { data: { errorKind: 'system_overloaded' } },
          'POST',
        ),
      ),
    ).toBe('worktreeRestore.overloaded');
    expect(
      formatWorktreeRestoreFailure(
        key,
        new DaemonHttpError(
          503,
          { data: { code: 'system_overloaded' } },
          'POST',
        ),
      ),
    ).toBe('worktreeRestore.overloaded');
  });

  it('does not infer causes from status, text or malformed payloads', () => {
    const code = 'worktree_restore_active';
    for (const error of [
      new Error(code),
      { status: 409, body: { code } },
      null,
      new DaemonHttpError(500, { code }, 'POST'),
      new DaemonHttpError(409, { code: [code] }, 'POST'),
      new DaemonHttpError(409, { code: 'future', error: code }, 'POST'),
      new DaemonHttpError(409, null, 'POST'),
    ]) {
      expect(formatWorktreeRestoreFailure(key, error)).toBe(
        'worktreeRestore.unknown',
      );
    }
  });

  it('localizes every reason and next step', async () => {
    const en = getTranslator('en');
    const reasons = new Set([
      'unknown',
      'openFailed',
      ...cases.map(([, , reason]) => reason),
    ]);
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      await loadLanguage(language);
      for (const reason of reasons) {
        const name = `worktreeRestore.${reason}`;
        const message = getTranslator(language)(name);
        expect(en(name)).not.toBe(name);
        expect(message).toBeTruthy();
        expect(message).not.toBe(name);
        expect(message).not.toBe(en(name));
        if (language === 'zh-TW')
          expect(message).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  });
});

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
