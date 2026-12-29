/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import type { ComposerChipTask } from '../../utils/composerTasks';
import { formatRuntime } from '../../utils/formatRuntime';

const SHELL_BOILERPLATE_LINE_RE =
  /^(?:export\s+\S|set\s+[-+]|shopt\s+[-+]|unset\s+\S|umask\s+\S)/;
const LEADING_BOILERPLATE_SEGMENT_RE =
  /^(?:export\s+.+|set\s+[-+].+|shopt\s+[-+].+|unset\s+.+|umask\s+.+|cd\s+.+)$/;

/**
 * End of the shell word starting at `start`, or -1 when it is unterminated.
 * Assignments are scanned instead of matched with a regex: an unquoted value
 * can itself hold whitespace (`FOO=$(echo hi)`, `FOO=bar\ baz`), and regex
 * alternatives covering that overlap, giving each assignment two parses that
 * a `$` anchor explores 2^k of on a failing chain.
 */
function shellWordEnd(text: string, start: number): number {
  let quote: '"' | "'" | '`' | null = null;
  let depth = 0;
  let expectExpansion = false;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      i += 2;
      expectExpansion = false;
      continue;
    }
    if (depth === 0 && (/\s/.test(ch) || '|&;'.includes(ch))) break;
    if (ch === '$') {
      expectExpansion = true;
    } else if ((ch === '(' || ch === '{') && (expectExpansion || depth > 0)) {
      depth += 1;
      expectExpansion = false;
    } else if ((ch === ')' || ch === '}') && depth > 0) {
      depth -= 1;
      expectExpansion = false;
    } else {
      expectExpansion = false;
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    }
    i += 1;
  }
  if (quote || depth !== 0) return -1;
  return Math.min(i, text.length);
}

/**
 * Length of the leading `NAME=value ` run. An assignment counts only when its
 * value ends at whitespace or the end of the segment, so `A=1|x` keeps its
 * operator rather than being stripped down to `|x`.
 */
function leadingEnvAssignmentsEnd(segment: string): number {
  const nameRe = /[A-Za-z_][A-Za-z0-9_]*=/y;
  let end = 0;
  let i = 0;
  while (i < segment.length) {
    nameRe.lastIndex = i;
    const name = nameRe.exec(segment);
    if (!name) break;
    const valueEnd = shellWordEnd(segment, i + name[0].length);
    if (valueEnd < 0) break;
    if (valueEnd < segment.length && !/\s/.test(segment[valueEnd]!)) break;
    end = valueEnd;
    i = valueEnd;
    while (i < segment.length && /\s/.test(segment[i]!)) i += 1;
  }
  return end;
}

function splitChainedSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | '`' | null = null;
  let substitutionDepth = 0;
  let braceDepth = 0;
  let expectExpansion = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      current += ch;
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        current += line[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      current += ch + line[++i]!;
      expectExpansion = false;
      continue;
    }
    if (ch === '$') {
      current += ch;
      expectExpansion = true;
      continue;
    }
    if (ch === '(') {
      if (expectExpansion || substitutionDepth > 0) {
        substitutionDepth += 1;
      }
      expectExpansion = false;
      current += ch;
      continue;
    }
    if (ch === ')' && substitutionDepth > 0) {
      substitutionDepth -= 1;
      expectExpansion = false;
      current += ch;
      continue;
    }
    if (ch === '{') {
      if (expectExpansion || braceDepth > 0) {
        braceDepth += 1;
      }
      expectExpansion = false;
      current += ch;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      expectExpansion = false;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      expectExpansion = false;
      current += ch;
      continue;
    }
    expectExpansion = false;
    if (substitutionDepth === 0 && braceDepth === 0) {
      if (ch === '&' && line[i + 1] === '&') {
        segments.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';') {
        segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments.filter(Boolean);
}

function hasUnquotedPipeOrBackground(segment: string): boolean {
  let quote: '"' | "'" | '`' | null = null;
  let substitutionDepth = 0;
  let braceDepth = 0;
  let expectExpansion = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < segment.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      i += 1;
      expectExpansion = false;
      continue;
    }
    if (ch === '$') {
      expectExpansion = true;
      continue;
    }
    if (ch === '(') {
      if (expectExpansion || substitutionDepth > 0) substitutionDepth += 1;
      expectExpansion = false;
      continue;
    }
    if (ch === ')' && substitutionDepth > 0) {
      substitutionDepth -= 1;
      expectExpansion = false;
      continue;
    }
    if (ch === '{') {
      if (expectExpansion || braceDepth > 0) braceDepth += 1;
      expectExpansion = false;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      expectExpansion = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      expectExpansion = false;
      continue;
    }
    expectExpansion = false;
    if (substitutionDepth === 0 && braceDepth === 0) {
      if (ch === '|') return true;
      if (ch === '&') {
        const prev = i > 0 ? segment[i - 1] : '';
        const next = i + 1 < segment.length ? segment[i + 1] : '';
        if (prev !== '>' && prev !== '<' && next !== '>') {
          return true;
        }
      }
    }
  }
  return false;
}

function collapseSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const SHELL_CONTROL_KEYWORDS = new Set([
  'for',
  'while',
  'until',
  'if',
  'case',
  'select',
  'function',
  'do',
  'done',
  'then',
  'elif',
  'else',
  'fi',
  'esac',
]);

function hasUnmodeledShellSyntax(line: string): boolean {
  let stripped = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\') {
      i += 2;
      stripped += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      if (quote === "'") {
        const end = line.indexOf("'", j);
        if (end === -1) return true;
        i = end + 1;
      } else {
        let closed = false;
        while (j < line.length) {
          if (quote === '"' && line[j] === '\\') {
            j += 2;
            continue;
          }
          if (
            quote === '"' &&
            (line[j] === '`' ||
              (line[j] === '$' && (line[j + 1] === '(' || line[j + 1] === '{')))
          ) {
            const openBacktick = line[j] === '`';
            const openDelim = openBacktick ? '`' : line[j + 1]!;
            const closeDelim = openBacktick
              ? '`'
              : openDelim === '('
                ? ')'
                : '}';
            let depth = 1;
            let innerQuote: '"' | "'" | '`' | null = null;
            let nestedDoubleQuote = false;
            let k = openBacktick ? j + 1 : j + 2;
            while (k < line.length && depth > 0) {
              const current = line[k]!;
              if (openBacktick) {
                if (current === '\\') {
                  k += 2;
                  continue;
                }
                if (current === '"') nestedDoubleQuote = true;
                if (current === '`') depth -= 1;
                k += 1;
                continue;
              }
              if (innerQuote) {
                if (innerQuote === '"' && current === '\\') {
                  k += 2;
                  continue;
                }
                if (current === '"') nestedDoubleQuote = true;
                if (current === innerQuote) innerQuote = null;
                k += 1;
                continue;
              }
              if (current === '\\') {
                k += 2;
                continue;
              }
              if (current === '"' || current === "'" || current === '`') {
                if (current === '"') nestedDoubleQuote = true;
                innerQuote = current;
                k += 1;
                continue;
              }
              if (current === openDelim) depth += 1;
              else if (current === closeDelim) depth -= 1;
              k += 1;
            }
            if (depth !== 0 || nestedDoubleQuote) return true;
            j = k;
            continue;
          }
          if (line[j] === quote) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (!closed) return true;
        i = j;
      }
      stripped += ' ';
      continue;
    }
    if (ch === '$' && (line[i + 1] === '(' || line[i + 1] === '{')) {
      const openDelim = line[i + 1]!;
      const closeDelim = openDelim === '(' ? ')' : '}';
      let depth = 1;
      let quote: '"' | "'" | '`' | null = null;
      let j = i + 2;
      while (j < line.length && depth > 0) {
        const current = line[j]!;
        if (quote) {
          if (quote === '"' && current === '\\') {
            j += 2;
            continue;
          }
          if (current === quote) quote = null;
          j += 1;
          continue;
        }
        if (current === '\\') {
          j += 2;
          continue;
        }
        if (current === '"' || current === "'" || current === '`') {
          quote = current;
          j += 1;
          continue;
        }
        if (current === openDelim) depth += 1;
        else if (current === closeDelim) depth -= 1;
        j += 1;
      }
      if (depth !== 0) return true;
      i = j;
      stripped += ' ';
      continue;
    }
    stripped += ch;
    i += 1;
  }
  if (/[(){}]/.test(stripped)) return true;
  for (const segment of stripped.split(/(?:&&|\|\||[;|&])/)) {
    const firstWord = segment.trim().split(/\s+/, 1)[0];
    if (firstWord && SHELL_CONTROL_KEYWORDS.has(firstWord)) return true;
  }
  return false;
}

function failClosedShellSummary(source: string): string {
  return collapseSpaces(source.replace(/\\\r?\n/g, ' '));
}

export function formatShellTaskSummary(
  command: string,
  description?: string,
): string {
  const trimmedCommand = command.trim();
  const trimmedDesc = description?.trim() ?? '';
  if (trimmedDesc && trimmedDesc !== trimmedCommand) {
    return collapseSpaces(trimmedDesc);
  }
  const source = trimmedCommand || trimmedDesc;
  if (!source) return '';
  if (/\\\r?\n/.test(source)) return failClosedShellSummary(source);

  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  for (const rawLine of lines) {
    if (hasUnmodeledShellSyntax(rawLine)) {
      return failClosedShellSummary(source);
    }
    const segments = splitChainedSegments(rawLine);
    const meaningful = segments.find(
      (segment) =>
        hasUnquotedPipeOrBackground(segment) ||
        (!LEADING_BOILERPLATE_SEGMENT_RE.test(segment) &&
          leadingEnvAssignmentsEnd(segment) !== segment.length),
    );
    if (!meaningful) continue;
    if (
      segments.length === 1 &&
      !hasUnquotedPipeOrBackground(meaningful) &&
      SHELL_BOILERPLATE_LINE_RE.test(meaningful)
    ) {
      continue;
    }
    const stripped = meaningful
      .slice(leadingEnvAssignmentsEnd(meaningful))
      .trim();
    if (stripped) return collapseSpaces(stripped);
  }

  return collapseSpaces(lines[0] ?? source);
}

export function getComposerTaskTitle(task: ComposerChipTask): string {
  switch (task.kind) {
    case 'shell':
      return formatShellTaskSummary(task.command, task.description) || task.id;
    case 'monitor': {
      const desc = task.description?.trim();
      return desc || formatShellTaskSummary(task.command) || task.id;
    }
    case 'agent': {
      const desc = task.description?.trim();
      return desc || task.label;
    }
    case 'workflow':
      return task.label;
    case 'session':
      return task.daemonLink
        ? `${task.daemonLink} · ${task.label}`
        : task.label;
    case 'remote-run':
      return task.label;
  }
}

export type StoppableComposerTask = Extract<
  DaemonSessionTaskWithWorkflowStatus,
  { kind: 'shell' | 'monitor' | 'agent' | 'workflow' }
>;

export function canStopComposerTask(
  task: ComposerChipTask,
): task is StoppableComposerTask {
  if (task.kind === 'shell' || task.kind === 'monitor') {
    return task.status === 'running';
  }
  if (task.kind === 'agent') {
    return task.status === 'running' || task.status === 'paused';
  }
  if (task.kind === 'workflow') {
    return (
      task.status === 'running' ||
      task.status === 'pausing' ||
      task.status === 'paused'
    );
  }
  return false;
}

export function isBackgroundChipTask(task: ComposerChipTask): boolean {
  if (task.kind === 'monitor') return true;
  if (task.kind === 'shell') return task.isBackgrounded !== false;
  if (task.kind === 'agent')
    return task.isBackgrounded === true && !task.isIdle;
  if (task.kind === 'workflow') return task.isBackgrounded === true;
  return false;
}

export function requiresStopConfirmation(task: ComposerChipTask): boolean {
  return (
    (task.kind === 'agent' || task.kind === 'workflow') &&
    task.isBackgrounded === false
  );
}

export function formatComposerTaskDuration(
  task: ComposerChipTask,
  now: number,
): string | undefined {
  if (task.kind === 'session' || task.kind === 'remote-run') return undefined;
  const moving = task.status === 'running' || task.status === 'pausing';
  if (moving && task.startTime !== undefined) {
    const elapsed = Math.max(task.runtimeMs ?? 0, now - task.startTime);
    return formatRuntime(elapsed);
  }
  if (task.runtimeMs !== undefined) {
    return formatRuntime(task.runtimeMs);
  }
  return undefined;
}

export async function cancelComposerTask(
  actions: Pick<DaemonSessionActions, 'cancelTask'> | undefined,
  task: ComposerChipTask,
  onMutated?: () => void,
): Promise<void> {
  if (!actions?.cancelTask || !canStopComposerTask(task)) return;
  const result = await actions.cancelTask(task.id, task.kind);
  if (!result.cancelled) {
    const reasonValue = (result as { reason?: unknown }).reason;
    const reason = typeof reasonValue === 'string' ? reasonValue.trim() : '';
    if (reason === 'not_running' || reason === 'not_found') onMutated?.();
    throw Object.assign(new Error(reason || 'cancel failed'), {
      code: reason || undefined,
    });
  }
  onMutated?.();
}
