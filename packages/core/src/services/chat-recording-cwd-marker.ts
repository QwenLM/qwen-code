/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  removeSessionCwdSidecar,
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';

export interface CwdMarkerSyncInput {
  storage:
    | { getProjectDir?: () => string; getProjectRoot?: () => string }
    | undefined;
  sessionId: string;
  cwd: string;
  cachedKey: string | undefined;
  managed: boolean;
}

/**
 * Keeps the durable cwd marker beside the transcript in sync with the
 * recorder's current working directory. A failed write removes any older
 * marker so a stale directory is never trusted as evidence.
 */
export function syncSessionCwdMarker(
  input: CwdMarkerSyncInput,
): string | undefined {
  if (input.managed) return input.cachedKey;
  if (!/^[a-zA-Z0-9._-]+$/.test(input.sessionId)) return input.cachedKey;
  const storage = input.storage;
  if (!storage || typeof storage.getProjectDir !== 'function') {
    return input.cachedKey;
  }
  const storageRoot =
    typeof storage.getProjectRoot === 'function'
      ? storage.getProjectRoot()
      : undefined;
  const projectRoot =
    storageRoot && storageRoot !== input.cwd ? storageRoot : undefined;
  const chatsDir = path.join(storage.getProjectDir(), 'chats');
  const filePath = sessionCwdSidecarPath(chatsDir, input.sessionId);
  const key = `${filePath}\0${input.cwd}\0${projectRoot ?? ''}`;
  if (input.cachedKey === key) return input.cachedKey;
  if (writeSessionCwdSidecar(filePath, input.cwd, projectRoot)) return key;
  removeSessionCwdSidecar(filePath);
  return undefined;
}
