/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonContextRequestsCaptureAction,
  DaemonSessionClient,
  DaemonSessionContextRequestsStatus,
} from '@qwen-code/sdk/daemon';

export function readSessionContextRequestsAction(
  session: DaemonSessionClient | null | undefined,
  withTimeout: <T>(promise: Promise<T>, message: string) => Promise<T>,
): Promise<DaemonSessionContextRequestsStatus> {
  if (!session) {
    return Promise.reject(new Error('Daemon session is not connected'));
  }
  return withTimeout(
    session.contextRequests(),
    'Load context requests timed out',
  );
}

export function mutateSessionContextRequestsCaptureAction(
  session: DaemonSessionClient | null | undefined,
  action: DaemonContextRequestsCaptureAction,
  withTimeout: <T>(promise: Promise<T>, message: string) => Promise<T>,
): Promise<DaemonSessionContextRequestsStatus> {
  if (!session) {
    return Promise.reject(new Error('Daemon session is not connected'));
  }
  return withTimeout(
    session.setContextRequestsCapture(action),
    'Update context request capture timed out',
  );
}
