/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';

type Message = { role: 'user' | 'assistant'; text: string };
type Event = {
  id: string;
  version: string;
  kind: string;
  workspaceId?: string;
  sessionId?: string;
  summary: string;
  occurredAt: number;
};
interface InboxAgentDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  events: () => Promise<Event[]>;
  models: () => Promise<Array<{ id: string; label: string }>>;
  analyze: (input: {
    events: Event[];
    modelServiceId: string;
    question?: string;
    messages: Message[];
    signal: AbortSignal;
  }) => Promise<{ answer: string; groups: unknown[] }>;
}

function validBody(
  body: unknown,
): body is { modelServiceId: string; question?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const { modelServiceId, question } = body as Record<string, unknown>;
  return (
    Object.keys(body).every(
      (key) => key === 'modelServiceId' || key === 'question',
    ) &&
    typeof modelServiceId === 'string' &&
    modelServiceId.length <= 256 &&
    modelServiceId.trim() !== '' &&
    (question === undefined ||
      (typeof question === 'string' && question.length <= 2000))
  );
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
    | { modelServiceId: string; evidence: string; messages: Message[] }
    | undefined;
  let busy = false;
  async function snapshot() {
    const [events, models] = await Promise.all([deps.events(), deps.models()]);
    const evidence = JSON.stringify(events);
    const previous = history;
    if (
      previous &&
      (previous.evidence !== evidence ||
        !models.some((model) => model.id === previous.modelServiceId))
    )
      history = undefined;
    return { events, models, evidence };
  }
  app.get(
    '/daemon/inbox/agent',
    deps.strictGate,
    primary,
    async (_req, res) => {
      try {
        const { models } = await snapshot();
        res.json({ models, messages: history?.messages ?? [] });
      } catch {
        history = undefined;
        res.status(503).json({ error: 'Inbox unavailable' });
      }
    },
  );
  app.post(
    '/daemon/inbox/agent',
    deps.strictGate,
    primary,
    async (req, res) => {
      if (!validBody(req.body)) {
        res.status(400).json({ error: 'Invalid inbox request' });
        return;
      }
      if (busy) {
        res.status(429).json({ error: 'Inbox analysis in progress' });
        return;
      }
      busy = true;
      const { modelServiceId, question } = req.body;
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
        const { events, models, evidence } = await snapshot();
        if (signal.aborted) return;
        if (!models.some((model) => model.id === modelServiceId)) {
          res.status(400).json({ error: 'Unknown inbox model' });
          return;
        }
        if (history?.modelServiceId !== modelServiceId) history = undefined;
        const messages = history?.messages ?? [];
        const result = await deps.analyze({
          events,
          modelServiceId,
          question,
          messages,
          signal,
        });
        if (signal.aborted) return;
        const latest = await snapshot();
        if (signal.aborted) return;
        if (
          latest.evidence !== evidence ||
          !latest.models.some((model) => model.id === modelServiceId)
        ) {
          res
            .status(409)
            .json({ error: 'Inbox changed; refresh before retrying' });
          return;
        }
        history = {
          modelServiceId,
          evidence,
          messages: [
            ...messages.slice(-10),
            { role: 'user', text: question || 'Analyze inbox' },
            { role: 'assistant', text: result.answer },
          ],
        };
        res.json({ answer: result.answer, groups: result.groups, events });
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
