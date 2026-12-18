/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { turnBookmarkRequest } from '../../src/daemon/session-turn-bookmarks.js';

describe('turnBookmarkRequest', () => {
  it('builds encoded primary and workspace-qualified mutation requests', () => {
    expect(turnBookmarkRequest('PUT', 's/1', 'turn 1', 'client-1')).toEqual([
      '/session/s%2F1/bookmarks/turn%201',
      'PUT /session/:id/bookmarks/:turnId',
      { method: 'PUT', clientId: 'client-1', mode: 'rest' },
    ]);
    expect(
      turnBookmarkRequest('DELETE', 's-1', 'turn-1', undefined, true),
    ).toEqual([
      '/session/s-1/bookmarks/turn-1',
      'DELETE /workspaces/:workspace/session/:id/bookmarks/:turnId',
      { method: 'DELETE', clientId: undefined, mode: 'rest' },
    ]);
  });
});
