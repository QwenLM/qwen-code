/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import type { SessionCard } from '../overview/overview-model';
import {
  canEmbedCardInSidePane,
  resolveSidePaneHistoryPageSize,
  SIDE_PANE_EMBEDDED_SESSION_DEFAULTS,
} from './side-pane-shared';

function card(
  extra: Partial<
    Pick<SessionCard, 'sourceType' | 'sourceId' | 'worktree'>
  > = {},
): Pick<SessionCard, 'sourceType' | 'sourceId' | 'worktree'> {
  return { sourceType: 'workspace', ...extra };
}

describe('side pane shared helpers', () => {
  it('treats live voice and removed worktree cards as non-embeddable with distinct reasons', () => {
    expect(canEmbedCardInSidePane(card())).toEqual({ ok: true });
    expect(canEmbedCardInSidePane(card({ sourceType: 'standalone' }))).toEqual({
      ok: true,
    });
    expect(
      canEmbedCardInSidePane(
        card({
          worktree: {
            slug: 'wt-active',
            path: '/ws-wt-active',
            branch: 'feat/active',
            canRestore: true,
          },
        }),
      ),
    ).toEqual({ ok: true });
    expect(canEmbedCardInSidePane(card({ sourceType: 'qwen-live' }))).toEqual({
      ok: false,
      reason: 'liveVoice',
    });
    expect(
      canEmbedCardInSidePane(card({ sourceId: 'realtime_voice:conv-1' })),
    ).toEqual({ ok: false, reason: 'liveVoice' });
    expect(
      canEmbedCardInSidePane(
        card({
          worktree: {
            kind: 'worktree',
            worktreeRemoved: { archiveKey: 'arch-1' },
            canRestore: true,
          } as SessionCard['worktree'],
        }),
      ),
    ).toEqual({ ok: false, reason: 'removedWorktree' });
  });

  it('shares embedded provider defaults and history page size resolution', () => {
    expect(SIDE_PANE_EMBEDDED_SESSION_DEFAULTS).toEqual({
      subagentTranscriptMode: 'summary',
      maxBlocks: WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
      suppressOwnUserEcho: true,
      autoConnect: true,
    });
    expect(resolveSidePaneHistoryPageSize(undefined)).toBe(
      WEB_SHELL_HISTORY_PAGE_SIZE,
    );
    expect(resolveSidePaneHistoryPageSize(120)).toBe(120);
  });
});
