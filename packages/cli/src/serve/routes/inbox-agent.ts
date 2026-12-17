/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import type { InboxEvent } from '../inbox/events.js';
import { createInboxConversation } from '../inbox/conversation.js';
import {
  inboxRoutes,
  type InboxModelConfig,
} from '../inbox/conversation-model.js';
import { triageInbox, type TriageOptions } from '../inbox/triage.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

type Message = { role: 'user' | 'assistant'; text: string };
interface InboxAgentDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  events: () => InboxEvent[];
  config: () => InboxModelConfig;
  registry: Pick<WorkspaceRegistry, 'list' | 'getByWorkspaceId'>;
}
const body = z.strictObject({
  modelServiceId: z.string().min(1).max(256),
  question: z.string().max(2000).optional(),
});

function inspector(
  registry: InboxAgentDeps['registry'],
): TriageOptions['inspect'] {
  const sessions = new Map<
    string,
    ReturnType<WorkspaceRegistry['primary']['bridge']['listWorkspaceSessions']>
  >();
  return async ({ workspaceId, sessionId }) => {
    const runtime = registry.getByWorkspaceId(workspaceId);
    if (!runtime?.trusted) return;
    const rows =
      sessions.get(workspaceId) ??
      runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd);
    sessions.set(workspaceId, rows);
    const row = rows.find(
      (s) =>
        s.sessionId === sessionId &&
        s.workspaceCwd === runtime.workspaceCwd &&
        !s.isArchived,
    );
    if (!row) return;
    const state =
      row.pendingInteractionCount ||
      row.isWaitingForPermission ||
      row.isWaitingForUserQuestion ||
      row.hasTurnError
        ? 'human'
        : row.hasActivePrompt ||
            row.pendingPromptCount ||
            row.hasRunningBackgroundTasks ||
            row.activeWorkState === 'active'
          ? 'busy'
          : row.activeWorkState === 'idle'
            ? 'idle'
            : undefined;
    if (state) return { workspaceId, sessionId, state };
    return;
  };
}

export function registerInboxAgentRoutes(
  app: Application,
  deps: InboxAgentDeps,
): void {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const primary: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (authorized(req)) next();
    else res.status(403).json({ error: 'Primary daemon credential required' });
  };
  let history:
    | {
        modelServiceId: string;
        evidence: string;
        messages: Message[];
        expires: number;
      }
    | undefined;
  let busy = false;
  function snapshot() {
    const events = deps.events();
    const config = deps.config();
    const routes = inboxRoutes(config);
    const evidence = createHash('sha256')
      .update(JSON.stringify([events, routes]))
      .digest('hex');
    if (
      history &&
      (history.evidence !== evidence || history.expires <= Date.now())
    )
      history = undefined;
    return { events, routes, evidence, config };
  }
  app.get('/daemon/inbox/agent', deps.strictGate, primary, (_req, res) => {
    try {
      const { routes } = snapshot();
      res.json({
        models: routes.map(({ id, label }) => ({ id, label })),
        messages: history?.messages ?? [],
      });
    } catch {
      history = undefined;
      res.status(503).json({ error: 'Inbox unavailable' });
    }
  });
  app.post(
    '/daemon/inbox/agent',
    deps.strictGate,
    primary,
    async (req, res) => {
      const parsed = body.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid inbox request' });
        return;
      }
      if (busy) {
        res.status(429).json({ error: 'Inbox analysis in progress' });
        return;
      }
      busy = true;
      const startedAt = Date.now();
      const { modelServiceId, question } = parsed.data;
      const controller = new AbortController();
      const { signal } = controller;
      const cancel = () => controller.abort();
      res.once('close', cancel);
      const timer = setTimeout(() => {
        cancel();
        if (!res.destroyed)
          res.status(504).json({ error: 'Inbox analysis timed out' });
      }, 60000);
      try {
        const { events, routes, evidence, config } = snapshot();
        const route = routes.find((model) => model.id === modelServiceId);
        if (!route) {
          res.status(400).json({ error: 'Unknown inbox model' });
          return;
        }
        const startingHistory = history;
        const previous =
          history?.modelServiceId === modelServiceId ? history : undefined;
        const reset = previous === undefined;
        const messages = previous?.messages ?? [];
        const current = () =>
          snapshot().evidence === evidence && history === startingHistory;
        const conversation = createInboxConversation({
          messages,
          getConfig: () => config,
          getContextKey: () => (current() ? evidence : undefined),
        });
        const result = await triageInbox({
          events,
          question,
          signal,
          trustedWorkspaceIds: new Set(
            deps.registry
              .list()
              .filter((r) => r.trusted)
              .map((r) => r.workspaceId),
          ),
          inspect: inspector(deps.registry),
          run: (prompt) => conversation.run({ modelServiceId, prompt, signal }),
        });
        if (signal.aborted) return;
        if (!current()) {
          res
            .status(409)
            .json({ error: 'Inbox changed; refresh before retrying' });
          return;
        }
        if (events.length && !result.incomplete)
          history = {
            modelServiceId,
            evidence,
            expires: previous?.expires ?? startedAt + 1800000,
            messages: [
              ...messages.slice(-10),
              { role: 'user', text: question || 'Analyze inbox' },
              { role: 'assistant', text: result.answer },
            ],
          };
        else if (previous === undefined && startingHistory !== undefined)
          history = undefined;
        res.json({
          answer: result.answer,
          groups: result.groups,
          events,
          reset,
        });
      } catch {
        if (!signal.aborted)
          res.status(502).json({ error: 'Inbox analysis unavailable' });
      } finally {
        clearTimeout(timer);
        res.off('close', cancel);
        busy = false;
      }
    },
  );
}
