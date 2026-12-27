/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import type {
  RegisterSessionFields,
  registerSession,
} from '@qwen-code/qwen-code-core/services/session-registry.js';
import { manualSessionDisplayName } from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { normalizeSessionIdForLookup } from '../config/session-id.js';

/**
 * Capture all paths together. Registration writes HOME and must not wait for
 * the optional project title, even when the project filesystem stalls.
 */
export function startSessionRegistration(
  config: Config,
  register: typeof registerSession,
  fields: Pick<
    RegisterSessionFields,
    'sessionId' | 'kind' | 'qwenVersion' | 'slot'
  >,
): void {
  const cwd = config.getTargetDir();
  const projectRoot = config.storage?.getProjectRoot?.();
  const projectDir = config.storage?.getProjectDir?.();
  // ACP keys the registry by canonical UUID. The title file keeps the
  // original spelling, which matters on case-sensitive filesystems.
  const persistedId = config.getSessionId();
  const sameSession =
    normalizeSessionIdForLookup(persistedId) ===
    normalizeSessionIdForLookup(fields.sessionId);
  config.trackSessionRegistration(
    register({ ...fields, cwd, ...(projectRoot ? { projectRoot } : {}) }),
    projectDir && sameSession
      ? manualSessionDisplayName(join(projectDir, 'chats'), persistedId)
      : undefined,
  );
}
