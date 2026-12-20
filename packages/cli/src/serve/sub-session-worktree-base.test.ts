/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { resolveSessionWorktreeBase } from './sub-session-worktree-base.js';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';

/**
 * Records every sidecar path the resolver asks for. The resolver reads that
 * path when the base session is not live, so the recorded calls are the
 * filesystem reach of a caller-supplied id.
 */
function harness() {
  const asked: string[] = [];
  const service = {
    getWorktreeSessionPath(sessionId: string) {
      asked.push(sessionId);
      return `/runtime/chats/${sessionId}.worktree.json`;
    },
    // No transcript in the active directory either, so the plain-session
    // fallback refuses and the refusal still comes from the missing evidence.
    readCatalogSessionItem: async () => null,
  } as unknown as SessionService;
  const bridge = {
    getSessionExecutionSnapshot(sessionId: string) {
      throw new SessionNotFoundError(sessionId);
    },
  } as unknown as AcpSessionBridge;
  return { asked, service, bridge };
}

describe('resolveSessionWorktreeBase base-session id shape', () => {
  it.each([
    ['parent traversal', '../../outside'],
    ['absolute path', '/etc/passwd'],
    ['nested path', 'nested/child'],
    ['windows separator', '..\\outside'],
    ['bare traversal', '..'],
    ['empty', ''],
  ])('refuses %s before asking for a sidecar path', async (_label, id) => {
    const h = harness();

    await expect(
      resolveSessionWorktreeBase({
        bridge: h.bridge,
        workspaceCwd: '/ws',
        baseSessionId: id,
        service: h.service,
      }),
    ).resolves.toBeNull();
    expect(h.asked).toEqual([]);
  });

  it.each([
    ['a canonical UUID', SESSION_ID],
    ['a legacy short id', 'sub-1'],
  ])('still resolves %s through the sidecar lookup', async (_label, id) => {
    const h = harness();
    const getSessionExecutionSnapshot = vi.fn(() => {
      throw new SessionNotFoundError(id);
    });

    await expect(
      resolveSessionWorktreeBase({
        bridge: { getSessionExecutionSnapshot } as unknown as AcpSessionBridge,
        workspaceCwd: '/ws',
        baseSessionId: id,
        service: h.service,
      }),
    ).resolves.toBeNull();
    // The refusal above comes from the missing sidecar, not the shape gate:
    // an accepted id must still reach the lookup, or the gate would be a no-op
    // that also refuses every legitimate base.
    expect(getSessionExecutionSnapshot).toHaveBeenCalledWith(id);
    expect(h.asked).toEqual([id]);
  });
});
