/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  caseChoice,
  CaseError,
  caseState,
  type InboxCase,
  type InboxCaseStore,
} from '../inbox/case-store.js';

type InboxCaseChoiceBody = z.infer<typeof caseChoice>;

const filters = z.strictObject({
  state: caseState.optional(),
  cursor: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(100))
    .optional(),
});

export function registerInboxAgentCaseRoutes(
  app: IRouter,
  deps: {
    runtimeToken?: string;
    strictGate: RequestHandler;
    store: InboxCaseStore;
    onDecision?: (decision?: {
      caseId: string;
      workspaceId: string;
      correlationKey: string;
      sessionId?: string;
      choice?: string;
    }) => void;
    captureDecision?: (
      beforeCase: InboxCase,
      choiceBody: InboxCaseChoiceBody,
      updatedCase: InboxCase,
      prSignals?: readonly string[],
    ) => void;
  },
) {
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
  const base = '/daemon/inbox/agent/cases';
  function handle(
    run: (req: Parameters<RequestHandler>[0]) => unknown,
  ): RequestHandler {
    return (req, res) => {
      try {
        res.json(run(req));
      } catch (error) {
        if (error instanceof CaseError)
          res.status(error.status).json({ error: error.message });
        else res.status(503).json({ error: 'Inbox cases unavailable' });
      }
    };
  }
  app.get(
    base,
    ...gates,
    handle((req) => {
      const parsed = filters.safeParse(req.query);
      if (!parsed.success) throw new CaseError(400);
      return deps.store.list(parsed.data);
    }),
  );
  app.get(
    `${base}/:id`,
    ...gates,
    handle((req) => deps.store.get(String(req.params['id']))),
  );
  app.post(
    `${base}/:id/decision`,
    ...gates,
    handle((req) => {
      const id = String(req.params['id']);
      let beforeCase: InboxCase | undefined;
      let prSignals: readonly string[] | undefined;
      if (deps.captureDecision) {
        try {
          beforeCase = deps.store.get(id).case;
          prSignals = deps.store.journal(id).evidence?.signals;
        } catch {
          // Let store.decide() return the authoritative status code.
        }
      }
      const updatedCase = deps.store.decide(id, req.body);
      const decision = caseChoice.safeParse(req.body).data;
      if (beforeCase && decision) {
        try {
          deps.captureDecision?.(beforeCase, decision, updatedCase, prSignals);
        } catch {
          // Capture failure must not suppress the runner wake-up.
        }
      }
      deps.onDecision?.({
        caseId: id,
        workspaceId: updatedCase.workspaceId,
        correlationKey: updatedCase.correlationKey,
        ...(updatedCase.sessionId ? { sessionId: updatedCase.sessionId } : {}),
        ...(decision ? { choice: decision.choice } : {}),
      });
      return updatedCase;
    }),
  );
}
