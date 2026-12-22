/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_PROMPT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  CHANNEL_BOUND_RELAY_META_KEY,
  CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY,
  registerChannelWorkerPromptAuthorization,
  revokeChannelWorkerPromptAuthorization,
} from '../channel-worker-prompt-authorization.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';

const { prefetchMock } = vi.hoisted(() => ({
  prefetchMock: vi.fn(async () => ({ value: 'tail-uuid-1' })),
}));

vi.mock('../prompt-terminal-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prompt-terminal-ledger.js')>()),
  prefetchBridgeTranscriptTailUuid: prefetchMock,
}));

import { registerSessionRoutes } from './session.js';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'session-pr-ci-receipt-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('POST /session/:id/prompt pr-ci receipt prefetch skip (R1-7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips transcript-tail prefetch on a retried private pr-ci delivery', async () => {
    const workspaceDir = path.join(tmpRoot, randomUUID());
    mkdirSync(workspaceDir, { recursive: true });
    const runtimeBaseDir = path.join(tmpRoot, randomUUID());
    const sessionId = randomUUID();
    const key = `pr-ci:${'a'.repeat(64)}`;
    const authToken = 'channel-worker-token-test';
    registerChannelWorkerPromptAuthorization(authToken, workspaceDir);

    const bridge = {
      isRunning: vi.fn(() => true),
      getSessionSummary: vi.fn(() => ({
        sessionId,
        workspaceCwd: workspaceDir,
        hasActivePrompt: false,
      })),
      getSessionStatus: vi.fn(() => ({
        sessionId,
        workspaceCwd: workspaceDir,
        hasActivePrompt: false,
      })),
      getSessionHistory: vi.fn(() => ({
        lastEventId: 10,
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [],
      })),
      getSessionLastEventId: vi.fn(() => 10),
      getSessionEventEpoch: vi.fn(() => 1),
      sendPrompt: vi.fn(
        (
          _sid: string,
          _req: unknown,
          _sig: unknown,
          ctx: { onPromptAdmitted?: () => void },
        ) => {
          ctx.onPromptAdmitted?.();
          return Promise.resolve();
        },
      ),
    } as unknown as AcpSessionBridge;

    const runtime = {
      workspaceId: randomUUID(),
      workspaceCwd: workspaceDir,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      bridge,
      routeFileSystemFactory: {
        forRequest: vi.fn(),
        assertCanWrite: vi.fn(),
      } as WorkspaceFileSystemFactory,
    } as WorkspaceRuntime;

    try {
      const app = express();
      app.use(express.json());
      const registry = createWorkspaceRegistry([runtime]);
      registerSessionRoutes(app, {
        boundWorkspace: workspaceDir,
        bridge,
        workspaceRegistry: registry,
        archiveCoordinator: {
          runSharedMany: async (_ids, fn) => await fn(),
        } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
        mutate: () => (_req, _res, next) => next(),
        sendBridgeError: (res: Response, err: unknown) => {
          res.status(500).json({ error: String(err) });
        },
        sessionShellCommandEnabled: true,
        languageCodes: ['en'],
      });

      const payload = {
        prompt: [{ type: 'text', text: 'CI failed' }],
        idempotencyKey: key,
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_BOUND_RELAY_META_KEY]: true,
          [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: authToken,
        },
      };

      const first = await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send(payload);
      expect(first.status).toBe(202);
      expect(first.body.deduplicated).not.toBe(true);
      expect(prefetchMock).toHaveBeenCalledTimes(1);

      // Retried private pr-ci delivery hits findPromptReceipt(receiptScope, key)
      // and must NOT run prefetchBridgeTranscriptTailUuid a second time.
      const retry = await request(app)
        .post(`/session/${sessionId}/prompt`)
        .send(payload);
      expect(retry.status).toBe(202);
      expect(retry.body.deduplicated).toBe(true);
      expect(prefetchMock).toHaveBeenCalledTimes(1);
    } finally {
      revokeChannelWorkerPromptAuthorization(authToken);
    }
  });
});
