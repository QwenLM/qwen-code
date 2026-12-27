/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_SWITCH_GUARD_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';

export function parseModelSwitchRequest(
  body: Record<string, unknown>,
): { ok: true; modelId: string } | { ok: false; error: string } {
  const modelId = body['modelId'];
  const meta = body['_meta'];
  const metaRecord =
    meta && typeof meta === 'object' && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : undefined;
  if (
    metaRecord !== undefined &&
    'modelAtTurnBoundary' in metaRecord &&
    typeof metaRecord['modelAtTurnBoundary'] !== 'boolean'
  ) {
    return {
      ok: false,
      error: '`_meta.modelAtTurnBoundary` must be a boolean',
    };
  }
  const hasCancelPendingModel =
    metaRecord !== undefined && 'cancelPendingModel' in metaRecord;
  const cancelPendingModel = metaRecord?.['cancelPendingModel'];
  const cancelValid =
    typeof cancelPendingModel === 'string' && cancelPendingModel.length > 0;
  if (
    metaRecord !== undefined &&
    MODEL_SWITCH_GUARD_META_KEY in metaRecord &&
    (metaRecord['modelAtTurnBoundary'] === true || hasCancelPendingModel)
  ) {
    return {
      ok: false,
      error:
        '`qwenModelSwitchGuard` cannot be combined with a turn-boundary switch or pending cancellation',
    };
  }
  const valid =
    typeof modelId === 'string' &&
    (hasCancelPendingModel
      ? cancelValid && modelId.length === 0
      : modelId.length > 0);
  if (!valid) {
    return {
      ok: false,
      error: hasCancelPendingModel
        ? '`_meta.cancelPendingModel` must be a non-empty string and requires an empty `modelId`'
        : '`modelId` is required and must be a non-empty string',
    };
  }
  return { ok: true, modelId };
}
