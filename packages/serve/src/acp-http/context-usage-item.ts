/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isObject } from './json-rpc.js';

export function contextUsageItemRpcError(err: unknown) {
  if (
    isObject(err) &&
    isObject(err['data']) &&
    err['data']['errorKind'] === 'context_usage_item_not_found'
  ) {
    return {
      code: -32004,
      message: 'Context item not found',
      data: { errorKind: 'context_usage_item_not_found', httpStatus: 404 },
    };
  }
  return undefined;
}
