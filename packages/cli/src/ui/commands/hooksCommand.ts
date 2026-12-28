/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  SlashCommandActionReturn,
  CommandContext,
  MessageActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import {
  formatCommandHook,
  HookEventName,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { supportsMatchers } from '../components/hooks/constants.js';
import { normalizeMatcher } from '../components/hooks/matcherGrouping.js';
import { MessageType } from '../types.js';
import { reloadHooksFromSettings } from '../../config/hook-reload.js';
import {
  hooksManagementUsage,
  parseHooksManagementRequest,
  runHooksManagementSubcommand,
} from './hooks-management.js';

const debugLogger = createDebugLogger('HOOKS_COMMAND');

/**
 * Format hook source for display
 */
function formatHookSource(source: string): string {
  switch (source) {
    case 'project':
      return t('Project');
    case 'user':
      return t('User');
    case 'system':
      return t('System');
    case 'extensions':
      return t('Extension');
    case 'session':
      return t('Session (temporary)');
    default:
      return source;
  }
}

const listCommand: SlashCommand = {
  name: 'list',
  get description() {
    return t('List all configured hooks');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    _args: string,
  ): Promise<MessageActionReturn> => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const hookSystem = config.getHookSystem();
    if (!hookSystem) {
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Hooks are not enabled. Enable hooks in settings to use this feature.',
        ),
      };
    }

    const registry = hookSystem.getRegistry();
    const configHooks = registry.getAllHooks();

    const sessionId = config.getSessionId();
    const sessionHooksManager = hookSystem.getSessionHooksManager();
    const sessionHooks = sessionId
      ? sessionHooksManager.getAllSessionHooks(sessionId)
      : [];

    // The registry omits blocks the approval/trust gates withhold; the
    // listing accessor still has them, so a non-interactive `/hooks` shows
    // what is configured but not loaded instead of claiming none exist.
    const withheldApproval = config.getWithheldProjectHooks?.();
    const withheldTrust = config.getTrustWithheldProjectHooks?.();
    const withheld = withheldApproval ?? withheldTrust;
    const withheldReason = withheldApproval
      ? config.isProjectHooksRejected?.()
        ? 'rejected'
        : 'not approved'
      : 'folder not trusted';
    const withheldCount = withheld
      ? Object.values(withheld).reduce(
          (count, defs) =>
            count +
            (Array.isArray(defs)
              ? defs.reduce(
                  (n, def) =>
                    n + (Array.isArray(def?.hooks) ? def.hooks.length : 0),
                  0,
                )
              : 0),
          0,
        )
      : 0;

    const totalHooks = configHooks.length + sessionHooks.length + withheldCount;

    if (totalHooks === 0) {
      const warnings = hookSystem.getConfigWarnings();
      if (warnings.length > 0) {
        return {
          type: 'message',
          messageType: 'warning',
          content: [t('No hooks were loaded.'), ...warnings].join('\n'),
        };
      }
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'No hooks configured. Add hooks in your settings.json file or invoke a skill with hooks.',
        ),
      };
    }

    interface FlattenedHook {
      name: string;
      source: string;
      hookKey: string;
    }

    const hooksByEvent = new Map<string, Map<string, FlattenedHook[]>>();

    const addHook = (
      eventName: string,
      matcher: string,
      hook: FlattenedHook,
    ): void => {
      const matcherKey = supportsMatchers(eventName as HookEventName)
        ? matcher
        : '*';
      let matcherMap = hooksByEvent.get(eventName);
      if (!matcherMap) {
        matcherMap = new Map<string, FlattenedHook[]>();
        hooksByEvent.set(eventName, matcherMap);
      }
      let bucket = matcherMap.get(matcherKey);
      if (!bucket) {
        bucket = [];
        matcherMap.set(matcherKey, bucket);
      }
      bucket.push(hook);
    };

    const extractName = (config: HookConfig): string => {
      if (config.type === 'command' && Array.isArray(config.args)) {
        const command = formatCommandHook(config);
        return config.name ? `${config.name} · ${command}` : command;
      }
      return (
        config.name ||
        (config.type === 'command' ? config.command : undefined) ||
        (config.type === 'http' ? config.url : undefined) ||
        'unnamed'
      );
    };

    for (const hook of configHooks) {
      addHook(hook.eventName, normalizeMatcher(hook.matcher), {
        name: extractName(hook.config),
        source: formatHookSource(hook.source),
        hookKey: computeHookKey(hook.config, hook.eventName, hook.matcher),
      });
    }

    for (const hook of sessionHooks) {
      addHook(hook.eventName, normalizeMatcher(hook.matcher), {
        name: extractName(hook.config),
        source: formatHookSource('session'),
        hookKey: computeHookKey(hook.config, hook.eventName, hook.matcher),
      });
    }

    if (withheld) {
      const eventNames = new Set<string>(Object.values(HookEventName));
      for (const [eventName, defs] of Object.entries(withheld)) {
        // Same filter as the registry path: non-event keys (e.g.
        // notifications) are configuration, not hooks to render.
        if (!eventNames.has(eventName) || !Array.isArray(defs)) continue;
        for (const def of defs) {
          if (!Array.isArray(def?.hooks)) continue;
          for (const hookConfig of def.hooks) {
            if (!hookConfig || typeof hookConfig !== 'object') continue;
            addHook(eventName, normalizeMatcher(def.matcher), {
              name: extractName(hookConfig),
              source: `${formatHookSource('project')}; disabled (${withheldReason})`,
              hookKey: computeHookKey(
                hookConfig as HookConfig,
                eventName as HookEventName,
                def.matcher,
              ),
            });
          }
        }
      }
    }

    let output = `**Configured Hooks (${totalHooks} total)**\n\n`;

    for (const [eventName, matcherMap] of hooksByEvent) {
      output += `### ${eventName}\n\n`;
      const useMatchers = supportsMatchers(eventName as HookEventName);
      if (useMatchers) {
        for (const [matcher, hookList] of matcherMap) {
          output += `#### ${t('Matcher:')} ${matcher}\n`;
          for (const hook of hookList) {
            output += `- **${hook.name}** [${hook.source}] (\`${hook.hookKey}\`)\n`;
          }
          output += '\n';
        }
      } else {
        for (const hookList of matcherMap.values()) {
          for (const hook of hookList) {
            output += `- **${hook.name}** [${hook.source}] (\`${hook.hookKey}\`)\n`;
          }
        }
        output += '\n';
      }
    }

    return {
      type: 'message',
      messageType: 'info',
      content: output,
    };
  },
};

export const hooksCommand: SlashCommand = {
  name: 'hooks',
  get description() {
    return t('Manage Qwen Code hooks');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const management = parseHooksManagementRequest(args);
    if (management) {
      return runHooksManagementSubcommand(context, management, async () => {
        const { config, settings } = context.services;
        if (!config) throw new Error(t('Config not loaded.'));
        const reloadError = await reloadHooksFromSettings(
          config,
          settings,
          true,
        );
        if (reloadError) throw reloadError;
      });
    }
    const trimmed = args.trim();
    if (trimmed !== '' && trimmed !== 'list') {
      return {
        type: 'message',
        messageType: 'error',
        content: hooksManagementUsage(),
      };
    }
    const executionMode = context.executionMode ?? 'interactive';
    if (executionMode === 'interactive') {
      const { config, settings } = context.services;
      if (config) {
        try {
          const systemReloadError = await reloadHooksFromSettings(
            config,
            settings,
          );
          for (const warning of config.getHookSystem()?.getConfigWarnings() ??
            []) {
            context.ui.addItem(
              { type: MessageType.WARNING, text: warning },
              Date.now(),
            );
          }
          if (systemReloadError) throw systemReloadError;
        } catch (error) {
          // The menu still opens on the hooks loaded so far.
          debugLogger.warn(`Failed to reload hooks for /hooks: ${error}`);
          context.ui.addItem(
            {
              type: MessageType.ERROR,
              text: t('Failed to reload hook definitions: {{error}}', {
                error: error instanceof Error ? error.message : String(error),
              }),
            },
            Date.now(),
          );
        }
      }
      return {
        type: 'dialog',
        dialog: 'hooks',
      };
    }

    const result = await listCommand.action?.(context, args);
    return result ?? { type: 'message', messageType: 'info', content: '' };
  },
};
