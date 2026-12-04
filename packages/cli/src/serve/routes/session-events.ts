/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { registerPermissionRoutes } from './permission.js';
import {
  registerRemoteSessionRoutes,
  type RemoteSessionRouteDeps,
} from './remote-sessions.js';
import { registerSseEventsRoutes } from './sse-events.js';

type SessionEventRouteDeps = Parameters<typeof registerPermissionRoutes>[1] &
  Parameters<typeof registerSseEventsRoutes>[1] &
  RemoteSessionRouteDeps;

export function registerSessionEventRoutes(
  app: Application,
  deps: SessionEventRouteDeps,
): void {
  registerPermissionRoutes(app, deps);
  registerSseEventsRoutes(app, deps);
  registerRemoteSessionRoutes(app, deps);
}
