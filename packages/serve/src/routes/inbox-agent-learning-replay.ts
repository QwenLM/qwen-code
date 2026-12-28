/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import { z } from 'zod';
import { inboxAgentSettingsSchema } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  replayInboxPolicies,
  type InboxReplayEpisode,
  type InboxReplaySettings,
} from '../inbox/policy-replay.js';

const workspaceIdSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0 && !/\p{Cc}/u.test(value));

const replayRequestBodySchema = z.strictObject({
  settings: inboxAgentSettingsSchema,
  workspaceIds: z
    .array(workspaceIdSchema)
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  sinceDays: z.int().min(1).max(365).optional(),
});

export interface InboxAgentLearningReplaySnapshot {
  readonly workspaceIds: readonly string[];
  readonly baselineSettings: InboxReplaySettings;
  readonly episodes: readonly InboxReplayEpisode[];
}

export interface InboxAgentLearningReplayDeps {
  readonly runtimeToken?: string;
  readonly strictGate: RequestHandler;
  readonly snapshot: () => InboxAgentLearningReplaySnapshot;
  readonly now?: () => number;
}

export function registerInboxAgentLearningReplayRoutes(
  app: IRouter,
  deps: InboxAgentLearningReplayDeps,
): void {
  const primary = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  app.post(
    '/daemon/inbox/agent/learning/replay',
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    deps.strictGate,
    (req, res) => {
      if (!primary(req)) {
        return res
          .status(403)
          .json({ error: 'Primary daemon credential required' });
      }
      const parsed = replayRequestBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid replay request' });
      }
      const { settings, workspaceIds, sinceDays } = parsed.data;
      try {
        const current = deps.snapshot();
        if (
          !Array.isArray(current.workspaceIds) ||
          !Array.isArray(current.episodes) ||
          !current.baselineSettings
        ) {
          return res.status(503).json({ error: 'Replay unavailable' });
        }
        const authorized = new Set(current.workspaceIds);
        if (
          settings.workspaceIds.some((id) => !authorized.has(id)) ||
          workspaceIds?.some((id) => !authorized.has(id))
        ) {
          return res.status(403).json({ error: 'Workspace denied' });
        }
        const report = replayInboxPolicies({
          baselineSettings: current.baselineSettings,
          candidateSettings: settings,
          episodes: current.episodes,
          authorizedWorkspaceIds: current.workspaceIds,
          workspaceIds,
          sinceDays,
          now: deps.now?.(),
        });
        return res.json(report);
      } catch {
        return res.status(503).json({ error: 'Replay unavailable' });
      }
    },
  );
}
