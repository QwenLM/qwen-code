/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  InboxObservationError,
  MAX_INBOX_OBSERVATION_CURSOR_LENGTH,
  MAX_INBOX_OBSERVATION_PAGE_LIMIT,
  type InboxObservationStore,
} from '../inbox/observation-store.js';

const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => value === value.trim() && !HAS_CONTROL_CHAR_RE.test(value),
  );

const listQuerySchema = z.strictObject({
  workspaceId: opaqueId.optional(),
  cursor: z.string().min(1).max(MAX_INBOX_OBSERVATION_CURSOR_LENGTH).optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(MAX_INBOX_OBSERVATION_PAGE_LIMIT))
    .optional(),
});

export interface InboxAgentLearningObservationRouteDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  store: Pick<InboxObservationStore, 'query'>;
}

// Process-global control plane route (same gate stack as learning episodes);
// workspace scope and effective settings are re-verified on every read.
export function registerInboxAgentLearningObservationRoutes(
  app: IRouter,
  deps: InboxAgentLearningObservationRouteDeps,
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

  app.get('/daemon/inbox/agent/learning/observations', ...gates, (req, res) => {
    try {
      const parsed = listQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new InboxObservationError(
          400,
          'Invalid observation query parameters',
        );
      }
      res.json(deps.store.query(parsed.data));
    } catch (error) {
      if (error instanceof InboxObservationError) {
        res.status(error.status).json({ error: error.message });
      } else {
        res
          .status(503)
          .json({ error: 'Inbox learning observations unavailable' });
      }
    }
  });
}
