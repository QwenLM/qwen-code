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
type RouteEntry = readonly [HttpMethod, string, number, MutateMode, string];

// Provenance: first derived from the pre-split monolith at ab4b5d675d7d, then
// re-derived from the Express router stack after each main sync and extended
// only by routes main added after that baseline. The additions include
// turn-chapter-title, the three PR action routes from #20346 (update-branch,
// blocking-reviews, and reviews/:reviewId/dismiss), the four PR merge routes
// from #20790, mid-turn reordering from #20845, external-records from #20809,
// the two transcript compaction routes (session and workspace-qualified), and
// restart-recovery dismissal from this branch. The 149-route fixture matches
// the pre-split table on the routes that existed at the baseline, not
// row-for-row: turn-chapter-title does not exist at
// ab4b5d675d7d.
// A green run proves head == this fixture, not head == base.
const EXPECTED_SESSION_ROUTES: readonly RouteEntry[] = [
  ['POST', '/session/:id/title/suggest', 2, 'strict', 'middleware|<anon>'],
  [
    'POST',
    '/workspaces/:workspace/session/:id/title/suggest',
    2,
    'strict',
    'middleware|<anon>',
  ],
  ['GET', '/session/:id/title/history', 1, 'none', '<anon>'],
  [
    'GET',
    '/workspaces/:workspace/session/:id/title/history',
    1,
    'none',
    '<anon>',
  ],
  ['POST', '/session/:id/compact', 2, 'strict', 'middleware|<anon>'],
  [
    'POST',
    '/workspaces/:workspace/session/:id/compact',
    2,
    'strict',
    'middleware|<anon>',
  ],
  ['POST', '/session', 2, 'default', 'middleware|<anon>'],
  ['POST', '/session/:id/load', 2, 'default', 'middleware|<anon>'],
  ['POST', '/session/:id/resume', 2, 'default', 'middleware|<anon>'],
  [
    'POST',
    '/session/:id/worktree-reset',
    2,
    'default',
    'middleware|worktreeResetHandler',
  ],
  [
    'POST',
    '/session/:id/worktree-restore',
    2,
    'default',
    'middleware|worktreeRestoreHandler',
  ],
  [
    'POST',
    '/session/:id/worktree-branch',
    2,
    'default',
    'middleware|worktreeBranchHandler',
  ],
  [
    'POST',
    '/session/:id/worktree-handoff',
    2,
    'default',
    'middleware|worktreeHandoffHandler',
  ],
  ['POST', '/session/:id/move', 2, 'default', 'middleware|<anon>'],
  ['GET', '/session/:id/subagents/:subagentRef', 1, 'none', '<anon>'],
  [
    'POST',
    '/session/:id/subagents/:subagentRef/cancel',
    2,
    'default',
    'middleware|<anon>',
  ],
  ['POST', '/session/:id/branch', 2, 'default', 'middleware|<anon>'],
  [
    'POST',
    '/session/:id/side-task',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['POST', '/session/:id/fork', 2, 'default', 'middleware|<anon>'],
  [
    'POST',
    '/session/:id/sub-sessions',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['POST', '/session/:id/cd', 2, 'default', 'middleware|ownerMutableHandler'],
  ['GET', '/session/:id/retirements/:operationId', 1, 'none', '<anon>'],
  [
    'PUT',
    '/session/:id/retirements/:operationId',
    2,
    'default',
    'middleware|<anon>',
  ],
  ['GET', '/session/:id/status', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/export', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/session/:id/export', 1, 'none', '<anon>'],
  [
    'GET',
    '/workspaces/:workspace/session/:id/archive/export',
    1,
    'none',
    '<anon>',
  ],
  ['GET', '/session/:id/transcript', 1, 'none', '<anon>'],
  [
    'GET',
    '/workspaces/:workspace/session/:id/agent-transcript',
    1,
    'none',
    '<anon>',
  ],
  ['GET', '/workspaces/:workspace/session/:id/transcript', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/session/:id/tool-calls', 1, 'none', '<anon>'],
  ['GET', '/session/:id/turns/:promptId/hooks', 1, 'none', '<anon>'],
  [
    'GET',
    '/workspaces/:workspace/session/:id/turns/:promptId/hooks',
    1,
    'none',
    '<anon>',
  ],
  ['GET', '/session/:id/turn-index', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/session/:id/turn-index', 1, 'none', '<anon>'],
  ['PUT', '/session/:id/bookmarks/:turnId', 2, 'default', 'middleware|<anon>'],
  [
    'DELETE',
    '/session/:id/bookmarks/:turnId',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'PUT',
    '/workspaces/:workspace/session/:id/bookmarks/:turnId',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'DELETE',
    '/workspaces/:workspace/session/:id/bookmarks/:turnId',
    2,
    'default',
    'middleware|<anon>',
  ],
  ['GET', '/session/:id/context', 2, 'none', '<anon>|ownerReadHandler'],
  ['GET', '/session/:id/context-usage', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/stats', 1, 'none', 'ownerReadHandler'],
  [
    'GET',
    '/session/:id/supported-commands',
    2,
    'none',
    '<anon>|ownerReadHandler',
  ],
  ['GET', '/session/:id/tasks', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/tasks/:taskId/runtime', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/agents', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/agent-trace', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/saved-workflows/:name', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/lsp', 1, 'none', 'ownerReadHandler'],
  [
    'POST',
    '/session/:id/mcp-app/tools/call',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'GET',
    '/session/:id/generated-ui/state/:cardId',
    1,
    'none',
    'ownerReadHandler',
  ],
  [
    'PUT',
    '/session/:id/generated-ui/state/:cardId',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  ['GET', '/session/:id/resources', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/hooks', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/sources', 1, 'none', 'ownerReadHandler'],
  [
    'POST',
    '/session/:id/sources',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'DELETE',
    '/session/:id/sources/:sourceId',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  ['GET', '/workspaces/:workspace/artifact-library', 1, 'none', 'handler'],
  [
    'POST',
    '/workspaces/:workspace/artifact-library/query',
    1,
    'none',
    'handler',
  ],
  [
    'POST',
    '/workspaces/:workspace/artifact-library/delete',
    2,
    'strict',
    'middleware|handler',
  ],
  [
    'GET',
    '/workspaces/:workspace/session/:id/artifact-library',
    1,
    'none',
    'handler',
  ],
  [
    'DELETE',
    '/workspaces/:workspace/session/:id/artifact-library/:artifactId',
    2,
    'strict',
    'middleware|handler',
  ],
  ['GET', '/workspaces/:workspace/session/:id/context', 1, 'none', 'handler'],
  ['GET', '/workspaces/:workspace/session/:id/goal', 1, 'none', 'handler'],
  [
    'GET',
    '/workspaces/:workspace/session/:id/attachments',
    1,
    'none',
    'handler',
  ],
  [
    'GET',
    '/workspaces/:workspace/session/:id/attachments/:attachmentId',
    1,
    'none',
    'handler',
  ],
  ['GET', '/session/:id/artifacts', 1, 'none', 'ownerReadHandler'],
  [
    'GET',
    '/session/:id/artifacts/:artifactId/content',
    1,
    'none',
    'ownerReadHandler',
  ],
  [
    'POST',
    '/session/:id/artifacts',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'DELETE',
    '/session/:id/artifacts/:artifactId',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/tasks/:taskId/cancel',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/tasks/:taskId/retry-download',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/tasks/:taskId/workflow-action',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  ['POST', '/session/:id/goal', 2, 'strict', 'middleware|ownerMutableHandler'],
  ['GET', '/session/:id/goal', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/goal-stages', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/team', 1, 'none', 'ownerReadHandler'],
  [
    'POST',
    '/session/:id/goal-stages/ack',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/goal/clear',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/continue',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/attachment-uploads',
    4,
    'default',
    'middleware|jsonParser|attachmentUploadBodyError|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/attachment-uploads/:uploadId/chunks',
    4,
    'default',
    'middleware|rawParser|attachmentUploadBodyError|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/attachment-uploads/:uploadId/complete',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'DELETE',
    '/session/:id/attachment-uploads/:uploadId',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/attachments',
    4,
    'default',
    'middleware|rawParser|<anon>|ownerMutableHandler',
  ],
  ['GET', '/session/:id/attachments', 1, 'none', 'ownerReadHandler'],
  [
    'GET',
    '/session/:id/attachments/:attachmentId',
    1,
    'none',
    'ownerReadHandler',
  ],
  [
    'DELETE',
    '/session/:id/attachments/:attachmentId',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/prompt',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/turn-chapter-title',
    2,
    'default',
    'middleware|ownerReadHandler',
  ],
  [
    'POST',
    '/session/:id/generate',
    2,
    'default',
    'middleware|ownerReadHandler',
  ],
  [
    'POST',
    '/session/:id/heartbeat',
    3,
    'default',
    'middleware|<anon>|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/detach',
    3,
    'default',
    'middleware|<anon>|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/cancel',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/retry-now',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['DELETE', '/session/:id', 1, 'none', '<anon>'],
  ['POST', '/sessions/delete', 2, 'default', 'middleware|<anon>'],
  ['POST', '/sessions/archive', 2, 'default', 'middleware|<anon>'],
  ['POST', '/sessions/unarchive', 2, 'default', 'middleware|<anon>'],
  [
    'POST',
    '/workspaces/:workspace/sessions/delete',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/sessions/archive',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/sessions/unarchive',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'PATCH',
    '/session/:id/metadata',
    3,
    'strict',
    'middleware|<anon>|ownerMutableHandler',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/refresh',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/update-branch',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'GET',
    '/workspaces/:workspace/session/:id/prs/:number/blocking-reviews',
    1,
    'none',
    '<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'GET',
    '/workspaces/:workspace/session/:id/prs/:number/merge-info',
    1,
    'none',
    '<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/merge',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/auto-merge',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/auto-merge/disable',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'GET',
    '/workspaces/:workspace/session/:id/prs/:number/retarget-info',
    1,
    'none',
    '<anon>',
  ],
  [
    'POST',
    '/workspaces/:workspace/session/:id/prs/:number/retarget',
    2,
    'strict',
    'middleware|<anon>',
  ],
  [
    'PATCH',
    '/workspaces/:workspace/session/:id/metadata',
    2,
    'strict',
    'middleware|<anon>',
  ],
  ['PATCH', '/session/:id/organization', 2, 'default', 'middleware|<anon>'],
  [
    'PATCH',
    '/workspaces/:workspace/session/:id/organization',
    2,
    'default',
    'middleware|<anon>',
  ],
  ['GET', '/workspace/:id/session-groups', 1, 'none', '<anon>'],
  ['POST', '/workspace/:id/session-groups', 2, 'default', 'middleware|<anon>'],
  [
    'PATCH',
    '/workspace/:id/session-groups/:groupId',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'DELETE',
    '/workspace/:id/session-groups/:groupId',
    2,
    'default',
    'middleware|<anon>',
  ],
  ['GET', '/workspaces/:workspace/session-groups', 1, 'none', '<anon>'],
  [
    'POST',
    '/workspaces/:workspace/session-groups',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'PATCH',
    '/workspaces/:workspace/session-groups/:groupId',
    2,
    'default',
    'middleware|<anon>',
  ],
  [
    'DELETE',
    '/workspaces/:workspace/session-groups/:groupId',
    2,
    'default',
    'middleware|<anon>',
  ],
  ['GET', '/workspace/:id/sessions', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/sessions', 1, 'none', '<anon>'],
  ['GET', '/workspace/:id/sessions/search', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/sessions/search', 1, 'none', '<anon>'],
  ['POST', '/sessions/search/stream', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/sessions/live-state', 1, 'none', '<anon>'],
  ['POST', '/sessions/live-state', 1, 'none', '<anon>'],
  ['POST', '/sessions/recovery', 1, 'none', '<anon>'],
  ['POST', '/sessions/recovery/continue', 2, 'strict', 'middleware|<anon>'],
  ['POST', '/sessions/recovery/dismiss', 2, 'strict', 'middleware|<anon>'],
  ['GET', '/workspace/:id/session-info', 1, 'none', '<anon>'],
  ['GET', '/workspaces/:workspace/session-info', 1, 'none', '<anon>'],
  [
    'POST',
    '/session/:id/model',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/feedback',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/config-option',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['GET', '/session/:id/report', 2, 'strict', 'middleware|<anon>'],
  ['PUT', '/session/:id/report', 2, 'strict', 'middleware|<anon>'],
  ['DELETE', '/session/:id/report', 2, 'strict', 'middleware|<anon>'],
  ['POST', '/session/:id/report/preview', 2, 'strict', 'middleware|<anon>'],
  [
    'POST',
    '/session/:id/recap',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['POST', '/session/:id/mod-row', 2, 'default', 'middleware|ownerReadHandler'],
  [
    'POST',
    '/session/:id/btw/stream',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'DELETE',
    '/session/:id/btw/stream/:requestId',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['POST', '/session/:id/btw', 2, 'default', 'middleware|ownerMutableHandler'],
  [
    'POST',
    '/session/:id/mid-turn-message',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/mid-turn-messages/send-now',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/mid-turn-messages/reorder',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'DELETE',
    '/session/:id/mid-turn-messages/:messageId',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['GET', '/session/:id/mid-turn-messages', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/pending-prompts', 1, 'none', 'ownerReadHandler'],
  [
    'DELETE',
    '/session/:id/pending-prompts/:promptId',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['GET', '/session/:id/turns/current', 1, 'none', 'ownerReadHandler'],
  ['GET', '/session/:id/turns/:promptId', 1, 'none', 'ownerReadHandler'],
  ['POST', '/session/:id/shell', 2, 'strict', 'middleware|ownerMutableHandler'],
  ['GET', '/session/:id/message-groups', 1, 'none', 'ownerReadHandler'],
  [
    'POST',
    '/session/:id/messages/delete',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  ['GET', '/session/:id/rewind/snapshots', 1, 'none', 'ownerReadHandler'],
  [
    'POST',
    '/session/:id/rewind',
    2,
    'strict',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/approval-mode',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  [
    'POST',
    '/session/:id/language',
    2,
    'default',
    'middleware|ownerMutableHandler',
  ],
  ['POST', '/session/:id/external-records', 2, 'strict', 'middleware|<anon>'],
];

type TaggedHandler = RequestHandler & { [MUTATE_TAG]?: 'default' | 'strict' };

interface RouterLayer {
  name?: string;
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: TaggedHandler }>;
  };
}

function buildApp(): express.Express {
  const app = express();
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
  return app;
}

function routerStackOf(app: express.Express): RouterLayer[] {
  return (app as unknown as { router: { stack: RouterLayer[] } }).router.stack;
}

// Reads the router stack rather than wrapping `app.<verb>`: a wrapper misses
// `app.route()`, `app.all()`, `app.use()` and mounted Routers, and records
// phantom rows for the `app.get(setting)` getter form. The method field stays
// a plain string so a non-route layer surfaces as a mismatched row instead of
// being cast into the HttpMethod union.
function deriveRouteTable(
  stack: RouterLayer[],
): ReadonlyArray<readonly [string, string, number, MutateMode, string]> {
  return stack.map((layer) => {
    const route = layer.route;
    if (!route) return ['MIDDLEWARE', String(layer.name), 0, 'none', ''];
    const methods = Object.keys(route.methods).filter((m) => route.methods[m]);
    const handles = route.stack.map((entry) => entry.handle);
    const tags = handles
      .map((handle) => handle?.[MUTATE_TAG])
      .filter((tag): tag is 'default' | 'strict' => tag !== undefined);
    expect(tags.length).toBeLessThanOrEqual(1);
    return [
      methods.map((m) => m.toUpperCase()).join('|'),
      route.path,
      handles.length,
      tags[0] ?? 'none',
      handles.map((handle) => handle?.name || '<anon>').join('|'),
    ];
  });
}

describe('registerSessionRoutes route table parity', () => {
  it('registers the exact 149 routes in order with matching handler counts and mutate guards', () => {
    const stack = routerStackOf(buildApp());

    // Every layer must be a route: middleware or a mounted Router would mean
    // the registrar grew a surface this table does not describe.
    expect(stack.filter((layer) => !layer.route).map((l) => l.name)).toEqual(
      [],
    );
    const recorded = deriveRouteTable(stack);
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

  it('gives every route its own terminal handler, so a re-point cannot hide behind an identical tuple', () => {
    const stack = routerStackOf(buildApp());
    const pathsByHandler = new Map<TaggedHandler, string[]>();
    for (const layer of stack) {
      const route = layer.route;
      if (!route) continue;
      const terminal = route.stack[route.stack.length - 1]?.handle;
      pathsByHandler.set(terminal, [
        ...(pathsByHandler.get(terminal) ?? []),
        `${Object.keys(route.methods)
          .filter((m) => route.methods[m])
          .join('|')} ${route.path}`,
      ]);
    }
    expect(
      [...pathsByHandler.values()].filter((paths) => paths.length > 1),
    ).toEqual([]);
    expect(pathsByHandler.size).toBe(EXPECTED_SESSION_ROUTES.length);
  });

  it('registers every mutate guard first, so no earlier handler can terminate the chain before it', () => {
    // Presence alone is not reachability: wrappers such as
    // withOwnerMutableSession return a two-arg (req, res) handler that never
    // calls next(), so Express stops there and a guard placed after it never
    // runs — while the (method, path, count, mode) tuple stays identical.
    // Index 0 is the only position that is unconditionally reachable.
    const misplaced: string[] = [];
    for (const layer of routerStackOf(buildApp())) {
      const route = layer.route;
      if (!route) continue;
      const guardIdx = route.stack.findIndex(
        (entry) => entry.handle?.[MUTATE_TAG] !== undefined,
      );
      if (guardIdx > 0) {
        const methods = Object.keys(route.methods)
          .filter((m) => route.methods[m])
          .map((m) => m.toUpperCase())
          .join('|');
        misplaced.push(`${methods} ${route.path} guardIdx=${guardIdx}`);
      }
    }
    expect(misplaced).toEqual([]);
  });

  it('does not record the app.get(setting) getter form as a route', () => {
    const app = buildApp();
    expect(app.get('env')).toBeTypeOf('string');
    expect(deriveRouteTable(routerStackOf(app))).toHaveLength(
      EXPECTED_SESSION_ROUTES.length,
    );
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
