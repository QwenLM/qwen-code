/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonContextRequestsCaptureAction,
  DaemonSessionContextRequestsStatus,
} from './context-request-types.js';

export type { DaemonSessionContextRequestsStatus };

export function buildContextRequestsCall(
  baseUrl: string,
  sessionId: string,
  buildHeaders: (extra?: Record<string, string>) => Record<string, string>,
  action?: DaemonContextRequestsCaptureAction,
): { url: string; init: RequestInit; label: string } {
  const encodedId = encodeURIComponent(sessionId);
  if (action === undefined) {
    return {
      url: `${baseUrl}/session/${encodedId}/context-requests`,
      init: { headers: buildHeaders({}) },
      label: 'GET /session/:id/context-requests',
    };
  }
  return {
    url: `${baseUrl}/session/${encodedId}/context-requests/capture`,
    init: {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action }),
    },
    label: 'POST /session/:id/context-requests/capture',
  };
}

export async function parseContextRequestsRes(
  res: Response,
  failOnError: (res: Response, context: string) => Promise<Error>,
  label: string,
): Promise<DaemonSessionContextRequestsStatus> {
  if (!res.ok) throw await failOnError(res, label);
  return (await res.json()) as DaemonSessionContextRequestsStatus;
}
