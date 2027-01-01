/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  InboxProposalError,
  type InboxPolicyProposalService,
} from '../inbox/policy-proposals.js';

export const INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE =
  '/daemon/inbox/agent/learning/proposals';

export interface InboxAgentLearningProposalRouteDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  service: Pick<
    InboxPolicyProposalService,
    'list' | 'mine' | 'decide' | 'rollback'
  >;
}

function readProposalIdParam(req: Parameters<RequestHandler>[0]): string {
  const raw = req.params['id'];
  if (typeof raw !== 'string') {
    throw new InboxProposalError(400, 'Invalid proposal id');
  }
  return raw;
}

export function registerInboxAgentLearningProposalRoutes(
  app: IRouter,
  deps: InboxAgentLearningProposalRouteDeps,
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
    run: (req: Parameters<RequestHandler>[0]) => Promise<unknown> | unknown,
  ): RequestHandler {
    return async (req, res) => {
      try {
        res.json(await run(req));
      } catch (error) {
        if (error instanceof InboxProposalError && error.status !== 503) {
          res.status(error.status).json({ error: error.message });
        } else {
          res
            .status(503)
            .json({ error: 'Inbox learning proposals unavailable' });
        }
      }
    };
  }

  app.get(
    INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE,
    ...gates,
    handle((req) => deps.service.list(req.query)),
  );

  app.post(
    `${INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE}/mine`,
    ...gates,
    handle((req) => deps.service.mine(req.body === undefined ? {} : req.body)),
  );

  app.post(
    `${INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE}/:id/decide`,
    ...gates,
    handle((req) => deps.service.decide(readProposalIdParam(req), req.body)),
  );

  app.post(
    `${INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE}/:id/rollback`,
    ...gates,
    handle((req) => deps.service.rollback(readProposalIdParam(req), req.body)),
  );
}
