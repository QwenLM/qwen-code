/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type Parser from 'web-tree-sitter';
import {
  normalizeBashRuleContinuedCommand,
  splitCompoundCommandSegments,
  type CompoundCommandSegment,
} from './rule-parser.js';
import {
  collectDescendants,
  getCommandName,
  isShellCommandReadOnlyASTInDirectory,
  getShellTreeMismatch,
  parseShellCommand,
  SHELL_EXPANSION_TYPES,
} from '../utils/shellAstParser.js';
import {
  unwrapPlainShell,
  type MonitorScript,
  type NormalizedMonitorCommand,
  type ShellType,
} from '../utils/shell-utils.js';

interface ShellPart {
  command: string;
  startIndex?: number;
}

export interface MonitorDefaultContext {
  command: NormalizedMonitorCommand;
  launcher: ShellType | null;
}

export type ResolveShellDefault = (
  command: string,
  covered?: readonly CompoundCommandSegment[],
) => Promise<boolean>;

interface SourceRange {
  start: number;
  end: number;
}

export function wholeShellSegment(command: string): CompoundCommandSegment {
  return { command, startIndex: 0, terminator: '' };
}

export function shellPermissionSegments(
  command: string,
): CompoundCommandSegment[] {
  const segments = splitCompoundCommandSegments(command);
  return segments.length > 1 ? segments : [wholeShellSegment(command)];
}

export function monitorScriptInSegment(
  script: MonitorScript | undefined,
  { command, startIndex }: CompoundCommandSegment,
): MonitorScript | undefined {
  if (!script || script.shell === 'bash') return undefined;
  const start = Math.max(script.startIndex - startIndex, 0);
  const end = Math.min(script.endIndex - startIndex, command.length);
  return start < end
    ? { ...script, startIndex: start, endIndex: end }
    : undefined;
}

/** The Bash spelling used by both stored rules and the confirmation prompt. */
export function shellRuleSpelling(
  command: string,
  script?: MonitorScript,
): string {
  if (!command.includes('\\\n')) return command;
  if (!script) return normalizeBashRuleContinuedCommand(command);

  const prefix = command.slice(0, script.startIndex);
  const body = command.slice(script.startIndex, script.endIndex);
  const suffix = command.slice(script.endIndex);
  const joinedPrefix = normalizeBashRuleContinuedCommand(prefix);
  const joinedSuffix = normalizeBashRuleContinuedCommand(suffix);
  let joinedBody = body;
  // In a foreign script only its Bash launcher can remove continuations.
  if (script.joinsBashContinuations && body.includes('\\\n')) {
    const normalized = normalizeBashRuleContinuedCommand(body);
    joinedBody =
      normalized !== body && !normalized.includes('\\\n')
        ? normalized
        : body.replace(/\\[\s\S]/g, (pair) => (pair === '\\\n' ? '' : pair));
  }
  return (
    (joinedPrefix !== prefix && joinedPrefix
      ? joinedPrefix + ' '
      : joinedPrefix) +
    joinedBody +
    (joinedSuffix !== suffix && joinedSuffix
      ? ' ' + joinedSuffix
      : joinedSuffix)
  );
}

// A variable of the command's own. Bash and the environment use longer
// names in capitals, such as HOME and PATH.
const OWN_VARIABLE = /^(?:\w{1,2}|\w*[a-z]\w*)$/;

const LAUNCH_SEPARATORS = new Set(['&&', '||', ';', '|', '|&']);
const LAUNCH_PARENTS = new Set(['program', 'list', 'pipeline']);
const LAUNCH_EXPANSIONS = new Set([
  ...SHELL_EXPANSION_TYPES,
  'command_substitution',
  'process_substitution',
]);

function shellStatements(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  return LAUNCH_PARENTS.has(node.type)
    ? node.namedChildren.flatMap(shellStatements)
    : [node];
}

async function needsWholeCommand(
  command: string,
  segments: CompoundCommandSegment[],
  verifyBoundaries: boolean,
): Promise<boolean> {
  if (segments.some(({ command }) => /^(?:cd|pushd)(?:\s|$)/.test(command))) {
    return true;
  }
  try {
    const tree = await parseShellCommand(command);
    try {
      const root = tree.rootNode;
      if (root.hasError) return true;
      if (verifyBoundaries) {
        const statements = shellStatements(root);
        if (
          getShellTreeMismatch(root, command) ||
          statements.length !== segments.length ||
          !segments.every(
            ({ command, startIndex }, index) =>
              statements[index]?.startIndex === startIndex &&
              statements[index]?.endIndex === startIndex + command.length,
          )
        ) {
          return true;
        }
      }
      return collectDescendants(
        root,
        new Set(['command', 'variable_assignment']),
      ).some((node) => {
        if (node.type === 'command') {
          const name = getCommandName(node);
          return name === 'cd' || name === 'pushd';
        }
        const variable = node.childForFieldName('name')?.text ?? '';
        return (
          // A=1 command sets the variable only for that command.
          node.parent?.type !== 'command' &&
          (!OWN_VARIABLE.test(variable) || variable in process.env)
        );
      });
    } finally {
      tree.delete();
    }
  } catch {
    return true;
  }
}

async function monitorReadRanges({
  command: { script, spawnCommand, safetyCommand },
  launcher,
}: MonitorDefaultContext): Promise<SourceRange[]> {
  const end = safetyCommand.length;
  if (
    spawnCommand === safetyCommand ||
    unwrapPlainShell(spawnCommand) !== spawnCommand
  ) {
    return [{ start: 0, end }];
  }
  if (!script || launcher !== 'bash') return [];

  // Split execution scopes only at an operator in the actual launcher's AST.
  // The quote-stripped rule text alone cannot distinguish script syntax from
  // launcher syntax or tell whether words following the script are arguments.
  try {
    const tree = await parseShellCommand(spawnCommand);
    try {
      const root = tree.rootNode;
      if (root.hasError || getShellTreeMismatch(root, spawnCommand)) return [];
      const first = collectDescendants(root, new Set(['command']), true)[0];
      const separator = first?.nextSibling;
      const parent = first?.parent;
      if (
        !first ||
        first.startIndex !== 0 ||
        first.endIndex < script.launchEndIndex ||
        !parent ||
        !LAUNCH_PARENTS.has(parent.type) ||
        !separator ||
        !LAUNCH_SEPARATORS.has(separator.type) ||
        // Expanded launcher words can affect the outer shell before it runs
        // the next command. Only infer independent defaults for static words.
        collectDescendants(first, LAUNCH_EXPANSIONS).length > 0
      ) {
        return [];
      }
      const outer = spawnCommand.slice(separator.endIndex);
      const start = end - outer.length;
      if (start < script.endIndex || !safetyCommand.endsWith(outer)) return [];

      const prefix = spawnCommand.slice(0, first.endIndex);
      const ranges = [{ start, end }];
      if (unwrapPlainShell(prefix) !== prefix) {
        ranges.unshift({ start: script.startIndex, end: script.endIndex });
      }
      return ranges;
    } finally {
      tree.delete();
    }
  } catch {
    return [];
  }
}

/**
 * Check defaults for unmatched parts in their execution scope. Covered parts
 * still contribute directory changes when that scope is checked as a whole.
 */
export async function planShellDefaults(
  command: string,
  monitor?: MonitorDefaultContext,
): Promise<
  (
    unmatched: readonly ShellPart[],
    covered: readonly ShellPart[],
    resolveDefault: ResolveShellDefault,
  ) => Promise<boolean>
> {
  const ranges = monitor
    ? await monitorReadRanges(monitor)
    : [{ start: 0, end: command.length }];
  const scopes = ranges.map(({ start, end }) => {
    const source = command.slice(start, end);
    const wholeInput = start === 0 && end === command.length;
    const contains = (part: ShellPart) =>
      part.startIndex === undefined
        ? wholeInput
        : part.startIndex >= start &&
          part.startIndex + part.command.length <= end;
    let wholeCommand: Promise<boolean> | undefined;
    let segments: CompoundCommandSegment[] | undefined;

    return async (
      unmatched: readonly ShellPart[],
      covered: readonly ShellPart[],
      resolveDefault: ResolveShellDefault,
    ): Promise<number> => {
      const pending = unmatched.filter(contains);
      if (pending.length === 0) return 0;
      if (pending.length === 1 && pending[0]!.command === source) {
        return (await resolveDefault(source)) ? 1 : 0;
      }
      segments ??= splitCompoundCommandSegments(source);
      if (
        await (wholeCommand ??= needsWholeCommand(
          source,
          segments,
          !wholeInput,
        ))
      ) {
        const pendingParts = new Set(pending);
        const approvedPositions = new Map<number, string>();
        const approvedWithoutPositions = new Set<string>();
        for (const part of covered) {
          if (pendingParts.has(part) || !contains(part)) continue;
          if (part.startIndex === undefined) {
            approvedWithoutPositions.add(part.command);
          } else {
            approvedPositions.set(part.startIndex, part.command);
          }
        }
        const approvedSegments = segments.filter(
          ({ command, startIndex }) =>
            approvedPositions.get(start + startIndex) === command ||
            approvedWithoutPositions.has(command),
        );
        return (await resolveDefault(
          source,
          approvedSegments.length ? approvedSegments : undefined,
        ))
          ? pending.length
          : 0;
      }
      for (const part of pending) {
        if (!(await resolveDefault(part.command))) return 0;
      }
      return pending.length;
    };
  });

  return async (unmatched, covered, resolveDefault) => {
    let allowed = 0;
    for (const checkScope of scopes) {
      allowed += await checkScope(unmatched, covered, resolveDefault);
    }
    return allowed === unmatched.length;
  };
}

/** Find which parts need a rule by applying the same default scope as a retry. */
export async function shellCommandsRequiringApproval(
  command: string,
  cwd: string,
  resolveDefault: ResolveShellDefault,
  monitor?: MonitorDefaultContext,
): Promise<CompoundCommandSegment[]> {
  const parts = shellPermissionSegments(command);
  const check = await planShellDefaults(command, monitor);
  const structuralChecks = new Map<string, Promise<boolean>>();
  const pending: CompoundCommandSegment[] = [];
  for (const part of parts) {
    const checkPart: ResolveShellDefault = async (scope, covered) => {
      if (scope !== part.command) {
        let readOnly = structuralChecks.get(scope);
        if (!readOnly) {
          readOnly = isShellCommandReadOnlyASTInDirectory(scope, cwd).catch(
            () => false,
          );
          structuralChecks.set(scope, readOnly);
        }
        // A non-read-only operation elsewhere in the scope already has to
        // be confirmed. Keep the individual rule for that operation.
        if (!(await readOnly)) return resolveDefault(part.command);
      }
      return resolveDefault(scope, covered);
    };
    if (!(await check([part], parts, checkPart))) {
      pending.push(part);
    }
  }
  return pending;
}
