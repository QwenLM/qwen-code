/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import { isLiveVoiceCard, type SessionCard } from '../overview/overview-model';

export type SidePaneEmbedCheck =
  | { ok: true }
  | { ok: false; reason: 'liveVoice' | 'removedWorktree' };

export function canEmbedCardInSidePane(
  card: Pick<SessionCard, 'sourceType' | 'sourceId' | 'worktree'>,
): SidePaneEmbedCheck {
  if (isLiveVoiceCard(card)) {
    return { ok: false, reason: 'liveVoice' };
  }
  if (card.worktree?.worktreeRemoved !== undefined) {
    return { ok: false, reason: 'removedWorktree' };
  }
  return { ok: true };
}

export const SIDE_PANE_EMBEDDED_SESSION_DEFAULTS = {
  subagentTranscriptMode: 'summary',
  maxBlocks: WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
  suppressOwnUserEcho: true,
  autoConnect: true,
} as const;

export function resolveSidePaneHistoryPageSize(
  historyPageSize?: number,
): number {
  return historyPageSize ?? WEB_SHELL_HISTORY_PAGE_SIZE;
}
