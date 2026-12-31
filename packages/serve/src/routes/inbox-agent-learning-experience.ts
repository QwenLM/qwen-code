/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  ExperienceStoreError,
  type InboxExperienceStore,
} from '../inbox/experience-store.js';

export const INBOX_AGENT_LEARNING_EXPERIENCE_ROUTE_BASE =
  '/daemon/inbox/agent/learning/experience';

export function registerInboxAgentLearningExperienceRoutes(
  app: IRouter,
  deps: {
    runtimeToken?: string;
    strictGate: RequestHandler;
    store: InboxExperienceStore;
  },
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

  function handle(
    run: (req: Parameters<RequestHandler>[0]) => unknown,
  ): RequestHandler {
    return (req, res) => {
      try {
        res.json(run(req));
      } catch (error) {
        if (error instanceof ExperienceStoreError) {
          res.status(error.status).json({ error: error.message });
        } else {
          res.status(503).json({ error: 'Inbox experience unavailable' });
        }
      }
    };
  }

  app.get(
    INBOX_AGENT_LEARNING_EXPERIENCE_ROUTE_BASE,
    ...gates,
    handle((req) => ({ items: deps.store.list(req.query) })),
  );

  app.post(
    INBOX_AGENT_LEARNING_EXPERIENCE_ROUTE_BASE,
    ...gates,
    handle((req) => deps.store.upsert(req.body)),
  );

  app.delete(
    `${INBOX_AGENT_LEARNING_EXPERIENCE_ROUTE_BASE}/:id`,
    ...gates,
    handle((req) => deps.store.delete(String(req.params['id'] ?? ''))),
  );
}
