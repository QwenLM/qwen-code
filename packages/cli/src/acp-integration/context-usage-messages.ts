/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  parseContextUsageMessagesOptions,
  STATUS_SCHEMA_VERSION,
  type ServeSessionContextUsageMessagesStatus,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core';
import { readContextUsageMessages } from '../ui/commands/context-messages.js';
import { sessionWorkspaceRoot, workspaceCwd } from './workspace-settings.js';

export async function getSessionContextUsageMessages(
  params: Record<string, unknown>,
  getSessionConfig: (sessionId: string) => Config,
) {
  const sessionId = params['sessionId'];
  const options = parseContextUsageMessagesOptions(params);
  if (typeof sessionId !== 'string' || !sessionId || !options) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid context messages parameters',
    );
  }
  const config = getSessionConfig(sessionId);
  if (!config.isTrustedFolder()) {
    throw new RequestError(-32003, 'Workspace is not trusted.', {
      errorKind: 'untrusted_workspace',
    });
  }
  const status = await readContextUsageMessages(config, options).catch(() => {
    throw RequestError.internalError(undefined, 'Context messages read failed');
  });
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd: workspaceCwd(config),
    workspaceRoot: sessionWorkspaceRoot(config),
    ...status,
  } satisfies ServeSessionContextUsageMessagesStatus;
}
