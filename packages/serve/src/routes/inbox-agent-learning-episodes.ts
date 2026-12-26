/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { inboxAgentEventKindSchema } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import type { InboxEpisodeBackfillRunner } from '../inbox/episode-backfill.js';
import {
  InboxEpisodeError,
  MAX_INBOX_EPISODE_CURSOR_LENGTH,
  MAX_INBOX_EPISODE_PAGE_LIMIT,
  type InboxEpisodeStore,
} from '../inbox/episode-store.js';

const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => value.trim().length > 0 && !HAS_CONTROL_CHAR_RE.test(value),
  );

const listQuerySchema = z.strictObject({
  workspaceId: opaqueId.optional(),
  eventKind: inboxAgentEventKindSchema.optional(),
  cursor: z.string().min(1).max(MAX_INBOX_EPISODE_CURSOR_LENGTH).optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(MAX_INBOX_EPISODE_PAGE_LIMIT))
    .optional(),
});

const clearQuerySchema = z.strictObject({
  workspaceId: opaqueId.optional(),
});

export interface InboxAgentLearningEpisodeRouteDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  store: Pick<InboxEpisodeStore, 'list' | 'clear'>;
  backfill: InboxEpisodeBackfillRunner;
  isWorkspaceVisible: (workspaceId: string) => boolean;
}

export function registerInboxAgentLearningEpisodeRoutes(
  app: IRouter,
  deps: InboxAgentLearningEpisodeRouteDeps,
): void {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const gates: RequestHandler[] = [
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    deps.strictGate,
    (req, res, next) => {
      if (authorized(req)) next();
      else
        res.status(403).json({ error: 'Primary daemon credential required' });
    },
  ];

  const base = '/daemon/inbox/agent/learning';

  function handle(
    run: (req: Parameters<RequestHandler>[0]) => Promise<unknown> | unknown,
  ): RequestHandler {
    return async (req, res) => {
      try {
        res.json(await run(req));
      } catch (error) {
        if (error instanceof InboxEpisodeError) {
          res.status(error.status).json({ error: error.message });
        } else {
          res
            .status(503)
            .json({ error: 'Inbox learning episodes unavailable' });
        }
      }
    };
  }

  app.get(
    `${base}/episodes`,
    ...gates,
    handle((req) => {
      const parsed = listQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new InboxEpisodeError(400, 'Invalid episode query parameters');
      }
      if (
        parsed.data.workspaceId !== undefined &&
        !deps.isWorkspaceVisible(parsed.data.workspaceId)
      ) {
        throw new InboxEpisodeError(403, 'Workspace not authorized');
      }
      const page = deps.store.list(parsed.data);
      // The SDK validates the public episode shape strictly.
      for (const episode of page.items) {
        delete episode.hasHumanDecision;
        delete episode.verifiedDeveloperRedirect;
      }
      return page;
    }),
  );

  app.post(
    `${base}/backfill`,
    ...gates,
    handle((req) => deps.backfill(req.body)),
  );

  app.delete(
    `${base}/episodes`,
    ...gates,
    handle((req) => {
      const parsed = clearQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new InboxEpisodeError(400, 'Invalid episode clear parameters');
      }
      const body = req.body as unknown;
      if (
        body !== undefined &&
        (typeof body !== 'object' ||
          body === null ||
          Array.isArray(body) ||
          Object.keys(body).length > 0)
      ) {
        throw new InboxEpisodeError(400, 'Unexpected request body');
      }
      if (
        parsed.data.workspaceId !== undefined &&
        !deps.isWorkspaceVisible(parsed.data.workspaceId)
      ) {
        throw new InboxEpisodeError(403, 'Workspace not authorized');
      }
      return deps.store.clear(parsed.data.workspaceId);
    }),
  );
}
