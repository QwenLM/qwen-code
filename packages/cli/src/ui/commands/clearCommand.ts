/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import { SessionEndReason } from '@qwen-code/qwen-code-core/hooks/types.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { SwarmActivation } from '@qwen-code/qwen-code-core/tools/swarm-activation.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  flushRunUsageOnSessionSwap,
  persistSessionUsageOnClose,
} from '../../utils/usage-persistence.js';
import {
  hasBlockingBackgroundWork,
  buildBackgroundWorkBlockedMessage,
  resetBackgroundStateForSessionSwitch,
} from '../utils/backgroundWorkUtils.js';
import process from 'node:process';

const debugLogger = createDebugLogger('CLEAR_COMMAND');

export const clearCommand: SlashCommand = {
  name: 'clear',
  altNames: ['reset', 'new'],
  get description() {
    return t('Clear conversation history and free up context');
  },
  kind: CommandKind.BUILT_IN,
  // Session rotation must finish before the UI admits another turn.
  canCancel: false,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context, _args) => {
    const { config } = context.services;

    const memBefore = process.memoryUsage();
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[CLEAR_START] Starting clear command, ` +
          `heapUsed=${(memBefore.heapUsed / 1024 / 1024).toFixed(1)}MB, ` +
          `rss=${(memBefore.rss / 1024 / 1024).toFixed(1)}MB`,
      );
    }

    if (config) {
      if (hasBlockingBackgroundWork(config)) {
        const baseMessage =
          "Stop the current session's running background tasks before starting a new session.";
        // Name the blocking entries so the user can act without first
        // discovering /tasks exists (issue #8741). The transient debug
        // line stays one line; the returned error carries the list.
        context.ui.setDebugMessage(baseMessage);
        // Return the error in every mode. Interactive mode used to bail
        // with only the transient debug line above, so a blocked /clear
        // looked like the command silently did nothing (issue #5949).
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: buildBackgroundWorkBlockedMessage(config, baseMessage),
        };
      }

      // Fire SessionEnd event (non-blocking to avoid UI lag)
      config
        .getHookSystem()
        ?.fireSessionEndEvent(SessionEndReason.Clear)
        .catch((err) => {
          config.getDebugLogger().warn(`SessionEnd hook failed: ${err}`);
        });

      // Abort old-session async work before creating the new session so
      // cancellation notifications cannot leak across the reset boundary.
      config.getBackgroundTaskRegistry().abortAll({ notify: false });
      config.getMonitorRegistry().abortAll({ notify: false });
      config.getBackgroundShellRegistry().abortAll();
      resetBackgroundStateForSessionSwitch(config);
      if (config.getSwarmManager?.()) {
        await SwarmActivation.deactivate(config).catch(() => {});
      }

      const previousSessionId = config.getSessionId();
      const isAcp = context.executionMode === 'acp';
      if (isAcp) {
        // ACP hosts multiple sessions in one process: persist and immediately
        // clear only this session's bucket before any await so a later error
        // cannot double-write and sibling sessions remain untouched.
        persistSessionUsageOnClose(config, previousSessionId);
        uiTelemetryService.resetSession(previousSessionId);
      } else {
        flushRunUsageOnSessionSwap(config, previousSessionId);
      }

      const interactiveMods = getInteractiveModSession(config);
      interactiveMods?.invalidateTools();
      // This conversation is abandoned for good, so its session-only watch
      // tasks go with it — unlike a `/resume` or `/branch` rotation, which may
      // return to the session that owns them.
      config.dropSessionWatchTasks(previousSessionId);
      const newSessionId = config.startNewSession();
      // In ACP, notify the session of the switch before yielding to old work.
      if (interactiveMods) await interactiveMods.syncSession('clear');

      // Reset UI telemetry metrics for the new session
      if (isAcp) {
        if (previousSessionId && previousSessionId !== newSessionId) {
          uiTelemetryService.removeSession(previousSessionId);
        }
        if (newSessionId) {
          uiTelemetryService.resetSession(newSessionId);
        }
      } else {
        uiTelemetryService.reset();
      }

      // Clear loaded-skills tracking so /context doesn't show stale data
      const skillTool = config
        .getToolRegistry()
        ?.getAllTools()
        .find((tool) => tool.name === ToolNames.SKILL);
      if (skillTool && 'clearLoadedSkills' in skillTool) {
        (skillTool as { clearLoadedSkills(): void }).clearLoadedSkills();
      }

      if (newSessionId && context.session.startNewSession) {
        context.session.startNewSession(newSessionId);
      }

      // Clear UI first for immediate responsiveness
      context.ui.clear(newSessionId);

      const llmClient = config.getLlmClient();
      if (llmClient) {
        context.ui.setDebugMessage(
          t('Starting a new session, resetting chat, and clearing terminal.'),
        );
        // If resetChat fails, the exception will propagate and halt the command,
        // which is the correct behavior to signal a failure to the user.
        await llmClient.resetChat();
      } else {
        context.ui.setDebugMessage(t('Starting a new session and clearing.'));
      }
    } else {
      context.ui.setDebugMessage(t('Starting a new session and clearing.'));
      context.ui.clear();
    }

    const memAfter = process.memoryUsage();
    if (debugLogger.isEnabled()) {
      const heapDiff = (memAfter.heapUsed - memBefore.heapUsed) / 1024 / 1024;
      const rssDiff = (memAfter.rss - memBefore.rss) / 1024 / 1024;
      debugLogger.debug(
        `[CLEAR_END] Clear command completed, ` +
          `heapUsed=${(memAfter.heapUsed / 1024 / 1024).toFixed(1)}MB, ` +
          `rss=${(memAfter.rss / 1024 / 1024).toFixed(1)}MB, ` +
          `heapDiff=${heapDiff.toFixed(1)}MB, ` +
          `rssDiff=${rssDiff.toFixed(1)}MB`,
      );
    }

    if (context.executionMode !== 'interactive') {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: 'Context cleared. Previous messages are no longer in context.',
      };
    }
    return;
  },
};
