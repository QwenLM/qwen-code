/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext, MessageActionReturn } from './types.js';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  addDisabledEntry,
  collectManagedHooks,
  readDisabledEntries,
  removeDisabledEntries,
  resolveHookTarget,
  scopesStillDisabling,
  writeDisableAllHooks,
  writeDisabledEntries,
} from '../../config/hook-management.js';
import type { ManagedHook } from '../../config/hook-management.js';
import { sanitizeText } from '../../commands/hooks/common.js';

export interface HooksManagementRequest {
  action: 'doctor' | 'disable' | 'enable';
  positionals: string[];
  broken: boolean;
  all: boolean;
}

const USAGE =
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all>]';

/**
 * Recognizes the management subcommands. Anything else returns undefined so
 * the caller keeps its existing bare-`/hooks` and `list` behaviour.
 */
export function parseHooksManagementRequest(
  args: string,
): HooksManagementRequest | undefined {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const action = tokens[0];
  if (action !== 'doctor' && action !== 'disable' && action !== 'enable') {
    return undefined;
  }
  const positionals: string[] = [];
  let broken = false;
  let all = false;
  for (const token of tokens.slice(1)) {
    if (token === '--broken') broken = true;
    else if (token === '--all') all = true;
    else positionals.push(token);
  }
  return { action, positionals, broken, all };
}

function message(content: string, error = false): MessageActionReturn {
  return {
    type: 'message',
    messageType: error ? 'error' : 'info',
    content,
  };
}

function scopeName(scope: SettingScope): string {
  switch (scope) {
    case SettingScope.Workspace:
      return 'workspace';
    case SettingScope.System:
    case SettingScope.SystemDefaults:
      return 'system';
    default:
      return 'user';
  }
}

function resolveTarget(
  target: string,
  hooks: readonly ManagedHook[],
): { hook: ManagedHook } | { error: string } {
  const resolution = resolveHookTarget(hooks, target);
  if (resolution.ok) return { hook: resolution.hook };
  if (resolution.reason === 'ambiguous') {
    return {
      error: t('"{{target}}" matches more than one hook: {{candidates}}', {
        target: sanitizeText(target),
        candidates: resolution.candidates
          .map((hook) => sanitizeText(hook.key))
          .join(', '),
      }),
    };
  }
  return {
    error: t('No hook matches "{{target}}".', { target: sanitizeText(target) }),
  };
}

/** The single positional target, or the usage error it violates. */
function singleTarget(
  request: HooksManagementRequest,
  requiredMessage: string,
): { target: string } | { error: string } {
  const target = request.positionals[0];
  if (target === undefined || target.startsWith('-')) {
    return { error: requiredMessage };
  }
  if (request.positionals.length > 1) return { error: t(USAGE) };
  return { target };
}

function doctorReport(settings: LoadedSettings): string {
  const { hooks, disableAllHooks } = collectManagedHooks(settings);
  const found = hooks.filter((hook) => hook.health.status !== 'ok');
  const broken = found.filter((hook) => hook.health.status === 'broken');
  const warning = found.filter((hook) => hook.health.status === 'warning');
  let output =
    t(
      'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning.',
      {
        total: String(hooks.length),
        broken: String(broken.length),
        warning: String(warning.length),
      },
    ) + '\n\n';
  if (found.length === 0) {
    return output + t('No hook problems found.');
  }
  for (const hook of found) {
    output += `- [${hook.health.status}] \`${sanitizeText(hook.key)}\` (${scopeName(hook.scope)} · ${hook.eventName})\n`;
    output += `  ${sanitizeText(hook.health.message ?? '')}\n`;
    if (hook.health.status === 'broken') {
      output += `  ${t('Disable: /hooks disable {{key}}', { key: sanitizeText(hook.key) })}\n`;
    }
  }
  if (broken.length > 0) {
    output += `\n${t('Disable every broken hook: /hooks disable --broken')}`;
  }
  if (disableAllHooks) {
    output += `\n${t('All hooks are disabled by the disableAllHooks setting.')}`;
  }
  return output;
}

/**
 * Runs one management subcommand. Mutations persist first, then reload through
 * the caller's callback; a reload failure is reported next to the successful
 * write, because the write did happen.
 */
export async function runHooksManagementSubcommand(
  context: CommandContext,
  request: HooksManagementRequest,
  reload: () => Promise<void>,
): Promise<MessageActionReturn> {
  const settings = context.services.settings;
  if (!settings) {
    return message(t('Config not loaded.'), true);
  }
  if (request.action === 'doctor') {
    return message(doctorReport(settings));
  }

  const scope = SettingScope.User;
  const { hooks } = collectManagedHooks(settings);
  let summary: string;

  try {
    if (request.action === 'disable') {
      if (request.all) {
        writeDisableAllHooks(settings, scope, true);
        summary = t(
          'All hooks disabled (disableAllHooks: true in user settings).',
        );
      } else if (request.broken) {
        const broken = hooks.filter((hook) => hook.health.status === 'broken');
        if (broken.length === 0) {
          return message(t('No broken hooks found.'));
        }
        let entries = readDisabledEntries(settings, scope);
        for (const hook of broken) {
          entries = addDisabledEntry(entries, hook.key);
        }
        writeDisabledEntries(settings, scope, entries);
        summary =
          t('Disabled {{count}} broken hook(s) in user settings.', {
            count: String(broken.length),
          }) +
          '\n' +
          broken.map((hook) => `- \`${sanitizeText(hook.key)}\``).join('\n');
      } else {
        const picked = singleTarget(
          request,
          t('A target is required, or use --broken or --all.'),
        );
        if ('error' in picked) return message(picked.error, true);
        const resolved = resolveTarget(picked.target, hooks);
        if ('error' in resolved) return message(resolved.error, true);
        writeDisabledEntries(
          settings,
          scope,
          addDisabledEntry(
            readDisabledEntries(settings, scope),
            resolved.hook.key,
          ),
        );
        summary = t('Added {{key}} to hooks.disabled in user settings.', {
          key: sanitizeText(resolved.hook.key),
        });
      }
    } else {
      if (request.all) {
        writeDisableAllHooks(settings, scope, false);
        summary = t('disableAllHooks set to false in user settings.');
        if (settings.merged.disableAllHooks === true) {
          summary += `\n${t('Another scope still sets disableAllHooks: true.')}`;
        }
      } else {
        const picked = singleTarget(
          request,
          t('A target is required, or use --all.'),
        );
        if ('error' in picked) return message(picked.error, true);
        const resolved = resolveTarget(picked.target, hooks);
        if ('error' in resolved) return message(resolved.error, true);
        const hook = resolved.hook;
        const drop =
          hook.name !== undefined ? [hook.key, hook.name] : [hook.key];
        writeDisabledEntries(
          settings,
          scope,
          removeDisabledEntries(readDisabledEntries(settings, scope), drop),
        );
        summary = t('Removed {{key}} from hooks.disabled in user settings.', {
          key: sanitizeText(hook.key),
        });
        const remaining = scopesStillDisabling(settings, hook);
        if (remaining.length > 0) {
          summary += `\n${t(
            'Still disabled by hooks.disabled in: {{scopes}}.',
            {
              scopes: remaining.map(scopeName).join(', '),
            },
          )}`;
        }
      }
    }
  } catch (error) {
    return message(
      t('Failed to update hooks: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      }),
      true,
    );
  }

  try {
    await reload();
    summary += `\n${t('Hook definitions reloaded.')}`;
  } catch (error) {
    summary += `\n${t('Hooks were saved, but reloading failed: {{error}}', {
      error: error instanceof Error ? error.message : String(error),
    })}`;
  }
  return message(summary);
}

export function hooksManagementUsage(): string {
  return t(USAGE);
}
