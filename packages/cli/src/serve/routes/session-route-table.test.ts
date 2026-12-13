/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import { describe, expect, it } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerSessionRoutes,
  serializeWorkspaceTranscriptResponseForTesting,
  workspaceTranscriptCursorExceedsLimitForTesting,
} from './session.js';

const MUTATE_TAG = Symbol('mutate');

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type MutateMode = 'none' | 'default' | 'strict';
type RouteEntry = readonly [HttpMethod, string, number, MutateMode];

const EXPECTED_SESSION_ROUTES: readonly RouteEntry[] = [
  ['POST', '/session/:id/title/suggest', 2, 'strict'],
  ['POST', '/workspaces/:workspace/session/:id/title/suggest', 2, 'strict'],
  ['POST', '/session', 2, 'default'],
  ['POST', '/session/:id/load', 2, 'default'],
  ['POST', '/session/:id/resume', 2, 'default'],
  ['POST', '/session/:id/worktree-reset', 2, 'default'],
  ['POST', '/session/:id/worktree-restore', 2, 'default'],
  ['POST', '/session/:id/worktree-branch', 2, 'default'],
  ['POST', '/session/:id/worktree-handoff', 2, 'default'],
  ['POST', '/session/:id/move', 2, 'default'],
  ['GET', '/session/:id/subagents/:subagentRef', 1, 'none'],
  ['POST', '/session/:id/subagents/:subagentRef/cancel', 2, 'default'],
  ['POST', '/session/:id/branch', 2, 'default'],
  ['POST', '/session/:id/side-task', 2, 'default'],
  ['POST', '/session/:id/fork', 2, 'default'],
  ['POST', '/session/:id/sub-sessions', 2, 'default'],
  ['POST', '/session/:id/cd', 2, 'default'],
  ['GET', '/session/:id/retirements/:operationId', 1, 'none'],
  ['PUT', '/session/:id/retirements/:operationId', 2, 'default'],
  ['GET', '/session/:id/status', 1, 'none'],
  ['GET', '/session/:id/export', 1, 'none'],
  ['GET', '/workspaces/:workspace/session/:id/export', 1, 'none'],
  ['GET', '/workspaces/:workspace/session/:id/archive/export', 1, 'none'],
  ['GET', '/session/:id/transcript', 1, 'none'],
  ['GET', '/workspaces/:workspace/session/:id/agent-transcript', 1, 'none'],
  ['GET', '/workspaces/:workspace/session/:id/transcript', 1, 'none'],
  ['GET', '/workspaces/:workspace/session/:id/tool-calls', 1, 'none'],
  ['GET', '/session/:id/turns/:promptId/hooks', 1, 'none'],
  [
    'GET',
    '/workspaces/:workspace/session/:id/turns/:promptId/hooks',
    1,
    'none',
  ],
  ['GET', '/session/:id/turn-index', 1, 'none'],
  ['GET', '/workspaces/:workspace/session/:id/turn-index', 1, 'none'],
  ['GET', '/session/:id/context', 2, 'none'],
  ['GET', '/session/:id/context-usage', 1, 'none'],
  ['GET', '/session/:id/stats', 1, 'none'],
  ['GET', '/session/:id/supported-commands', 2, 'none'],
  ['GET', '/session/:id/tasks', 1, 'none'],
  ['GET', '/session/:id/tasks/:taskId/runtime', 1, 'none'],
  ['GET', '/session/:id/agents', 1, 'none'],
  ['GET', '/session/:id/agent-trace', 1, 'none'],
  ['GET', '/session/:id/saved-workflows/:name', 1, 'none'],
  ['GET', '/session/:id/lsp', 1, 'none'],
  ['POST', '/session/:id/mcp-app/tools/call', 2, 'strict'],
  ['GET', '/session/:id/generated-ui/state/:cardId', 1, 'none'],
  ['PUT', '/session/:id/generated-ui/state/:cardId', 2, 'strict'],
  ['GET', '/session/:id/resources', 1, 'none'],
  ['GET', '/session/:id/hooks', 1, 'none'],
  ['GET', '/session/:id/sources', 1, 'none'],
  ['POST', '/session/:id/sources', 2, 'strict'],
  ['DELETE', '/session/:id/sources/:sourceId', 2, 'strict'],
  ['GET', '/workspaces/:workspace/artifact-library', 1, 'none'],
  ['POST', '/workspaces/:workspace/artifact-library/query', 1, 'none'],
  ['POST', '/workspaces/:workspace/artifact-library/delete', 2, 'strict'],
  ['GET', '/workspaces/:workspace/session/:id/artifact-library', 1, 'none'],
  [
    'DELETE',
    '/workspaces/:workspace/session/:id/artifact-library/:artifactId',
    2,
    'strict',
  ],
  ['GET', '/session/:id/artifacts', 1, 'none'],
  ['GET', '/session/:id/artifacts/:artifactId/content', 1, 'none'],
  ['POST', '/session/:id/artifacts', 2, 'strict'],
  ['DELETE', '/session/:id/artifacts/:artifactId', 2, 'strict'],
  ['POST', '/session/:id/tasks/:taskId/cancel', 2, 'strict'],
  ['POST', '/session/:id/tasks/:taskId/workflow-action', 2, 'strict'],
  ['POST', '/session/:id/goal', 2, 'strict'],
  ['GET', '/session/:id/goal', 1, 'none'],
  ['POST', '/session/:id/goal/clear', 2, 'strict'],
  ['POST', '/session/:id/continue', 2, 'strict'],
  ['POST', '/session/:id/attachment-uploads', 4, 'default'],
  ['POST', '/session/:id/attachment-uploads/:uploadId/chunks', 4, 'default'],
  ['POST', '/session/:id/attachment-uploads/:uploadId/complete', 2, 'default'],
  ['DELETE', '/session/:id/attachment-uploads/:uploadId', 2, 'default'],
  ['POST', '/session/:id/attachments', 4, 'default'],
  ['GET', '/session/:id/attachments', 1, 'none'],
  ['GET', '/session/:id/attachments/:attachmentId', 1, 'none'],
  ['DELETE', '/session/:id/attachments/:attachmentId', 2, 'default'],
  ['POST', '/session/:id/prompt', 2, 'default'],
  ['POST', '/session/:id/generate', 2, 'default'],
  ['POST', '/session/:id/heartbeat', 3, 'default'],
  ['POST', '/session/:id/detach', 3, 'default'],
  ['POST', '/session/:id/cancel', 2, 'default'],
  ['DELETE', '/session/:id', 1, 'none'],
  ['POST', '/sessions/delete', 2, 'default'],
  ['POST', '/sessions/archive', 2, 'default'],
  ['POST', '/sessions/unarchive', 2, 'default'],
  ['POST', '/workspaces/:workspace/sessions/delete', 2, 'default'],
  ['POST', '/workspaces/:workspace/sessions/archive', 2, 'default'],
  ['POST', '/workspaces/:workspace/sessions/unarchive', 2, 'default'],
  ['PATCH', '/session/:id/metadata', 3, 'strict'],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/refresh',
    2,
    'strict',
  ],
  ['PATCH', '/workspaces/:workspace/session/:id/metadata', 2, 'strict'],
  ['PATCH', '/session/:id/organization', 2, 'default'],
  ['PATCH', '/workspaces/:workspace/session/:id/organization', 2, 'default'],
  ['GET', '/workspace/:id/session-groups', 1, 'none'],
  ['POST', '/workspace/:id/session-groups', 2, 'default'],
  ['PATCH', '/workspace/:id/session-groups/:groupId', 2, 'default'],
  ['DELETE', '/workspace/:id/session-groups/:groupId', 2, 'default'],
  ['GET', '/workspaces/:workspace/session-groups', 1, 'none'],
  ['POST', '/workspaces/:workspace/session-groups', 2, 'default'],
  ['PATCH', '/workspaces/:workspace/session-groups/:groupId', 2, 'default'],
  ['DELETE', '/workspaces/:workspace/session-groups/:groupId', 2, 'default'],
  ['GET', '/workspace/:id/sessions', 1, 'none'],
  ['GET', '/workspaces/:workspace/sessions', 1, 'none'],
  ['GET', '/workspace/:id/sessions/search', 1, 'none'],
  ['GET', '/workspaces/:workspace/sessions/search', 1, 'none'],
  ['POST', '/sessions/search/stream', 1, 'none'],
  ['GET', '/workspaces/:workspace/sessions/live-state', 1, 'none'],
  ['POST', '/sessions/live-state', 1, 'none'],
  ['POST', '/sessions/recovery', 1, 'none'],
  ['POST', '/sessions/recovery/continue', 2, 'strict'],
  ['GET', '/workspace/:id/session-info', 1, 'none'],
  ['GET', '/workspaces/:workspace/session-info', 1, 'none'],
  ['POST', '/session/:id/model', 2, 'default'],
  ['POST', '/session/:id/feedback', 2, 'default'],
  ['POST', '/session/:id/config-option', 2, 'default'],
  ['POST', '/session/:id/recap', 2, 'default'],
  ['POST', '/session/:id/mod-row', 2, 'default'],
  ['POST', '/session/:id/btw/stream', 2, 'default'],
  ['DELETE', '/session/:id/btw/stream/:requestId', 2, 'default'],
  ['POST', '/session/:id/btw', 2, 'default'],
  ['POST', '/session/:id/mid-turn-message', 2, 'default'],
  ['POST', '/session/:id/mid-turn-messages/send-now', 2, 'default'],
  ['DELETE', '/session/:id/mid-turn-messages/:messageId', 2, 'default'],
  ['GET', '/session/:id/mid-turn-messages', 1, 'none'],
  ['GET', '/session/:id/pending-prompts', 1, 'none'],
  ['DELETE', '/session/:id/pending-prompts/:promptId', 2, 'default'],
  ['GET', '/session/:id/turns/current', 1, 'none'],
  ['GET', '/session/:id/turns/:promptId', 1, 'none'],
  ['POST', '/session/:id/shell', 2, 'strict'],
  ['GET', '/session/:id/message-groups', 1, 'none'],
  ['POST', '/session/:id/messages/delete', 2, 'strict'],
  ['GET', '/session/:id/rewind/snapshots', 1, 'none'],
  ['POST', '/session/:id/rewind', 2, 'strict'],
  ['POST', '/session/:id/approval-mode', 2, 'default'],
  ['POST', '/session/:id/language', 2, 'default'],
];

type TaggedHandler = RequestHandler & { [MUTATE_TAG]?: 'default' | 'strict' };

describe('registerSessionRoutes route table parity', () => {
  it('registers the exact 131 routes in order with matching handler counts and mutate guards', () => {
    const app = express();
    const recorded: RouteEntry[] = [];

    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      const original = app[method].bind(app) as (
        path: string,
        ...handlers: unknown[]
      ) => unknown;
      (app as unknown as Record<string, unknown>)[method] = (
        path: string,
        ...handlers: unknown[]
      ) => {
        const flat = handlers.flat(Infinity) as TaggedHandler[];
        const tags = flat
          .map((handler) => handler?.[MUTATE_TAG])
          .filter((tag): tag is 'default' | 'strict' => tag !== undefined);
        expect(tags.length).toBeLessThanOrEqual(1);
        recorded.push([
          method.toUpperCase() as HttpMethod,
          path,
          flat.length,
          tags[0] ?? 'none',
        ]);
        return original(path, ...handlers);
      };
    }

    const runtime = {
      workspaceId: randomUUID(),
      workspaceCwd: '/repo/primary',
      sessionRuntimeBaseDir: '/repo/primary/.runtime',
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: process.env,
      },
      bridge: {
        markSessionCatalogChanged: () => {},
      } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;

    const result = registerSessionRoutes(app, {
      boundWorkspace: runtime.workspaceCwd,
      bridge: runtime.bridge,
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      archiveCoordinator: {
        runSharedMany: async (_ids: string[], fn: () => Promise<unknown>) =>
          await fn(),
      } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
      mutate: (opts?: { strict?: boolean }) => {
        const middleware: TaggedHandler = (_req, _res, next) => next();
        middleware[MUTATE_TAG] = opts?.strict ? 'strict' : 'default';
        return middleware;
      },
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });

    expect(typeof result.resolveSubagentSessionRuntime).toBe('function');
    expect(recorded).toEqual(EXPECTED_SESSION_ROUTES);

    const currentTurnIdx = recorded.findIndex(
      ([method, path]) =>
        method === 'GET' && path === '/session/:id/turns/current',
    );
    const paramTurnIdx = recorded.findIndex(
      ([method, path]) =>
        method === 'GET' && path === '/session/:id/turns/:promptId',
    );
    expect(currentTurnIdx).toBeGreaterThan(-1);
    expect(currentTurnIdx).toBeLessThan(paramTurnIdx);
  });

  it('preserves testing re-exports from routes/session.ts', () => {
    expect(typeof workspaceTranscriptCursorExceedsLimitForTesting).toBe(
      'function',
    );
    expect(typeof serializeWorkspaceTranscriptResponseForTesting).toBe(
      'function',
    );
    expect(
      workspaceTranscriptCursorExceedsLimitForTesting('x'.repeat(64 * 1024)),
    ).toBe(false);
    expect(
      workspaceTranscriptCursorExceedsLimitForTesting(
        'x'.repeat(64 * 1024 + 1),
      ),
    ).toBe(true);
  });
});
