/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { readSessionPrsDetailed } from '@qwen-code/qwen-code-core/services/session-pr-service.js';

export function sessionPrSidecarPath(
  worktreeSidecarPath: string,
  sessionId: string,
): string {
  return path.join(path.dirname(worktreeSidecarPath), `${sessionId}.pr.json`);
}

/**
 * A session owns an open PR when its persisted PR sidecar records an open
 * binding that is not review-only. Absent sidecars are unprotected; a present
 * but unreadable sidecar is preserved conservatively rather than risking
 * eviction of a checkout that may still back an open PR.
 */
export async function hasOpenOwnedSessionPr(
  worktreeSidecarPath: string,
  sessionId: string,
): Promise<boolean> {
  try {
    const detailed = await readSessionPrsDetailed(
      sessionPrSidecarPath(worktreeSidecarPath, sessionId),
    );
    if (detailed.status === 'absent') return false;
    if (detailed.status !== 'ok') return true;
    return detailed.prs.some(
      (pr) => pr.state === 'open' && pr.source !== 'review',
    );
  } catch {
    return true;
  }
}
