/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseContextUsageItemOptions } from '@qwen-code/acp-bridge/status';
import type { Request, Response } from 'express';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { sendUntrustedWorkspaceResponse } from '../workspace-route-runtime.js';

export async function handleContextUsageItem(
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
  const rawLimit = query['maxBytes'];
  const options = parseContextUsageItemOptions({
    ...query,
    maxBytes:
      typeof rawLimit === 'string' && /^\d+$/.test(rawLimit)
        ? Number(rawLimit)
        : rawLimit,
  });
  if (
    !options ||
    Object.keys(query).some((key) => !Object.hasOwn(options, key))
  ) {
    res.status(400).json({
      error: 'Invalid context item parameters',
      code: 'invalid_context_usage_item',
    });
    return;
  }
  res.json(await runtime.bridge.getSessionContextUsageItem(sessionId, options));
}
