/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { ServeSessionContextCompositionStatus } from '@qwen-code/acp-bridge/status';
import {
  registerSessionContextCompositionRoutes,
  type WithOwnerReadSessionFactory,
} from './session-context-composition.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

function makeStatus(sessionId: string): ServeSessionContextCompositionStatus {
  return {
    v: 1,
    sessionId,
    collectedAt: '2026-12-15T09:00:00.000Z',
    composition: {
      modelName: 'qwen-test',
      contextWindowSize: 128_000,
      contextWindowKnown: true,
      activeHistoryAvailable: true,
      overallAccuracy: 'estimated',
      isCompressed: false,
      redactionStats: {
        internalLayersWithheld: 1,
        hiddenThoughtsOmitted: 0,
        secretsRedactedCount: 0,
      },
      systemPrompt: {
        estimatedTokens: 1200,
        accuracy: 'estimated',
        layers: [],
      },
      startupContext: {
        estimatedTokens: 300,
        accuracy: 'estimated',
        skipped: false,
        items: [],
      },
      compression: {
        isCompressed: false,
        accuracy: 'estimated',
        summaryEstimatedTokens: 0,
        attachmentsEstimatedTokens: 0,
        restoredAttachmentCount: 0,
        hasRetainedTail: false,
        visibility: 'unavailable',
      },
      turns: {
        estimatedTokens: 500,
        accuracy: 'estimated',
        totalTurns: 1,
        truncated: false,
        omittedEarlierTurns: 0,
        items: [],
      },
    },
  };
}

describe('registerSessionContextCompositionRoutes', () => {
  it('routes GET /session/:id/context-composition through withOwnerReadSession to the owning runtime bridge', async () => {
    const app = express();
    const getSessionContextComposition = vi.fn(async (id: string) =>
      makeStatus(id),
    );
    const primaryBridge = {
      getSessionContextComposition: vi.fn(),
    };
    const owningRuntime = {
      bridge: { getSessionContextComposition },
    } as unknown as WorkspaceRuntime;

    let capturedOperation = '';
    const withOwnerReadSession: WithOwnerReadSessionFactory =
      (operation, handler) => (req, res, next) => {
        capturedOperation = operation;
        void handler(
          req,
          res,
          String(req.params['id'] ?? ''),
          owningRuntime,
        ).catch(next);
      };

    registerSessionContextCompositionRoutes(app, { withOwnerReadSession });

    const res = await request(app).get(
      '/session/sess-owned-1/context-composition',
    );

    expect(res.status).toBe(200);
    expect(capturedOperation).toBe('GET /session/:id/context-composition');
    expect(getSessionContextComposition).toHaveBeenCalledExactlyOnceWith(
      'sess-owned-1',
    );
    expect(primaryBridge.getSessionContextComposition).not.toHaveBeenCalled();
    expect(res.body.sessionId).toBe('sess-owned-1');
  });

  it('fails closed without invoking any bridge when withOwnerReadSession rejects an unowned/untrusted session', async () => {
    const app = express();
    const bridgeSpy = vi.fn();
    const withOwnerReadSession: WithOwnerReadSessionFactory =
      () => (_req, res) => {
        res.status(403).json({ error: 'workspace_untrusted' });
      };

    registerSessionContextCompositionRoutes(app, { withOwnerReadSession });

    const res = await request(app).get(
      '/session/sess-foreign/context-composition',
    );

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'workspace_untrusted' });
    expect(bridgeSpy).not.toHaveBeenCalled();
  });
});
