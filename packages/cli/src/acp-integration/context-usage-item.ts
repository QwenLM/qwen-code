/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  parseContextUsageItemOptions,
  STATUS_SCHEMA_VERSION,
  type ServeSessionContextUsageItemStatus,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { readContextUsageItem } from '../ui/commands/context-inspector.js';
import { sessionWorkspaceRoot, workspaceCwd } from './workspace-settings.js';

const debugLogger = createDebugLogger('ACP_AGENT');

export async function getSessionContextUsageItem(
  params: Record<string, unknown>,
  getSessionConfig: (sessionId: string) => Config,
) {
  const sessionId = params['sessionId'];
  const options = parseContextUsageItemOptions(params);
  if (typeof sessionId !== 'string' || !sessionId || !options) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid context item parameters',
    );
  }
  const config = getSessionConfig(sessionId);
  if (!config.isTrustedFolder()) {
    throw new RequestError(-32003, 'Workspace is not trusted.', {
      errorKind: 'untrusted_workspace',
    });
  }
  const item = await readContextUsageItem(config, options).catch((error) => {
    debugLogger.warn(
      `Context item read failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    throw RequestError.internalError(undefined, 'Context item read failed');
  });
  if (!item) {
    throw new RequestError(-32004, 'Context item not found', {
      errorKind: 'context_usage_item_not_found',
    });
  }
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd: workspaceCwd(config),
    workspaceRoot: sessionWorkspaceRoot(config),
    item,
  } satisfies ServeSessionContextUsageItemStatus;
}
