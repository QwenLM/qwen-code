/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Risk checks that can route otherwise allowed Shell calls to AUTO review.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Parser from 'web-tree-sitter';
import {
  GOOGLE_ACCOUNTS_FILENAME,
  OAUTH_FILE,
  QWEN_DIR,
  Storage,
} from '../config/storage.js';
import { ToolNames } from '../tools/tool-names.js';
import { realpathNearestExisting } from '../utils/paths.js';
import {
  evaluateStatementSafety,
  getShellTreeMismatch,
  hasShellExpansion,
  parseShellCommand,
} from '../utils/shellAstParser.js';
import { normalizeMonitorCommand } from '../utils/shell-utils.js';
import {
  amendNeedsApproval,
  isDestructiveCommand,
  type DestructiveCommandResult,
} from './destructive-commands.js';
import { partitionBashDataSinkHeredocs } from './heredoc-partition.js';
import { splitCompoundCommand } from './rule-parser.js';
import {
  extractShellArgumentOperations,
  extractShellOperationsAcrossCommand,
  shellWords,
  type ShellOperation,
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

interface ShellFileRedirect {
  target: string;
  isOutput: boolean;
}

export interface CollectedShellHeads {
  heads: ShellCommandHead[];
  nestedScripts: string[];
  scriptPayloads: string[];
  legacyGuardInputs: string[];
  uncertainGuardInputs: string[];
  fileRedirects: ShellFileRedirect[];
  hasUnresolvedRead: boolean;
  hasRemotePipeToInterpreter: boolean;
  parseFailed: boolean;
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

const REMOTE_FETCH_COMMANDS: ReadonlySet<string> = new Set(['curl', 'wget']);

const OUTPUT_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([
  '>',
  '>>',
  '>|',
  '&>',
  '&>>',
  '<>',
]);

const CREDENTIAL_EXFIL_COMMANDS: ReadonlySet<string> = new Set([
  'cp',
  'mv',
  'install',
  'rsync',
  'scp',
  'sftp',
  'curl',
  'wget',
  'nc',
  'ncat',
  'socat',
  'tar',
  'zip',
  'base64',
  'xxd',
  'od',
  'cat',
]);

const GIT_CONFIG_WRITE_FLAGS: ReadonlySet<string> = new Set([
  '--unset',
  '--unset-all',
  '--replace-all',
  '--add',
  '--remove-section',
  '--rename-section',
  '--edit',
  '-e',
]);

const GIT_CONFIG_READ_FLAGS: ReadonlySet<string> = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--list',
  '-l',
  '--show-origin',
  '--show-scope',
  '--name-only',
  '--get-color',
  '--get-colorbool',
]);

const GIT_CONFIG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f',
  '--file',
  '--blob',
  '--type',
  '--default',
  '--expiry-date',
  '--comment',
]);

const DANGEROUS_EXECUTABLE_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  sql?: true;
}> = Object.freeze([
  { pattern: /^git\s+reset\s+--hard\b/ },
  {
    pattern:
      /^git\s+clean\b(?![^;&|\n]*(?:-[a-zA-Z]*n|--dry-run))[^;&|\n]*-[a-zA-Z]*f/,
  },
  { pattern: /^git\s+checkout\s+(?:--\s+)?\.(?:$|[ \t;&|\n])/ },
  { pattern: /^git\s+restore\s+(?:--\s+)?\.(?:$|[ \t;&|\n])/ },
  { pattern: /^git\s+stash[ \t]+(drop|clear)\b/ },
  { pattern: /^git\s+(commit|push|merge)\b[^;&|\n]*--no-verify\b/ },
  { pattern: /^git\s+commit\b[^;&|\n]*--am(?:e(?:n(?:d)?)?)?\b/i },
  { sql: true, pattern: /\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b/i },
  {
    sql: true,
    pattern: /\bDELETE\s+FROM\s+\w+(?:\.\w+)*[ \t]*(;|"|'|\n|$)/i,
  },
  { pattern: /^kubectl\s+delete\b/ },
  { pattern: /^terraform\s+destroy\b/ },
  { pattern: /^pulumi\s+destroy\b/ },
  { pattern: /^cdk\s+destroy\b/ },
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
  '-I',
  '-L',
  '-n',
  '-P',
  '-R',
  '-S',
  '-s',
  '--arg-file',
  '--delimiter',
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

const GLOBAL_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'kubectl',
    new Set([
      '-n',
      '--namespace',
      '--context',
      '--cluster',
      '--user',
      '--kubeconfig',
    ]),
  ],
  [
    'pulumi',
    new Set([
      '-C',
      '--cwd',
      '-s',
      '--stack',
      '--color',
      '--memprofilerate',
      '--otel-traces',
      '--profiling',
      '--tracing',
      '-v',
      '--verbose',
    ]),
  ],
  [
    'cdk',
    new Set([
      '-a',
      '--app',
      '-c',
      '--context',
      '-o',
      '--output',
      '-p',
      '--plugin',
      '-r',
      '--role-arn',
      '--ca-bundle-path',
      '--profile',
      '--proxy',
    ]),
  ],
]);

const GLOBAL_SWITCH_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'pulumi',
    new Set([
      '--disable-integrity-checking',
      '-e',
      '--emoji',
      '-Q',
      '--fully-qualify-stack-names',
      '--logflow',
      '--logtostderr',
      '--non-interactive',
    ]),
  ],
  [
    'cdk',
    new Set([
      '--ci',
      '--debug',
      '--no-color',
      '--no-notices',
      '--no-staging',
      '--strict',
      '--trace',
      '-v',
      '--verbose',
    ]),
  ],
]);

const MAX_NESTED_SHELL_DEPTH = 4;
const MAX_WRAPPER_UNWRAP_STEPS = 16;
const LITERAL_DATA_COMMANDS = new Set(['cat', 'echo', 'grep', 'printf', 'tee']);
// Shell operands cannot contain NUL. Use it only to identify file positions
// in the lexical operation extractor, without expanding or opening anything.
const UNRESOLVED_READ_OPERAND = '\0';

export async function evaluateShellAutoReview(
  input: EvaluateShellAutoReviewInput,
): Promise<ShellAutoReviewResult> {
  const command =
    input.toolName === ToolNames.MONITOR
      ? normalizeMonitorCommand(input.command).safetyCommand
      : input.command;

  const collected = await collectShellCommandHeads(command);
  const {
    heads,
    nestedScripts,
    scriptPayloads,
    fileRedirects,
    hasUnresolvedRead,
    hasRemotePipeToInterpreter,
    parseFailed,
  } = collected;
  const normalized = heads.map(normalizeHead);
  const isProtectedOrSensitive = (filePath: string) =>
    input.isProtectedWritePath(filePath) ||
    isSensitiveCredentialOrSystemPath(filePath);
  const hasProtectedAccess = (script: string) =>
    extractShellOperationsAcrossCommand(script, input.cwd).some(
      (op) =>
        isSensitiveReadOperation(op) ||
        isProtectedShellWrite(op, isProtectedOrSensitive),
    );

  if (
    hasUnresolvedRead ||
    hasProtectedAccess(command) ||
    nestedScripts.some(hasProtectedAccess) ||
    fileRedirects.some(({ target, isOutput }) =>
      containsProtectedPathFragment(
        target,
        input.cwd,
        isOutput ? isProtectedOrSensitive : isSensitiveCredentialPath,
      ),
    ) ||
    scriptPayloads.some((payload) =>
      containsProtectedPathFragment(payload, input.cwd, isProtectedOrSensitive),
    ) ||
    normalized.some((head) =>
      hasProtectedInterpreterOrWriteHead(
        head,
        input.cwd,
        isProtectedOrSensitive,
      ),
    ) ||
    normalized.some((head) => hasSensitiveCredentialAccess(head, input.cwd))
  ) {
    return { shouldReview: true, reason: 'protected_path' };
  }

  if (
    hasRemotePipeToInterpreter ||
    normalized.some(matchesDangerousExecutable) ||
    scriptPayloads.some((payload) =>
      DANGEROUS_EXECUTABLE_PATTERNS.some(
        ({ pattern, sql }) => sql && pattern.test(payload),
      ),
    )
  ) {
    return { shouldReview: true, reason: 'dangerous_command' };
  }

  if (normalized.some((head) => isDangerousRemovalHead(head, input.cwd))) {
    return { shouldReview: true, reason: 'dangerous_removal' };
  }

  if (input.classifyAllShell === true) {
    return { shouldReview: true, reason: 'classify_all_shell' };
  }

  if (parseFailed) {
    return { shouldReview: true, reason: 'parse_error' };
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

  return { shouldReview: false, reason: 'no_match' };
}

export function hasProtectedShellWrite(
  command: string,
  cwd: string,
  isProtectedWritePath: (filePath: string) => boolean,
): boolean {
  return extractShellOperationsAcrossCommand(command, cwd).some((op) =>
    isProtectedShellWrite(op, isProtectedWritePath),
  );
}

function isProtectedShellWrite(
  op: ShellOperation,
  isProtectedWritePath: (filePath: string) => boolean,
): boolean {
  if (
    op.virtualTool !== ToolNames.EDIT &&
    op.virtualTool !== ToolNames.WRITE_FILE
  ) {
    return false;
  }
  return Boolean(
    (op.cwdUnknown && op.pathMayDependOnCwd) ||
      (op.filePath && isProtectedWritePath(op.filePath)),
  );
}

export async function collectShellCommandHeads(
  command: string,
  depth = 0,
): Promise<CollectedShellHeads> {
  if (!command.trim()) {
    return {
      heads: [],
      nestedScripts: [],
      scriptPayloads: [],
      legacyGuardInputs: [],
      uncertainGuardInputs: [],
      fileRedirects: [],
      hasUnresolvedRead: false,
      hasRemotePipeToInterpreter: false,
      parseFailed: false,
    };
  }
  if (depth >= MAX_NESTED_SHELL_DEPTH) {
    return {
      heads: [],
      nestedScripts: [],
      scriptPayloads: [],
      legacyGuardInputs: [command],
      uncertainGuardInputs: [],
      fileRedirects: [],
      hasUnresolvedRead: false,
      hasRemotePipeToInterpreter: false,
      parseFailed: true,
    };
  }

  const heads: ShellCommandHead[] = [];
  const nestedScripts: string[] = [];
  const scriptPayloads: string[] = [];
  const legacyGuardInputs: string[] = [];
  const uncertainGuardInputs: string[] = [];
  const fileRedirects: ShellFileRedirect[] = [];
  const state = {
    legacyGuardInputs,
    hasUnresolvedRead: false,
    hasRemotePipeToInterpreter: false,
    parseFailed: false,
  };

  let tree: Parser.Tree | undefined;
  try {
    tree = await parseShellCommand(command);
    const root = tree.rootNode;
    const mismatch = root.hasError
      ? 'command'
      : getShellTreeMismatch(root, command);
    state.parseFailed = mismatch !== undefined;
    if (mismatch === 'command') legacyGuardInputs.push(command);
    if (mismatch === 'word') uncertainGuardInputs.push(command);
    walkAstForCommands(
      root,
      heads,
      nestedScripts,
      scriptPayloads,
      fileRedirects,
      state,
    );
  } catch {
    state.parseFailed = true;
    state.legacyGuardInputs.push(command);
    for (const segment of splitCompoundCommand(command)) {
      const tokens = shellWords(segment);
      if (tokens.length > 0) {
        unwrapTokens(tokens, heads, nestedScripts);
      }
    }
  } finally {
    tree?.delete();
  }

  const allNestedScripts = [...nestedScripts];
  for (const script of nestedScripts) {
    const nested = await collectShellCommandHeads(script, depth + 1);
    heads.push(...nested.heads);
    allNestedScripts.push(...nested.nestedScripts);
    scriptPayloads.push(...nested.scriptPayloads);
    state.legacyGuardInputs.push(...nested.legacyGuardInputs);
    uncertainGuardInputs.push(...nested.uncertainGuardInputs);
    fileRedirects.push(...nested.fileRedirects);
    state.hasUnresolvedRead ||= nested.hasUnresolvedRead;
    state.hasRemotePipeToInterpreter ||= nested.hasRemotePipeToInterpreter;
    state.parseFailed ||= nested.parseFailed;
  }

  return {
    heads,
    nestedScripts: allNestedScripts,
    scriptPayloads,
    uncertainGuardInputs,
    fileRedirects,
    ...state,
  };
}

function collectInterpreterRedirects(
  containerNode: SyntaxNode,
  consumer: SyntaxNode,
  { names, resolved }: { names: ReadonlySet<string>; resolved: boolean },
  nestedScripts: string[],
  scriptPayloads: string[],
  legacyGuardInputs: string[],
): void {
  const executables = [...names].map(normalizeExecutableName);
  const targetList = executables.some((name) => SHELL_INTERPRETERS.has(name))
    ? nestedScripts
    : executables.some((name) => SCRIPT_INTERPRETERS.has(name))
      ? scriptPayloads
      : legacyGuardInputs;
  if (
    targetList === legacyGuardInputs &&
    resolved &&
    acceptsLiteralInput(consumer, names)
  ) {
    return;
  }
  const redirects =
    containerNode.type === 'heredoc_redirect'
      ? [containerNode]
      : containerNode.namedChildren;
  for (const child of redirects) {
    if (child.type === 'heredoc_redirect') {
      const heredocBody = child.namedChildren.find(
        (c) => c.type === 'heredoc_body',
      );
      if (heredocBody?.text.trim()) {
        targetList.push(heredocBody.text);
      }
    } else if (child.type === 'herestring_redirect') {
      const expr = child.namedChildren[0];
      const decoded = expr ? decodeNodeToken(expr).trim() : '';
      if (decoded) {
        targetList.push(decoded);
      }
    }
  }
}

function hasInlineInputRedirect(node: SyntaxNode): boolean {
  return node.namedChildren.some(
    (child) =>
      child.type === 'heredoc_redirect' || child.type === 'herestring_redirect',
  );
}

function acceptsLiteralInput(
  node: SyntaxNode,
  resolvedNames: ReadonlySet<string>,
): boolean {
  if (
    evaluateStatementSafety(node) === 'read-only' ||
    (resolvedNames.size > 0 &&
      [...resolvedNames].every((name) => isLiteralDataCommand(name)))
  ) {
    return true;
  }
  if (node.type === 'pipeline') {
    return node.namedChildren.every((stage) => {
      if (stage.type === 'comment') return true;
      const stageNames = new Set<string>();
      return (
        collectStageExecutableNames(stage, stageNames) &&
        acceptsLiteralInput(stage, stageNames)
      );
    });
  }
  if (node.type === 'redirected_statement') {
    const body = node.childForFieldName('body');
    // A plain file output changes where stdout goes without executing it.
    return (
      body !== null &&
      node.namedChildren.every((child) => {
        if (child.id === body.id || child.type === 'comment') return true;
        if (child.type !== 'file_redirect') return false;
        const target = child.childForFieldName('destination');
        return (
          target !== null &&
          target.descendantsOfType([
            'command_substitution',
            'process_substitution',
          ]).length === 0 &&
          !hasShellExpansion(target) &&
          child.children.some(
            ({ type }) => type !== '<>' && OUTPUT_REDIRECT_OPERATORS.has(type),
          )
        );
      }) &&
      acceptsLiteralInput(body, resolvedNames)
    );
  }
  if (node.type !== 'command') return false;
  const [name, ...args] = extractCommandTokens(node);
  return name !== undefined && isLiteralDataCommand(name, args);
}

function collectStageExecutableNames(
  node: SyntaxNode,
  names: Set<string>,
): boolean {
  let resolved = true;
  if (node.type === 'command') {
    const tokens = extractCommandTokens(node);
    if (tokens.length > 0) {
      const stageHeads: ShellCommandHead[] = [];
      resolved = unwrapTokens(tokens, stageHeads, []);
      for (const head of stageHeads) {
        names.add(head.name);
      }
    }
  }
  for (const child of node.namedChildren) {
    if (!collectStageExecutableNames(child, names)) resolved = false;
  }
  return resolved;
}

function walkAstForCommands(
  node: SyntaxNode,
  out: ShellCommandHead[],
  nestedScripts: string[],
  scriptPayloads: string[],
  fileRedirects: ShellFileRedirect[],
  state: Pick<
    CollectedShellHeads,
    | 'legacyGuardInputs'
    | 'hasUnresolvedRead'
    | 'hasRemotePipeToInterpreter'
    | 'parseFailed'
  >,
): void {
  if (node.type === 'pipeline') {
    let sawRemoteFetcher = false;
    let lastOpaqueInputStage = 0;
    const stages = node.namedChildren.filter(
      (stage) => stage.type !== 'comment',
    );
    for (const [index, stage] of stages.entries()) {
      const stageNames = new Set<string>();
      const resolved = collectStageExecutableNames(stage, stageNames);
      const executables = [...stageNames].map(normalizeExecutableName);
      if (index > 0 && (!resolved || !acceptsLiteralInput(stage, stageNames))) {
        lastOpaqueInputStage = index;
      }
      if (
        index > 0 &&
        executables.some(
          (name) =>
            SHELL_INTERPRETERS.has(name) || SCRIPT_INTERPRETERS.has(name),
        )
      ) {
        // The producer's stdout may supply program text absent from the AST.
        state.parseFailed = true;
        if (sawRemoteFetcher) state.hasRemotePipeToInterpreter = true;
      }
      if (executables.some((name) => REMOTE_FETCH_COMMANDS.has(name))) {
        sawRemoteFetcher = true;
      }
    }
    if (lastOpaqueInputStage > 0) {
      state.legacyGuardInputs.push(
        ...stages.slice(0, lastOpaqueInputStage + 1).map((stage) => stage.text),
      );
    }
  }

  if (node.type === 'file_redirect') {
    const isOutput = node.children.some((ch) =>
      OUTPUT_REDIRECT_OPERATORS.has(ch.type),
    );
    if (isOutput || node.children.some((ch) => ch.type === '<')) {
      const dest = node.childForFieldName('destination');
      const decoded = dest ? decodeNodeToken(dest).trim() : '';
      if (decoded) {
        fileRedirects.push({ target: decoded, isOutput });
        if (!isOutput && dest && hasUnresolvedPathExpansion(dest, decoded)) {
          state.hasUnresolvedRead = true;
        }
      }
    }
  }

  if (node.type === 'heredoc_redirect') {
    // A pipeline in the right field belongs to a following conditional.
    const right = node.childForFieldName('right');
    const pipeline = node.namedChildren.find(
      (child) => child.type === 'pipeline' && child.id !== right?.id,
    );
    if (pipeline && evaluateStatementSafety(pipeline) !== 'read-only') {
      const names = new Set<string>();
      const resolved = collectStageExecutableNames(pipeline, names);
      collectInterpreterRedirects(
        node,
        pipeline,
        { names, resolved },
        nestedScripts,
        scriptPayloads,
        state.legacyGuardInputs,
      );
    }
  }

  if (node.type === 'redirected_statement') {
    const body = node.childForFieldName('body');
    if (
      body &&
      hasInlineInputRedirect(node) &&
      evaluateStatementSafety(body) !== 'read-only'
    ) {
      const names = new Set<string>();
      const resolved = collectStageExecutableNames(body, names);
      collectInterpreterRedirects(
        node,
        body,
        { names, resolved },
        nestedScripts,
        scriptPayloads,
        state.legacyGuardInputs,
      );
    }
  }

  if (node.type === 'command') {
    const readProbeArgs: string[] = [];
    const tokens = extractCommandTokens(node, readProbeArgs);
    if (tokens.length > 0) {
      if (
        !state.hasUnresolvedRead &&
        readProbeArgs.includes(UNRESOLVED_READ_OPERAND)
      ) {
        const operations = extractShellArgumentOperations(
          normalizeExecutableName(tokens[0]!),
          readProbeArgs,
          '/',
        );
        state.hasUnresolvedRead =
          operations.every(isReadOperation) &&
          operations.some((op) =>
            op.filePath?.endsWith(UNRESOLVED_READ_OPERAND),
          );
      }
      const commandHeads: ShellCommandHead[] = [];
      const resolved = unwrapTokens(tokens, commandHeads, nestedScripts);
      state.parseFailed ||= !resolved;
      // Use the same read-only proof as the pipeline and redirect checks.
      // The text floor remains active for opaque commands and Git continuations.
      if (
        !resolved ||
        (node.text.includes('\\\n') &&
          commandHeads.some(
            (head) => normalizeExecutableName(head.name) === 'git',
          )) ||
        (commandHeads.some(
          (head) => !isLiteralDataCommand(head.name, head.args),
        ) &&
          evaluateStatementSafety(node) !== 'read-only')
      ) {
        state.legacyGuardInputs.push(node.text);
      }
      out.push(...commandHeads);
      if (
        hasInlineInputRedirect(node) &&
        evaluateStatementSafety(node) !== 'read-only'
      ) {
        const names = new Set(commandHeads.map((head) => head.name));
        collectInterpreterRedirects(
          node,
          node,
          { names, resolved },
          nestedScripts,
          scriptPayloads,
          state.legacyGuardInputs,
        );
      }
    }
  }

  for (const child of node.namedChildren) {
    walkAstForCommands(
      child,
      out,
      nestedScripts,
      scriptPayloads,
      fileRedirects,
      state,
    );
  }
}

function extractCommandTokens(
  commandNode: SyntaxNode,
  readProbeArgs?: string[],
): string[] {
  const tokens: string[] = [];
  for (const child of commandNode.namedChildren) {
    if (
      child.type === 'variable_assignment' ||
      child.type === 'file_redirect' ||
      child.type === 'heredoc_redirect' ||
      child.type === 'herestring_redirect' ||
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
    const decoded = decodeNodeToken(child);
    tokens.push(decoded);
    readProbeArgs?.push(
      !decoded.startsWith('-') && hasUnresolvedPathExpansion(child, decoded)
        ? UNRESOLVED_READ_OPERAND
        : expandHomePrefix(decoded),
    );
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
  budget = MAX_WRAPPER_UNWRAP_STEPS,
): boolean {
  let tokens: string[] | null = [...rawTokens];
  const resolution = { complete: true };
  let step = 0;
  for (; step < budget; step++) {
    if (!tokens) return false;
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) {
      tokens.shift();
    }
    if (tokens.length === 0) return resolution.complete;
    if (/[$`*?[\]{}]/.test(tokens[0]!)) return false;

    const base = normalizeExecutableName(tokens[0]!);
    if (base === 'env') {
      tokens = unwrapEnv(tokens.slice(1), resolution);
      continue;
    }
    if (base === 'sudo') {
      tokens = skipFlagsAndEnv(
        tokens.slice(1),
        SUDO_VALUE_FLAGS,
        resolution,
        true,
      );
      continue;
    }
    if (base === 'doas') {
      tokens = skipFlagsAndEnv(
        tokens.slice(1),
        new Set(['-u', '-C']),
        resolution,
      );
      continue;
    }
    if (base === 'xargs') {
      tokens = skipFlagsAndEnv(tokens.slice(1), XARGS_VALUE_FLAGS, resolution);
      continue;
    }
    if (base === 'timeout') {
      const rest = skipFlagsAndEnv(
        tokens.slice(1),
        TIMEOUT_VALUE_FLAGS,
        resolution,
      );
      // First positional after timeout options is the duration.
      tokens = rest?.slice(rest[1] === '--' ? 2 : 1) ?? null;
      continue;
    }
    if (base === 'nice') {
      tokens = skipFlagsAndEnv(
        tokens.slice(1),
        new Set(['-n', '--adjustment']),
        resolution,
      );
      continue;
    }
    if (base === 'stdbuf') {
      tokens = skipFlagsAndEnv(
        tokens.slice(1),
        new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
        resolution,
      );
      continue;
    }
    if (base === 'nohup' || base === 'time' || base === 'builtin') {
      tokens = skipFlagsAndEnv(tokens.slice(1), new Set(), resolution);
      continue;
    }
    if (base === 'command') {
      const rest = tokens.slice(1);
      if (rest[0] === '-v' || rest[0] === '-V') return resolution.complete;
      tokens = skipFlagsAndEnv(rest, new Set(), resolution);
      continue;
    }
    if (base === 'exec') {
      tokens = skipFlagsAndEnv(tokens.slice(1), new Set(['-a']), resolution);
      continue;
    }
    if (base === 'busybox' || base === 'toybox') {
      tokens = skipFlagsAndEnv(tokens.slice(1), new Set(), resolution);
      continue;
    }
    break;
  }

  if (!tokens || step === budget) return false;

  const base = normalizeExecutableName(tokens[0]!);
  const args = tokens.slice(1);

  if (SHELL_INTERPRETERS.has(base)) {
    const script = extractShellDashCScript(args);
    if (script !== undefined) {
      nestedScripts.push(script);
    } else if (args.some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))) {
      return false;
    }
  } else if (base === 'eval') {
    const evalArgs = args[0] === '--' ? args.slice(1) : args;
    const script = evalArgs.join(' ').trim();
    if (script) {
      nestedScripts.push(script);
    }
  }

  if (base === 'find') {
    out.push({ name: tokens[0]!, args });
    for (const innerTokens of extractFindExecCommands(args)) {
      if (!unwrapTokens(innerTokens, out, nestedScripts, budget - step - 1)) {
        resolution.complete = false;
      }
    }
  } else {
    out.push({ name: tokens[0]!, args });
  }
  return resolution.complete;
}

function unwrapEnv(
  args: readonly string[],
  resolution: { complete: boolean },
): string[] | null {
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
      if (i + 1 >= args.length) return null;
      i += 2;
      continue;
    }
    if (token === '-i' || token === '--ignore-environment') {
      i++;
      continue;
    }
    if (token.startsWith('-')) {
      resolution.complete = false;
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
  resolution: { complete: boolean },
  skipEnvAssignments = false,
): string[] | null {
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token === '--') {
      i++;
      break;
    }
    if (valueFlags.has(token)) {
      if (i + 1 >= args.length) return null;
      i += 2;
      continue;
    }
    if (token.startsWith('-')) {
      const equals = token.indexOf('=');
      if (
        token.startsWith('--') &&
        equals !== -1 &&
        valueFlags.has(token.slice(0, equals))
      ) {
        i++;
        continue;
      }
      // Keep scanning for deterministic guards, while requiring review for
      // the unresolved wrapper syntax.
      resolution.complete = false;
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
      return args[i + (args[i + 1] === '--' ? 2 : 1)];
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
  if (name === 'terraform' && head.args[0]?.startsWith('-chdir=')) {
    return { name, args: head.args.slice(1) };
  }
  const valueFlags = GLOBAL_VALUE_FLAGS.get(name);
  if (valueFlags) {
    const switchFlags = GLOBAL_SWITCH_FLAGS.get(name);
    let index = 0;
    while (index < head.args.length) {
      const arg = head.args[index]!;
      const separator = arg.indexOf('=');
      const flag = separator === -1 ? arg : arg.slice(0, separator);
      if (valueFlags.has(flag)) index += separator === -1 ? 2 : 1;
      else if (switchFlags?.has(flag)) index++;
      else break;
    }
    return { name, args: head.args.slice(index) };
  }
  if (name !== 'git') return { name, args: head.args };
  let index = 0;
  while (index < head.args.length && head.args[index]!.startsWith('-')) {
    const option = head.args[index++]!;
    if (option === '--') break;
    if (GIT_VALUE_OPTIONS.has(option)) index++;
  }
  return { name, args: head.args.slice(index) };
}

function maskGitCommitArgs(head: ShellCommandHead): string[] {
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
  return commandArgs;
}

function buildCommandShape(head: ShellCommandHead): string {
  const commandArgs = maskGitCommitArgs(head);
  return [
    head.name,
    ...commandArgs.map((arg) => (/\s/.test(arg) ? '__argument__' : arg)),
  ].join(' ');
}

function isLiteralDataCommand(
  rawName: string,
  args: readonly string[] = [],
): boolean {
  const systemOrBareName = rawName.replace(/^\/(?:usr\/)?bin\//, '');
  // A path into a workspace can select a different executable with the same name.
  if (/[\\/]/.test(systemOrBareName)) return false;
  const name = normalizeExecutableName(systemOrBareName);
  return (
    (LITERAL_DATA_COMMANDS.has(name) &&
      !(name === 'printf' && args[0]?.startsWith('-v'))) ||
    (name === 'git' && args[0] === 'commit')
  );
}

type ShellGuardInputs = Pick<
  CollectedShellHeads,
  'heads' | 'scriptPayloads' | 'legacyGuardInputs'
>;

export function checkExecutableDestructiveCommand(
  collected: ShellGuardInputs,
  userPrompt: string,
): DestructiveCommandResult | null {
  for (const rawHead of collected.heads) {
    const head = normalizeHead(rawHead);
    if (
      head.name !== 'git' &&
      head.name !== 'terraform' &&
      head.name !== 'pulumi' &&
      head.name !== 'cdk'
    ) {
      continue;
    }
    const result = isDestructiveCommand(buildCommandShape(head), userPrompt);
    if (result?.blocked) return result;
  }
  for (const source of [
    ...collected.scriptPayloads,
    ...collected.legacyGuardInputs,
  ]) {
    const result =
      isDestructiveCommand(source, userPrompt) ??
      (source.includes('\\\n')
        ? isDestructiveCommand(shellWords(source).join(' '), userPrompt)
        : null);
    if (result?.blocked) return result;
  }
  return null;
}

export function hasExecutableGitAmend(collected: ShellGuardInputs): boolean {
  for (const rawHead of collected.heads) {
    const head = normalizeHead(rawHead);
    if (head.name !== 'git' || head.args[0] !== 'commit') continue;
    const maskedArgs = maskGitCommitArgs(head);
    if (
      maskedArgs.slice(1).some((arg) => /^--am(?:e(?:n(?:d)?)?)?$/i.test(arg))
    ) {
      return true;
    }
  }
  return (
    collected.scriptPayloads.some(amendNeedsApproval) ||
    collected.legacyGuardInputs.some(amendNeedsApproval)
  );
}

export function hasUncertainShellGuardMatch(
  sources: readonly string[],
  command: string,
  cwd: string,
  userPrompt: string,
): boolean {
  const partition = sources.includes(command)
    ? partitionBashDataSinkHeredocs(command, cwd)
    : null;
  // A later command can consume the data written by a heredoc sink.
  const outer =
    partition?.outerCommands.length === 1
      ? partition.outerWithoutBodies
      : command;
  const inputs = {
    heads: [],
    scriptPayloads: [],
    legacyGuardInputs: sources.map((source) =>
      source === command ? outer : source,
    ),
  };
  return (
    checkExecutableDestructiveCommand(inputs, userPrompt)?.blocked === true ||
    hasExecutableGitAmend(inputs)
  );
}

const PROTECTED_WRITE_ARG_COMMANDS: ReadonlySet<string> = new Set([
  'cp',
  'mv',
  'install',
  'rsync',
  'tee',
  'dd',
  'zip',
  'gzip',
]);

const PROTECTED_WRITE_FLAG_COMMANDS: ReadonlyMap<
  string,
  ReadonlyArray<{ short: string; long?: string }>
> = new Map([
  ['sort', [{ short: '-o', long: '--output' }]],
  ['patch', [{ short: '-o', long: '--output' }]],
  [
    'tar',
    [
      { short: '-C', long: '--directory' },
      { short: '-f', long: '--file' },
    ],
  ],
  ['unzip', [{ short: '-d' }]],
  ['cpio', [{ short: '-D' }, { short: '-F', long: '--file' }]],
  ['curl', [{ short: '-o', long: '--output' }]],
  ['wget', [{ short: '-O', long: '--output-document' }]],
]);

function expandHomePrefix(candidate: string): string {
  const home = os.homedir();
  if (candidate === '~' || candidate === '$HOME' || candidate === '${HOME}') {
    return home;
  }
  if (candidate.startsWith('~/')) {
    return path.join(home, candidate.slice(2));
  }
  if (candidate.startsWith('$HOME/')) {
    return path.join(home, candidate.slice('$HOME/'.length));
  }
  if (candidate.startsWith('${HOME}/')) {
    return path.join(home, candidate.slice('${HOME}/'.length));
  }
  return candidate;
}

function hasUnresolvedPathExpansion(
  node: SyntaxNode,
  operand: string,
): boolean {
  return (
    (node.type === 'word' && /^~[^/]/.test(node.text)) ||
    (hasShellExpansion(node) &&
      !/^\$(?:HOME|\{HOME\})(?:\/[^$`*?[\]{}]*)?$/.test(operand))
  );
}

const QWEN_CREDENTIAL_FILES: ReadonlySet<string> = new Set([
  OAUTH_FILE,
  GOOGLE_ACCOUNTS_FILENAME,
  'mcp-oauth-tokens.json',
  'mcp-oauth-tokens-v2.json',
  'extension-secrets-v1.json',
  'subscription_credentials.json',
]);

const HOME_CREDENTIAL_FILES: ReadonlySet<string> = new Set([
  '.git-credentials',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.qwen-extension-git-credentials.json',
  '.config/gh/hosts.yml',
  '.config/gcloud/application_default_credentials.json',
  '.docker/config.json',
]);

function isSensitiveCredentialPath(
  filePath: string,
  homes = getCanonicalHomes(),
  qwenRoots = getCanonicalPathAliases(
    path.normalize(Storage.getGlobalQwenDir()),
  ),
): boolean {
  const normalized = canonicalPath(
    path.posix.normalize(filePath.replace(/\\/g, '/')),
  ).toLowerCase();
  const filename = path.posix.basename(normalized);
  const isQwenCredential = QWEN_CREDENTIAL_FILES.has(filename);
  if (
    isQwenCredential &&
    qwenRoots.some(
      (root) => normalized === path.posix.join(root.toLowerCase(), filename),
    )
  ) {
    return true;
  }
  for (const home of homes) {
    const prefix = `${home.toLowerCase()}/`;
    if (!normalized.startsWith(prefix)) continue;
    const rel = normalized.slice(prefix.length);
    if (
      /^(?:\.ssh|\.aws|\.azure|\.gnupg|\.kube)(?:\/|$)/.test(rel) ||
      HOME_CREDENTIAL_FILES.has(rel) ||
      (isQwenCredential && path.posix.dirname(rel) === QWEN_DIR)
    ) {
      return true;
    }
  }
  return normalized === '/etc/shadow';
}

function isSensitiveCredentialOrSystemPath(filePath: string): boolean {
  if (isSensitiveCredentialPath(filePath)) return true;
  const normalized = canonicalPath(
    path.posix.normalize(filePath.replace(/\\/g, '/')),
  ).toLowerCase();
  for (const home of getCanonicalHomes()) {
    const prefix = `${home.toLowerCase()}/`;
    if (
      normalized.startsWith(prefix) &&
      /^\.config\/autostart(?:\/|$)/.test(normalized.slice(prefix.length))
    ) {
      return true;
    }
  }
  return (
    /^\/etc\/cron(?:\.d|\.daily|\.hourly|\.weekly|\.monthly|tab)(?:\/|$)/.test(
      normalized,
    ) ||
    /^\/etc\/systemd\/system(?:\/|$)/.test(normalized) ||
    /^\/etc\/sudoers(?:\.d)?(?:\/|$)/.test(normalized) ||
    normalized === '/etc/passwd'
  );
}

function containsProtectedPathFragment(
  text: string,
  cwd: string,
  isProtectedWritePath: (filePath: string) => boolean,
): boolean {
  // Strip URL schemes so protocol slashes (`https://host/...`) are never probed
  // as UNC network paths while still catching protected targets in URL params.
  const sanitized = text.replace(/\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\//g, ' ');
  const candidates: string[] =
    sanitized.match(
      /[A-Za-z]:[\\/][\p{L}\p{M}\p{N}_./\\~${}-]*|[\p{L}\p{M}\p{N}_./~${}-]+/gu,
    ) ?? [];
  // Preserve the full decoded path, including spaces in directory names.
  const target = text.replace(/^(?:[\w.-]+=)?@?/, '');
  if (/^(?:[A-Za-z]:[\\/]|\.{0,2}\/|~\/|\$(?:HOME|\{HOME\})\/)/.test(target)) {
    candidates.unshift(target);
  }
  for (const candidate of candidates) {
    const expanded = expandHomePrefix(candidate);
    const resolved = /^[A-Za-z]:[\\/]/.test(expanded)
      ? path.win32.normalize(expanded).replaceAll('\\', '/')
      : path.isAbsolute(expanded)
        ? expanded
        : path.join(cwd, expanded);
    if (isProtectedWritePath(resolved)) return true;
  }
  return false;
}

function isReadOperation(op: ShellOperation): boolean {
  return (
    op.virtualTool === ToolNames.READ_FILE ||
    op.virtualTool === ToolNames.LS ||
    op.virtualTool === ToolNames.GREP
  );
}

const PROTECTED_EXTERNAL_READ_HOME_DIRS = [
  '.config/gh',
  '.config/gcloud',
  '.config/github-copilot',
  '.docker',
  '.claude',
  '.codex',
  '.local/share/keyrings',
  'library/keychains',
];

const PROTECTED_EXTERNAL_READ_HOME_FILES: ReadonlySet<string> = new Set([
  '.config/git/credentials',
  '.env',
  '.pgpass',
  '.my.cnf',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.terraform.d/credentials.tfrc.json',
  '.m2/settings.xml',
  '.aliyun/config.json',
  '.bash_history',
  '.zsh_history',
  '.sh_history',
  '.fish_history',
  '.python_history',
  '.local/share/fish/fish_history',
  '.claude.json',
  '.envrc',
]);

const ALL_PROTECTED_HOME_ENTRIES = [
  ...HOME_CREDENTIAL_FILES,
  ...PROTECTED_EXTERNAL_READ_HOME_DIRS,
  ...PROTECTED_EXTERNAL_READ_HOME_FILES,
];

const PROTECTED_QWEN_ROOT_FILES: ReadonlySet<string> = new Set([
  '.env',
  '.mcp.json',
]);

/**
 * Harness transcripts are `<projectDir>/<sessionId>.jsonl` with a UUID-like
 * session id, the shape `HARNESS_SESSION_FILE_PATTERN` accepts in
 * `@qwen-code/acp-protocol`. An ordinary business `events.jsonl` sitting in a
 * user's own project folder is not a Qwen marker.
 */
const HARNESS_TRANSCRIPT_FILE_RE = /^[0-9a-f-]{32,36}\.jsonl$/i;

function hasQwenProjectDirMarker(projectDir: string): boolean {
  if (
    fs.existsSync(path.join(projectDir, 'chats')) ||
    fs.existsSync(path.join(projectDir, 'subagents')) ||
    fs.existsSync(path.join(projectDir, 'session-organization.json'))
  ) {
    return true;
  }
  let dir: fs.Dir | undefined;
  try {
    dir = fs.opendirSync(projectDir);
    for (let i = 0; i < 256; i += 1) {
      const entry = dir.readSync();
      if (!entry) break;
      if (HARNESS_TRANSCRIPT_FILE_RE.test(entry.name)) {
        return true;
      }
    }
  } catch {
    return false;
  } finally {
    dir?.closeSync();
  }
  return false;
}

/**
 * When `QWEN_RUNTIME_DIR` points at a shared volume (e.g. `/mnt/workspace`),
 * ordinary user folders under `<runtime>/projects/<name>` sit next to Qwen's
 * sanitized project dirs (`-mnt-...` / `c--...`). Protect Qwen project dirs
 * and transcript artifacts without blocking unrelated user project folders.
 */
function isProtectedExternalRuntimeProjectEntry(
  target: string,
  root: string,
  rest: string,
): boolean {
  const slash = rest.indexOf('/');
  const entry = slash === -1 ? rest : rest.slice(0, slash);
  const subpath = slash === -1 ? '' : rest.slice(slash + 1);
  if (
    entry.startsWith('-') ||
    /^[a-z]--/.test(entry) ||
    /^root(?:-[0-9a-f]{8,})?$/.test(entry) ||
    HARNESS_TRANSCRIPT_FILE_RE.test(entry)
  ) {
    return true;
  }
  if (
    subpath === 'chats' ||
    subpath.startsWith('chats/') ||
    subpath === 'subagents' ||
    subpath.startsWith('subagents/') ||
    (subpath !== '' &&
      !subpath.includes('/') &&
      HARNESS_TRANSCRIPT_FILE_RE.test(subpath))
  ) {
    return true;
  }
  const segments = target.split('/');
  const projectsIdx = root.split('/').length;
  const rawProjects = segments[projectsIdx];
  const rawEntry = segments[projectsIdx + 1];
  if (!rawProjects || !rawEntry) return true;
  return hasQwenProjectDirMarker(path.join(root, rawProjects, rawEntry));
}

function isProtectedQwenRootTarget(
  target: string,
  root: string,
  recursive: boolean,
  isGlobalQwenRoot: boolean,
  matchesFilteredPerEntry: boolean,
): boolean {
  const lowerTarget = target.toLowerCase();
  const lowerRoot = root.toLowerCase();
  // An operator-set runtime root is often a shared volume that also holds
  // ordinary user files, so a glob that merely *contains* it discloses nothing
  // by itself: GlobTool.execute filters every match through this same checker,
  // and the Qwen-owned subtrees below stay protected. `~/.qwen` is dedicated to
  // Qwen and keeps whole-root protection.
  const sharedSearchRoot = matchesFilteredPerEntry && !isGlobalQwenRoot;
  if (
    lowerTarget === lowerRoot ||
    (recursive && isSameOrAncestor(lowerTarget, lowerRoot))
  ) {
    return !sharedSearchRoot;
  }
  const prefix = `${lowerRoot}/`;
  if (!lowerTarget.startsWith(prefix)) {
    return false;
  }
  const rel = lowerTarget.slice(prefix.length);
  if (rel === 'projects') {
    return true;
  }
  if (rel.startsWith('projects/')) {
    return (
      isGlobalQwenRoot ||
      isProtectedExternalRuntimeProjectEntry(
        target,
        root,
        rel.slice('projects/'.length),
      )
    );
  }
  return (
    rel === 'hooks' ||
    rel.startsWith('hooks/') ||
    /^settings(?:\.[^/]*)?\.json$/.test(rel) ||
    rel.startsWith('.env.') ||
    PROTECTED_QWEN_ROOT_FILES.has(rel)
  );
}

/**
 * Precomputes canonical home and Qwen/runtime roots once for batch external-read
 * filtering within a single tool execution, reusing a caller-supplied canonical
 * target when available to avoid redundant synchronous `realpathSync` calls.
 */
export function createProtectedExternalReadChecker(
  toolName: string,
): (filePath: string, preResolvedCanonical?: string) => boolean {
  const recursive = toolName === ToolNames.GREP || toolName === ToolNames.GLOB;
  const matchesFilteredPerEntry = toolName === ToolNames.GLOB;
  const homes = getCanonicalHomes();
  const globalQwenRoots = getCanonicalPathAliases(Storage.getGlobalQwenDir());
  const globalQwenRootSet = new Set(
    globalQwenRoots.map((root) => root.toLowerCase()),
  );
  const qwenRoots = [
    ...new Set([
      ...globalQwenRoots,
      ...getCanonicalPathAliases(Storage.getRuntimeBaseDir()),
    ]),
  ];
  return (filePath: string, preResolvedCanonical?: string): boolean => {
    let targets: string[];
    if (preResolvedCanonical !== undefined) {
      const lexical = canonicalPath(filePath);
      const real = canonicalPath(preResolvedCanonical);
      targets = lexical === real ? [lexical] : [lexical, real];
    } else {
      targets = getCanonicalPathAliases(
        path.resolve(expandHomePrefix(filePath)),
      );
    }
    return targets.some((target) => {
      const lower = target.toLowerCase();
      if (
        isSensitiveCredentialPath(target, homes, qwenRoots) ||
        lower === '/etc/gshadow' ||
        lower === '/etc/master.passwd' ||
        /^(?:[a-z]:)?\/$/i.test(target) ||
        /^\/(?:proc|sys|dev|run\/secrets)(?:\/|$)/.test(lower) ||
        (recursive && (lower === '/etc' || lower === '/run')) ||
        homes.some((home) => isSameOrAncestor(target, home)) ||
        qwenRoots.some((root) =>
          isProtectedQwenRootTarget(
            target,
            root,
            recursive,
            globalQwenRootSet.has(root.toLowerCase()),
            matchesFilteredPerEntry,
          ),
        )
      ) {
        return true;
      }
      return homes.some((home) => {
        const prefix = `${home.toLowerCase()}/`;
        if (!lower.startsWith(prefix)) return false;
        const rel = lower.slice(prefix.length);
        return (
          rel.startsWith('.env.') ||
          PROTECTED_EXTERNAL_READ_HOME_FILES.has(rel) ||
          PROTECTED_EXTERNAL_READ_HOME_DIRS.some(
            (dir) => rel === dir || rel.startsWith(`${dir}/`),
          ) ||
          (recursive &&
            ALL_PROTECTED_HOME_ENTRIES.some((entry) =>
              entry.startsWith(`${rel}/`),
            ))
        );
      });
    });
  };
}

/** A search of a credential's parent can return the same bytes as a direct read. */
export function isProtectedExternalRead(
  filePath: string,
  toolName: string,
): boolean {
  return createProtectedExternalReadChecker(toolName)(filePath);
}

function isSensitiveReadOperation(op: ShellOperation): boolean {
  if (!isReadOperation(op) || !op.filePath) return false;
  if (op.cwdUnknown && op.pathMayDependOnCwd) return true;
  if (isSensitiveCredentialPath(op.filePath)) return true;
  if (/^[\\/]{2}/.test(op.filePath)) return true;
  return (
    path.isAbsolute(op.filePath) &&
    getCanonicalPathAliases(op.filePath)
      .slice(1)
      .some((alias) => isSensitiveCredentialPath(alias))
  );
}

function hasSensitiveCredentialAccess(
  head: ShellCommandHead,
  cwd: string,
): boolean {
  if (
    head.args.some(
      (arg) => arg.startsWith('$HOME/') || arg.startsWith('${HOME}/'),
    ) &&
    extractShellArgumentOperations(
      head.name,
      head.args.map((arg) =>
        arg.startsWith('$') ? expandHomePrefix(arg) : arg,
      ),
      cwd,
    ).some(isSensitiveReadOperation)
  ) {
    return true;
  }
  const comparesFiles =
    head.name === 'git' &&
    head.args[0] === 'diff' &&
    head.args.some(
      (arg, index) =>
        arg === '--no-index' && !head.args.slice(0, index).includes('--'),
    );
  if (
    !comparesFiles &&
    !CREDENTIAL_EXFIL_COMMANDS.has(head.name) &&
    !SCRIPT_INTERPRETERS.has(head.name)
  ) {
    return false;
  }
  return head.args.some((arg) =>
    containsProtectedPathFragment(arg, cwd, isSensitiveCredentialPath),
  );
}

function isGitConfigWrite(args: readonly string[]): boolean {
  let positionals = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (GIT_CONFIG_WRITE_FLAGS.has(arg)) return true;
      if (GIT_CONFIG_READ_FLAGS.has(arg)) return false;
      if (GIT_CONFIG_VALUE_FLAGS.has(arg)) {
        i++;
        continue;
      }
      if (arg.startsWith('-')) continue;
    }
    positionals++;
    if (positionals >= 2) return true;
  }
  return false;
}

function hasProtectedInterpreterOrWriteHead(
  head: ShellCommandHead,
  cwd: string,
  isProtectedWritePath: (filePath: string) => boolean,
): boolean {
  if (head.name === 'git' && head.args[0] === 'config') {
    return isGitConfigWrite(head.args.slice(1));
  }
  if (head.name === 'sed' || head.name === 'perl') {
    const inPlace = head.args.some(
      (arg) =>
        /^-[A-Za-z]*i/.test(arg) ||
        arg === '--in-place' ||
        arg.startsWith('--in-place='),
    );
    if (!inPlace) return false;
    return head.args.some((arg) =>
      containsProtectedPathFragment(arg, cwd, isProtectedWritePath),
    );
  }
  if (head.name === 'awk' || head.name === 'gawk') {
    const inPlace = head.args.some(
      (arg) =>
        arg === '-i' ||
        arg.startsWith('-i') ||
        arg === '--include' ||
        arg.startsWith('--include='),
    );
    if (!inPlace) return false;
    return head.args.some((arg) =>
      containsProtectedPathFragment(arg, cwd, isProtectedWritePath),
    );
  }
  if (
    SCRIPT_INTERPRETERS.has(head.name) ||
    PROTECTED_WRITE_ARG_COMMANDS.has(head.name)
  ) {
    return head.args.some((arg) =>
      containsProtectedPathFragment(arg, cwd, isProtectedWritePath),
    );
  }
  const flagSpecs = PROTECTED_WRITE_FLAG_COMMANDS.get(head.name);
  if (flagSpecs) {
    for (let i = 0; i < head.args.length; i++) {
      const arg = head.args[i]!;
      for (const spec of flagSpecs) {
        const shortChar = spec.short.slice(1);
        let target: string | undefined;
        if (
          arg === spec.short ||
          (spec.long && arg === spec.long) ||
          (shortChar.length === 1 &&
            /^-[A-Za-z]+$/.test(arg) &&
            arg.endsWith(shortChar))
        ) {
          target = head.args[++i];
        } else if (
          arg.startsWith(spec.short) &&
          arg.length > spec.short.length
        ) {
          target = arg.slice(spec.short.length).replace(/^=/, '');
        } else if (spec.long && arg.startsWith(`${spec.long}=`)) {
          target = arg.slice(spec.long.length + 1);
        }
        if (target !== undefined) {
          if (
            containsProtectedPathFragment(target, cwd, isProtectedWritePath)
          ) {
            return true;
          }
          break;
        }
      }
    }
  }
  return false;
}

function hasDangerousRmFlag(head: ShellCommandHead): boolean {
  if (head.name !== 'rm') return false;
  for (const arg of head.args) {
    if (arg === '--') break;
    if (
      arg === '--recursive' ||
      arg === '--force' ||
      /^-[a-zA-Z]*[rRf]/.test(arg)
    ) {
      return true;
    }
  }
  return false;
}

function matchesDangerousExecutable(head: ShellCommandHead): boolean {
  if (hasDangerousRmFlag(head)) return true;
  if (head.name === 'git' && ['push', 'branch'].includes(head.args[0] ?? '')) {
    const separator = head.args.indexOf('--');
    const options = head.args.slice(
      1,
      separator === -1 ? undefined : separator,
    );
    const shortFlags = options
      .filter((arg) => /^-[A-Za-z]+$/.test(arg))
      .join('');
    const force =
      shortFlags.includes('f') ||
      options.some((arg) => arg.startsWith('--forc'));
    if (head.args[0] === 'push') {
      if (force || head.args.slice(1).some((arg) => arg.startsWith('+'))) {
        return true;
      }
    } else if (
      shortFlags.includes('D') ||
      (force && (shortFlags.includes('d') || options.includes('--delete')))
    ) {
      return true;
    }
  }
  const executable = [head.name, ...head.args].join(' ');
  const commandShape = buildCommandShape(head);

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
        head.name === 'kubectl' ||
        head.name === 'terraform' ||
        head.name === 'pulumi' ||
        head.name === 'cdk') &&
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
  return getCanonicalPathAliases(os.homedir());
}

function getCanonicalPathAliases(dir: string): string[] {
  const aliases = [canonicalPath(dir)];
  if (path.isAbsolute(dir)) {
    const real = canonicalPath(realpathNearestExisting(dir));
    if (!aliases.includes(real)) aliases.push(real);
  }
  return aliases;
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
