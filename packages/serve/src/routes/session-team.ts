/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response } from 'express';
import { readSessionTeamSnapshot } from '@qwen-code/qwen-code-core/agents/team/team-snapshot.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const MAX_TEAM_NAME_LENGTH = 128;

function parseTeamQuery(req: Request):
  | {
      ok: true;
      teamName?: string;
      createdAt?: number;
    }
  | { ok: false } {
  const rawTeamName = req.query['teamName'];
  const rawCreatedAt = req.query['createdAt'];

  if (
    rawTeamName !== undefined &&
    (typeof rawTeamName !== 'string' ||
      rawTeamName.trim().length === 0 ||
      rawTeamName.length > MAX_TEAM_NAME_LENGTH)
  ) {
    return { ok: false };
  }

  let createdAt: number | undefined;
  if (rawCreatedAt !== undefined) {
    if (typeof rawCreatedAt !== 'string' || !/^[1-9]\d*$/.test(rawCreatedAt)) {
      return { ok: false };
    }
    const parsed = Number(rawCreatedAt);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { ok: false };
    }
    createdAt = parsed;
  }

  return {
    ok: true,
    ...(rawTeamName !== undefined ? { teamName: rawTeamName.trim() } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

export async function handleGetSessionTeam(
  req: Request,
  res: Response,
  sessionId: string,
  runtime: WorkspaceRuntime,
): Promise<void> {
  const query = parseTeamQuery(req);
  if (!query.ok) {
    res.status(400).json({
      error: 'Invalid team query parameters',
      code: 'invalid_team_query',
    });
    return;
  }

  const summary = runtime.bridge.getSessionSummary(sessionId);

  if (typeof runtime.bridge.getSessionTeamStatus === 'function') {
    try {
      const live = await runtime.bridge.getSessionTeamStatus(sessionId, {
        ...(query.teamName !== undefined ? { teamName: query.teamName } : {}),
        ...(query.createdAt !== undefined
          ? { createdAt: query.createdAt }
          : {}),
      });
      res.status(200).json({
        state: live.state,
        team: live.team,
      });
      return;
    } catch {
      // Fall back to persisted team files on disk when the ACP child does not
      // implement `qwen/status/session/team` or is temporarily unavailable.
    }
  }

  const fallback = await readSessionTeamSnapshot(sessionId, {
    ...(query.teamName !== undefined ? { teamName: query.teamName } : {}),
    ...(query.createdAt !== undefined ? { createdAt: query.createdAt } : {}),
    leadActive: summary.hasActivePrompt,
  });
  res.status(200).json({
    state: fallback.state,
    team: fallback.team,
  });
}
