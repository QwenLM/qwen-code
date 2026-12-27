/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonLogger } from '../daemon-logger.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { invalidateSessionLists } from './session-catalog.js';
import type { ParsedSessionInitialDisplayName } from './session-request-parsers.js';

export function applyInitialSessionDisplayName(
  runtime: WorkspaceRuntime,
  session: {
    sessionId: string;
    attached?: boolean;
    clientId?: string;
    displayName?: string;
  },
  initialDisplayName: ParsedSessionInitialDisplayName | undefined,
  daemonLog?: DaemonLogger,
): void {
  if (!initialDisplayName || session.attached) {
    return;
  }
  try {
    const effective = runtime.bridge.updateSessionMetadata(
      session.sessionId,
      {
        displayName: initialDisplayName.displayName,
        titleSource: initialDisplayName.titleSource,
        ...(initialDisplayName.titleSource === 'auto'
          ? { initialTitle: true }
          : {}),
      },
      session.clientId !== undefined
        ? { clientId: session.clientId }
        : undefined,
    );
    if (effective.displayName !== undefined) {
      session.displayName = effective.displayName;
    }
    invalidateSessionLists(runtime, ['active'], {
      sessionIds: [session.sessionId],
    });
  } catch (titleError) {
    daemonLog?.warn('failed to apply initial displayName on session create', {
      route: 'POST /session',
      sessionId: session.sessionId,
      error:
        titleError instanceof Error ? titleError.message : String(titleError),
    });
  }
}
