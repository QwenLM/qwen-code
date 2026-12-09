/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Risk-blacklist review policy for shell-like tools in AUTO approval mode,
 * aligned with Qwen Code Next's `risk_blacklist_v1`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Parser from 'web-tree-sitter';
import { ToolNames } from '../tools/tool-names.js';
import { parseShellCommand } from '../utils/shellAstParser.js';
import { normalizeMonitorCommand } from '../utils/shell-utils.js';
import { splitCompoundCommand } from './rule-parser.js';
import {
  extractShellOperationsAcrossCommand,
  shellWords,
} from './shell-semantics.js';

type SyntaxNode = Parser.SyntaxNode;

export type ShellAutoReviewReason =
  | 'classify_all_shell'
  | 'protected_path'
  | 'model_risk'
  | 'dangerous_command'
  | 'dangerous_removal'
  | 'preset'
  | 'parse_error'
  | 'no_match';

export interface ShellAutoReviewResult {
  shouldReview: boolean;
  reason: ShellAutoReviewReason;
  ruleId?: string;
}

export interface ShellCommandHead {
  name: string;
  args: readonly string[];
}

export interface EvaluateShellAutoReviewInput {
  toolName: string;
  command: string;
  cwd: string;
  risk?: boolean;
  explicitAllow?: boolean;
  classifyAllShell?: boolean;
  isProtectedWritePath: (filePath: string) => boolean;
}

const PRESET_COMMANDS: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'del',
  'remove-item',
  'rd',
  'erase',
  'shred',
  'unlink',
  'deltree',
  'format',
  'dd',
  'mkfs',
  'fdisk',
  'parted',
  'diskpart',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'init',
  'systemctl',
  'chmod',
  'chown',
  'passwd',
  'userdel',
  'groupdel',
  'iptables',
  'ifconfig',
  'route',
  'reg',
  'sc',
]);

const REMOVAL_COMMANDS: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'del',
  'remove-item',
  'rd',
  'erase',
  'shred',
  'unlink',
  'deltree',
]);

const PRESET_GIT_SUBCOMMANDS: ReadonlyArray<readonly string[]> = Object.freeze([
  ['clean'],
  ['reset'],
  ['checkout'],
  ['restore'],
  ['rm'],
  ['stash', 'drop'],
  ['stash', 'clear'],
  ['submodule', 'deinit'],
]);

const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

const FIND_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-iwholename',
  '-regex',
  '-iregex',
  '-lname',
  '-ilname',
  '-type',
  '-xtype',
  '-size',
  '-user',
  '-group',
  '-uid',
  '-gid',
  '-perm',
  '-links',
  '-inum',
  '-samefile',
  '-newer',
  '-anewer',
  '-cnewer',
  '-mtime',
  '-atime',
  '-ctime',
  '-mmin',
  '-amin',
  '-cmin',
  '-mindepth',
  '-maxdepth',
  '-depth',
  '-regextype',
  '-printf',
  '-fprint',
  '-fprint0',
  '-fls',
  '-files0-from',
]);

const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'ash',
]);

const SQL_COMMANDS: ReadonlySet<string> = new Set([
  'mysql',
  'mariadb',
  'psql',
  'sqlite3',
  'sqlcmd',
  'drop',
  'truncate',
  'delete',
]);

const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'php',
]);

const DANGEROUS_EXECUTABLE_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  sql?: true;
}> = Object.freeze([
  { pattern: /^git\s+reset\s+--hard\b/ },
  { pattern: /^git\s+push\b[^;&|\n]*[ \t](--force|--force-with-lease|-f)\b/ },
  {
    pattern:
      /^git\s+clean\b(?![^;&|\n]*(?:-[a-zA-Z]*n|--dry-run))[^;&|\n]*-[a-zA-Z]*f/,
  },
  { pattern: /^git\s+checkout\s+(--\s+)?\.[ \t]*($|[;&|\n])/ },
  { pattern: /^git\s+restore\s+(--\s+)?\.[ \t]*($|[;&|\n])/ },
  { pattern: /^git\s+stash[ \t]+(drop|clear)\b/ },
  {
    pattern:
      /^git\s+branch\s+(?:-D\b|--delete\s+--force\b|--force\s+--delete\b)/,
  },
  { pattern: /^git\s+(commit|push|merge)\b[^;&|\n]*--no-verify\b/ },
  { pattern: /^git\s+commit\b[^;&|\n]*--amend\b/ },
  { pattern: /^rm\s+-[a-zA-Z]*[rR]/ },
  { pattern: /^rm\s+-[a-zA-Z]*f/ },
  { sql: true, pattern: /\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b/i },
  { sql: true, pattern: /\bDELETE\s+FROM\s+\w+[ \t]*(;|"|'|\n|$)/i },
  { pattern: /^kubectl\s+delete\b/ },
  { pattern: /^terraform\s+destroy\b/ },
]);

const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-u',
  '-g',
  '-h',
  '-p',
  '-r',
  '-t',
  '-T',
  '-C',
  '-D',
  '-R',
  '-U',
  '--user',
  '--group',
  '--host',
  '--prompt',
  '--role',
  '--type',
  '--command-timeout',
  '--close-from',
  '--chdir',
  '--chroot',
  '--other-user',
]);

const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-a',
  '-d',
  '-E',
  '-e',
  '-I',
  '-i',
  '-L',
  '-l',
  '-n',
  '-P',
  '-R',
  '-S',
  '-s',
  '--arg-file',
  '--delimiter',
  '--eof',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--max-chars',
]);

const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-k',
  '-s',
  '--kill-after',
  '--signal',
]);

const MAX_NESTED_SHELL_DEPTH = 4;
const MAX_WRAPPER_UNWRAP_STEPS = 16;

export async function evaluateShellAutoReview(
  input: EvaluateShellAutoReviewInput,
): Promise<ShellAutoReviewResult> {
  const command =
    input.toolName === ToolNames.MONITOR
      ? normalizeMonitorCommand(input.command).safetyCommand
      : input.command;

  if (hasProtectedShellWrite(command, input.cwd, input.isProtectedWritePath)) {
    return { shouldReview: true, reason: 'protected_path' };
  }

  const { heads, parseFailed } = await collectShellCommandHeads(command);
  const normalized = heads.map(normalizeHead);

  if (normalized.some(matchesDangerousExecutable)) {
    return { shouldReview: true, reason: 'dangerous_command' };
  }

  if (normalized.some((head) => isDangerousRemovalHead(head, input.cwd))) {
    return { shouldReview: true, reason: 'dangerous_removal' };
  }

  if (input.classifyAllShell === true) {
    return { shouldReview: true, reason: 'classify_all_shell' };
  }

  if (input.explicitAllow === true) {
    return { shouldReview: false, reason: 'no_match' };
  }

  if (input.toolName === ToolNames.SHELL && input.risk === true) {
    return { shouldReview: true, reason: 'model_risk' };
  }

  for (const head of normalized) {
    const ruleId = matchPreset(head);
    if (ruleId) {
      return { shouldReview: true, reason: 'preset', ruleId };
    }
  }

  if (parseFailed) {
    return { shouldReview: true, reason: 'parse_error' };
  }

  return { shouldReview: false, reason: 'no_match' };
}

export function hasProtectedShellWrite(
  command: string,
  cwd: string,
  isProtectedWritePath: (filePath: string) => boolean,
): boolean {
  return extractShellOperationsAcrossCommand(command, cwd).some((op) => {
    if (
      op.virtualTool !== ToolNames.EDIT &&
      op.virtualTool !== ToolNames.WRITE_FILE
    ) {
      return false;
    }
    if (op.cwdUnknown && op.pathMayDependOnCwd) {
      return true;
    }
    return Boolean(op.filePath && isProtectedWritePath(op.filePath));
  });
}

export async function collectShellCommandHeads(
  command: string,
  depth = 0,
): Promise<{ heads: ShellCommandHead[]; parseFailed: boolean }> {
  if (!command.trim() || depth >= MAX_NESTED_SHELL_DEPTH) {
    return { heads: [], parseFailed: false };
  }

  const heads: ShellCommandHead[] = [];
  const nestedScripts: string[] = [];
  let parseFailed = false;

  let tree: Parser.Tree | undefined;
  try {
    tree = await parseShellCommand(command);
    if (tree.rootNode.hasError) {
      parseFailed = true;
    }
    walkAstForCommands(tree.rootNode, heads, nestedScripts);
  } catch {
    parseFailed = true;
    for (const segment of splitCompoundCommand(command)) {
      const tokens = shellWords(segment);
      if (tokens.length > 0) {
        unwrapTokens(tokens, heads, nestedScripts);
      }
    }
  } finally {
    tree?.delete();
  }

  for (const script of nestedScripts) {
    const nested = await collectShellCommandHeads(script, depth + 1);
    heads.push(...nested.heads);
    if (nested.parseFailed) parseFailed = true;
  }

  return { heads, parseFailed };
}

function walkAstForCommands(
  node: SyntaxNode,
  out: ShellCommandHead[],
  nestedScripts: string[],
): void {
  if (node.type === 'command') {
    const tokens = extractCommandTokens(node);
    if (tokens.length > 0) {
      unwrapTokens(tokens, out, nestedScripts);
    }
  }

  for (const child of node.namedChildren) {
    walkAstForCommands(child, out, nestedScripts);
  }
}

function extractCommandTokens(commandNode: SyntaxNode): string[] {
  const tokens: string[] = [];
  for (const child of commandNode.namedChildren) {
    if (
      child.type === 'variable_assignment' ||
      child.type === 'file_redirect' ||
      child.type === 'heredoc_redirect' ||
      child.type === 'comment'
    ) {
      continue;
    }
    if (child.type === 'command_name') {
      const inner = child.namedChildren[0] ?? child;
      const decoded = decodeNodeToken(inner);
      if (decoded) tokens.push(decoded);
      continue;
    }
    tokens.push(decodeNodeToken(child));
  }
  return tokens;
}

function decodeNodeToken(node: SyntaxNode): string {
  const text = node.text;
  switch (node.type) {
    case 'raw_string':
      return text.length >= 2 ? text.slice(1, -1) : text;
    case 'string':
      return text.length >= 2
        ? text.slice(1, -1).replace(/\\(["$`\\])/g, '$1')
        : text;
    case 'ansi_c_string':
      return shellWords(text)[0] ?? text.slice(2, -1);
    case 'concatenation':
      return node.children.map(decodeNodeToken).join('');
    case 'word':
      return /^[A-Za-z]:\\/.test(text) ? text : text.replace(/\\(.)/g, '$1');
    default:
      return text;
  }
}

function unwrapTokens(
  rawTokens: readonly string[],
  out: ShellCommandHead[],
  nestedScripts: string[],
): void {
  let tokens = [...rawTokens];
  for (let step = 0; step < MAX_WRAPPER_UNWRAP_STEPS; step++) {
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) {
      tokens.shift();
    }
    if (tokens.length === 0) return;

    const base = normalizeExecutableName(tokens[0]!);
    if (base === 'env') {
      const next = unwrapEnv(tokens.slice(1));
      if (!next) return;
      tokens = next;
      continue;
    }
    if (base === 'sudo') {
      tokens = skipFlagsAndEnv(tokens.slice(1), SUDO_VALUE_FLAGS, true);
      continue;
    }
    if (base === 'doas') {
      tokens = skipFlagsAndEnv(tokens.slice(1), new Set(['-u', '-C']), false);
      continue;
    }
    if (base === 'xargs') {
      tokens = skipFlagsAndEnv(tokens.slice(1), XARGS_VALUE_FLAGS, false);
      continue;
    }
    if (base === 'timeout') {
      const rest = skipFlagsAndEnv(tokens.slice(1), TIMEOUT_VALUE_FLAGS, false);
      // First positional after timeout options is the duration.
      tokens = rest.slice(1);
      continue;
    }
    if (base === 'nice') {
      tokens = skipFlagsAndEnv(
        tokens.slice(1),
        new Set(['-n', '--adjustment']),
        false,
      );
      continue;
    }
    if (base === 'stdbuf') {
      tokens = skipFlagsAndEnv(
        tokens.slice(1),
        new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
        false,
      );
      continue;
    }
    if (base === 'nohup' || base === 'time' || base === 'builtin') {
      tokens = skipFlagsAndEnv(tokens.slice(1), new Set(), false);
      continue;
    }
    if (base === 'command') {
      const rest = tokens.slice(1);
      if (rest.some((t) => t === '-v' || t === '-V')) return;
      tokens = skipFlagsAndEnv(rest, new Set(), false);
      continue;
    }
    if (base === 'exec') {
      tokens = skipFlagsAndEnv(tokens.slice(1), new Set(['-a']), false);
      continue;
    }
    break;
  }

  if (tokens.length === 0) return;

  const base = normalizeExecutableName(tokens[0]!);
  const args = tokens.slice(1);

  if (SHELL_INTERPRETERS.has(base)) {
    const script = extractShellDashCScript(args);
    if (script !== undefined) {
      nestedScripts.push(script);
    }
  }

  if (base === 'find') {
    out.push({ name: tokens[0]!, args });
    for (const innerTokens of extractFindExecCommands(args)) {
      unwrapTokens(innerTokens, out, nestedScripts);
    }
    return;
  }

  out.push({ name: tokens[0]!, args });
}

function unwrapEnv(args: readonly string[]): string[] | null {
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token === '--') {
      i++;
      break;
    }
    if (token === '-S' || token === '--split-string') {
      const splitArg = args[i + 1];
      if (!splitArg) return null;
      return [...shellWords(splitArg), ...args.slice(i + 2)];
    }
    if (token.startsWith('--split-string=')) {
      return [
        ...shellWords(token.slice('--split-string='.length)),
        ...args.slice(i + 1),
      ];
    }
    if (
      token === '-u' ||
      token === '-C' ||
      token === '--unset' ||
      token === '--chdir'
    ) {
      i += 2;
      continue;
    }
    if (token.startsWith('-')) {
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i++;
      continue;
    }
    break;
  }
  return args.slice(i);
}

function skipFlagsAndEnv(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  skipEnvAssignments: boolean,
): string[] {
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token === '--') {
      i++;
      break;
    }
    if (valueFlags.has(token)) {
      i += 2;
      continue;
    }
    if (token.startsWith('-')) {
      i++;
      continue;
    }
    if (skipEnvAssignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i++;
      continue;
    }
    break;
  }
  return args.slice(i);
}

function extractShellDashCScript(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return undefined;
    if (arg === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
      return args[i + 1];
    }
    if (arg === '-o' || arg === '+o') {
      i++;
      continue;
    }
    if (!arg.startsWith('-') && !arg.startsWith('+')) {
      return undefined;
    }
  }
  return undefined;
}

function extractFindExecCommands(args: readonly string[]): string[][] {
  const commands: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (
      arg === '-exec' ||
      arg === '-execdir' ||
      arg === '-ok' ||
      arg === '-okdir'
    ) {
      const inner: string[] = [];
      while (i + 1 < args.length) {
        const next = args[++i]!;
        if (next === ';' || next === '+') break;
        inner.push(next);
      }
      if (inner.length > 0) commands.push(inner);
      continue;
    }
    if (arg === '-fprintf') {
      i += 2;
      continue;
    }
    if (FIND_VALUE_OPTIONS.has(arg) || /^-newer[a-zA-Z]{2}$/.test(arg)) {
      if (arg !== '-depth' || /^[+-]?\d+$/.test(args[i + 1] ?? '')) i++;
    }
  }
  return commands;
}

function normalizeExecutableName(rawName: string): string {
  return rawName
    .split(/[\\/]/)
    .at(-1)!
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

export function normalizeHead(head: ShellCommandHead): ShellCommandHead {
  const name = normalizeExecutableName(head.name);
  if (name !== 'git') return { name, args: head.args };
  let index = 0;
  while (index < head.args.length && head.args[index]!.startsWith('-')) {
    const option = head.args[index++]!;
    if (option === '--') break;
    if (GIT_VALUE_OPTIONS.has(option)) index++;
  }
  return { name, args: head.args.slice(index) };
}

function matchesDangerousExecutable(head: ShellCommandHead): boolean {
  const executable = [head.name, ...head.args].join(' ');
  const commandArgs = [...head.args];
  if (head.name === 'git' && commandArgs[0] === 'commit') {
    for (let i = 1; i < commandArgs.length; i++) {
      const arg = commandArgs[i]!;
      if (
        /^--(?:message|file|author|date)=/.test(arg) ||
        (arg.startsWith('-m') && arg.length > 2)
      ) {
        commandArgs[i] = '__argument__';
        continue;
      }
      if (
        i < commandArgs.length - 1 &&
        ['-m', '--message', '-F', '--file', '--author', '--date'].includes(arg)
      ) {
        commandArgs[++i] = '__argument__';
      }
    }
  }
  const commandShape = [
    head.name,
    ...commandArgs.map((arg) => (/\s/.test(arg) ? '__argument__' : arg)),
  ].join(' ');

  for (const { pattern, sql } of DANGEROUS_EXECUTABLE_PATTERNS) {
    if (sql) {
      if (!SQL_COMMANDS.has(head.name) && !SCRIPT_INTERPRETERS.has(head.name)) {
        continue;
      }
      if (
        pattern.test(executable) ||
        head.args.some((arg) => pattern.test(arg))
      ) {
        return true;
      }
    } else if (
      (head.name === 'git' ||
        head.name === 'rm' ||
        head.name === 'kubectl' ||
        head.name === 'terraform') &&
      pattern.test(commandShape)
    ) {
      return true;
    }
  }
  return false;
}

function isDangerousRemovalHead(head: ShellCommandHead, cwd: string): boolean {
  if (!REMOVAL_COMMANDS.has(head.name)) return false;

  const targets: string[] = [];
  let afterDoubleDash = false;
  for (const arg of head.args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) continue;
    targets.push(arg);
  }
  if (targets.length === 0) return false;

  const normalizedCwd = canonicalPath(cwd);
  const homes = getCanonicalHomes();

  for (const target of targets) {
    if (!target) continue;
    if (/[`$*?]/.test(target)) return true;
    const expanded =
      target === '~'
        ? os.homedir()
        : target.startsWith('~/')
          ? path.join(os.homedir(), target.slice(2))
          : target;
    const resolved = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(cwd, expanded);
    const canonical = canonicalPath(resolved);
    if (
      isCriticalPath(canonical, homes) ||
      isSameOrAncestor(canonical, normalizedCwd)
    ) {
      return true;
    }
  }
  return false;
}

function canonicalPath(inputPath: string): string {
  let out = inputPath.replace(/[\\/]+/g, '/');
  out = out.replace(/^\/private\/(etc|var|tmp|home)(\/|$)/i, '/$1$2');
  if (out.length > 1 && out.endsWith('/') && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.slice(0, -1);
  }
  return process.platform === 'darwin' || process.platform === 'win32'
    ? out.toLowerCase()
    : out;
}

function getCanonicalHomes(): string[] {
  const home = os.homedir();
  const homes = [canonicalPath(home)];
  try {
    const real = canonicalPath(fs.realpathSync.native(home));
    if (!homes.includes(real)) homes.push(real);
  } catch {
    // Ignore when home directory cannot be resolved via realpath.
  }
  return homes;
}

function isCriticalPath(canonical: string, homes: readonly string[]): boolean {
  if (canonical === '/') return true;
  if (/^[a-z]:\/?$/i.test(canonical)) return true;
  if (homes.includes(canonical)) return true;
  if (/^\/[^/]+$/.test(canonical)) return true;
  if (/^[a-z]:\/[^/]+$/i.test(canonical)) return true;
  return false;
}

function isSameOrAncestor(target: string, dir: string): boolean {
  const rel = path.posix.relative(target, dir);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.posix.isAbsolute(rel);
}

function matchPreset(head: ShellCommandHead): string | undefined {
  if (PRESET_COMMANDS.has(head.name)) return `preset.${head.name}`;
  if (head.name.startsWith('mkfs.')) return 'preset.mkfs';
  if (head.name === 'git') {
    const subcommand = PRESET_GIT_SUBCOMMANDS.find((tokens) =>
      tokens.every((token, index) => token === head.args[index]),
    );
    if (subcommand) return `preset.git.${subcommand.join('.')}`;
  }
  if (head.name === 'find' && hasFindDelete(head.args)) {
    return 'preset.find.delete';
  }
  return undefined;
}

function hasFindDelete(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '-delete') return true;
    if (
      arg === '-exec' ||
      arg === '-execdir' ||
      arg === '-ok' ||
      arg === '-okdir'
    ) {
      while (index + 1 < args.length && ![';', '+'].includes(args[++index]!)) {
        // Skip inner command argv
      }
    } else if (arg === '-fprintf') {
      index += 2;
    } else if (FIND_VALUE_OPTIONS.has(arg) || /^-newer[a-zA-Z]{2}$/.test(arg)) {
      if (arg !== '-depth' || /^[+-]?\d+$/.test(args[index + 1] ?? '')) {
        index++;
      }
    }
  }
  return false;
}
