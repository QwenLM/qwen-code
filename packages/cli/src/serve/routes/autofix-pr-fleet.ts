/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { AutofixPrFleetController } from '../server/autofix-concurrency-gate.js';
import { applyReadHeaders } from './workspace-file-read.js';

export interface AutofixPrFleetRouteDeps {
  fleet: AutofixPrFleetController;
}

/**
 * Registers daemon process-global autofix PR fleet inspection and control
 * routes (aligned with Web Shell Slice 4):
 *
 * - `GET /autofix-pr/fleet`        (ownership: process-global, read tier)
 * - `POST /autofix-pr/fleet/pause` (ownership: process-global, mutation tier)
 * - `POST /autofix-pr/fleet/resume`(ownership: process-global, mutation tier)
 */
export function registerAutofixPrFleetRoutes(
  app: Application,
  deps: AutofixPrFleetRouteDeps,
): void {
  app.get('/autofix-pr/fleet', (_req, res) => {
    applyReadHeaders(res);
    res.status(200).json(deps.fleet.getSnapshot());
  });

  app.post('/autofix-pr/fleet/pause', (_req, res) => {
    applyReadHeaders(res);
    res.status(200).json(deps.fleet.pause());
  });

  app.post('/autofix-pr/fleet/resume', (_req, res) => {
    applyReadHeaders(res);
    res.status(200).json(deps.fleet.resume());
  });
}
