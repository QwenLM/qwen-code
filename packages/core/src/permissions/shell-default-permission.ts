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
  getShellTreeMismatch,
  parseShellCommand,
  SHELL_EXPANSION_TYPES,
} from '../utils/shellAstParser.js';
import {
  getShellConfiguration,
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
const SEQUENTIAL_END = new Set(['&&', '||', ';', '\n']);
const DIRECTORY_VARIABLES = new Set(['CDPATH', 'HOME', 'OLDPWD', 'PWD']);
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

type ScopedStep = 'assignment' | 'directory-assignment' | 'directory-command';

type ScopeEvaluation =
  | { kind: 'independent' | 'whole' }
  | { kind: 'sequenced'; steps: ReadonlyMap<number, ScopedStep> };

async function scopeEvaluation(
  command: string,
  segments: CompoundCommandSegment[],
  verifyBoundaries: boolean,
): Promise<ScopeEvaluation> {
  try {
    const tree = await parseShellCommand(command);
    try {
      const root = tree.rootNode;
      if (root.hasError) return { kind: 'whole' };
      const changesEnvironment = collectDescendants(
        root,
        new Set(['variable_assignment']),
      ).some((node) => {
        const variable = node.childForFieldName('name')?.text ?? '';
        return (
          // A=1 command sets the variable only for that command.
          node.parent?.type !== 'command' &&
          (!OWN_VARIABLE.test(variable) || variable in process.env)
        );
      });
      const changesDirectory =
        segments.some(({ command }) => /^(?:cd|pushd)(?:\s|$)/.test(command)) ||
        collectDescendants(root, new Set(['command'])).some((node) => {
          const name = getCommandName(node);
          return name === 'cd' || name === 'pushd';
        });
      const changesState = changesDirectory || changesEnvironment;
      if (!changesState && !verifyBoundaries) return { kind: 'independent' };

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
        return { kind: 'whole' };
      }
      if (!changesState) return { kind: 'independent' };

      // Native Windows shells can expand the entire line before executing it.
      // Only shorten a sequence when both readings agree on the syntax.
      const bash = getShellConfiguration().shell === 'bash';
      if (
        !bash &&
        (changesEnvironment || !/^[\w \t./"*?=|&~+-]*$/.test(command))
      ) {
        return { kind: 'whole' };
      }
      const steps = new Map<number, ScopedStep>();
      if (bash) {
        for (const [index, node] of statements.entries()) {
          const before = segments[index - 1]?.terminator;
          const after = segments[index]!.terminator;
          if (
            (before && !SEQUENTIAL_END.has(before)) ||
            (after && !SEQUENTIAL_END.has(after))
          ) {
            continue;
          }
          if (
            node.type === 'variable_assignment' ||
            node.type === 'variable_assignments'
          ) {
            const affectsDirectory = collectDescendants(
              node,
              new Set(['variable_assignment']),
            ).some((assignment) => {
              const name = assignment.childForFieldName('name')?.text;
              return !name || DIRECTORY_VARIABLES.has(name);
            });
            steps.set(
              node.startIndex,
              affectsDirectory ? 'directory-assignment' : 'assignment',
            );
          } else if (node.type === 'command') {
            const name = node.childForFieldName('name')?.text;
            if (name === 'cd' || name === 'pwd') {
              steps.set(node.startIndex, 'directory-command');
            }
          }
        }
      }
      return { kind: 'sequenced', steps };
    } finally {
      tree.delete();
    }
  } catch {
    return { kind: 'whole' };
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

async function checkDirectoryPrefix(
  segments: readonly CompoundCommandSegment[],
  steps: ReadonlyMap<number, ScopedStep>,
  covered: readonly CompoundCommandSegment[],
  resolveDefault: ResolveShellDefault,
): Promise<boolean> {
  let directoryCommands = '';
  const coveredDirectories: CompoundCommandSegment[] = [];
  for (const segment of segments) {
    if (steps.get(segment.startIndex) === 'assignment') {
      if (!(await resolveDefault(segment.command))) return false;
      continue;
    }
    if (covered.includes(segment)) {
      coveredDirectories.push({
        ...segment,
        startIndex: directoryCommands.length,
      });
    }
    directoryCommands += segment.command + '\n';
  }
  return resolveDefault(directoryCommands, coveredDirectories);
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
    let evaluation: Promise<ScopeEvaluation> | undefined;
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
      const shape = await (evaluation ??= scopeEvaluation(
        source,
        segments,
        !wholeInput,
      ));
      if (shape.kind !== 'independent') {
        let lastDependent = pending.length - 1;
        if (shape.kind === 'sequenced') {
          // A standalone assignment at the end of the unmatched steps has
          // no later default operation relying on its effect on the shell.
          while (lastDependent >= 0) {
            const part = pending[lastDependent]!;
            const step = shape.steps.get((part.startIndex ?? -1) - start);
            if (step !== 'assignment' && step !== 'directory-assignment') break;
            if (!(await resolveDefault(part.command))) return 0;
            lastDependent--;
          }
          if (lastDependent < 0) return pending.length;
        }
        const last = pending[lastDependent]!;
        const lastSegment =
          shape.kind === 'sequenced' && last.startIndex !== undefined
            ? segments.find(
                (segment) =>
                  start + segment.startIndex === last.startIndex &&
                  segment.command === last.command,
              )
            : undefined;
        // An approved suffix cannot affect earlier operations across a
        // sequencing operator. Pipeline stages can overlap.
        const checkedEnd =
          lastSegment && SEQUENTIAL_END.has(lastSegment.terminator)
            ? lastSegment.startIndex + lastSegment.command.length
            : source.length;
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
        const checkedSegments = segments.filter(
          (segment) => segment.startIndex < checkedEnd,
        );
        const approvedSegments = checkedSegments.filter(
          ({ command, startIndex }) =>
            approvedPositions.get(start + startIndex) === command ||
            approvedWithoutPositions.has(command),
        );
        if (
          shape.kind === 'sequenced' &&
          checkedSegments.some(
            ({ startIndex }) => shape.steps.get(startIndex) === 'assignment',
          ) &&
          checkedSegments.every(({ startIndex }) => {
            const step = shape.steps.get(startIndex);
            return step === 'assignment' || step === 'directory-command';
          })
        ) {
          // Literal assignments to other names do not affect cd or pwd.
          // Keep directory changes together so later paths use their cwd.
          return (await checkDirectoryPrefix(
            checkedSegments,
            shape.steps,
            approvedSegments,
            resolveDefault,
          ))
            ? pending.length
            : 0;
        }
        return (await resolveDefault(
          source.slice(0, checkedEnd),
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
  resolveDefault: ResolveShellDefault,
  monitor?: MonitorDefaultContext,
): Promise<CompoundCommandSegment[]> {
  const parts = shellPermissionSegments(command);
  const check = await planShellDefaults(command, monitor);
  const pending: CompoundCommandSegment[] = [];
  for (const part of parts) {
    if (!(await check([part], parts, resolveDefault))) {
      pending.push(part);
    }
  }
  return pending;
}
