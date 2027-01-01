/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import type { TeamTextModel } from './managed-team-text-model.js';
import type { TeamUser } from './managed-team-users.js';
import type { TeamWorkspaceConfig } from './managed-team-workspaces.js';

const maxConcurrent = 8;
const cancel = z.strictObject({
  workspaceId: z.string().trim().min(1).max(256),
  sessionId: z.uuid().toLowerCase(),
  requestId: z.uuid(),
});
const chat = cancel.extend({
  modelId: z.string().min(1).max(128).optional(),
  text: z
    .string()
    .min(1)
    .refine((text) => text.length <= 4000 && text.trim().length > 0),
});
const context = z.object({
  version: z.string(),
  messages: z.array(
    z.object({
      role: z.enum(['user', 'assistant']),
      content: z.string(),
    }),
  ),
});
const saved = z.object({ saved: z.literal(true) });

type Job = {
  modelId: string;
  token: string;
  actorId: string;
  workspaceId: string;
  requestId: string;
  controller: AbortController;
  committing: boolean;
};

export function createTeamChat(
  select: (
    actorId: string,
    workspaceId: string,
    modelId?: string,
  ) => { id: string; run: TeamTextModel } | undefined,
  resolve: (token: string) => TeamUser | undefined,
  config: TeamWorkspaceConfig,
) {
  const router: Router = Router();
  const jobs = new Map<string, Job>();
  let closed = false;

  function abort(job: Job) {
    if (!job.committing) job.controller.abort();
  }

  function handler(schema: typeof chat | typeof cancel): RequestHandler {
    return async (req, res) => {
      const token = /^Bearer +([^\s]+)$/i.exec(
        req.headers.authorization ?? '',
      )?.[1];
      const user = token ? resolve(token) : undefined;
      if (!token || !user?.enabled) {
        res.status(401).json({ error: 'invalid_credentials' });
        return;
      }
      const { actorId } = user;
      res.locals['teamActorId'] = actorId;
      if (user.role !== 'MEMBER') {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      const input = schema.safeParse(req.body);
      if (!input.success) {
        res.status(400).json({ error: 'invalid_input' });
        return;
      }
      const { workspaceId, sessionId, requestId } = input.data;
      if (/^[\w.-]+$/.test(workspaceId))
        res.locals['teamWorkspaceId'] = workspaceId;
      const active = jobs.get(sessionId);
      const text = 'text' in input.data ? input.data.text : undefined;
      if (typeof text !== 'string') {
        if (
          !active ||
          active.token !== token ||
          active.actorId !== actorId ||
          active.workspaceId !== workspaceId ||
          active.requestId !== requestId
        ) {
          res.status(404).json({ error: 'not_found' });
          return;
        }
        if (active.committing) {
          res.status(409).json({ error: 'conflict' });
          return;
        }
        abort(active);
        res.json({ cancelled: true });
        return;
      }
      const selected = select(
        actorId,
        workspaceId,
        'modelId' in input.data && typeof input.data.modelId === 'string'
          ? input.data.modelId
          : undefined,
      );
      if (!selected) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      if (closed) {
        res.status(503).json({ error: 'unavailable' });
        return;
      }
      if (active) {
        res.status(409).json({ error: 'conflict' });
        return;
      }
      if (jobs.size >= maxConcurrent) {
        res.status(429).json({ error: 'rate_limited' });
        return;
      }
      if (res.destroyed) return;
      const controller = new AbortController();
      const { signal } = controller;
      const job: Job = {
        modelId: selected.id,
        token,
        actorId,
        workspaceId,
        requestId,
        controller,
        committing: false,
      };
      jobs.set(sessionId, job);
      const disconnect = () => abort(job);
      res.once('close', disconnect);

      async function post(action: 'context' | 'commit', payload: object) {
        const path = `/internal/managed-workspaces/v1/sessions/chat-${action}`;
        const body = Buffer.from(JSON.stringify(payload));
        const response = await fetch(new URL(path, config.javaUrl), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...signedManagedHeaders({
              method: 'POST',
              path,
              body,
              actorId,
              signingKey: config.signingKey,
              tenantId: config.tenantId,
            }),
          },
          body,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        if (!response.ok) {
          await response.body?.cancel();
          res
            .status(response.status >= 400 ? response.status : 502)
            .json({ error: 'workspace_request_failed' });
          return;
        }
        return response;
      }

      const stillMember = () => {
        const current = resolve(token);
        return (
          current?.enabled &&
          current.role === 'MEMBER' &&
          current.actorId === actorId &&
          !!select(actorId, workspaceId, selected.id)
        );
      };
      try {
        const history = await post('context', { workspaceId, sessionId });
        if (!history) return;
        const { version, messages } = context.parse(await history.json());
        signal.throwIfAborted();
        if (!stillMember()) {
          res.status(401).json({ error: 'invalid_credentials' });
          return;
        }
        const prompt = { role: 'user' as const, content: text };
        // Reserve 1 KiB for the fixed model and envelope, and keep complete recent pairs.
        let remaining = 127 * 1024 - Buffer.byteLength(JSON.stringify(prompt));
        let start = messages.length;
        while (
          start >= 2 &&
          messages[start - 1].role === 'assistant' &&
          messages[start - 2].role === 'user'
        ) {
          remaining -=
            Buffer.byteLength(JSON.stringify(messages[start - 1])) +
            Buffer.byteLength(JSON.stringify(messages[start - 2])) +
            2;
          if (remaining < 0) break;
          start -= 2;
        }
        const reply = await selected.run(
          [...messages.slice(start), prompt],
          signal,
        );
        signal.throwIfAborted();
        if (!stillMember()) {
          res.status(401).json({ error: 'invalid_credentials' });
          return;
        }
        job.committing = true;
        const result = await post('commit', {
          workspaceId,
          sessionId,
          version,
          input: text,
          reply,
        });
        if (result) res.json(saved.parse(await result.json()));
      } catch {
        if (!res.destroyed) {
          if (signal.aborted) res.status(409).json({ error: 'cancelled' });
          else res.status(502).json({ error: 'chat_failed' });
        }
      } finally {
        res.off('close', disconnect);
        jobs.delete(sessionId);
      }
    };
  }

  router.post('/workspaces/sessions/chat', handler(chat));
  router.post('/workspaces/sessions/cancel', handler(cancel));
  return {
    router,
    revokeModels(actorId: string, allowed: string[]) {
      for (const job of jobs.values())
        if (job.actorId === actorId && !allowed.includes(job.modelId))
          abort(job);
    },
    logout(token: string) {
      for (const job of jobs.values()) if (job.token === token) abort(job);
    },
    revoke(actorId: string, workspaceId?: string) {
      for (const job of jobs.values()) {
        if (
          job.actorId === actorId &&
          (workspaceId === undefined || workspaceId === job.workspaceId)
        )
          abort(job);
      }
    },
    close() {
      closed = true;
      for (const job of jobs.values()) abort(job);
    },
  };
}
