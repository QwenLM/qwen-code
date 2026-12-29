/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandContext, MessageActionReturn } from './types.js';
import { HooksConfigSource } from '@qwen-code/qwen-code-core/hooks/types.js';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  HookSettingsReadbackError,
  addDisabledEntry,
  collectManagedHooks,
  disabledCleanupScopes,
  isWorkspaceEffective,
  ownDisabledHookEntries,
  readDisabledEntries,
  removableDefinitionConflict,
  removableHookIdentifier,
  removeHookFromSettings,
  removableDisabledHookEntries,
  readRawDisabledEntries,
  removeDisabledEntriesFromSettings,
  resolveHookTarget,
  scopesStillDisabling,
  writeDisableAllHooks,
  writeDisabledEntries,
} from '../../config/hook-management.js';
import type { ManagedHook } from '../../config/hook-management.js';
import { nonSettingsHookTargets } from '../components/hooks/hook-toggle.js';
import {
  isHookDisabled,
  stateLabel,
  sanitizeText,
  terminalSafeJson,
} from '../../commands/hooks/common.js';

export interface HooksManagementRequest {
  action: 'doctor' | 'disable' | 'enable' | 'remove';
  positionals: string[];
  broken: boolean;
  all: boolean;
  scope?: 'user' | 'workspace';
}

const USAGE =
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]';

/** Inline Markdown consumes delimiters, so use a fence absent from the key. */
function hookKeyCode(key: string): string {
  let longest = 0;
  for (const run of key.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = '`'.repeat(longest + 1);
  return `${fence}${key}${fence}`;
}

/**
 * Recognizes the management subcommands. Anything else returns undefined so
 * the caller keeps its existing bare-`/hooks` and `list` behaviour.
 */
export function parseHooksManagementRequest(
  args: string,
): HooksManagementRequest | undefined {
  const trimmed = args.trim();
  const action = /^\S+/.exec(trimmed)?.[0];
  if (
    action !== 'doctor' &&
    action !== 'disable' &&
    action !== 'enable' &&
    action !== 'remove'
  ) {
    return undefined;
  }
  const rest = trimmed.slice(action.length).trimStart();
  const positionals: string[] = [];
  let broken = false;
  let all = false;
  let scope: 'user' | 'workspace' | undefined;
  let cursor = 0;
  while (cursor < rest.length) {
    if (/\s/.test(rest[cursor]!)) {
      cursor++;
      continue;
    }
    const scopeMatch = /^--scope(?:=|\s+)(user|workspace)(?=\s|$)/.exec(
      rest.slice(cursor),
    );
    if (scopeMatch && (cursor === 0 || /\s/.test(rest[cursor - 1]!))) {
      scope = scopeMatch[1] as 'user' | 'workspace';
      cursor += scopeMatch[0].length;
      continue;
    }
    const flag = /^--(?:broken|all)(?=\s|$)/.exec(rest.slice(cursor))?.[0];
    if (flag && (cursor === 0 || /\s/.test(rest[cursor - 1]!))) {
      if (flag === '--broken') broken = true;
      else all = true;
      cursor += flag.length;
      continue;
    }
    if (rest[cursor] === '"') {
      const quoted = /^"(?:[^"\\]|\\.)*"/.exec(rest.slice(cursor));
      if (!quoted) return undefined;
      try {
        const value: unknown = JSON.parse(quoted[0]);
        if (typeof value !== 'string') return undefined;
        positionals.push(value);
        cursor += quoted[0].length;
        continue;
      } catch {
        return undefined;
      }
    }
    const token = /^\S+/.exec(rest.slice(cursor))![0];
    positionals.push(token);
    cursor += token.length;
  }
  return {
    action,
    positionals,
    broken,
    all,
    ...(scope !== undefined ? { scope } : {}),
  };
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
          .map(
            (hook) =>
              `${hookKeyCode(terminalSafeJson(hook.key))} (${scopeName(hook.scope)})`,
          )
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
  if (target === undefined || target === '' || target.startsWith('-')) {
    return { error: requiredMessage };
  }
  if (request.positionals.length > 1) return { error: t(USAGE) };
  return { target };
}

function doctorReport(settings: LoadedSettings): string {
  const { hooks, candidates, disableAllHooks, trusted } =
    collectManagedHooks(settings);
  const found = hooks.filter((hook) => hook.health.status !== 'ok');
  const broken = found.filter((hook) => hook.health.status === 'broken');
  const warning = found.filter((hook) => hook.health.status === 'warning');
  let output =
    t(
      'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).',
      {
        total: String(hooks.length),
        broken: String(broken.length),
        warning: String(warning.length),
      },
    ) + '\n';
  if (disableAllHooks) {
    output += `${t('All hooks are disabled by disableAllHooks.')}\n`;
  }
  if (!trusted) {
    output += `${t('Workspace is untrusted: its hooks are listed but do not run.')}\n`;
  }
  output += '\n';
  if (found.length === 0) {
    return output + t('No hook problems found.');
  }
  for (const hook of found) {
    output += `- [${hook.health.status}] ${hookKeyCode(terminalSafeJson(hook.key))} (${scopeName(hook.scope)} · ${hook.eventName} · ${stateLabel(hook, disableAllHooks, trusted)})\n`;
    output += `  ${sanitizeText(hook.health.message ?? '')}\n`;
    if (
      hook.health.status === 'broken' &&
      !isHookDisabled(hook, disableAllHooks, trusted)
    ) {
      output += `  ${t('Disable: /hooks disable {{key}}', {
        key: hookKeyCode(terminalSafeJson(hook.key)),
      })}\n`;
    }
    const identifier = removableHookIdentifier(candidates, hook);
    if (hook.health.status === 'broken' && identifier !== null) {
      output += `  ${t('Remove: /hooks remove {{target}}', {
        target: hookKeyCode(terminalSafeJson(identifier)),
      })} --scope ${scopeName(hook.scope)}\n`;
    }
  }
  if (broken.some((hook) => !isHookDisabled(hook, disableAllHooks, trusted))) {
    output += `\n${t('Disable every broken hook: /hooks disable --broken')}`;
    output += `\n${t('Per-hook switches persist settings; they do not guarantee an immediate live-session change.')}`;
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
  if (
    (request.scope !== undefined && request.action !== 'remove') ||
    (request.action === 'doctor' &&
      (request.positionals.length > 0 || request.broken || request.all)) ||
    (request.action === 'remove' && (request.broken || request.all))
  ) {
    return message(t(USAGE), true);
  }
  if (request.action === 'doctor') {
    return message(doctorReport(settings));
  }

  if (
    Number(request.all) +
      Number(request.broken) +
      Number(request.positionals.length > 0) >
    1
  ) {
    return message(t(USAGE), true);
  }

  const scope = SettingScope.User;
  const { hooks, candidates } = collectManagedHooks(settings);
  const source = request.action === 'remove' ? candidates : hooks;
  const pool =
    request.action !== 'remove' || request.scope === undefined
      ? source
      : source.filter(
          (hook) =>
            hook.scope ===
            (request.scope === 'workspace'
              ? SettingScope.Workspace
              : SettingScope.User),
        );
  let summary = '';
  let saved = false;
  let postWriteError: string | undefined;
  const additionalTargets = nonSettingsHookTargets(
    context.services.config ?? undefined,
  );
  const allCandidates = [...candidates, ...(additionalTargets ?? [])];

  try {
    if (request.action === 'remove') {
      const picked = singleTarget(request, t('A target is required.'));
      if ('error' in picked) return message(picked.error, true);
      const resolved = resolveTarget(picked.target, pool);
      if ('error' in resolved) return message(resolved.error, true);
      let hook = resolved.hook;
      if (
        hook.scope !== SettingScope.User &&
        hook.scope !== SettingScope.Workspace
      ) {
        const writable = pool.find(
          (candidate) =>
            candidate.key === hook.key &&
            candidate.rawDefinitionKey === hook.rawDefinitionKey &&
            hook.rawDefinitionKey !== undefined &&
            (candidate.scope === SettingScope.User ||
              candidate.scope === SettingScope.Workspace),
        );
        if (!writable) {
          // Mirror the standalone CLI: when the full key also names a writable
          // row with a different definition, point at --scope instead of
          // claiming the key is administrator-only. Under a workspace-write
          // ban only the user scope is a honest suggestion.
          const allowWorkspace =
            context.executionPolicy?.allowWorkspaceSettingsWrite !== false;
          const sameKeyWritable =
            picked.target === hook.key
              ? pool.find(
                  (candidate) =>
                    candidate.key === hook.key &&
                    (candidate.scope === SettingScope.User ||
                      (allowWorkspace &&
                        candidate.scope === SettingScope.Workspace)),
                )
              : undefined;
          if (sameKeyWritable !== undefined) {
            return message(
              t(
                'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.',
              ),
              true,
            );
          }
          return message(
            t(
              'System hooks live in an administrator-owned settings file and cannot be removed here.',
            ),
            true,
          );
        }
        hook = writable;
      }
      // Managed/standalone ACP sessions can forbid workspace settings writes;
      // a removal that would delete a project hook must honor that policy the
      // same way the other settings-writing slash commands do.
      if (
        hook.scope === SettingScope.Workspace &&
        context.executionPolicy?.allowWorkspaceSettingsWrite === false
      ) {
        return message(
          t('Project hook settings are not available in this session.'),
          true,
        );
      }
      const conflict = removableDefinitionConflict(pool, hook, picked.target);
      if (conflict !== undefined) {
        return message(
          t(
            conflict === 'scope'
              ? 'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.'
              : 'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.',
          ),
          true,
        );
      }
      summary = t('Removed {{key}} from {{scope}} settings.', {
        key: hookKeyCode(terminalSafeJson(hook.key)),
        scope: scopeName(hook.scope),
      });
      removeHookFromSettings(
        settings,
        hook,
        () => {
          saved = true;
        },
        additionalTargets,
      );
      const removedName = hook.name;
      if (
        removedName !== undefined &&
        removedName !== '' &&
        disabledCleanupScopes(settings, hook.scope).some((scope) =>
          readDisabledEntries(settings, scope).includes(removedName),
        )
      ) {
        summary += `\n${t(
          'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.',
          { name: sanitizeText(removedName) },
        )}`;
      }
      if (
        collectManagedHooks(settings).candidates.some(
          (candidate) =>
            candidate.key === hook.key &&
            candidate.scope === SettingScope.System,
        )
      ) {
        summary += `\n${t(
          'The same hook is still defined in system settings and keeps running; that file is administrator-owned.',
        )}`;
      }
    } else if (request.action === 'disable') {
      if (request.all) {
        writeDisableAllHooks(settings, scope, true);
        summary = t('disableAllHooks set to true in user settings.');
        if (settings.merged.disableAllHooks !== true) {
          summary += `\n${t('Another scope overrides disableAllHooks with false.')}`;
        }
      } else if (request.broken) {
        const brokenHooks = hooks.filter(
          (hook) => hook.health.status === 'broken',
        );
        const brokenKeys = [...new Set(brokenHooks.map((hook) => hook.key))];
        if (brokenKeys.length === 0) {
          return message(t('No broken hooks found.'));
        }
        const disabledNow = readDisabledEntries(settings, scope);
        // Decide per row, not per key: a same-key sibling disabled by its own
        // name does not disable this row, and only the keys actually added are
        // written and reported.
        const added = [
          ...new Set(
            brokenHooks
              .filter(
                (hook) =>
                  !ownDisabledHookEntries(hook).some((entry) =>
                    disabledNow.includes(entry),
                  ),
              )
              .map((hook) => hook.key),
          ),
        ];
        if (added.length === 0) {
          return message(
            t(
              'All {{count}} broken hook(s) are already disabled in user settings.',
              { count: String(brokenKeys.length) },
            ),
          );
        }
        let entries = readRawDisabledEntries(settings, scope);
        for (const key of added) {
          entries = addDisabledEntry(entries, key);
        }
        summary =
          t('Disabled {{count}} broken hook(s) in user settings.', {
            count: String(added.length),
          }) +
          '\n' +
          added
            .map((key) => `- ${hookKeyCode(terminalSafeJson(key))}`)
            .join('\n');
        writeDisabledEntries(settings, scope, entries, () => {
          saved = true;
        });
      } else {
        const picked = singleTarget(
          request,
          t('A target is required, or use --broken or --all.'),
        );
        if ('error' in picked) return message(picked.error, true);
        const resolved = resolveTarget(picked.target, hooks);
        if ('error' in resolved) return message(resolved.error, true);
        const disabledNow = readDisabledEntries(settings, scope);
        if (
          hooks
            .filter((candidate) => candidate.key === resolved.hook.key)
            .every((candidate) =>
              ownDisabledHookEntries(candidate).some((entry) =>
                disabledNow.includes(entry),
              ),
            )
        ) {
          return message(
            t('Already disabled in user settings: {{key}}.', {
              key: sanitizeText(resolved.hook.key),
            }),
          );
        }
        summary = t('Added {{key}} to hooks.disabled in user settings.', {
          key: sanitizeText(resolved.hook.key),
        });
        writeDisabledEntries(
          settings,
          scope,
          addDisabledEntry(
            readRawDisabledEntries(settings, scope),
            resolved.hook.key,
          ),
          () => {
            saved = true;
          },
        );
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
        const removable = removableDisabledHookEntries(
          allCandidates,
          hook,
          additionalTargets !== undefined,
        );
        const wasDisabled = scopesStillDisabling(settings, hook).length > 0;
        // A workspace entry can disable this project hook too, so enabling
        // clears every effective writable scope, exactly like the dialog. A
        // session that forbids workspace writes leaves that scope untouched
        // and reports it as surviving.
        const writableScopes =
          hook.source === HooksConfigSource.Project &&
          isWorkspaceEffective(settings) &&
          context.executionPolicy?.allowWorkspaceSettingsWrite !== false
            ? [SettingScope.User, SettingScope.Workspace]
            : [SettingScope.User];
        const before = writableScopes.map((writeScope) =>
          JSON.stringify(readRawDisabledEntries(settings, writeScope)),
        );
        for (const writeScope of writableScopes) {
          removeDisabledEntriesFromSettings(
            settings,
            writeScope,
            removable,
            () => {
              saved = true;
            },
          );
        }
        const changedScopes = writableScopes.filter(
          (writeScope, index) =>
            JSON.stringify(readRawDisabledEntries(settings, writeScope)) !==
            before[index],
        );
        const remaining = scopesStillDisabling(settings, hook);
        const remainingMessage = t(
          'Still disabled by hooks.disabled in: {{scopes}}.',
          { scopes: remaining.map(scopeName).join(', ') },
        );
        if (!wasDisabled) {
          summary = t(
            'No matching entry for {{key}} was found in hooks.disabled.',
            { key: sanitizeText(hook.key) },
          );
        } else if (remaining.length > 0) {
          summary =
            changedScopes.length > 0
              ? `${t('Changed hooks.disabled in {{scopes}} settings.', {
                  scopes: changedScopes.map(scopeName).join(', '),
                })} ${remainingMessage}`
              : remainingMessage;
        } else if (hook.disabledByConfig) {
          summary = t('Changed hooks.disabled in {{scopes}} settings.', {
            scopes: changedScopes.map(scopeName).join(', '),
          });
        } else {
          summary = t('Hook enabled in {{scopes}} settings.', {
            scopes: changedScopes.map(scopeName).join(', '),
          });
        }
        if (settings.merged.disableAllHooks === true) {
          summary += `\n${t('All hooks are still disabled by disableAllHooks: true.')}`;
        }
        if (hook.disabledByConfig) {
          summary += `\n${t('Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.')}`;
        }
        if (changedScopes.length === 0) {
          return message(summary);
        }
      }
    }
  } catch (error) {
    if (!saved && !(error instanceof HookSettingsReadbackError)) {
      return message(
        t('Failed to update hooks: {{error}}', {
          error: error instanceof Error ? error.message : String(error),
        }),
        true,
      );
    }
    postWriteError = error instanceof Error ? error.message : String(error);
  }

  try {
    await reload();
    if (postWriteError !== undefined) {
      const failureLine = t(
        'Hooks were saved, but reloading failed: {{error}}',
        { error: postWriteError },
      );
      return message(summary ? `${summary}\n${failureLine}` : failureLine);
    }
    summary += `\n${t('Hook definitions reloaded.')}`;
  } catch (error) {
    const reloadDetail = error instanceof Error ? error.message : String(error);
    const combined =
      postWriteError !== undefined
        ? `${postWriteError}; ${reloadDetail}`
        : reloadDetail;
    const failureLine = t('Hooks were saved, but reloading failed: {{error}}', {
      error: combined,
    });
    summary = summary ? `${summary}\n${failureLine}` : failureLine;
  }
  return message(summary);
}

export function hooksManagementUsage(): string {
  return t(USAGE);
}
