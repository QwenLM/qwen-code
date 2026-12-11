/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings, SettingScope } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  collectManagedHooks,
  resolveHookTarget,
} from '../../config/hook-management.js';
import type {
  ManagedHook,
  ManagedHooks,
} from '../../config/hook-management.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  escapeShellArg,
  getShellConfiguration,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { escapeAnsiCtrlCodes } from '../../ui/utils/textUtils.js';

export function loadHookSettings(): LoadedSettings {
  return loadSettings();
}

export function listManagedHooks(): ManagedHooks {
  return collectManagedHooks(loadHookSettings());
}

/** `--scope` for the switch commands: the user file is always writable. */
export function switchScope(value: unknown): SettingScope {
  return value === 'workspace' ? SettingScope.Workspace : SettingScope.User;
}

export function scopeLabel(scope: SettingScope): string {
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

/** Bash $'...' quoting preserves identity without emitting terminal controls. */
function bashAnsiCQuote(value: string): string {
  let escaped = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "'") escaped += "\\'";
    else if (char === '\\') escaped += '\\\\';
    else if (code === 9) escaped += '\\t';
    else if (code === 10) escaped += '\\n';
    else if (code === 13) escaped += '\\r';
    else if (code < 0x20 || code === 0x7f) {
      escaped += `\\x${code.toString(16).padStart(2, '0')}`;
    } else escaped += char;
  }
  return `$'${escaped}'`;
}

/** A hook key suggested for execution, never rewritten to a different key. */
export function commandArgument(key: string): string {
  const shell = getShellConfiguration().shell;
  if (
    shell === 'bash' &&
    [...key].some((char) => {
      const code = char.codePointAt(0)!;
      return code < 0x20 || code === 0x7f;
    })
  ) {
    return bashAnsiCQuote(key);
  }
  return escapeShellArg(key, shell);
}

/**
 * Hook-derived text reaches the terminal, so strip line breaks and controls
 * and neutralize ANSI escapes, like the sessions listing does.
 */
export function sanitizeText(value: string): string {
  return escapeAnsiCtrlCodes(value.replace(/[\r\n\t]/g, ' ')).replace(
    // eslint-disable-next-line no-control-regex
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g,
    '',
  );
}

export function healthLabel(hook: ManagedHook): string {
  return hook.health.status === 'ok' ? '' : `[${hook.health.status}]`;
}

export function stateLabel(hook: ManagedHook, allDisabled: boolean): string {
  if (allDisabled) return 'disabled (disableAllHooks)';
  return hook.disabled ? 'disabled (hooks.disabled)' : 'enabled';
}

/** One hook as the human listing's attribute line. */
export function hookAttributeLine(
  hook: ManagedHook,
  allDisabled: boolean,
): string {
  const parts = [
    scopeLabel(hook.scope),
    hook.eventName,
    sanitizeText(hook.matcher),
    stateLabel(hook, allDisabled),
  ];
  const health = healthLabel(hook);
  if (health) parts.push(`${health} ${hook.health.code ?? ''}`.trim());
  return parts.join(' · ');
}

export function hookToJson(
  hook: ManagedHook,
  allDisabled: boolean,
): Record<string, unknown> {
  return {
    hookKey: hook.key,
    scope: scopeLabel(hook.scope),
    source: hook.source,
    eventName: hook.eventName,
    matcher: hook.matcher,
    name: hook.name ?? null,
    displayText: hook.displayText,
    enabled: !allDisabled && !hook.disabled,
    disabledReason: allDisabled
      ? 'disableAllHooks'
      : hook.disabled
        ? 'hooks.disabled'
        : null,
    health: hook.health,
  };
}

export function failWith(message: string): never {
  writeStderrLine(`Error: ${message}`);
  process.exit(1);
}

/** A refused or failed settings write is a command failure, not a stack trace. */
export function runWrite(action: () => void): void {
  try {
    action();
  } catch (error) {
    failWith(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Resolves a target or exits with the reason. An ambiguous target lists its
 * candidates so the user can paste the exact key.
 */
export function requireTarget(
  hooks: readonly ManagedHook[],
  target: string,
): ManagedHook {
  const resolution = resolveHookTarget(hooks, target);
  if (resolution.ok) return resolution.hook;
  if (resolution.reason === 'ambiguous') {
    writeStderrLine(`Error: "${target}" matches more than one hook:`);
    for (const candidate of resolution.candidates) {
      writeStderrLine(
        `  ${commandArgument(candidate.key)}  ${scopeLabel(candidate.scope)} · ${candidate.eventName} · ${sanitizeText(candidate.displayText)}`,
      );
    }
    process.exit(1);
  }
  return failWith(`no hook matches "${target}". Run "qwen hooks list".`);
}
