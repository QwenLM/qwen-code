/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describeLegacyToolName,
  splitToolRules,
  stripCoreToolSpecifier,
} from './legacy-tool-names.js';

// A range, not `latest`, so it keeps naming the 0.x line once this CLI takes
// over the package name.
export const FALLBACK_INSTALL = 'npm i -g @qwen-code/qwen-code@0';

export type LegacyArgvResult =
  | {
      argv: string[];
      /** The last -m / --model value, read with the same option scan. */
      model?: string;
      /** The argv itself asks for a headless run (-p, --prompt, stream-json input). */
      headless: boolean;
      /** The argv asks for ACP mode (--acp without --sdk). */
      acp: boolean;
    }
  | { error: string };

// Root options of this CLI that take a value, so a value such as
// `--prompt -y` is never read as a flag.
const VALUE_OPTIONS = new Set([
  '-m',
  '--model',
  '--proxy',
  '--reasoning-effort',
  '--thinking',
  '--thinking-budget',
  '--context-window',
  '--prompt',
  '-i',
  '--prompt-interactive',
  '-w',
  '--cwd',
  '--config-dir',
  '--workspace',
  '--permission-mode',
  '--messaging-socket-path',
  '--allowed-mcp-server-names',
  '--permission-prompt-tool',
  '--attachment',
  '-e',
  '--extensions',
  '--plugin-dir',
  '--resume-session-at',
  '--resume-drops-turn',
  '-n',
  '--name',
  '--session-id',
  '--delete-session',
  '--add-dir',
  '-o',
  '--output-format',
  '-f',
  '--input-format',
  '--max-output-tokens',
  '--fake-responses',
  '--record-responses',
  '--agent',
  '--agents',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--system-prompt',
  '--system-prompt-file',
  '--output-style',
  '--max-turns',
  '--max-model-request-retries',
  '--mcp-config',
  '--setting-sources',
  '--enable-builtin-skills',
  '--settings',
  '--remote',
]);

const OPTIONAL_VALUE_OPTIONS = new Set(['-r', '--resume', '--worktree']);

// A first operand naming one of these starts a subcommand, whose own options
// (`mcp add -s user`, `mcp add --exclude-tools`) must be left alone. Like the
// kernel, explicit headless argv has no subcommands.
const SUBCOMMANDS = new Set([
  'mcp',
  'plugins',
  'plugin',
  'skills',
  'skill',
  'hooks',
  'hook',
  'agents',
  'agent',
  'install',
  'update',
  'rollback',
  'configure-path',
  'serve',
  'daemon',
  'channel',
  'sessions',
  'extensions',
  'extension',
  'worker',
  'review',
  'autofix-pr',
  'auth',
  'attach',
  'backup',
  'batch',
  'board',
  'memory',
  'sandbox',
]);

const APPROVAL_MODES = new Map([
  ['plan', 'plan'],
  ['default', 'default'],
  ['auto-edit', 'accept_edits'],
  ['auto', 'auto'],
  ['yolo', 'bypass_permissions'],
]);

const CHANNELS = ['VSCode', 'ACP', 'SDK', 'CI', 'desktop', 'daemon', 'managed'];

const AUTH_TYPES = [
  'openai',
  'openai-responses',
  'anthropic',
  'qwen-oauth',
  'qwen-subscription',
  'gemini',
  'vertex-ai',
];

// Auth comes from the settings provider now; only the OpenAI-compatible
// types still describe what such a provider does.
const IGNORED_AUTH_TYPES = new Set(['openai', 'openai-responses']);

// A 0.28 deny rule naming one of these covered the whole category; this CLI
// matches a bare name exactly.
const EXCLUDE_CATEGORIES: ReadonlyMap<string, readonly string[]> = new Map([
  ['Edit', ['Edit', 'Write', 'NotebookEdit']],
  ['Read', ['Read', 'Grep', 'Glob']],
  ['Bash', ['Bash', 'Monitor']],
]);

function isExplicitHeadless(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') return false;
    if (arg === '-p' || arg === '--print' || arg === '--prompt') return true;
    if (arg.startsWith('--prompt=')) return true;
    if (arg === '--input-format=stream-json') return true;
    if (VALUE_OPTIONS.has(arg)) {
      const value = argv[++i];
      if (
        (arg === '--input-format' || arg === '-f') &&
        value === 'stream-json'
      ) {
        return true;
      }
    } else if (
      OPTIONAL_VALUE_OPTIONS.has(arg) &&
      i + 1 < argv.length &&
      !argv[i + 1]!.startsWith('-')
    ) {
      i++;
    }
  }
  return false;
}

function isFlag(arg: string): boolean {
  return arg.startsWith('-') && arg !== '-' && !/^-\d/.test(arg);
}

function invalidChoice(
  name: string,
  given: string,
  choices: Iterable<string>,
): LegacyArgvResult {
  return {
    error: `Invalid values:\n  Argument: ${name}, Given: "${given}", Choices: ${[
      ...choices,
    ]
      .map((choice) => `"${choice}"`)
      .join(', ')}`,
  };
}

function rejectLegacyToolNames(
  flag: string,
  values: readonly string[],
): LegacyArgvResult | undefined {
  for (const value of values) {
    for (const rule of splitToolRules(value)) {
      const reason = describeLegacyToolName(rule);
      if (reason) return { error: `error: ${flag}: ${reason}` };
    }
  }
  return undefined;
}

/**
 * Rewrites 0.28 root flags into their current spelling, drops the ones that
 * no longer mean anything, and rejects the ones that cannot be honored.
 */
export function translateLegacyArgv(argv: readonly string[]): LegacyArgvResult {
  const out: string[] = [];
  const headless = isExplicitHeadless(argv);
  let subcommandAllowed = !headless;
  let model: string | undefined;
  let acp = false;
  let sdk = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      if (subcommandAllowed && SUBCOMMANDS.has(arg)) {
        out.push(...argv.slice(i));
        break;
      }
      subcommandAllowed = false;
      out.push(arg);
      continue;
    }

    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const takeValue = (): string | undefined =>
      inline ?? (i + 1 < argv.length ? argv[++i] : undefined);
    // Like 0.28, a 0.28 flag does not take a following flag as its value.
    const takeLegacyValue = (): string | undefined =>
      inline ??
      (i + 1 < argv.length && !isFlag(argv[i + 1]!) ? argv[++i] : undefined);
    // 0.28 array flags take every value up to the next flag.
    const takeLegacyValues = (): string[] => {
      const values = inline === undefined ? [] : [inline];
      while (i + 1 < argv.length && !isFlag(argv[i + 1]!)) {
        values.push(argv[++i]!);
      }
      return values;
    };
    const missing = (placeholder: string): LegacyArgvResult => ({
      error: `error: option '${flag} <${placeholder}>' argument missing`,
    });

    switch (flag) {
      case '-y':
        out.push('--yolo');
        continue;
      case '-s':
        return { error: "error: unknown option '-s'" };
      case '--approval-mode': {
        const value = takeLegacyValue();
        if (value === undefined) return missing('mode');
        const mode = APPROVAL_MODES.get(value);
        if (!mode) {
          return invalidChoice('approval-mode', value, APPROVAL_MODES.keys());
        }
        out.push(`--permission-mode=${mode}`);
        continue;
      }
      case '--channel': {
        const value = takeLegacyValue();
        if (value === undefined) return missing('channel');
        if (!CHANNELS.includes(value)) {
          return invalidChoice('channel', value, CHANNELS);
        }
        if (value === 'SDK') {
          return {
            error: `The 0.x SDK (--channel=SDK) is not supported by this version. To keep using it, install the 0.x release: ${FALLBACK_INSTALL}`,
          };
        }
        continue;
      }
      case '--auth-type': {
        const value = takeLegacyValue();
        if (value === undefined) return missing('type');
        if (!AUTH_TYPES.includes(value)) {
          return invalidChoice('auth-type', value, AUTH_TYPES);
        }
        if (!IGNORED_AUTH_TYPES.has(value)) {
          return {
            error: `--auth-type ${value} is not supported in this version; authentication comes from the providers in settings. To keep using it, install the 0.x release: ${FALLBACK_INSTALL}`,
          };
        }
        continue;
      }
      case '--include-directories': {
        const values = takeLegacyValues();
        if (values.length === 0) return missing('dir');
        for (const dir of values.flatMap((value) => value.split(','))) {
          if (dir.trim()) out.push(`--add-dir=${dir.trim()}`);
        }
        continue;
      }
      case '--max-session-turns': {
        const value = takeLegacyValue();
        if (value === undefined) return missing('count');
        const turns = value.trim();
        if (!/^-?\d+$/.test(turns)) {
          return {
            error: `error: --max-session-turns must be an integer, got "${value}"`,
          };
        }
        // 0.28 read a negative limit as no limit and 0 as stop at the first
        // turn; --max-turns reads 0 as no limit and has no "no turns".
        if (Number(turns) === 0) {
          return {
            error:
              'error: --max-session-turns 0 is not supported in this version; use a positive limit, or -1 for no limit.',
          };
        }
        out.push(`--max-turns=${turns.startsWith('-') ? '0' : turns}`);
        continue;
      }
      case '--exclude-tools':
      case '--core-tools': {
        const values = takeLegacyValues();
        if (values.length === 0) return missing('tool');
        const rejected = rejectLegacyToolNames(flag, values);
        if (rejected) return rejected;
        const target =
          flag === '--core-tools' ? '--tools' : '--disallowed-tools';
        // `=` keeps the variadic --tools from swallowing the prompt. An empty
        // value stays one flag so `--core-tools ""` still means no tools.
        const rules = values.flatMap(splitToolRules);
        if (flag === '--core-tools') {
          const seen = new Set<string>();
          for (const rule of rules.length > 0 ? rules : ['']) {
            const name = stripCoreToolSpecifier(rule);
            if (seen.has(name)) continue;
            seen.add(name);
            out.push(`${target}=${name}`);
          }
        } else {
          for (const rule of rules.length > 0 ? rules : ['']) {
            const expanded = EXCLUDE_CATEGORIES.get(rule);
            for (const name of expanded ?? [rule]) {
              out.push(`${target}=${name}`);
            }
          }
        }
        continue;
      }
      case '--allowed-tools':
      case '--allowed-mcp-server-names':
      case '--add-dir': {
        const value = takeValue();
        if (value === undefined) {
          out.push(arg);
          continue;
        }
        if (flag === '--allowed-tools') {
          const rejected = rejectLegacyToolNames(flag, [value]);
          if (rejected) return rejected;
        }
        // 0.28 split these on commas; this CLI takes one value per flag.
        const parts =
          flag === '--allowed-tools'
            ? splitToolRules(value)
            : value
                .split(',')
                .map((part) => part.trim())
                .filter(Boolean);
        for (const part of parts.length > 0 ? parts : [value]) {
          out.push(`${flag}=${part}`);
        }
        continue;
      }
      case '--disallowed-tools':
      case '--tools': {
        const start = i;
        const values: string[] = [];
        const value = takeValue();
        if (value !== undefined) values.push(value);
        if (flag === '--tools' && inline === undefined) {
          while (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
            values.push(argv[++i]!);
          }
        }
        const rejected = rejectLegacyToolNames(flag, values);
        if (rejected) return rejected;
        if (flag === '--tools' && values.some((entry) => entry.includes('('))) {
          const rules = values.flatMap(splitToolRules);
          const seen = new Set<string>();
          for (const rule of rules.length > 0 ? rules : ['']) {
            const name = stripCoreToolSpecifier(rule);
            if (seen.has(name)) continue;
            seen.add(name);
            out.push(`--tools=${name}`);
          }
        } else {
          out.push(...argv.slice(start, i + 1));
        }
        continue;
      }
      default: {
        out.push(arg);
        let value = inline;
        if (
          value === undefined &&
          i + 1 < argv.length &&
          (VALUE_OPTIONS.has(flag) ||
            (OPTIONAL_VALUE_OPTIONS.has(flag) && !argv[i + 1]!.startsWith('-')))
        ) {
          value = argv[++i]!;
          out.push(value);
        }
        if ((flag === '-m' || flag === '--model') && value !== undefined) {
          model = value;
        }
        if (flag === '--acp' && inline === undefined) {
          acp = true;
        } else if (flag === '--sdk' && inline === undefined) {
          sdk = true;
        }
      }
    }
  }
  return {
    argv: out,
    ...(model === undefined ? {} : { model }),
    headless,
    acp: acp && !sdk,
  };
}
