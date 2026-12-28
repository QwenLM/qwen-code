/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hooks management contract shared with the hooks-core PR (PR 1) and the
 * CLI TUI PR (PR 3): the stable `hookKey` algorithm and the read-only static
 * health check. Implemented here in the serve layer so the daemon management
 * API compiles and passes gates on its own; once PR 1 lands, these two
 * functions can delegate to the core exports without a wire change.
 */

import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import * as path from 'node:path';
import {
  EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
  isCommandHookArgs,
} from '@qwen-code/qwen-code-core/utils/exec-hook-config.js';
import {
  hasLiteralHookDollars,
  inspectHookHealth,
} from '@qwen-code/qwen-code-core/hooks/hook-health.js';
import {
  HookType,
  type CommandHookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ServeHookEntry,
  ServeHookHealthStatus,
} from '@qwen-code/acp-bridge/status';
import {
  computeHookKey,
  type HookContractConfig,
} from './support/runtime/hooks-key.js';

// The key contract is lifecycle-free and shared with the ACP child listing,
// so it lives in the serve package's support layer (#19476); re-exported here
// for the serve surface.
export { computeHookKey, type HookContractConfig };

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function pathDirs(searchPath: string): string[] {
  if (process.platform === 'win32') {
    const dirs: string[] = [];
    for (const [, entry] of searchPath.matchAll(
      /(?:^|;)((?:"[^"]*"|'[^']*')[^;]*|[^;]+)/g,
    )) {
      const dir = entry.replace(/^(['"])(.*)\1$/, '$2');
      if (dir) dirs.push(dir);
    }
    return dirs;
  }
  // POSIX treats empty PATH components as the current working directory.
  return searchPath.split(path.delimiter).map((dir) => dir || '.');
}

function executableExists(
  command: string,
  workspaceCwd: string,
  searchPath: string,
  hasCustomPath = false,
): boolean {
  const direct =
    process.platform === 'win32'
      ? /[\\/:]/.test(command)
      : /[\\/]/.test(command);
  // Match commandInvocation: exec form on Windows refuses .cmd/.bat even
  // when the hook overrides PATH.
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    return false;
  }
  // Hook env is redacted. A bare name on a custom PATH cannot be ruled out.
  if (!direct && hasCustomPath) return true;
  if (process.platform === 'win32') {
    // Match resolveWindowsHookExecutable: exec form does not use cmd's
    // PATHEXT (.cmd/.bat) or implicitly search the untrusted workspace.
    const base = command.endsWith('.') ? command : command + '.';
    const names = [base + 'com', base + 'exe'];
    if (direct || /\..+/.test(command)) names.unshift(command);
    if (direct)
      return names.some((name) => isFile(path.resolve(workspaceCwd, name)));
    return pathDirs(searchPath).some((dir) =>
      names.some((name) => isFile(path.resolve(workspaceCwd, dir, name))),
    );
  }
  if (direct) return isExecutableFile(path.resolve(workspaceCwd, command));
  return pathDirs(searchPath).some((dir) =>
    isExecutableFile(path.resolve(workspaceCwd, dir, command)),
  );
}

function scriptExistsOnPath(
  script: string,
  workspaceCwd: string,
  searchPath: string,
): boolean {
  return pathDirs(searchPath).some((dir) =>
    isFile(path.resolve(workspaceCwd, dir, script)),
  );
}

/**
 * Cross-platform path smell: a Windows drive/UNC path on POSIX, or a POSIX
 * absolute path on Windows. Deliberately conservative so shell escaping
 * backslashes and short cmd switches (`/c`) are not flagged.
 */
function platformPathToken(
  candidate: string,
  allowSingleSegment: boolean,
): boolean {
  if (process.platform === 'win32') {
    return (
      candidate.startsWith('/') &&
      (allowSingleSegment || candidate.indexOf('/', 1) > 0)
    );
  }
  return /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\');
}

/** Shell-like words preserving quoted paths; operators stay attached. */
function commandWords(command: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) {
        words.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (current) words.push(current);
  return words;
}

/**
 * Extension settings aren't part of LoadedSettings. Only recover literal
 * exec words for a read-only check when the public spelling round-trips
 * through the child's key. Never expand variables from the daemon's env.
 */
export function literalExtensionCommand(
  entry: ServeHookEntry,
): HookContractConfig | undefined {
  const { config, hookKey, eventName, matcher } = entry;
  if (
    entry.source !== 'extensions' ||
    !hookKey ||
    entry.ambiguous ||
    config.type !== 'command' ||
    !('commandText' in config) ||
    config.dollarEscapesResolved !== true ||
    typeof config.commandText !== 'string' ||
    !config.commandText.includes('$$')
  )
    return undefined;
  const [command, ...args] = commandWords(config.commandText);
  if (
    !command ||
    command !== config.command ||
    computeHookKey(eventName, matcher, { type: 'command', command, args }) !==
      hookKey
  )
    return undefined;
  const collapse = (word: string) => word.replace(/\$\$/g, '$');
  return {
    ...config,
    command: collapse(command),
    args: args.map(collapse),
    commandForDisplay: command,
    argsForDisplay: args,
  };
}

const PLATFORM_SHELL_NO_ARG_SHORT_FLAGS = /^[+-][aefhmnuvxlp]+$/;
const PLATFORM_SHELL_NO_ARG_LONG_FLAGS = new Set([
  '--noprofile',
  '--norc',
  '--posix',
  '--login',
  '--restricted',
  '--verbose',
]);
const PLATFORM_PYTHON_NO_ARG_SHORT_FLAGS = /^-[BEIOsSuvqP]+$/;
const PLATFORM_NODE_NO_ARG_FLAGS = new Set([
  '--experimental-strip-types',
  '--no-warnings',
  '--enable-source-maps',
  '--trace-warnings',
  '--preserve-symlinks',
  '--expose-gc',
  '--no-deprecation',
]);
const PLATFORM_NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
]);
const PLATFORM_POWERSHELL_NO_ARG_FLAGS = new Set([
  '-noprofile',
  '-noninteractive',
  '-nologo',
  '-nop',
  '-sta',
  '-mta',
  '-noexit',
]);
const PLATFORM_POWERSHELL_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-workingdirectory',
  '-wd',
  '-outputformat',
  '-of',
  '-inputformat',
  '-if',
]);

function platformScriptArg(
  interpreter: string,
  args: readonly string[],
): string | undefined {
  const base = interpreter.toLowerCase().replace(/\.exe$/, '');
  if (base === 'cmd') {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i].toLowerCase();
      if (flag === '/c' || flag === '/k' || flag === '-c' || flag === '-k') {
        const target = args[i + 1];
        return target &&
          (/[\\/]/.test(target) ||
            SCRIPT_EXTENSIONS.test(target) ||
            /\.(?:cmd|bat)$/i.test(target))
          ? target
          : undefined;
      }
    }
    return undefined;
  }
  if (base === 'pwsh' || base === 'powershell') {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i].toLowerCase();
      if (flag === '-file' || flag === '/file') return args[i + 1];
      if (
        flag === '-c' ||
        flag === '-command' ||
        flag === '/c' ||
        flag === '/command'
      ) {
        return undefined;
      }
      if (PLATFORM_POWERSHELL_NO_ARG_FLAGS.has(flag)) continue;
      if (PLATFORM_POWERSHELL_VALUE_FLAGS.has(flag)) {
        i++;
        continue;
      }
      if (flag.startsWith('-') || flag.startsWith('/')) return undefined;
      return args[i];
    }
    return undefined;
  }
  if (base === 'bash' || base === 'sh' || base === 'zsh' || base === 'dash') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (afterDoubleDash) return arg;
      if (arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!arg.startsWith('-') && !arg.startsWith('+')) return arg;
      if (arg === '-o' || arg === '+o') {
        i++;
        continue;
      }
      if (
        PLATFORM_SHELL_NO_ARG_SHORT_FLAGS.test(arg) ||
        PLATFORM_SHELL_NO_ARG_LONG_FLAGS.has(arg)
      ) {
        continue;
      }
      return undefined;
    }
    return undefined;
  }
  if (base === 'python' || base === 'python3') {
    for (const arg of args) {
      if (!arg.startsWith('-')) return arg;
      if (PLATFORM_PYTHON_NO_ARG_SHORT_FLAGS.test(arg)) continue;
      return undefined;
    }
    return undefined;
  }
  if (base === 'node') {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg.startsWith('-')) return arg;
      if (
        arg === '--inspect' ||
        arg === '--inspect-brk' ||
        arg.startsWith('--inspect=') ||
        arg.startsWith('--inspect-brk=') ||
        PLATFORM_NODE_NO_ARG_FLAGS.has(arg) ||
        arg.startsWith('--require=') ||
        arg.startsWith('--import=') ||
        arg.startsWith('--loader=') ||
        arg.startsWith('--env-file=')
      ) {
        continue;
      }
      if (PLATFORM_NODE_VALUE_FLAGS.has(arg)) {
        i++;
        continue;
      }
      return undefined;
    }
    return undefined;
  }
  if (!INTERPRETER_RE.test(interpreter)) return undefined;
  return interpreterScript(args, SHELL_INTERPRETER_RE.test(interpreter));
}

function invocationPlatformMismatch(tokens: readonly string[]): boolean {
  const [head, ...rest] = tokens;
  if (!head) return false;
  if (platformPathToken(head, true)) return true;
  const script = platformScriptArg(interpreterName(head), rest);
  return script !== undefined && platformPathToken(script, false);
}

function platformPathMismatch(
  command: string,
  args?: readonly string[],
): boolean {
  return invocationPlatformMismatch(
    args ? [command, ...args] : commandWords(command),
  );
}

const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|js|mjs|cjs|py|rb|ps1)$/i;
// Anchored at the command start: an interpreter name mid-command (e.g.
// `echo node x.js`) is an argument, not a script invocation, and probing it
// would flag healthy hooks as broken.
const INTERPRETER_RE =
  /^(?:bash|sh|zsh|dash|node|python3?|ruby|perl|pwsh|powershell)(?:\.exe)?$/;
const SHELL_INTERPRETER_RE = /^(?:bash|sh|zsh|dash)(?:\.exe)?$/;
const UNEXPANDED_VAR_RE = /\$\{[^}]+\}|\$\w+/;

function hasUnexpandedExecVariable(token: string, raw?: string): boolean {
  // Exclude the known workspace placeholder before checking for literal
  // dollars. The workspace path itself may contain a dollar sign.
  const pathText = token.replace(EXEC_FORM_PROJECT_DIR_PLACEHOLDER, '');
  return (
    UNEXPANDED_VAR_RE.test(pathText) &&
    !hasLiteralHookDollars(
      pathText,
      raw?.replace(EXEC_FORM_PROJECT_DIR_PLACEHOLDER, ''),
    )
  );
}

function interpreterName(command: string): string {
  const base = path.basename(command);
  return process.platform === 'win32' ? base.toLowerCase() : base;
}
// Short flags that take no value across the interpreters above. Any other
// flag (inline code like -c/-e, stdin like -s, long flags, value-taking
// flags like bash -O / ruby -E / python -W) stops the probe: guessing which
// token after it is a script would flag healthy hooks such as `bash -c '…'`
// as broken. `-e` is deliberately absent: errexit for shells but inline code
// for node/perl/ruby; `-s` reads stdin for shells; `-O`/`-E` take a shopt
// name / encoding, so a following token is not a script path.
const BOOLEAN_FLAG_RE = /^-[uxnvB]+$/;

function interpreterScript(
  args: Iterable<unknown>,
  isShell = false,
): string | undefined {
  for (const arg of args) {
    if (typeof arg !== 'string') break;
    if (isShell && arg.startsWith('+')) break;
    if (!arg.startsWith('-')) return arg;
    if (arg !== '--inspect' && !BOOLEAN_FLAG_RE.test(arg)) break;
  }
  return undefined;
}

const SHELL_PROJECT_DIR =
  /\$(?:\{(?:QWEN|CLAUDE|GEMINI)_PROJECT_DIR\}|(?:QWEN|CLAUDE|GEMINI)_PROJECT_DIR\b)/g;

/** Stop at shell syntax we cannot statically interpret, never skip past it. */
function* shellWords(command: string): Generator<string, void> {
  const words = /[ \t]*("[^"]*"|'[^']*'|[^\s"';|&<>]+)(?=\s|$|[;|&<>])/gy;
  for (const [, word] of command.matchAll(words)) {
    const value = word.replace(/^["']|["']$/g, '');
    if (
      !value ||
      /^[~#]/.test(value) ||
      /[`*?[%()]/.test(value) ||
      (process.platform !== 'win32' && value.includes('\\'))
    )
      return;
    const literal = value.replace(SHELL_PROJECT_DIR, '');
    if (/[${}]/.test(literal) || (word.startsWith("'") && value.includes('$')))
      return;
    yield value;
  }
}

function shellScript(
  command: string,
): { script: string; searchPath: boolean } | undefined {
  const trimmed = command.trimStart();
  // Strip quoted strings and the three allowed *_PROJECT_DIR placeholders;
  // any remaining unquoted shell syntax (redirects like `2>&1`, pipes,
  // chains, subshells, globs, unknown vars) stops static probing cleanly.
  const unquoted = trimmed
    .replace(/"[^"]*"|'[^']*'/g, '')
    .replace(SHELL_PROJECT_DIR, '');
  if (
    /[><|&;`\n\r(){}~#%?*[\]$]/.test(unquoted) ||
    (process.platform !== 'win32' && unquoted.includes('\\'))
  ) {
    return undefined;
  }
  const words = shellWords(trimmed);
  const first = words.next().value;
  if (!first || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return undefined;
  const name = interpreterName(first);
  const rest = [...words];
  if (INTERPRETER_RE.test(name)) {
    const isShell = SHELL_INTERPRETER_RE.test(name);
    const script = interpreterScript(rest, isShell);
    if (script) return { script, searchPath: isShell };
    const base = name.toLowerCase().replace(/\.exe$/, '');
    if (base === 'pwsh' || base === 'powershell') {
      const parsed = platformScriptArg(name, rest);
      return parsed ? { script: parsed, searchPath: false } : undefined;
    }
    return undefined;
  }
  if (name.toLowerCase().replace(/\.exe$/, '') === 'cmd') {
    const parsed = platformScriptArg(name, rest);
    return parsed ? { script: parsed, searchPath: false } : undefined;
  }
  return SCRIPT_EXTENSIONS.test(first) && /[\\/]/.test(first)
    ? { script: first, searchPath: false }
    : undefined;
}

/**
 * Read-only static health. Never executes the hook. Command hooks are
 * probed for a missing executable/script, a cross-platform path, and a
 * legacy millisecond timeout; other types have no static check today.
 */
export function checkHookHealth(
  config: HookContractConfig,
  workspaceCwd: string,
  envPath?: string,
): ServeHookHealthStatus {
  if (config.type !== 'command') return { status: 'ok' };
  const command = typeof config.command === 'string' ? config.command : '';
  // Core owns the static health contract — the TUI renders the same verdict.
  // The wire redacts exec-form args, so an exec hook whose args were withheld
  // is handed to core as an interpreter-less invocation of its executable.
  const args = Array.isArray(config.args)
    ? config.args.filter((arg): arg is string => typeof arg === 'string')
    : undefined;
  const exec = args !== undefined || config.commandText !== undefined;
  const coreConfig: CommandHookConfig = {
    type: HookType.Command,
    command,
    ...(exec && { args: args ?? [] }),
    ...(exec &&
      typeof config.commandForDisplay === 'string' && {
        commandForDisplay: config.commandForDisplay,
      }),
    ...(isCommandHookArgs(config.args) &&
      isCommandHookArgs(config.argsForDisplay) &&
      config.args.length === config.argsForDisplay.length && {
        argsForDisplay: config.argsForDisplay,
      }),
    ...(typeof config.timeout === 'number' ? { timeout: config.timeout } : {}),
  };
  // The daemon's own cross-platform diagnosis runs first: on win32 core
  // treats `/usr/...` as a probeable absolute path and reports
  // missing_executable before any platform check, which would bury the more
  // specific platform_path_mismatch. It covers an interpreter's script arg in
  // both shell and exec form, not only the command's first token.
  if (platformPathMismatch(command, args)) {
    return {
      status: 'broken',
      code: 'platform_path_mismatch',
      message: `command path looks like it targets another platform: ${command}`,
    };
  }
  const coreHealth = inspectHookHealth(coreConfig);
  if (coreHealth.status === 'broken') return coreHealth;
  const coreWarning: ServeHookHealthStatus | undefined =
    coreHealth.status === 'warning' ? coreHealth : undefined;

  // The serve wire redacts exec-form args, so commandText (emitted only for
  // exec form) marks it there; settings-side callers still pass args.
  const searchPath = envPath ?? process.env['PATH'] ?? '';
  let script: string | undefined;
  let searchScriptOnPath = false;
  if (exec) {
    const executable = command.replace(
      EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
      () => workspaceCwd,
    );
    if (
      !executable ||
      (!hasUnexpandedExecVariable(command, coreConfig.commandForDisplay) &&
        !executableExists(
          executable,
          workspaceCwd,
          searchPath,
          config.hasCustomPath,
        ))
    ) {
      return {
        status: 'broken',
        code: 'missing_executable',
        message: `executable not found: ${command || '(empty)'}`,
      };
    }
    const name = interpreterName(executable);
    if (args) {
      if (INTERPRETER_RE.test(name)) {
        searchScriptOnPath = SHELL_INTERPRETER_RE.test(name);
        script = interpreterScript(args, searchScriptOnPath);
        const base = name.toLowerCase().replace(/\.exe$/, '');
        if (!script && (base === 'pwsh' || base === 'powershell')) {
          script = platformScriptArg(name, args);
          searchScriptOnPath = false;
        }
      } else if (name.toLowerCase().replace(/\.exe$/, '') === 'cmd') {
        script = platformScriptArg(name, args);
      }
    }
  } else {
    const parsed = shellScript(command);
    script = parsed?.script;
    searchScriptOnPath = parsed?.searchPath ?? false;
  }

  if (script) {
    const expanded = script.replace(
      exec ? EXEC_FORM_PROJECT_DIR_PLACEHOLDER : SHELL_PROJECT_DIR,
      () => workspaceCwd,
    );
    // Only a unique argument can be matched to its original spelling.
    const index = args?.indexOf(script) ?? -1;
    const rawScript =
      index >= 0 && index === args?.lastIndexOf(script)
        ? coreConfig.argsForDisplay?.[index]
        : undefined;
    const dynamicUnexpanded =
      exec && hasUnexpandedExecVariable(script, rawScript);
    const bareName =
      process.platform === 'win32'
        ? !/[\\/:]/.test(expanded)
        : !/[\\/]/.test(expanded);
    const found =
      dynamicUnexpanded ||
      isFile(path.resolve(workspaceCwd, expanded)) ||
      (searchScriptOnPath &&
        bareName &&
        (config.hasCustomPath ||
          scriptExistsOnPath(expanded, workspaceCwd, searchPath)));
    if (!found) {
      return {
        status: 'broken',
        code: 'missing_script',
        message: `script not found: ${script}`,
      };
    }
  }
  return coreWarning ?? { status: 'ok' };
}
