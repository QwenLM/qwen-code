/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { readSessionTeamSnapshot } from '@qwen-code/qwen-code-core/agents/team/team-snapshot.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionTeamStatus,
} from '@qwen-code/acp-bridge/status';
import type { Session } from './session/Session.js';

export async function handleSessionTeamStatusExtMethod(
  params: Record<string, unknown>,
  sessionOrThrow: (sessionId: string) => Session,
  isPromptActive: (sessionId: string) => boolean,
): Promise<ServeSessionTeamStatus> {
  const sessionId = params['sessionId'];
  const teamName = params['teamName'];
  const createdAt = params['createdAt'];

  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (
    teamName !== undefined &&
    (typeof teamName !== 'string' ||
      teamName.trim().length === 0 ||
      teamName.length > 128)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid teamName parameter');
  }
  if (
    createdAt !== undefined &&
    (typeof createdAt !== 'number' ||
      !Number.isSafeInteger(createdAt) ||
      createdAt <= 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid createdAt parameter');
  }

  const session = sessionOrThrow(sessionId);
  const config = session.getConfig();
  const result = await readSessionTeamSnapshot(config.getSessionId(), {
    ...(teamName !== undefined ? { teamName } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    liveManager: config.getTeamManager(),
    leadActive: isPromptActive(sessionId),
  });

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    state: result.state,
    team: result.team,
  };
}
