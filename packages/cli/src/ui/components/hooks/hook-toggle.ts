/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
  isCommandHookArgs,
  isNonBlankHookCommand,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { SettingScope } from '../../../config/settings.js';
import type { LoadedSettings } from '../../../config/settings.js';
import {
  HookSettingsReadbackError,
  computeHookKey,
  readRawDisabledEntries,
  scopesStillDisabling,
  toggleHookDisabled,
} from '../../../config/hook-management.js';
import { reloadHooksFromSettings } from '../../../config/hook-reload.js';
import { t } from '../../../i18n/index.js';

const HOOK_EVENT_NAMES: ReadonlySet<string> = new Set(
  Object.values(HookEventName),
);

function isRunnableExtensionHook(cfg: HookConfig): boolean {
  switch (cfg.type) {
    case HookType.Command:
      return (
        isNonBlankHookCommand(cfg.command) &&
        (cfg.args === undefined || isCommandHookArgs(cfg.args))
      );
    case HookType.Http:
      return typeof cfg.url === 'string' && cfg.url !== '';
    case HookType.Prompt:
      return typeof cfg.prompt === 'string' && cfg.prompt !== '';
    default:
      return false;
  }
}

/**
 * Runtime extension/session identities, or `undefined` when there is no Config
 * to enumerate them from. The distinction is load-bearing: an empty array is a
 * completed enumeration and lets a shared name alias be pruned, while
 * `undefined` means the alias may still disable a hook nobody can see.
 */
export function nonSettingsHookTargets(config: Config | undefined) {
  if (!config) return undefined;
  const hookSystem = config.getHookSystem();
  const registryHooks =
    hookSystem
      ?.getRegistry?.()
      .getAllHooks()
      .filter(
        (hook) =>
          hook.source === HooksConfigSource.Extensions ||
          hook.source === HooksConfigSource.Session,
      ) ?? [];
  const sessionId = config?.getSessionId?.();
  const sessionHooks = sessionId
    ? (hookSystem?.getSessionHooksManager?.()?.getAllSessionHooks(sessionId) ??
      [])
    : [];
  const targets = [...registryHooks, ...sessionHooks].map((hook) => ({
    key: computeHookKey(hook.config, hook.eventName, hook.matcher),
    ...(typeof hook.config.name === 'string' && hook.config.name !== ''
      ? { name: hook.config.name }
      : {}),
  }));
  // When disableAllHooks is true, HookSystem is absent even though active
  // extensions still define hooks; enumerate them so shared-name aliases are
  // not deleted while all hooks are paused.
  if (!hookSystem) {
    for (const extension of config?.getExtensions?.() ?? []) {
      if (!extension.isActive || !extension.hooks) continue;
      for (const [eventName, defs] of Object.entries(extension.hooks)) {
        if (!HOOK_EVENT_NAMES.has(eventName) || !Array.isArray(defs)) continue;
        for (const def of defs) {
          if (!def || typeof def !== 'object' || !Array.isArray(def.hooks)) {
            continue;
          }
          for (const hookConfig of def.hooks) {
            if (!hookConfig || typeof hookConfig !== 'object') continue;
            const cfg = hookConfig as HookConfig;
            // Mirror the registry: an entry it would skip never runs, so it
            // must not keep a shared disabled alias alive.
            if (!isRunnableExtensionHook(cfg)) continue;
            targets.push({
              key: computeHookKey(cfg, eventName, def.matcher),
              ...(typeof cfg.name === 'string' && cfg.name !== ''
                ? { name: cfg.name }
                : {}),
            });
          }
        }
      }
    }
  }
  return targets;
}

export interface DialogHookToggleTarget {
  key: string;
  name?: string;
  /** Origin of the hook, used so workspace `hooks.disabled` only scopes project hooks. */
  source?: HooksConfigSource;
  /** Session hooks live in memory only, so there is nothing to persist. */
  session?: boolean;
  /** True when the hook definition itself sets `"enabled": false`. */
  configDisabled?: boolean;
}

/**
 * Flips one hook's persisted switch, reloads the hook system, and returns the
 * line the dialog should show. Shared by the ink and OpenTUI dialogs so both
 * write the same scope and report the same outcome.
 */
export async function toggleHookFromDialog(
  config: Config | undefined,
  settings: LoadedSettings,
  target: DialogHookToggleTarget,
): Promise<string> {
  if (target.session) {
    return t(
      'Session hooks cannot be toggled: they are registered for this session only.',
    );
  }
  let persisted = false;
  const savedScopes = new Set<SettingScope>();
  try {
    const additionalTargets = nonSettingsHookTargets(config);
    const targetIdentity = {
      key: target.key,
      ...(target.name !== undefined ? { name: target.name } : {}),
      ...(target.source !== undefined ? { source: target.source } : {}),
    };
    const wasDisabled =
      scopesStillDisabling(settings, targetIdentity).length > 0;
    if (target.configDisabled && !wasDisabled) {
      // Extension hooks live in the extension's hooks file, not settings.json;
      // pointing at settings.json would send the user to a file with no entry.
      return target.source === HooksConfigSource.Extensions
        ? t(
            'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.',
          )
        : t(
            'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.',
          );
    }
    const scopes = [SettingScope.User, SettingScope.Workspace] as const;
    const before = scopes.map((scope) =>
      JSON.stringify(readRawDisabledEntries(settings, scope)),
    );
    toggleHookDisabled(settings, targetIdentity, additionalTargets, (scope) => {
      savedScopes.add(scope);
    });
    const changedScopes = scopes.filter(
      (scope, index) =>
        JSON.stringify(readRawDisabledEntries(settings, scope)) !==
        before[index],
    );
    const scopeNames =
      changedScopes.length > 1
        ? 'user and workspace'
        : changedScopes[0] === SettingScope.Workspace
          ? 'workspace'
          : 'user';
    persisted = true;
    const allDisabledBeforeReload = settings.merged.disableAllHooks === true;
    // With no HookSystem and every hook paused there is nothing to reload and
    // the switch is only read at session init. An active HookSystem must still
    // reload, or its registry keeps a stale disabled list that runs again as
    // soon as the all-hooks switch is cleared.
    if (config && !(allDisabledBeforeReload && !config.getHookSystem())) {
      const reloadError = await reloadHooksFromSettings(config, settings, true);
      if (reloadError) throw reloadError;
    }
    // Re-read after the reload: it re-reads every scope, so an administrator
    // file may have flipped the switch since the write above.
    if (settings.merged.disableAllHooks === true) {
      return t('All hooks are disabled by disableAllHooks.');
    }
    // Recompute after the reload: it re-reads the administrator-owned scopes
    // too, so the pre-write boolean can name the opposite of the real state.
    const remaining = scopesStillDisabling(settings, targetIdentity);
    if (remaining.length === 0) {
      if (target.configDisabled) {
        // Same scope-aware wording as the pre-toggle notice: an extension
        // hook's enabled:false lives in the extension hooks file.
        return target.source === HooksConfigSource.Extensions
          ? t(
              'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.',
            )
          : t(
              'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.',
            );
      }
      return t('Hook enabled in {{scopes}} settings.', {
        scopes: scopeNames,
      });
    }
    const remainingMessage = t(
      'Still disabled by hooks.disabled in: {{scopes}}.',
      {
        scopes: remaining
          .map((scope) =>
            scope === SettingScope.Workspace
              ? 'workspace'
              : scope === SettingScope.User
                ? 'user'
                : 'system',
          )
          .join(', '),
      },
    );
    if (wasDisabled && remaining.length > 0) {
      return changedScopes.length > 0
        ? `${t('Changed hooks.disabled in {{scopes}} settings.', {
            scopes: scopeNames,
          })} ${remainingMessage}`
        : remainingMessage;
    }
    return t('Hook disabled in {{scopes}} settings.', {
      scopes: scopeNames,
    });
  } catch (error) {
    const anySaved =
      persisted ||
      savedScopes.size > 0 ||
      error instanceof HookSettingsReadbackError;
    if (anySaved && !persisted && config) {
      let message = error instanceof Error ? error.message : String(error);
      try {
        const reloadError = await reloadHooksFromSettings(
          config,
          settings,
          true,
        );
        if (reloadError) message = `${message}; ${reloadError.message}`;
      } catch (reloadError) {
        const detail =
          reloadError instanceof Error
            ? reloadError.message
            : String(reloadError);
        message = `${message}; ${detail}`;
      }
      return t('Hooks were saved, but reloading failed: {{error}}', {
        error: message,
      });
    }
    return t(
      anySaved
        ? 'Hooks were saved, but reloading failed: {{error}}'
        : 'Failed to toggle hook: {{error}}',
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
}
