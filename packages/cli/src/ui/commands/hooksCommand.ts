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
import type { Config } from '@qwen-code/qwen-code-core';
import {
  formatCommandHook,
  HookEventName,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { supportsMatchers } from '../components/hooks/constants.js';
import { normalizeMatcher } from '../components/hooks/matcherGrouping.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { MessageType } from '../types.js';
import { resolveHookSettingsForConfig } from '../../config/hook-settings.js';
import {
  applyProjectHooksApproval,
  getProjectHooksApprovalState,
  getProjectHooksForApproval,
} from '../../config/hook-approvals.js';
import { appEvents, AppEvent } from '../../utils/events.js';

const debugLogger = createDebugLogger('HOOKS_COMMAND');

/**
 * Re-reads the settings files and reloads the hook registry, so hooks added,
 * changed or removed since startup run without a restart. The hook fields are
 * resolved exactly as at startup (bare and safe mode load none; project hooks
 * only in a trusted folder). Session hooks registered by skills, the SDK or
 * `/goal` live outside the registry and are unaffected.
 */
async function reloadHooksFromSettings(
  config: Config,
  settings: LoadedSettings,
): Promise<Error | undefined> {
  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return;
  }
  // Keep the startup settings paths after --worktree changes cwd, and never
  // run startup corruption recovery while refreshing an active session.
  if (
    !settings.reloadScopesFromDiskAtomically([
      SettingScope.User,
      SettingScope.Workspace,
    ])
  ) {
    throw new Error(
      'Settings could not be read; the previous hooks are still active.',
    );
  }
  // The system files are reloaded on their own: a user usually cannot repair
  // an administrator's file, so a broken one must not block the user's own
  // edits. On failure their previous snapshot stays in effect.
  const systemScopes = [SettingScope.System, SettingScope.SystemDefaults];
  const systemReloaded = settings.reloadScopesFromDiskAtomically(systemScopes);
  config.setHooksFromSettings(
    resolveHookSettingsForConfig(
      settings.merged.hooks,
      {
        systemHooks: settings.getSystemHooks(),
        userHooks: settings.getUserHooks(),
        projectHooks: settings.getProjectHooks(),
      },
      config.getBareMode() || config.isSafeMode(),
      // Keep the confirmation hook while an MCP allow-list hides the server.
      config.getTopTierMcpServers()?.['external-context'],
    ),
  );
  // An edited project hooks block has a new hash and so no approval: keep it
  // out of the registry and let the approval dialog ask again. Keyed like
  // startup, by the project the settings came from, not the live cwd.
  const approval = getProjectHooksForApproval(settings);
  config.setProjectHooksApproval?.(
    approval,
    getProjectHooksApprovalState(approval),
  );
  const state = config.isProjectHooksApprovalGated()
    ? applyProjectHooksApproval(config, approval)
    : undefined;
  await hookSystem.reload();
  if (state === 'pending') {
    appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
  }
  if (!systemReloaded) {
    const paths = systemScopes
      .map((scope) => settings.forScope(scope).path)
      .join(', ');
    return new Error(
      `System settings could not be read (${paths}); hooks from them are unchanged, and other hook edits were applied.`,
    );
  }
  return undefined;
}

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
