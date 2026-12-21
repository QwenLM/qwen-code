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
  scopesStillDisabling,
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
import type { ShellType } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { sanitizeTerminalLine } from '../../ui/utils/textUtils.js';

export function loadHookSettings(): LoadedSettings {
  return loadSettings();
}

export function listManagedHooks(settings = loadHookSettings()): ManagedHooks {
  return collectManagedHooks(settings);
}

/** `--scope` for the switch commands: the user file is always writable. */
export function switchScope(
  value: unknown,
  settings?: LoadedSettings,
): SettingScope {
  if (value === 'workspace' && settings?.workspaceSettingsActive === false) {
    failWith('workspace settings are not active here; use --scope user.');
  }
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

export function disabledScopeLabel(scope: SettingScope): string {
  return scope === SettingScope.SystemDefaults
    ? 'systemDefaults'
    : scopeLabel(scope);
}

// Cc covers C0, DEL and C1; Cf covers the invisible format controls (bidi
// marks such as U+061C, zero-width joiners, language tags) that can reorder or
// hide a pasted key. U+2028/U+2029 are Zl/Zp, so they are listed explicitly.
const TERMINAL_CONTROL_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const TERMINAL_CONTROL_RE_GLOBAL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

function isTerminalControl(code: number): boolean {
  return TERMINAL_CONTROL_RE.test(String.fromCodePoint(code));
}

/** Bash $'...' quoting preserves identity without emitting terminal controls. */
function bashAnsiCQuote(value: string): string {
  const utf8 = new TextEncoder();
  let escaped = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "'") escaped += "\\'";
    else if (char === '\\') escaped += '\\\\';
    else if (code === 9) escaped += '\\t';
    else if (code === 10) escaped += '\\n';
    else if (code === 13) escaped += '\\r';
    else if (code >= 0x80 && isTerminalControl(code)) {
      // Octal bytes of the UTF-8 encoding: bash 3.2 (macOS) has no \uXXXX, and
      // a non-UTF-8 locale leaves \uXXXX literal even on newer bash.
      for (const byte of utf8.encode(char)) {
        escaped += `\\${byte.toString(8).padStart(3, '0')}`;
      }
    } else if (code < 0x20 || code === 0x7f) {
      escaped += `\\x${code.toString(16).padStart(2, '0')}`;
    } else escaped += char;
  }
  return `$'${escaped}'`;
}

/** PowerShell treats Unicode curly quotes as string delimiters alongside ASCII quotes. */
function isPowerShellSpecialQuote(code: number): boolean {
  return (
    (code >= 0x2018 && code <= 0x201b) || (code >= 0x201c && code <= 0x201e)
  );
}

/** Fixed [char] expressions preserve controls and smart quotes without requiring newer pwsh. */
function powerShellQuote(value: string): string {
  let escaped = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '`') escaped += '``';
    else if (char === '"') escaped += '`"';
    else if (char === '$') escaped += '`$';
    else if (isTerminalControl(code) || isPowerShellSpecialQuote(code)) {
      // [char] is a 16-bit System.Char: an astral control needs both UTF-16
      // units, exactly as terminalSafeJson emits them.
      escaped +=
        code > 0xffff
          ? `$([char]0x${char.charCodeAt(0).toString(16)})$([char]0x${char.charCodeAt(1).toString(16)})`
          : `$([char]0x${code.toString(16)})`;
    } else escaped += char;
  }
  return `"${escaped}"`;
}

/**
 * Quote the exact key, or return null when it cannot become a native argv.
 * The optional shell keeps the platform branches testable on any host.
 */
export function commandArgument(
  key: string,
  shell: ShellType = getShellConfiguration().shell,
): string | null {
  if (
    key === '' ||
    key.includes('\0') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
      key,
    )
  ) {
    return null;
  }
  // cmd expands %/! even inside quotes, and quotes or trailing backslashes
  // break Windows CommandLineToArgvW boundary parsing.
  if (shell === 'cmd' && /[%!"]|\\$/.test(key)) return null;
  const hasControl = [...key].some((char) =>
    isTerminalControl(char.codePointAt(0)!),
  );
  if (
    shell === 'powershell' &&
    (hasControl ||
      [...key].some((char) => isPowerShellSpecialQuote(char.codePointAt(0)!)))
  ) {
    return powerShellQuote(key);
  }
  if (!hasControl) {
    return escapeShellArg(key, shell);
  }
  if (shell === 'bash') return bashAnsiCQuote(key);
  return null;
}

/**
 * JSON.stringify can emit raw C1 and Unicode line separators. Escape those
 * without changing the identity a JSON consumer recovers.
 */
export function terminalSafeJson(
  value: Record<string, unknown> | string,
): string {
  return JSON.stringify(value).replace(TERMINAL_CONTROL_RE_GLOBAL, (char) => {
    const code = char.codePointAt(0)!;
    // An astral control needs a JSON surrogate pair, not a single \u escape.
    return code > 0xffff
      ? char
          .split('')
          .map(
            (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
          )
          .join('')
      : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/**
 * Hook-derived text reaches the terminal, so strip line breaks and controls
 * and neutralize ANSI escapes, like the sessions listing does.
 */
export function sanitizeText(value: string): string {
  return sanitizeTerminalLine(
    value.replace(/[\r\n\t\u2028\u2029]/g, ' '),
  ).replace(
    // The shared editor helper intentionally preserves DEL; this output must not.
    // eslint-disable-next-line no-control-regex
    /\x7f/g,
    '',
  );
}

export function healthLabel(hook: ManagedHook): string {
  return hook.health.status === 'ok' ? '' : `[${hook.health.status}]`;
}

export function isHookDisabled(
  hook: Pick<ManagedHook, 'scope' | 'disabled'>,
  allDisabled: boolean,
  trusted: boolean,
): boolean {
  return (
    allDisabled ||
    (hook.scope === SettingScope.Workspace && !trusted) ||
    hook.disabled
  );
}

export function stateLabel(
  hook: ManagedHook,
  allDisabled: boolean,
  trusted: boolean,
  settings?: LoadedSettings,
): string {
  if (allDisabled) return 'disabled (disableAllHooks)';
  if (hook.scope === SettingScope.Workspace && !trusted) {
    return 'withheld (untrusted workspace)';
  }
  if (hook.disabledByList) {
    if (!settings) return 'disabled (hooks.disabled)';
    const scopes = scopesStillDisabling(settings, hook).map(disabledScopeLabel);
    return `disabled (hooks.disabled in ${scopes.join(', ')})`;
  }
  if (hook.disabledByConfig) return 'disabled (enabled: false)';
  return 'enabled (settings)';
}

/** One hook as the human listing's attribute line. */
export function hookAttributeLine(
  hook: ManagedHook,
  allDisabled: boolean,
  trusted: boolean,
  settings: LoadedSettings,
): string {
  const parts = [
    scopeLabel(hook.scope),
    hook.eventName,
    sanitizeText(hook.matcher),
    stateLabel(hook, allDisabled, trusted, settings),
  ];
  const health = healthLabel(hook);
  if (health) parts.push(`${health} ${hook.health.code ?? ''}`.trim());
  return parts.join(' · ');
}

export function hookToJson(
  hook: ManagedHook,
  allDisabled: boolean,
  trusted: boolean,
): Record<string, unknown> {
  const trustedDefinition = hook.scope !== SettingScope.Workspace || trusted;
  return {
    hookKey: hook.key,
    scope: scopeLabel(hook.scope),
    source: hook.source,
    eventName: hook.eventName,
    matcher: hook.matcher,
    name: hook.name ?? null,
    displayText: hook.displayText,
    enabled: trustedDefinition && !allDisabled && !hook.disabled,
    disabledReason: allDisabled
      ? 'disableAllHooks'
      : !trustedDefinition
        ? 'untrusted-workspace'
        : hook.disabledByList
          ? 'hooks.disabled'
          : hook.disabledByConfig
            ? 'enabled:false'
            : null,
    trusted: trustedDefinition,
    approvalState:
      hook.scope === SettingScope.Workspace ? 'not-evaluated' : undefined,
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
    writeStderrLine(
      `Error: "${sanitizeText(target)}" matches more than one hook:`,
    );
    for (const candidate of resolution.candidates) {
      const argument = commandArgument(candidate.key);
      writeStderrLine(
        `  ${argument ?? '[hook key cannot be safely pasted in this shell; use --json]'}  ${scopeLabel(candidate.scope)} · ${candidate.eventName} · ${sanitizeText(candidate.displayText)}`,
      );
    }
    process.exit(1);
  }
  return failWith(
    `no hook matches "${sanitizeText(target)}". Run "qwen hooks list".`,
  );
}
