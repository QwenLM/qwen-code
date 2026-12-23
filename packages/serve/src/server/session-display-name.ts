/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionArchiveState,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';

export interface HydrateSessionDisplayNameOptions {
  liveDisplayName?: string;
  storageSessionId: string;
  archiveState?: SessionArchiveState;
  sessionService: Pick<SessionService, 'getSessionListItem'>;
}

/**
 * Resolves a session's display name for restore/status responses without
 * mutating the bridge entry: an in-memory rename wins immediately, and
 * otherwise the persisted custom title or first prompt is read on demand so
 * auto-titling and catalog merge semantics stay untouched.
 */
export async function hydrateSessionDisplayName({
  liveDisplayName,
  storageSessionId,
  archiveState = 'active',
  sessionService,
}: HydrateSessionDisplayNameOptions): Promise<string | undefined> {
  if (liveDisplayName && liveDisplayName.trim().length > 0) {
    return liveDisplayName;
  }
  try {
    const item = await sessionService.getSessionListItem(
      storageSessionId,
      archiveState,
    );
    const persisted = item?.customTitle || item?.prompt;
    return persisted && persisted.trim().length > 0 ? persisted : undefined;
  } catch {
    return undefined;
  }
}
