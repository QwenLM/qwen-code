/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { forwardSessionContextPreviewRead } from './context-preview-route.js';
import { sendBridgeError } from '../server/error-response.js';

describe('forwardSessionContextPreviewRead', () => {
  it('forwards whitelisted requests with runtime trust bit', async () => {
    const payload = {
      v: 1 as const,
      sessionId: 's-1',
      workspaceCwd: '/repo',
      capturedAt: '2026-12-15T00:00:00.000Z',
      preview: {
        kind: 'auto_memory' as const,
        recallMode: 'legacy' as const,
        protectedInstructionsOmitted: true as const,
        catalogEvidence: 'unavailable' as const,
        entries: [],
        redactedCount: 0,
      },
    };
    const bridge = {
      getSessionContextPreviewStatus: vi.fn().mockResolvedValue(payload),
    };

    const res = await forwardSessionContextPreviewRead(
      bridge,
      's-1',
      { kind: 'auto_memory', scope: 'project', entry: 'feedback/rule.md' },
      false,
    );

    expect(res).toEqual({ ok: true, data: payload });
    expect(bridge.getSessionContextPreviewStatus).toHaveBeenCalledWith(
      's-1',
      { kind: 'auto_memory', scope: 'project', entry: 'feedback/rule.md' },
      { trusted: false },
    );
  });

  it('rejects arbitrary paths and invalid kinds without touching the bridge', async () => {
    const bridge = {
      getSessionContextPreviewStatus: vi.fn(),
    };

    const traversal = await forwardSessionContextPreviewRead(
      bridge,
      's-1',
      { kind: 'auto_memory', scope: 'project', entry: '../../etc/passwd' },
      true,
    );
    expect(traversal.ok).toBe(false);

    const unknownKind = await forwardSessionContextPreviewRead(
      bridge,
      's-1',
      { kind: 'system_prompt', name: 'base' },
      true,
    );
    expect(unknownKind.ok).toBe(false);
    expect(bridge.getSessionContextPreviewStatus).not.toHaveBeenCalled();
  });

  it('maps context preview JSON-RPC errors to 404 and 400 in sendBridgeError', () => {
    const makeRes = () => {
      const json = vi.fn();
      const status = vi.fn().mockReturnValue({ json });
      return { res: { status } as unknown as Response, status, json };
    };

    const notFound = makeRes();
    sendBridgeError(
      notFound.res,
      {
        code: -32004,
        message: 'Skill "ghost" is not available.',
        data: { errorKind: 'context_preview_not_found' },
      },
      { route: 'GET /session/:id/context-preview', sessionId: 's-1' },
    );
    expect(notFound.status).toHaveBeenCalledWith(404);
    expect(notFound.json).toHaveBeenCalledWith({
      error: 'Skill "ghost" is not available.',
      code: 'context_preview_not_found',
    });

    const invalid = makeRes();
    sendBridgeError(
      invalid.res,
      {
        code: -32602,
        message: 'Invalid preview kind',
        data: { errorKind: 'invalid_context_preview_request' },
      },
      { route: 'GET /session/:id/context-preview', sessionId: 's-1' },
    );
    expect(invalid.status).toHaveBeenCalledWith(400);
    expect(invalid.json).toHaveBeenCalledWith({
      error: 'Invalid preview kind',
      code: 'invalid_context_preview_request',
    });
  });
});
