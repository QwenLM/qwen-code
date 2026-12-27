/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function turnBookmarkRequest(
  method: 'PUT' | 'DELETE',
  sessionId: string,
  turnId: string,
  clientId?: string,
  workspaceQualified = false,
) {
  return [
    `/session/${encodeURIComponent(sessionId)}/bookmarks/${encodeURIComponent(turnId)}`,
    `${method} ${workspaceQualified ? '/workspaces/:workspace' : ''}/session/:id/bookmarks/:turnId`,
    { method, clientId, mode: 'rest' as const },
  ] as const;
}
