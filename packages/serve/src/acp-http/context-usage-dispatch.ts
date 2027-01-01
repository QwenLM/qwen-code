/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  parseContextUsageItemOptions,
  parseContextUsageMessagesOptions,
  type ServeSessionContextUsageItemOptions,
  type ServeSessionContextUsageMessagesOptions,
} from '@qwen-code/acp-bridge/status';
import { getServeHost } from '../host.js';

export function isContextUsageMethodAdvertised(method: string): boolean {
  if (method.endsWith('/context_usage_item')) {
    return getServeHost().supportsContextUsageItem === true;
  }
  if (method.endsWith('/context_usage_messages')) {
    return getServeHost().supportsContextUsageMessages === true;
  }
  return true;
}

interface ContextUsageDispatchArgs {
  method: string;
  params: Record<string, unknown>;
  bridge: Pick<
    HttpAcpBridge,
    'getSessionContextUsageItem' | 'getSessionContextUsageMessages'
  >;
  requireOwned: (sessionId: string) => boolean;
  reply: (result: unknown) => unknown;
  invalidParams: (message: string) => Error;
}

export async function dispatchContextUsageRequest(
  args: ContextUsageDispatchArgs,
): Promise<void> {
  const sessionId = args.params['sessionId'];
  const isItem = args.method.endsWith('/context_usage_item');
  const options = isItem
    ? parseContextUsageItemOptions(args.params)
    : parseContextUsageMessagesOptions(args.params);
  if (typeof sessionId !== 'string' || !sessionId || !options) {
    throw args.invalidParams(
      isItem
        ? 'Invalid context item parameters'
        : 'Invalid context messages parameters',
    );
  }
  if (!args.requireOwned(sessionId)) return;
  const result = isItem
    ? await args.bridge.getSessionContextUsageItem(
        sessionId,
        options as ServeSessionContextUsageItemOptions,
      )
    : await args.bridge.getSessionContextUsageMessages(
        sessionId,
        options as ServeSessionContextUsageMessagesOptions,
      );
  await args.reply(result);
}
