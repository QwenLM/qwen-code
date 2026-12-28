/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Application } from 'express';
import {
  isSafeSessionTelemetryId,
  readLocalSessionLlmRecords,
} from '@qwen-code/qwen-code-core/telemetry/local-session-llm-store.js';
import { aggregatePerRequestTelemetry } from '@qwen-code/qwen-code-core/telemetry/request-telemetry-aggregation.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';

export const MANAGED_LOCAL_TELEMETRY_DIR_ENV =
  'QWEN_MANAGED_LOCAL_TELEMETRY_DIR';

export function resolveManagedLocalTelemetryDir(dataDirectory: string): string {
  return path.join(dataDirectory, 'telemetry', 'sessions');
}

/**
 * Mounts process-global authenticated read-only per-request OTel telemetry
 * aggregation when the server owns the local Managed backend (`options.localOps`
 * and `options.dataDirectory` are both present). External gateways never mount
 * this route.
 */
export function mountManagedLocalTelemetry(
  app: Application,
  options: ManagedLocalWebOptions,
): void {
  if (!options.localOps || !options.dataDirectory) return;
  const telemetryDir = resolveManagedLocalTelemetryDir(options.dataDirectory);

  app.get('/managed/local/telemetry/sessions/:sessionId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawSessionId = req.params['sessionId'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId : '';
    if (!isSafeSessionTelemetryId(sessionId)) {
      res.status(400).json({ error: 'invalid_session_id' });
      return;
    }
    try {
      const { records, truncated } = await readLocalSessionLlmRecords(
        telemetryDir,
        sessionId,
      );
      res.json(
        aggregatePerRequestTelemetry(records, {
          sessionId,
          truncated,
        }),
      );
    } catch {
      res.status(500).json({ error: 'local_telemetry_read_failed' });
    }
  });
}
