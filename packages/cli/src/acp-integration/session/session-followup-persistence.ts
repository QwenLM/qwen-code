/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  removeSessionFollowupSidecar,
  sessionFollowupSidecarPathForTranscript,
  writeSessionFollowupSidecar,
  type SessionFollowupSidecar,
} from '@qwen-code/qwen-code-core/services/session-followup-sidecar.js';

export interface FollowupSidecarRecorderLike {
  getActiveTranscriptPath?: () => string | undefined;
  flush?: () => Promise<void>;
}

export async function persistSessionFollowupSidecar(
  recorder: FollowupSidecarRecorderLike | undefined,
  data: Omit<SessionFollowupSidecar, 'version' | 'updatedAt'>,
  canPersist: () => boolean,
): Promise<void> {
  const transcriptPath = recorder?.getActiveTranscriptPath?.();
  if (!transcriptPath) return;
  try {
    await recorder?.flush?.();
  } catch {
    // Best-effort flush before sidecar persistence.
  }
  if (!canPersist()) return;
  writeSessionFollowupSidecar(
    sessionFollowupSidecarPathForTranscript(transcriptPath),
    { ...data, updatedAt: Date.now() },
  );
}

export function clearSessionFollowupSidecar(
  recorder: FollowupSidecarRecorderLike | undefined,
): void {
  const transcriptPath = recorder?.getActiveTranscriptPath?.();
  if (!transcriptPath) return;
  removeSessionFollowupSidecar(
    sessionFollowupSidecarPathForTranscript(transcriptPath),
  );
}
