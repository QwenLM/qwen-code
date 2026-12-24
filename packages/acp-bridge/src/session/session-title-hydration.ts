/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

export interface PersistedTitleEntry {
  displayName?: string;
  displayNameSource?: 'auto' | 'manual';
}

/**
 * The child's load response carries no title; recover the persisted one so a
 * restored session's summary (and any sub-session it dispatches) reports its
 * real name. A read failure leaves it unnamed.
 */
export function hydrateRestoredTitle(
  workspaceKey: string,
  sessionId: string,
  opts: { artifactSnapshotRuntimeBaseDir?: string },
  entry: PersistedTitleEntry,
): void {
  if (entry.displayName !== undefined) return;
  try {
    const titleInfo = new SessionService(workspaceKey, {
      runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
    }).getSessionTitleInfo(sessionId);
    if (titleInfo.title) {
      entry.displayName = titleInfo.title;
      entry.displayNameSource =
        titleInfo.source === 'manual' ? 'manual' : 'auto';
    }
  } catch {
    /* title stays unknown */
  }
}
