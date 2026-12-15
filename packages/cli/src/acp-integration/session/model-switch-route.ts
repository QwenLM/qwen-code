/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { SESSION_MODEL_SWITCH_ROUTE_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';

interface RouteMeta {
  authType: string;
  baseModelId: string;
  baseUrl?: string;
  envKey?: string;
  isRuntime: boolean;
}

const ROUTE_KEYS = [
  'authType',
  'baseModelId',
  'baseUrl',
  'envKey',
  'isRuntime',
] as const;

export function assertGuardedModelSwitchRoute(
  params: { _meta?: Record<string, unknown> | null },
  actual: RouteMeta | undefined,
): void {
  const expected = params._meta?.[SESSION_MODEL_SWITCH_ROUTE_META_KEY];
  if (expected === undefined) return;
  const record =
    typeof expected === 'object' && expected !== null
      ? (expected as Record<string, unknown>)
      : undefined;
  if (
    !actual ||
    !record ||
    !ROUTE_KEYS.every((key) => Object.is(record[key], actual[key]))
  ) {
    throw RequestError.invalidParams(
      { errorKind: 'model_route_changed' },
      'Model route changed before switching; refresh and preview again.',
    );
  }
}
