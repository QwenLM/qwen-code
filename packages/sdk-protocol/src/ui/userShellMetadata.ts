/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonUiEvent, DaemonUserShellTranscriptBlock } from './types.js';

export function userShellEventMetadata(
  event: Extract<
    DaemonUiEvent,
    { type: 'user.shell.command' | 'user.shell.output' }
  >,
  stream?: 'stdout' | 'stderr',
): Partial<DaemonUserShellTranscriptBlock> {
  return {
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    ...(event.backgroundTurn
      ? {
          backgroundTurn: event.backgroundTurn,
          promptId: event.backgroundTurn.turnId,
        }
      : {}),
    ...(event.serverTimestamp !== undefined
      ? { serverTimestamp: event.serverTimestamp }
      : {}),
    ...(event.segmentId ? { segmentId: event.segmentId } : {}),
    ...(stream ? { stream } : {}),
  };
}
