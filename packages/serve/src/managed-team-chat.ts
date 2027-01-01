/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import {
  isWellFormedText,
  type TeamTextModel,
} from './managed-team-text-model.js';
import type { TeamUser } from './managed-team-users.js';
import type { TeamWorkspaceConfig } from './managed-team-workspaces.js';

const maxConcurrent = 8;
const maxConcurrentPerActor = 2;

function isJavaWhitespace(code: number) {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0x1c && code <= 0x1f) ||
    code === 0x20 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x2006) ||
    (code >= 0x2008 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x205f ||
    code === 0x3000
  );
}

function validText(text: string, limit: number) {
  return (
    text.length > 0 &&
    text.length <= limit &&
    isWellFormedText(text) &&
    text.trim().length > 0 &&
    Array.from(text).some((char) => !isJavaWhitespace(char.codePointAt(0) ?? 0))
  );
}

const cancel = z.strictObject({
  workspaceId: z.string().trim().min(1).max(256),
  sessionId: z.uuid().toLowerCase(),
  requestId: z.uuid(),
});
const chat = cancel.extend({
  modelId: z.string().min(1).max(128).optional(),
  text: z.string().refine((text) => validText(text, 4000)),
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
const errorEnvelope = z.object({
  error: z.object({ code: z.string() }),
});

type AbortReason =
  | 'cancel'
  | 'disconnect'
  | 'logout'
  | 'revoke'
  | 'model_revoke'
  | 'close';
type Stage = 'context' | 'model' | 'commit' | 'parse';
type Job = {
  modelId: string;
  token: string;
  actorId: string;
  workspaceId: string;
  requestId: string;
  controller: AbortController;
  committing: boolean;
  abortedBy?: AbortReason;
  finished: Promise<void>;
};

export function createTeamChat(
  select: (
    actorId: string,
    workspaceId: string,
    modelId?: string,
  ) => { id: string; run: TeamTextModel } | undefined,
  resolve: (token: string) => TeamUser | undefined,
  config: TeamWorkspaceConfig,
  available: (actorId: string) => Array<{ id: string; model: string }>,
) {
  const router: Router = Router();
  const jobs = new Map<string, Job>();
  let closed = false;

  function abort(job: Job, reason: AbortReason) {
    if (job.committing) return;
    if (!job.abortedBy) job.abortedBy = reason;
    job.controller.abort();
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
          await active.finished;
          if (!res.destroyed) res.status(409).json({ error: 'conflict' });
          return;
        }
        abort(active, 'cancel');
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
      function denyModel() {
        res.status(403).json({
          error: 'model_not_allowed',
          models: available(actorId),
        });
      }
      if (!selected) {
        denyModel();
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
      if (
        [...jobs.values()].filter((job) => job.actorId === actorId).length >=
        maxConcurrentPerActor
      ) {
        res.status(429).json({ error: 'rate_limited' });
        return;
      }
      if (jobs.size >= maxConcurrent) {
        res.status(429).json({ error: 'rate_limited' });
        return;
      }
      if (res.destroyed) return;
      const controller = new AbortController();
      const { signal } = controller;
      let settle!: () => void;
      const finished = new Promise<void>((resolveJob) => {
        settle = resolveJob;
      });
      const job: Job = {
        modelId: selected.id,
        token,
        actorId,
        workspaceId,
        requestId,
        controller,
        committing: false,
        finished,
      };
      jobs.set(sessionId, job);
      const disconnect = () => abort(job, 'disconnect');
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
          let error = 'workspace_request_failed';
          if (response.status === 409) {
            const parsed = errorEnvelope.safeParse(
              await response.json().catch(() => undefined),
            );
            if (
              parsed.success &&
              parsed.data.error.code === 'session_not_chattable'
            )
              error = parsed.data.error.code;
          } else {
            await response.body?.cancel();
          }
          signal.throwIfAborted();
          res
            .status(response.status >= 400 ? response.status : 502)
            .json({ error });
          return;
        }
        return response;
      }

      const stillMember = () => {
        const current = resolve(token);
        return (
          current?.enabled &&
          current.role === 'MEMBER' &&
          current.actorId === actorId
        );
      };
      function hasAccess(modelId: string) {
        if (!stillMember()) {
          res.status(401).json({ error: 'invalid_credentials' });
          return false;
        }
        if (!select(actorId, workspaceId, modelId)) {
          denyModel();
          return false;
        }
        return true;
      }
      let stage: Stage = 'context';
      try {
        const history = await post('context', { workspaceId, sessionId });
        if (!history) return;
        stage = 'parse';
        const { version, messages } = context.parse(await history.json());
        signal.throwIfAborted();
        if (!hasAccess(selected.id)) return;
        stage = 'model';
        const prompt = { role: 'user' as const, content: text };
        const remainingBudget =
          127 * 1024 - Buffer.byteLength(JSON.stringify(prompt));
        let remaining = remainingBudget;
        let start = messages.length;
        while (
          start >= 2 &&
          messages[start - 1].role === 'assistant' &&
          messages[start - 2].role === 'user'
        ) {
          const pairBytes =
            Buffer.byteLength(JSON.stringify(messages[start - 1])) +
            Buffer.byteLength(JSON.stringify(messages[start - 2])) +
            2;
          if (pairBytes > remaining) break;
          remaining -= pairBytes;
          start -= 2;
        }
        if (start === messages.length && messages.length > 0) {
          for (let i = messages.length - 1; i >= 0; i--) {
            const bytes = Buffer.byteLength(JSON.stringify(messages[i])) + 1;
            if (bytes > remaining) break;
            remaining -= bytes;
            start = i;
          }
          if (start === messages.length) {
            throw new Error('Team chat history exceeds context budget');
          }
        }
        const reply = await selected.run(
          [...messages.slice(start), prompt],
          signal,
        );
        if (!validText(reply, 16_000)) {
          throw new Error('Invalid team chat reply');
        }
        signal.throwIfAborted();
        if (!hasAccess(selected.id)) return;
        job.committing = true;
        stage = 'commit';
        const result = await post('commit', {
          workspaceId,
          sessionId,
          version,
          input: text,
          reply,
        });
        if (result) {
          stage = 'parse';
          res.json(saved.parse(await result.json()));
        }
      } catch (error) {
        if (!res.destroyed) {
          const abortedBy = job.abortedBy;
          if (abortedBy === 'model_revoke' && stillMember()) {
            denyModel();
          } else if (
            abortedBy === 'logout' ||
            abortedBy === 'revoke' ||
            abortedBy === 'model_revoke'
          ) {
            res.status(401).json({ error: 'invalid_credentials' });
          } else if (abortedBy === 'close') {
            res.status(503).json({ error: 'unavailable' });
          } else if (abortedBy || signal.aborted) {
            res.status(409).json({ error: 'cancelled' });
          } else {
            const code =
              typeof error === 'object' && error !== null && 'code' in error
                ? String((error as { code?: unknown }).code ?? '')
                : '';
            const name = error instanceof Error ? error.name : typeof error;
            writeStderrLine(
              `[team-chat] request failed stage=${stage} error=${code || name}`,
            );
            res.status(502).json({ error: 'chat_failed' });
          }
        }
      } finally {
        res.off('close', disconnect);
        jobs.delete(sessionId);
        settle();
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
          abort(job, 'model_revoke');
    },
    logout(token: string) {
      for (const job of jobs.values())
        if (job.token === token) abort(job, 'logout');
    },
    revoke(actorId: string, workspaceId?: string) {
      for (const job of jobs.values()) {
        if (
          job.actorId === actorId &&
          (workspaceId === undefined || workspaceId === job.workspaceId)
        )
          abort(job, 'revoke');
      }
    },
    async close() {
      closed = true;
      const committing: Array<Promise<void>> = [];
      for (const job of jobs.values()) {
        if (job.committing) committing.push(job.finished);
        else abort(job, 'close');
      }
      await Promise.all(committing);
    },
  };
}
