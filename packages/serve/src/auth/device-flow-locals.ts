/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DeviceFlowRegistry } from './device-flow.js';

/**
 * Typed accessors for parking the `DeviceFlowRegistry` on
 * `express.Application['locals']`. Kept in a zero-dependency leaf module so
 * pre-listen shutdown code can read it without pulling `auth/device-flow.ts`
 * into the startup bundle.
 */
const DEVICE_FLOW_REGISTRY_LOCAL = 'deviceFlowRegistry' as const;

interface DeviceFlowAppLocals {
  [DEVICE_FLOW_REGISTRY_LOCAL]?: DeviceFlowRegistry;
}

export function setDeviceFlowRegistry(
  app: { locals: Record<string, unknown> },
  registry: DeviceFlowRegistry,
): void {
  (app.locals as DeviceFlowAppLocals)[DEVICE_FLOW_REGISTRY_LOCAL] = registry;
}

export function getDeviceFlowRegistry(app: {
  locals: Record<string, unknown>;
}): DeviceFlowRegistry | undefined {
  return (app.locals as DeviceFlowAppLocals)[DEVICE_FLOW_REGISTRY_LOCAL];
}
