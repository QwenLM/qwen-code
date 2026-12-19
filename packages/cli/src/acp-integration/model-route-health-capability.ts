/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_ROUTE_HEALTH_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';

export function isModelRouteHealthRequested(
  meta: Record<string, unknown> | null | undefined,
): boolean {
  return (
    meta?.[MODEL_ROUTE_HEALTH_META_KEY] === 1 ||
    meta?.[MODEL_ROUTE_HEALTH_META_KEY] === true
  );
}
