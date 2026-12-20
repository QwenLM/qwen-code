/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolvePromptLinkAttribution } from './use-prompt-link-attribution';

describe('resolvePromptLinkAttribution', () => {
  const base = {
    linkId: 'trackedLinkId123456',
    appliedText: 'Review PR #20955',
    sourceVersion: 3,
    sessionId: undefined as string | undefined,
    cwd: '/repo/a',
  };

  it('attributes verbatim and edited sends when scope matches', () => {
    expect(
      resolvePromptLinkAttribution(base, 'Review PR #20955', {
        sourceVersion: 3,
        sessionId: undefined,
        cwd: '/repo/a',
      }),
    ).toEqual({
      promptLinkId: 'trackedLinkId123456',
      promptLinkEdited: false,
    });

    expect(
      resolvePromptLinkAttribution(base, 'Review PR #20955 focusing on auth', {
        sourceVersion: 3,
        sessionId: 'allocated-session',
        cwd: '/repo/a',
      }),
    ).toEqual({
      promptLinkId: 'trackedLinkId123456',
      promptLinkEdited: true,
    });
  });

  it('drops attribution on blank text or source/workspace/session mismatch', () => {
    expect(
      resolvePromptLinkAttribution(base, '   ', {
        sourceVersion: 3,
        cwd: '/repo/a',
      }),
    ).toBeUndefined();
    for (const command of ['/theme', '!ls']) {
      expect(
        resolvePromptLinkAttribution(base, command, {
          sourceVersion: 3,
          cwd: '/repo/a',
        }),
      ).toBeUndefined();
    }
    expect(
      resolvePromptLinkAttribution(base, 'Review PR #20955', {
        sourceVersion: 4,
        cwd: '/repo/a',
      }),
    ).toBeUndefined();
    expect(
      resolvePromptLinkAttribution(base, 'Review PR #20955', {
        sourceVersion: 3,
        cwd: '/repo/b',
      }),
    ).toBeUndefined();
    expect(
      resolvePromptLinkAttribution(
        { ...base, sessionId: 'sess-1' },
        'Review PR #20955',
        { sourceVersion: 3, sessionId: 'sess-2', cwd: '/repo/a' },
      ),
    ).toBeUndefined();
  });

  it('drops attribution when undo restores the pre-apply draft but keeps local edits', () => {
    const withPrevious = {
      ...base,
      previousDraft: 'Original draft before apply',
    };
    expect(
      resolvePromptLinkAttribution(
        withPrevious,
        'Original draft before apply',
        {
          sourceVersion: 3,
          cwd: '/repo/a',
        },
      ),
    ).toBeUndefined();
    expect(
      resolvePromptLinkAttribution(withPrevious, 'Review PR #20955', {
        sourceVersion: 3,
        cwd: '/repo/a',
      }),
    ).toEqual({
      promptLinkId: 'trackedLinkId123456',
      promptLinkEdited: false,
    });
    expect(
      resolvePromptLinkAttribution(withPrevious, 'Review PR #20955 edited', {
        sourceVersion: 3,
        cwd: '/repo/a',
      }),
    ).toEqual({
      promptLinkId: 'trackedLinkId123456',
      promptLinkEdited: true,
    });
  });
});
