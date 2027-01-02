/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseContextUsageMessagesOptions } from '@qwen-code/acp-bridge/status';
import type { Request, Response } from 'express';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { sendUntrustedWorkspaceResponse } from '../workspace-route-runtime.js';

function numericQuery(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return value;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : value;
}

export async function handleContextUsageMessages(
  req: Request,
  res: Response,
  sessionId: string,
  runtime: WorkspaceRuntime,
): Promise<void> {
  res.set('Cache-Control', 'no-store');
  if (!runtime.trusted) {
    sendUntrustedWorkspaceResponse(res);
    return;
  }
  const query = req.query;
  const options = parseContextUsageMessagesOptions({
    ...query,
    offset: numericQuery(query['offset']),
    limit: numericQuery(query['limit']),
  });
  if (
    !options ||
    Object.keys(query).some((key) => !Object.hasOwn(options, key))
  ) {
    res.status(400).json({
      error: 'Invalid context messages parameters',
      code: 'invalid_context_usage_messages',
    });
    return;
  }
  res.json(
    await runtime.bridge.getSessionContextUsageMessages(sessionId, options),
  );
}
