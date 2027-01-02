/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  canSendAfterRestore,
  matchesRestoredCheckout,
  resumeEditorSubmit,
} from './hibernate-send.js';

const checkout = { slug: 'topic', branch: '', path: '/repo/.worktrees/topic' };
const live = {
  sessionId: 's',
  workspaceCwd: '/repo',
  worktree: checkout,
  clientId: 'restored',
  worktreeState: 'persisted-v1' as const,
};
const preview = {
  ...live,
  worktree: {
    ...checkout,
    worktreeRemoved: { archiveKey: 'snapshot' },
    canRestore: true,
  },
};

describe('first send from a retained checkout', () => {
  it.each([
    live,
    { ...preview, workspaceCwd: '' },
    { ...preview, worktree: { ...preview.worktree, path: '/repo' } },
    { ...preview, worktree: { ...preview.worktree, canRestore: false } },
    { ...preview, worktree: { ...checkout, canRestore: true } },
  ])('requires snapshot evidence before restoring (%#)', (target) => {
    expect(canSendAfterRestore(target)).toBe(false);
  });

  it('separates unknown restore eligibility from a missing snapshot', () => {
    const unknown = {
      ...preview,
      worktree: { ...preview.worktree, canRestore: undefined },
    };
    expect(canSendAfterRestore(unknown)).toBe(false);
    expect(
      canSendAfterRestore(unknown, { allowUnknownEligibility: true }),
    ).toBe(true);
    expect(
      canSendAfterRestore(
        {
          ...preview,
          worktree: { ...preview.worktree, canRestore: false },
        },
        { allowUnknownEligibility: true },
      ),
    ).toBe(false);
  });

  it.each([
    { ...live, clientId: '' },
    { ...live, worktreeState: undefined },
    preview,
    { ...live, sessionId: 'other' },
    { ...live, workspaceCwd: '/other' },
    { ...live, worktree: undefined },
    { ...live, worktree: { ...checkout, path: '/repo' } },
  ])('rejects a missing or mismatched binding (%#)', (session) => {
    expect(matchesRestoredCheckout(preview, session)).toBe(false);
  });

  it('forwards all arguments and mirrors synchronous acceptance', () => {
    const submit = vi.fn(() => true);
    const commit = vi.fn();
    const images = [{ data: 'png', media_type: 'image/png' }];
    const files = [{ name: 'notes', text: 'memo', media_type: 'text/plain' }];
    const metadata = { isCurrentDraft: () => true, draftText: 'draft' };
    resumeEditorSubmit(
      ['text', images, files, commit, metadata],
      submit,
      vi.fn(),
    );
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      'text',
      images,
      files,
      commit,
      metadata,
    );
    expect(commit).toHaveBeenCalledOnce();
  });

  it('does not replay an uncertain dispatch', () => {
    const error = new Error('unknown admission');
    const submit = vi.fn(() => {
      throw error;
    });
    const commit = vi.fn();
    const report = vi.fn();
    resumeEditorSubmit(
      ['text', undefined, undefined, commit, { isCurrentDraft: () => true }],
      submit,
      report,
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
  });
});
