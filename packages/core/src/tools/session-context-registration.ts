/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { SESSION_CONTEXT_TOOL_NAMES } from '../services/session-notes-state.js';
import type { DebugLogger } from '../utils/debugLogger.js';
import type { ToolRegistry } from './tool-registry.js';

export async function registerSessionContextTools(
  config: Config,
  registry: ToolRegistry,
  logger: DebugLogger,
): Promise<void> {
  const names = SESSION_CONTEXT_TOOL_NAMES;
  try {
    const statuses = await Promise.all(
      names.map(
        (name) =>
          config.getPermissionManager()?.getToolRegistrationStatus(name) ??
          'registered',
      ),
    );
    if (statuses.every((status) => status !== 'disabled')) {
      for (const [index, name] of names.entries()) {
        const factory = async () => {
          const { SessionContextTool } = await import('./session-context.js');
          return new SessionContextTool(config, name);
        };
        if (statuses[index] === 'deferred')
          registry.registerPermissionDeferredFactory(name, factory);
        else registry.registerFactory(name, factory);
      }
    } else {
      logger.warn(
        `Session context tools disabled by policy (${names.filter((_, index) => statuses[index] === 'disabled').join(', ')}); using summary compression.`,
      );
    }
  } catch (error) {
    logger.warn(
      'Could not check permissions for session context tools; using summary compression.',
      error,
    );
  }
}
