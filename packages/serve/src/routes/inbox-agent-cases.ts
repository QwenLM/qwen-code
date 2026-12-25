/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  CaseError,
  caseState,
  type InboxCaseStore,
} from '../inbox/case-store.js';

const filters = z.strictObject({
  state: caseState.optional(),
  correlationKey: z.string().min(1).max(1024).optional(),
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
    isExpectedHeadCurrent?: (
      caseId: string,
      expectedHead: string,
    ) => 'current' | 'mismatch' | 'unavailable' | 'not_allowed';
    onDecision?: (decision?: {
      caseId: string;
      workspaceId: string;
      correlationKey: string;
      sessionId?: string;
      choice?: string;
    }) => void;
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
          res.status(error.status).json({
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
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
      const caseId = String(req.params['id']);
      const expectedHead =
        req.body &&
        typeof req.body === 'object' &&
        typeof (req.body as { expectedHead?: unknown }).expectedHead ===
          'string'
          ? (req.body as { expectedHead: string }).expectedHead
          : undefined;
      if (expectedHead !== undefined && deps.isExpectedHeadCurrent) {
        const state = deps.isExpectedHeadCurrent(caseId, expectedHead);
        if (state === 'mismatch')
          throw new CaseError(
            409,
            'expected head is no longer current',
            'expected_head_mismatch',
          );
        if (state === 'unavailable')
          throw new CaseError(
            409,
            'expected head binding is unavailable',
            'expected_head_unavailable',
          );
        if (state === 'not_allowed')
          throw new CaseError(
            409,
            'case is not auto-cancellable',
            'auto_cancel_not_allowed',
          );
      }
      const result = deps.store.decide(caseId, req.body);
      const choice =
        req.body &&
        typeof req.body === 'object' &&
        typeof (req.body as { choice?: unknown }).choice === 'string'
          ? (req.body as { choice: string }).choice
          : undefined;
      deps.onDecision?.({
        caseId,
        workspaceId: result.workspaceId,
        correlationKey: result.correlationKey,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(choice ? { choice } : {}),
      });
      return result;
    }),
  );
}
