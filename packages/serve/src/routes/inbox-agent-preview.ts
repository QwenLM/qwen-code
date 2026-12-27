/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  matchInboxPolicies,
  type InboxFact,
  type InboxPolicySettings,
} from '../inbox/policy.js';

const body = z.strictObject({
  settings: z.record(z.string(), z.unknown()),
  eventRefs: z
    .array(
      z.strictObject({ id: z.string().min(1), version: z.string().min(1) }),
    )
    .min(1)
    .max(1000)
    .refine((refs) => new Set(refs.map((r) => r.id)).size === refs.length),
});

export interface InboxAgentPreviewDeps {
  runtimeToken?: string;
  strictGate: RequestHandler;
  parseSettings: (draft: unknown) => InboxPolicySettings | undefined;
  snapshot: (refs: ReadonlyArray<{ id: string; version: string }>) => {
    workspaceIds: readonly string[];
    facts: readonly InboxFact[];
  };
}

export function registerInboxAgentPreviewRoutes(
  app: IRouter,
  deps: InboxAgentPreviewDeps,
) {
  const primary = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  app.post(
    '/daemon/inbox/agent/preview',
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    deps.strictGate,
    (req, res) => {
      if (!primary(req))
        return res
          .status(403)
          .json({ error: 'Primary daemon credential required' });
      try {
        const parsed = body.safeParse(req.body);
        const settings =
          parsed.success && deps.parseSettings(parsed.data.settings);
        if (!parsed.success || !settings)
          return res.status(400).json({ error: 'Invalid preview' });
        const { workspaceIds, facts } = deps.snapshot(parsed.data.eventRefs);
        if (settings.workspaceIds.some((id) => !workspaceIds.includes(id)))
          return res.status(403).json({ error: 'Workspace denied' });
        const matches = [];
        for (const ref of parsed.data.eventRefs) {
          const rows = facts.filter((f) => f.event.id === ref.id);
          const fact = rows[0];
          if (
            rows.length !== 1 ||
            !fact?.event.workspaceId ||
            !settings.workspaceIds.includes(fact.event.workspaceId)
          )
            return res.status(403).json({ error: 'Event denied' });
          if (fact.event.version !== ref.version)
            return res.status(409).json({ error: 'Stale event' });
          if (fact.event.kind === 'pr_attention' && !fact.prSignals?.length)
            return res.status(503).json({ error: 'PR evidence unavailable' });
          const policy = matchInboxPolicies(settings, [fact]);
          if (!policy) return res.status(403).json({ error: 'Event denied' });
          matches.push({
            eventId: ref.id,
            policyIds: policy.policyIds,
            mode: policy.mode,
          });
        }
        return res.json({ matches });
      } catch {
        return res.status(503).json({ error: 'Preview unavailable' });
      }
    },
  );
}
