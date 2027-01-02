/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Strip a leading `export const meta = { ... }` declaration from a workflow
 * script. Required because Node's vm script mode rejects ES module syntax.
 *
 * P1 does not use meta semantically; it is removed so that Claude-Code-trained
 * models whose first line is `export const meta = {...}` do not produce a
 * SyntaxError at sandbox parse time.
 *
 * Recognises `//` / `/* *\/` comments and regex literals in addition to
 * string literals (single, double, template). Throws on unbalanced braces
 * instead of returning a truncated string — silently deleting the script
 * body produced the worst-case failure mode (workflow runs, returns
 * undefined, no diagnostic).
 *
 * Template-literal `${...}` substitutions that contain `{` or `}` are not
 * supported — model-authored `meta` should avoid them.
 */
export function stripExportMeta(source: string): string {
  const bounds = findMetaBlockBounds(source);
  if (!bounds) return source;
  return source.slice(0, bounds.exportIdx) + source.slice(bounds.afterMeta);
}

/**
 * Walk past leading whitespace and comments in `source` starting at
 * `from`, and return the resulting offset. Used by `findMetaBlockBounds`
 * to position the meta anchor.
 *
 * Why a walk, not a regex: a single-pass regex that skips leading
 * whitespace, line and block comments in one expression either lets the
 * inner quantifiers compete over trailing whitespace (K+1^N backtrack
 * paths on K-space × N-comment input — a ReDoS vector), or silently
 * extends a leading block comment past the comment terminator that lives
 * inside a template literal (the T33-class false match). A walk consumes
 * characters only from where it stands, so neither hazard is reachable.
 */
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);
const isLineTerminator = (ch: string) => LINE_TERMINATORS.has(ch);

function skipTrivia(source: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (source.startsWith('//', i)) {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i++;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return source.length; // unterminated — let the anchor check fail
      i = end + 2;
      continue;
    }
    return i;
  }
}

function findMetaBlockBounds(source: string): {
  /** Start offset of the `export const meta` match. */
  exportIdx: number;
  /** Offset of the `{` opening the meta object literal. */
  startBrace: number;
  /** Offset of the matching `}` closing the literal (inclusive). */
  endBraceIncl: number;
  /** Offset past meta + any trailing whitespace + optional `;`. */
  afterMeta: number;
} | null {
  // T33 (PR #4732 R4): the meta declaration must be the first
  // non-trivia token of the script. Walk past leading whitespace and
  // comments rather than regex-matching the whole shape — see `skipTrivia`
  // for the rationale. Once we are at the first non-trivia character,
  // the anchor matches `export const meta = {` with whitespace tolerance
  // (any number of spaces/tabs/newlines between the tokens), so:
  //  - A `{` inside a leading comment cannot be confused with the meta
  //    `{` (the brace-walker starts at the `=` after `meta`, not at index 0,
  //    so it never scans characters before `exportIdx`).
  //  - A template literal inside a leading block comment cannot
  //    contribute to a false match: the walk consumes the comment
  //    wholesale, including any `export const meta = {...}` it
  //    contains, then continues.
  const exportIdx = skipTrivia(source, 0);
  // Match the meta anchor at the trivia offset. The walk already skipped
  // leading whitespace and comments, so this is anchored at a single
  // position and cannot extend through a `*/` inside a template
  // literal. Whitespace between `export`/`const`/`meta`/`=`/`{` is
  // tolerated to match the spellings Claude Code accepts.
  const anchor = /^export\s+const\s+meta\s*=\s*\{/.exec(
    source.slice(exportIdx),
  );
  if (!anchor) return null;
  const startBrace = exportIdx + anchor[0].length - 1;
  let depth = 1;
  let i = startBrace + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    const next = source[i + 1];
    // Single-line comment: skip to end-of-line (all four ECMAScript
    // LineTerminators — T16 plus CR, LS, PS).
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i++;
      continue;
    }
    // Block comment: skip to closing `*/` (T16).
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/'))
        i++;
      i += 2;
      continue;
    }
    // Regex literal: skip to matching `/`. We accept the heuristic that a `/`
    // appearing as a value in `{` context is a regex literal, not division
    // — meta objects don't perform arithmetic on properties.
    if (ch === '/' && isRegexContext(source, i)) {
      i++;
      let inClass = false;
      while (
        i < source.length &&
        (inClass || source[i] !== '/') &&
        !isLineTerminator(source[i]!)
      ) {
        if (source[i] === '\\') i += 2;
        else if (source[i] === '[') {
          inClass = true;
          i++;
        } else if (source[i] === ']') {
          inClass = false;
          i++;
        } else {
          i++;
        }
      }
      i++; // skip closing /
      // Skip flags
      while (i < source.length && /[gimsuy]/.test(source[i]!)) i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < source.length && source[i] !== q) {
        if (source[i] === '\\') i++; // skip escaped char
        i++;
      }
      i++; // skip closing quote
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  // T9/T17: refuse to truncate the script when the meta block is unbalanced.
  // Returning `""` previously caused the entire workflow body to vanish
  // silently — the worst possible failure mode.
  if (depth !== 0) {
    throw new Error(
      'unbalanced braces in export const meta declaration — ' +
        'the workflow script cannot be safely stripped. Check the meta block syntax.',
    );
  }
  const endBraceIncl = i - 1;
  // Skip trailing whitespace and an optional semicolon.
  while (i < source.length && /[\s;]/.test(source[i]!)) i++;
  return { exportIdx, startBrace, endBraceIncl, afterMeta: i };
}

/**
 * The `meta` object shape — verbatim from upstream Claude Code 2.1.168.
 * `name` and `description` are mandatory; `whenToUse` and `phases` are
 * optional. Each phase carries a mandatory `title` and optional `detail`
 * / `model`. P4 surfaces this shape on `WorkflowRunOutcome.meta` so
 * `/workflows` listing and the phase-tree UI can read it directly.
 */
export interface WorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/**
 * Strip `export const meta = {...}` from the script AND extract the meta
 * object as a plain host-realm value, ready to surface on `WorkflowRunOutcome`.
 *
 * Implementation:
 *   1. `findMetaBlockBounds` (shared with `stripExportMeta`) locates the
 *      object-literal source range via the brace-walker.
 *   2. `parseWorkflowMetaLiteral` parses that range. Meta is a declaration —
 *      every contract field is a string — so it is parsed, never executed.
 *   3. `validateMeta` copies the contract fields into a fresh host object.
 *
 * Parsing rather than evaluating is what keeps this safe. The literal is
 * model-authored source, so executing it means executing whatever the model
 * wrote, and the ways that can go wrong are open-ended: a loop in a field
 * value, a getter that only spins when the value is read, a proxy trap, a
 * promise reaction that never settles, an allocation large enough to exhaust
 * memory, a dynamic `import()` whose rejection lands on a later tick and takes
 * the host process with it. Bounding each of those in turn is a moving target.
 * A parser has no execution semantics, so none of them can be expressed —
 * there is nothing to time out, sandbox, or isolate.
 *
 * Returns `{ stripped, meta: null }` when no meta declaration is present
 * (callers treat this as "no meta"). Throws when meta is present but
 * malformed: not a pure literal, missing required field, or wrong field type.
 * Error messages for the missing-required-field cases match upstream
 * 2.1.168 verbatim so script authors see one consistent error text.
 */
export function extractAndStripMeta(source: string): {
  stripped: string;
  meta: WorkflowMeta | null;
  inputs?: unknown;
} {
  const bounds = findMetaBlockBounds(source);
  if (!bounds) return { stripped: source, meta: null };

  const metaSource = source.slice(bounds.startBrace, bounds.endBraceIncl + 1);
  const stripped =
    source.slice(0, bounds.exportIdx) + source.slice(bounds.afterMeta);

  let raw: unknown;
  try {
    raw = parseWorkflowMetaLiteral(metaSource);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`invalid meta object literal: ${msg}`);
  }

  const meta = validateMeta(raw);
  const inputs = (raw as Record<string, unknown>)['inputs'];
  return { stripped, meta, ...(inputs !== undefined ? { inputs } : {}) };
}

/** Filename V8 attributes the compiled workflow body to, in errors and stacks. */
const WORKFLOW_SCRIPT_FILENAME = 'workflow.js';

/**
 * Wrap a stripped script body in the async IIFE the vm actually executes.
 *
 * `'use strict'` shares its line with the arrow deliberately. The wrapper
 * already shifts every body line number by one, and putting the directive on
 * its own line would shift them by two — so the directive costs nothing in
 * error legibility. Strict mode matters here because the body is
 * model-authored: in sloppy mode an undeclared assignment silently creates a
 * property on the sandbox global instead of throwing, which turns a typo into
 * state that outlives the statement that made it.
 */
function wrapWorkflowBody(strippedSource: string): string {
  return `(async () => {'use strict';\n${strippedSource}\n})()`;
}

/**
 * Parse `export const meta`, strip it, and compile the remaining body.
 *
 * Exported so the pre-launch gate in `WorkflowRunner.start` and the run itself
 * compile through one function rather than two lookalikes. Throws
 * `extractAndStripMeta`'s errors for a malformed meta literal, V8's
 * `SyntaxError` for a body that does not parse, and
 * `WorkflowUnsupportedSyntaxError` for a body that uses dynamic `import()`.
 * The compile copy masks the meta declaration instead of deleting it so V8's
 * source lines still match the author's original script.
 */
export function compileWorkflowScript(scriptSource: string): {
  script: vm.Script;
  meta: WorkflowMeta | null;
  ast: ReturnType<typeof assertNoDynamicImport>;
} {
  const { stripped, meta } = extractAndStripMeta(scriptSource);
  const bounds = findMetaBlockBounds(scriptSource);
  const compilable = bounds
    ? scriptSource.slice(0, bounds.exportIdx) +
      scriptSource
        .slice(bounds.exportIdx, bounds.afterMeta)
        .replace(/[^\r\n\u2028\u2029]/g, ' ') +
      scriptSource.slice(bounds.afterMeta)
    : stripped;
  const wrapped = wrapWorkflowBody(compilable);
  const script = new vm.Script(wrapped, {
    filename: WORKFLOW_SCRIPT_FILENAME,
  });
  const ast = assertNoDynamicImport(wrapped);
  return { script, meta, ast };
}

/**
 * The error a cancelled run settles with. Named `AbortError` so every
 * `isAbortError` check on the way up classifies it as a cancellation rather
 * than a failure.
 */
function workflowCancelledError(): Error {
  const error = new Error('Workflow run was aborted (cancelled).');
  error.name = 'AbortError';
  return error;
}

/** Longest source line rendered in a compile-failure message. */
const COMPILE_ERROR_LINE_WIDTH = 80;

/**
 * Turn a compile failure into something a script author can act on.
 *
 * V8 already builds the useful part — the offending source line with a caret
 * under the exact column — and puts it at the head of `error.stack`, ahead of
 * the host frames. Reuse it rather than reconstructing a caret from column
 * numbers, then fix the one thing it gets wrong for our purposes: the line
 * number counts the IIFE wrapper, so `workflow.js:2` is the script's line 1.
 *
 * Falls back to the bare message when the stack carries no source frame.
 */
export function describeWorkflowCompileError(
  error: unknown,
  authorLineCount: number,
): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const stack = typeof err.stack === 'string' ? err.stack : '';
  const frame: string[] = [];
  for (const line of stack.split('\n')) {
    if (frame.length >= 3 && /^\s+at\s/.test(line)) break;
    frame.push(line);
  }

  const header = frame[0] ?? '';
  const match = /^.*?:(\d+)$/.exec(header);
  if (frame.length < 3 || !match) {
    return err.message;
  }

  // Undo the wrapper's one-line offset. A later line is on the closing wrapper,
  // so describe the author's incomplete ending instead of naming our token.
  const bodyLine = Number(match[1]) - 1;
  if (bodyLine < 1) return err.message;
  if (bodyLine > authorLineCount) {
    return (
      'The script ends with unmatched or incomplete syntax. Check ' +
      'parentheses, brackets, braces, quotes, and template literals near the end.'
    );
  }

  const rendered = clampSourceFrame(frame[1] ?? '', frame[2] ?? '');
  const tail = frame
    .slice(3)
    .filter((l) => l.trim().length > 0)
    .join('\n');
  return [`line ${bodyLine}`, rendered, tail].filter(Boolean).join('\n');
}

/**
 * The one pre-launch gate both the runner and the hosted daemon's
 * admission arm share instead of keeping lookalike checks: the compile
 * error in the runner's dialect (a `WorkflowUnsupportedSyntaxError`'s own
 * message verbatim, any other compile failure line-indexed) or the
 * determinism description when the script reads a clock or a random
 * source. `suppressSyntaxHint` marks the refusals that are not syntax
 * problems, where the runner's default TypeScript-syntax hint would
 * mislead. A script that passes hands back what the gate already built —
 * its meta and its shape — so no caller compiles or scans it again.
 */
export type WorkflowPreLaunchGate =
  | {
      readonly refusal: {
        readonly detail: string;
        readonly suppressSyntaxHint: boolean;
      };
    }
  | {
      readonly refusal: undefined;
      readonly meta: WorkflowMeta | null;
      readonly shape: WorkflowScriptShape;
    };

export function workflowPreLaunchGate(source: string): WorkflowPreLaunchGate {
  let meta: WorkflowMeta | null;
  try {
    meta = compileWorkflowScript(source).meta;
  } catch (cause) {
    if (cause instanceof WorkflowUnsupportedSyntaxError) {
      return { refusal: { detail: cause.message, suppressSyntaxHint: true } };
    }
    return {
      refusal: {
        detail: describeWorkflowCompileError(
          cause,
          source.split(/\r\n|[\n\r\u2028\u2029]/).length,
        ),
        suppressSyntaxHint: false,
      },
    };
  }
  const shape = scanWorkflowScriptShape(source);
  if (shape.determinismViolations.length > 0) {
    return {
      refusal: {
        detail: describeWorkflowDeterminismViolations(
          shape.determinismViolations,
        ),
        suppressSyntaxHint: true,
      },
    };
  }
  return { refusal: undefined, meta, shape };
}

/**
 * Keep a long source line readable without breaking caret alignment: slide a
 * window over the line and shift the caret by the same amount.
 */
function clampSourceFrame(sourceLine: string, caretLine: string): string {
  if (sourceLine.length <= COMPILE_ERROR_LINE_WIDTH) {
    return `${sourceLine}\n${caretLine}`;
  }
  const caret = /\^+/.exec(caretLine);
  if (!caret) return '';
  const caretCol = caret.index;
  const start = Math.max(
    0,
    Math.min(
      caretCol - Math.floor(COMPILE_ERROR_LINE_WIDTH / 2),
      sourceLine.length - COMPILE_ERROR_LINE_WIDTH,
    ),
  );
  const prefix = start > 0 ? '…' : '';
  const window = sourceLine.slice(start, start + COMPILE_ERROR_LINE_WIDTH);
  const suffix =
    start + COMPILE_ERROR_LINE_WIDTH < sourceLine.length ? '…' : '';
  const visibleCaretStart = Math.max(caretCol, start);
  const visibleCaretEnd = Math.min(
    caretCol + caret[0].length,
    start + COMPILE_ERROR_LINE_WIDTH,
  );
  const shiftedCaret =
    ' '.repeat(prefix.length + visibleCaretStart - start) +
    '^'.repeat(visibleCaretEnd - visibleCaretStart);
  return `${prefix}${window}${suffix}\n${shiftedCaret}`;
}

/**
 * Validate the parsed meta value and copy it into a fresh plain object — the
 * parser returns null-prototype objects, and this is where the contract fields
 * cross over into ordinary ones. Throws on shape violation with the
 * upstream-aligned error message text for the required-field cases.
 *
 * Field rules:
 *   - `name`           required, non-empty string
 *   - `description`    required, non-empty string
 *   - `whenToUse`      optional, string (may be empty)
 *   - `phases`         optional, Array of plain objects with:
 *                        `title`   required, non-empty string
 *                        `detail`  optional, string
 *                        `model`   optional, string
 */
function validateMeta(value: unknown): WorkflowMeta {
  if (value === null || typeof value !== 'object') {
    throw new Error('meta must be an object');
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj['name'] !== 'string' || (obj['name'] as string).length === 0) {
    // Verbatim from upstream Claude Code 2.1.168.
    throw new Error('meta.name must be a non-empty string');
  }
  if (
    typeof obj['description'] !== 'string' ||
    (obj['description'] as string).length === 0
  ) {
    // Verbatim from upstream Claude Code 2.1.168.
    throw new Error('meta.description must be a non-empty string');
  }
  if (obj['whenToUse'] !== undefined && typeof obj['whenToUse'] !== 'string') {
    throw new Error('meta.whenToUse must be a string');
  }
  let phases:
    | Array<{ title: string; detail?: string; model?: string }>
    | undefined;
  if (obj['phases'] !== undefined) {
    if (!Array.isArray(obj['phases'])) {
      throw new Error('meta.phases must be an array');
    }
    phases = [];
    for (const p of obj['phases'] as unknown[]) {
      if (p === null || typeof p !== 'object') {
        throw new Error('meta.phases entries must be objects');
      }
      const ph = p as Record<string, unknown>;
      if (
        typeof ph['title'] !== 'string' ||
        (ph['title'] as string).length === 0
      ) {
        throw new Error('meta.phases[].title must be a non-empty string');
      }
      const phase: { title: string; detail?: string; model?: string } = {
        title: ph['title'] as string,
      };
      if (ph['detail'] !== undefined) {
        if (typeof ph['detail'] !== 'string') {
          throw new Error('meta.phases[].detail must be a string');
        }
        phase.detail = ph['detail'] as string;
      }
      if (ph['model'] !== undefined) {
        if (typeof ph['model'] !== 'string') {
          throw new Error('meta.phases[].model must be a string');
        }
        phase.model = ph['model'] as string;
      }
      phases.push(phase);
    }
  }

  const out: WorkflowMeta = {
    name: obj['name'] as string,
    description: obj['description'] as string,
  };
  if (obj['whenToUse'] !== undefined) {
    out.whenToUse = obj['whenToUse'] as string;
  }
  if (phases !== undefined) {
    out.phases = phases;
  }
  return out;
}

/**
 * Heuristic: a `/` at offset `i` is a regex literal (not division) if the
 * previous non-whitespace character is an operator, opening brace/bracket,
 * comma, colon, or `=` — i.e. positions where a value is expected.
 */
function isRegexContext(source: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(source[j]!)) j--;
  if (j < 0) return true;
  const prev = source[j]!;
  return /[{[(,;:=!&|?+\-*/%^~<>]/.test(prev);
}

import {
  readWorkflowStepId,
  type WorkflowCallTrace,
} from '../workflow-correlation.js';
import * as vm from 'node:vm';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '../../core/reasoning-effort.js';
import {
  canonicalAgentToolName,
  describeAgentToolAllowEntryProblem,
} from './workflow-agent-tools.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import { parseWorkflowMetaLiteral } from './workflow-meta-literal.js';
import { assertNoDynamicImport } from './workflow-script-validation.js';
import { WorkflowUnsupportedSyntaxError } from './workflow-script-validation.js';
import {
  describeWorkflowDeterminismViolations,
  scanWorkflowScriptShape,
  type WorkflowScriptShape,
} from './workflow-script-shape.js';
import type { WorkflowDispatchScheduler } from './workflow-dispatch-scheduler.js';

// Shared with workflow-orchestrator (avoids a duplicate createDebugLogger
// instance with the same 'WORKFLOW' namespace). Re-exported so orchestrator
// imports the same instance — orchestrator already imports from this module,
// so this is the natural direction (the reverse would be a circular dep).
export const debugLogger = createDebugLogger('WORKFLOW');

// Cap log + phase lines to prevent unbounded memory growth from runaway
// model-authored loops.
const MAX_LOG_LINES = 10_000;
const MAX_PHASE_ENTRIES = 10_000;
// Max nesting depth for args; defends against stack-overflow on deeply
// nested model-authored input. Exported so the hosted admission arm
// refuses the same values instead of duplicating the bound.
export const ARGS_MAX_DEPTH = 64;

/**
 * WorkflowAgentOpts — structured options for the `agent()` global.
 *
 * The named fields below are explicitly recognised. P1 throws for unsupported
 * fields (`schema`, `model`, `isolation`, `agentType`) rather than silently
 * dropping them. The runtime allowlist enforced in the vm-realm init script
 * additionally throws on ANY field not in the known set — catching typos
 * like `scema` before they reach dispatch.
 */
export interface WorkflowAgentOpts {
  stepId?: string;
  label?: string;
  phase?: string;
  schema?: object;
  model?: string;
  isolation?: 'worktree' | 'remote';
  agentType?: string;
  /**
   * Pin this agent to an EXISTING, caller-owned git worktree of the current
   * repository — the same contract as `AgentTool`'s `working_dir`, and
   * validated by the same check. The runtime neither creates nor removes the
   * directory; it only rebinds the subagent Config's cwd surfaces, so the
   * agent's file / shell / search tools resolve inside it.
   *
   * `isolation: 'worktree'` is not a substitute and the two are mutually
   * exclusive: isolation CREATES a worktree from the current tree and refuses
   * to run when the parent tree is dirty — which is the opposite of pinning an
   * agent to a directory whose uncommitted state is the whole point (a review
   * worktree, a scratch checkout a prior step provisioned).
   *
   * It is a cwd pin, not a filesystem sandbox: an explicit absolute path can
   * still reach outside it.
   */
  workingDir?: string;
  /**
   * P-stall: per-call stall-watchdog timeout in milliseconds. The dispatch
   * is aborted + retried (up to 3 attempts) after this many ms of no
   * subagent progress (with no tool in flight). Defaults to 180_000 (env
   * override `QWEN_CODE_WORKFLOW_STALL_SECONDS`). `0` disables the watchdog
   * for this call.
   */
  stallMs?: number;
  /**
   * Reasoning effort for this one agent (`low` … `max`). The sandbox accepts
   * the aliases `/effort` accepts and hands the host the canonical tier; the
   * dispatch writes it onto the agent's own content-generator config, never
   * the session's. Part of the resume key.
   */
  effort?: ReasoningEffort;
  /**
   * Tools this agent may not call, on top of the workflow floor. It only
   * narrows: the dispatch unions it with the floor and the agentType's own
   * denies, and refuses an entry that matches no tool. The sandbox hands the
   * host a sorted, de-duplicated list with built-in display names mapped to
   * tool names (and drops an empty one), so order, duplicates and the choice
   * of name never change the resume key.
   */
  disallowedTools?: string[];
  /**
   * The only tools this agent may be declared, as exact tool names. It only
   * narrows: the dispatch bounds it by the agentType's own allowlist and then
   * removes the workflow floor and every deny, so it never brings a tool back.
   * `'*'`, other patterns, a whole MCP server and `exec` are refused, and so is
   * an entry that names no tool. The sandbox hands the host a sorted,
   * de-duplicated list with built-in display names mapped to tool names;
   * any other name is compared as written, so only those two differences leave
   * the resume key unchanged.
   */
  tools?: string[];
  // The index signature exists so TypeScript accepts forward-compat opt names
  // at compile time; the runtime allowlist still rejects unknown names.
  [key: string]: unknown;
}

/**
 * Agent dispatch return type. P1/P2 was `string` (the subagent's final text
 * verbatim). P3 widens to also allow a JSON-serializable object — the
 * validated arguments of the subagent's `structured_output` call when
 * `agent({schema})` is used. Strings remain the no-schema return shape;
 * the sandbox's `agent` wrapper revives object returns into the vm realm
 * per-call so a host-realm prototype escape (T1/T8/T14) cannot ride the
 * structured payload back into a script.
 */
export type WorkflowAgentResult = string | object;

/**
 * P5: budget global API surface. P1 default is throwing stubs (total = null,
 * spent()/remaining() throw). P5 will inject a real tracker.
 */
export interface WorkflowBudget {
  total: number | null;
  spent(): number;
  remaining(): number;
  /**
   * Host-only, never bridged into the script: this run's own agents' output
   * tokens, and the cap that applies to this run alone. The run registry
   * mirrors these, so a run's numbers never include tokens spent outside it
   * when `spent()` measures the whole turn. A budget without them (test
   * doubles) reports `spent()` / `total` instead.
   */
  runSpent?(): number;
  runCap?(): number | null;
}

/**
 * P4b: host-side live-event channel for the orchestrator and sandbox to
 * notify external consumers (typically the `WorkflowRunRegistry`) when
 * a phase boundary or agent dispatch happens, or when the script logs
 * something. Every method is host-realm (called from sandbox closures
 * and `countedDispatch`) — no vm-realm bridge concerns.
 *
 * All methods are no-ops by default — implementations are free to
 * implement only the events they care about.
 *
 * Truncation: `phaseStarted` / `logAppended` are NOT called once the
 * sandbox's internal `MAX_PHASE_ENTRIES` / `MAX_LOG_LINES` cap has
 * been reached, mirroring `getPhases()` / `getLogs()` so a chatty
 * workflow does not flood the registry with thousands of events.
 */
export interface WorkflowOrchestratorEmitter {
  workflowCallUpdated?(call: WorkflowCallTrace): void;
  workflowCallsTruncated?(): void;
  /** Sandbox `phase(title)` was called. */
  phaseStarted?(title: string): void;
  /** Append a log line. A tool timeout also refreshes the live status. */
  logAppended?(line: string, refresh?: boolean): void;
  /** Orchestrator's `countedDispatch` is about to invoke `dispatch(...)`. */
  agentDispatched?(label?: string): void;
  /** `dispatch(...)` settled (success or thrown). `error` set on rejection. */
  agentCompleted?(label?: string, error?: string): void;
  /** A dispatch was issued and joined to the runtime dependency graph. */
  dispatchQueued?(event: {
    stepId?: string;
    workflowCallId?: string;
    id: string;
    label?: string;
    prompt: string;
    dependsOn: string[];
    queuedAt: number;
    cached?: boolean;
  }): void;
  /** A queued dispatch acquired a scheduler slot. */
  dispatchStarted?(id: string, startedAt: number): void;
  /** A dispatch reached a terminal state. */
  dispatchSettled?(id: string, error?: string, endedAt?: number): void;
  /**
   * P5: cumulative `spent` re-snapshot after each successful agent
   * completion. `total` is `null` when no per-run cap is set
   * (`QWEN_CODE_MAX_TOKENS_PER_WORKFLOW` unset). Caller (the
   * `WorkflowTool`) mirrors this into the `WorkflowRunRegistry` so the
   * pill / dialog / detail body surface the live token usage. The
   * orchestrator only fires this when a `budget` was passed to
   * `WorkflowRunRequest.budget`.
   */
  budgetUpdated?(spent: number, total: number | null): void;
  /** A resume ran a journaled call live again; `line` is also sandbox-logged. */
  resumeRespawn?(line: string): void;
}

export interface SandboxOptions {
  /** Value bound to the `args` global inside the script. */
  args: unknown;
  /**
   * The owning run's id. Stamped onto every dispatch rejection that
   * crosses the vm boundary so the adoption-escape hook (see `run()`)
   * attributes a process-level unhandledRejection to THIS run when
   * multiple runs share one process (background runs). Omitted by
   * bare-sandbox tests.
   */
  runId?: string;
  /**
   * Function called by the script's `agent(prompt, opts)` global. Returns the
   * agent's final text, or `null` when that agent failed on its own terms
   * (turn/time cap, model error, stall, or no structured result) —
   * the same value a fan-out slot has always carried for a missing agent.
   * Injected so tests can mock without spawning an LLM.
   */
  dispatch: (
    prompt: string,
    opts: WorkflowAgentOpts,
  ) => Promise<WorkflowAgentResult | null>;
  /**
   * Forward-compatibility injection seams for P2 (parallel / pipeline) and
   * P5 (budget). When omitted the sandbox falls back to throwing stubs.
   */
  parallel?: (thunks: Array<() => Promise<unknown>>) => Promise<unknown[]>;
  pipeline?: (
    items: unknown[],
    ...stages: Array<
      (prev: unknown, item: unknown, idx: number) => Promise<unknown>
    >
  ) => Promise<unknown[]>;
  /**
   * Host-side `workflow(nameOrRef, args)` implementation. When provided, the
   * sandbox exposes the `workflow` global that resolves a saved workflow
   * (by name from `.qwen/workflows/<name>.js`, or by `{scriptPath}`) and runs
   * it as a nested orchestration sharing this run's agent-count cap and token
   * budget. When omitted the sandbox falls back to a throwing stub — this is
   * also how single-level nesting is enforced: the orchestrator injects
   * `workflow` only at the top level, so a nested workflow's sandbox has no
   * `workflow` impl and a second-level `workflow()` call throws.
   */
  workflow?: (
    nameOrRef: string | { scriptPath: string },
    args: unknown,
    stepId?: string,
  ) => Promise<unknown>;
  budget?: WorkflowBudget;
  /**
   * T23 (PR #4732 R2): async wall-clock cap (ms) covering the entire script
   * including awaits. The vm `timeout` option only covers the synchronous
   * portion; once the IIFE yields its first `await`, the watchdog is
   * disarmed and `return new Promise(() => {})` would hang forever.
   *
   * Defaults to 30 minutes, override via `QWEN_CODE_MAX_WORKFLOW_SECONDS`
   * env var, or pass an explicit value here (tests use small values for
   * fast verification).
   *
   * This stays a permanent defense even after P5's `budget` ships:
   * budget caps tokens, but a 0-token hang (`new Promise(() => {})`) only
   * a wall-clock can catch.
   */
  maxWallClockMs?: number;
  /**
   * T40 (PR #4732 R4): completes the R2 wall-clock defense. When the timer
   * fires, the sandbox `abort()`s this controller BEFORE rejecting. The
   * caller threads the same controller's `signal` into the dispatch
   * function (via `createProductionDispatch`) so in-flight subagents see
   * the abort and stop. Without this, the workflow user-side rejects but
   * the subagent keeps burning tokens until its own `max_time_minutes`
   * limit (10 min default).
   *
   * The caller is responsible for cleanup on natural completion (call
   * `abort()` in a `finally` block to cancel any straggler dispatch).
   */
  abortOnTimeout?: AbortController;
  /**
   * P4b: optional host-side event channel. When provided, the sandbox's
   * `safePhase` / `safeLog` closures fire `phaseStarted` / `logAppended`
   * on every accepted entry (after the per-cap truncation guard). The
   * caller (typically `WorkflowTool` via `WorkflowOrchestrator`) wires
   * these into the `WorkflowRunRegistry` so the UI surfaces (pill /
   * dialog / detail body) can re-render without polling `getPhases()`.
   */
  emitter?: WorkflowOrchestratorEmitter;
  /**
   * The run's dispatch scheduler. When provided, the async wall-clock
   * watchdog suspends only while the scheduler is `paused`: by then no
   * dispatch is in flight or being issued, so paused time must neither
   * burn wall-clock budget nor let the timer kill the run mid-pause
   * (resume would then be impossible). During `pausing` the backstop
   * stays armed because an in-flight dispatch is typically still
   * executing real work. Known limitation: an in-flight dispatch parked
   * on a tool approval waits on the user rather than executing, but
   * `pausing` time still burns wall-clock budget until the approval is
   * answered (the watchdog cannot suspend on `pausing` without losing
   * the backstop for genuinely executing dispatches, and `resume()`
   * only works from `paused`).
   *
   * The guarantee covers dispatch-gated code only: script awaits outside
   * a scheduler gate keep executing while paused and are not covered by
   * the wall-clock backstop until resume.
   */
  scheduler?: WorkflowDispatchScheduler;
}

/**
 * T23 (PR #4732 R2): default async wall-clock cap. The wall clock is a
 * 0-token-hang backstop, NOT a precise cost cap: it bounds patterns like an
 * in-script `await new Promise(() => {})` that the vm timeout cannot reach.
 * For genuine cost control, use the env-overridable per-run cap
 * (`QWEN_CODE_MAX_WORKFLOW_AGENTS`) and concurrency window
 * (`QWEN_CODE_MAX_WORKFLOW_CONCURRENCY`). 30 minutes is set generously
 * enough that typical workflows never see it but a hang doesn't waste
 * operator hours; raise via `QWEN_CODE_MAX_WORKFLOW_SECONDS` for long
 * legitimate fan-outs (1000 agents × 10-min subagent cap ÷ default
 * concurrency would already exceed 30 min).
 */
const DEFAULT_MAX_WALL_CLOCK_MS = 30 * 60 * 1000;

/**
 * How long the script's synchronous code may run before its first `await`
 * returns control. Exported so the authoring reference's statement of it is
 * pinned to this value.
 */
export const WORKFLOW_SYNC_EVALUATION_TIMEOUT_MS = 30_000;

/**
 * Most entries each list of one `parallel()` or `pipeline()` call may hold:
 * the thunks, the items, and the stages are each bounded separately. A longer
 * list rejects the whole call; it is never truncated. Exported so the
 * authoring reference's statement of it is pinned to this value.
 */
export const WORKFLOW_BATCH_LIMIT = 4096;

/** The rejection message for a `parallel()` / `pipeline()` list over the limit. */
export function describeOversizedBatch(list: string, length: number): string {
  return (
    `${list}: ${length} entries, over the limit of ` +
    `${WORKFLOW_BATCH_LIMIT} per call. Nothing in this call ran. Split the ` +
    `input into batches of at most ${WORKFLOW_BATCH_LIMIT}, await each ` +
    'batch in turn, and concatenate the results in order.'
  );
}

function resolveMaxWallClockMs(opts: SandboxOptions): number {
  if (typeof opts.maxWallClockMs === 'number' && opts.maxWallClockMs > 0) {
    return opts.maxWallClockMs;
  }
  const envSec = Number(process.env['QWEN_CODE_MAX_WORKFLOW_SECONDS']);
  if (Number.isFinite(envSec) && envSec > 0) return envSec * 1000;
  return DEFAULT_MAX_WALL_CLOCK_MS;
}

/**
 * Async wall-clock watchdog whose budget only accrues while armed.
 * `pause()` clears the timer and banks the unconsumed remainder;
 * `resume()` re-arms with that remainder — so pause/resume cycles
 * neither extend the total active-time budget nor lose any of it.
 */
class WallClockWatchdog {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private remainingMs: number;
  private armedAt = 0;
  private paused = false;
  private stopped = false;

  constructor(
    budgetMs: number,
    private readonly onFire: () => void,
  ) {
    this.remainingMs = budgetMs;
    this.arm();
  }

  pause(): void {
    if (this.stopped || this.paused || this.timer === undefined) return;
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    // The deadline is a setTimeout (libuv's monotonic loop clock), so the
    // elapsed-armed-time deduction must measure with the monotonic clock
    // too: Date.now() diverges on system suspend and any NTP / manual
    // clock step, corrupting the banked remainder in both directions.
    this.remainingMs = Math.max(
      0,
      this.remainingMs - (performance.now() - this.armedAt),
    );
  }

  resume(): void {
    if (this.stopped || !this.paused) return;
    this.paused = false;
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.armedAt = performance.now();
    this.timer = setTimeout(() => {
      this.stopped = true;
      this.timer = undefined;
      this.onFire();
    }, this.remainingMs);
    // Don't keep the event loop alive on Node — if the run resolves
    // quickly, the timer will be stopped in finally; this guards against
    // edge cases where the caller drops the promise.
    this.timer.unref?.();
  }
}

export interface WorkflowSandbox {
  /**
   * Execute the user-authored script source. The script is wrapped as an async
   * IIFE so it may use top-level `await` and `return`. Returns the script's
   * top-level return value.
   *
   * `export const meta = {...}` is extracted before parsing and exposed via
   * `getMeta()` — the script body sees the meta-stripped source.
   */
  run(scriptSource: string): Promise<unknown>;
  /** Phase titles announced by the script in order. */
  getPhases(): string[];
  /** Log lines emitted by the script in order. */
  getLogs(): string[];
  /** Merge a nested workflow log into the parent buffer without re-emitting. */
  appendLog(line: string): void;
  /**
   * The script's `export const meta = {...}` declaration, validated and
   * extracted before the script body runs. `null` when the script omits
   * the declaration. Throws (during `run`) when the declaration is
   * present but malformed.
   */
  getMeta(): WorkflowMeta | null;
}

/**
 * Validate `args` without mutating it. Throws on functions, BigInts, circular
 * references, and nesting beyond `ARGS_MAX_DEPTH`. The actual sandbox `args`
 * global is built INSIDE the vm context via `JSON.parse` so it inherits
 * vm-realm prototypes — this validation just gates what we hand to JSON
 * stringification.
 */
function validateArgs(
  val: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (depth > ARGS_MAX_DEPTH) {
    throw new Error(
      `WorkflowSandbox: args exceeded max nesting depth of ${ARGS_MAX_DEPTH}`,
    );
  }
  if (val === null) return;
  const t = typeof val;
  if (t === 'function') {
    throw new Error(
      'WorkflowSandbox: args must be JSON-serializable (functions are not allowed).',
    );
  }
  if (t === 'bigint') {
    throw new Error(
      'WorkflowSandbox: args must be JSON-serializable (BigInt is not allowed — pass as string).',
    );
  }
  if (t !== 'object') return;
  const obj = val as object;
  if (seen.has(obj)) {
    throw new Error(
      'WorkflowSandbox: args must be JSON-serializable (circular reference detected).',
    );
  }
  seen.add(obj);
  if (Array.isArray(val)) {
    for (const item of val) validateArgs(item, depth + 1, seen);
  } else {
    for (const v of Object.values(val as Record<string, unknown>)) {
      validateArgs(v, depth + 1, seen);
    }
  }
}

export function createWorkflowSandbox(opts: SandboxOptions): WorkflowSandbox {
  const phases: string[] = [];
  const logs: string[] = [];

  const emitLog = (line: string): void => {
    try {
      opts.emitter?.logAppended?.(line);
    } catch (e) {
      debugLogger.warn('emitter.logAppended threw:', e);
    }
  };

  const safeLog = (msg: unknown, notify = true): void => {
    if (logs.length < MAX_LOG_LINES) {
      const line = String(msg);
      logs.push(line);
      // P4b: emit to host-side subscriber (registry). Defensive try/catch
      // because a subscriber error must not interrupt script execution
      // — the script body has no business knowing about UI plumbing.
      if (notify) emitLog(line);
    } else if (logs.length === MAX_LOG_LINES) {
      const line = `[workflow log truncated at ${MAX_LOG_LINES} lines]`;
      logs.push(line);
      if (notify) emitLog(line);
    }
  };

  const safePhase = (title: string): void => {
    if (phases.length < MAX_PHASE_ENTRIES) {
      // Normalize before collapse/push/emit so the sandbox list and the
      // registry mirror (same rule at its boundary) compare the same value:
      // titles colliding only after ANSI/control stripping or the 200-char
      // cap previously diverged the two phase surfaces of the same run.
      const t = stripAnsiAndControl(String(title)).slice(0, 200) || 'phase';
      // R7 (wenshao): collapse consecutive identical titles so the
      // sandbox is the single source of truth for the phase list.
      // Without this, `outcome.phases` (terminal `returnDisplay` JSON)
      // carried duplicates while `entry.phases` on the registry
      // (live UI / `/workflows` detail) was deduped by the registry's
      // own `onPhaseStarted` collapse — the same run showed different
      // phase counts in the terminal output vs the live UI. The
      // `agent({phase})` wrapper already dedups (see the `__b.lastPhase()`
      // check); this brings the bare `phase()` global into the same
      // contract.
      if (phases[phases.length - 1] === t) return;
      phases.push(t);
      // P4b: emit to host-side subscriber. Same defensive try/catch as
      // safeLog — subscriber errors must not bubble into the script.
      try {
        opts.emitter?.phaseStarted?.(t);
      } catch (e) {
        debugLogger.warn('emitter.phaseStarted threw:', e);
      }
    } else if (phases.length === MAX_PHASE_ENTRIES) {
      phases.push(
        `[workflow phases truncated at ${MAX_PHASE_ENTRIES} entries]`,
      );
    }
  };

  // FIX-Round1-T6: validate args structure (functions/BigInt/circular/depth)
  // before serialising. Without this, `JSON.stringify({fn: () => {}})` silently
  // drops the function key.
  if (opts.args !== undefined) validateArgs(opts.args);
  const argsJson = opts.args === undefined ? null : JSON.stringify(opts.args);

  // Unconsumed-rejection mirror bookkeeping (see `observeDispatch` in the
  // init script below). The verdict is deferred to run settlement: an entry
  // recorded at rejection-settlement time is cleared if the script still
  // consumes the promise afterwards (a delayed `await` / `.catch`), and
  // only still-uncleared entries are flushed into the run log in `run()`'s
  // `finally`. A rejection whose root the script attached a rejection
  // handler to anywhere in the chain is never mirrored — the script had a
  // chance to surface it itself. Keys are opaque ids; the bridge contract
  // only allows primitives across, so the vm side passes ids and strings.
  //
  // All four are reset at the top of `run()`: the bookkeeping is per-run,
  // and latching it for the sandbox's lifetime would let a second `run()`
  // on the same sandbox bypass the deferred-verdict design entirely (every
  // rejection would take the post-settlement immediate-mirror path).
  // Per-root mirror state. rejectionHandled: the script attached a
  // visible rejection handler — the strongest "never mirror" marker.
  // adoptedOut: a native adoption attach (await / Promise.resolve / a
  // returned thenable) consumed the root; the rejection's fate then
  // rides the (unobserved) adopting promise, so the flush defers
  // forwarded sibling entries to the adopting chain — handled there
  // they need no signal, forgotten there the escape hook provides one.
  const unconsumedRoots = new Map<
    number,
    { rejectionHandled: boolean; adoptedOut: boolean }
  >();
  interface UnconsumedRejectionEntry {
    rootId: number;
    isRoot: boolean;
    dispatchFailed: boolean;
    msg: string;
  }
  const unconsumedRejections = new Map<number, UnconsumedRejectionEntry>();
  let nextUnconsumedId = 1;
  let unconsumedSettled = false;
  // Per-run dedupe keys (rootId + msg) shared by the flush and the
  // adoption-escape hook in run(): one failed dispatch fanned out into
  // N unconsumed branches is one failure and must surface as exactly
  // one log line, whichever surface reports it first (R11-11).
  let mirroredEscapeKeys = new Set<string>();

  // Precise attribution: 'dispatch failed' only when the root dispatch
  // itself rejected (marked at the vm boundary), '(result not consumed)'
  // only when the root was never attached to.
  const unconsumedRejectionLine = (rec: UnconsumedRejectionEntry): string => {
    if (rec.dispatchFailed) {
      return rec.isRoot
        ? 'dispatch failed (result not consumed): ' + rec.msg
        : 'dispatch failed (rejection not handled): ' + rec.msg;
    }
    // The root WAS attached to in every shape that reaches this branch
    // (a derived node exists only because the root was attached), so
    // '(result not consumed)' contradicts the attribution contract —
    // '(rejection not handled)' matches the sibling non-root branch.
    return 'script handler failed (rejection not handled): ' + rec.msg;
  };

  // FIX-Round1-T1/T8/T14: build EVERY sandbox global inside the vm-realm
  // via the init script below. Host-realm objects (Promises returned by host
  // async functions, Error objects thrown by host code) leak the host Function
  // constructor through their prototype chains:
  //   `agent("x").constructor.constructor("return process")()` (T8, success path)
  //   `try { throw new Error } catch(e) { e.constructor.constructor(...)() }` (T1)
  // The fix is to NEVER expose a host object across the vm boundary. Instead
  // we expose a primitive bridge (functions and strings) on globalThis,
  // delete it as the first init action, and have the init script build vm-realm
  // wrappers that internally call the bridge but only return / throw vm-realm
  // values.
  const bridge = {
    argsJson,
    pushPhase: safePhase,
    pushLog: safeLog,
    lastPhase: () => phases[phases.length - 1],
    hostAgent: (
      prompt: string,
      agentOpts: WorkflowAgentOpts,
      stepId: unknown,
    ) => {
      const validatedStepId = readWorkflowStepId(stepId);
      const hostOpts = { ...agentOpts };
      delete hostOpts.stepId;
      if (validatedStepId !== undefined) hostOpts.stepId = validatedStepId;
      return opts.dispatch(prompt, hostOpts);
    },
    // Effort tiers are resolved host-side so the sandbox accepts exactly the
    // aliases `/effort` does without a second copy of the alias table. Takes
    // and returns primitives only.
    normalizeEffort: (raw: unknown): string | null =>
      typeof raw === 'string' ? (normalizeReasoningEffort(raw) ?? null) : null,
    effortTiers: REASONING_EFFORT_TIERS.join(', '),
    // A built-in tool named by its display name or a legacy alias becomes its
    // tool name, so both spellings share one resume key; any other entry comes
    // back as given for the host to judge. Used for both disallowedTools and
    // tools. Primitives only.
    canonicalToolName: (raw: unknown): string | null =>
      typeof raw === 'string' ? canonicalAgentToolName(raw) : null,
    // Why a tools entry cannot name a tool to allow (a pattern, a whole MCP
    // server, exec), already stripped of control characters, or null.
    // Primitives only.
    toolAllowEntryProblem: (raw: unknown): string | null => {
      if (typeof raw !== 'string') return null;
      const problem = describeAgentToolAllowEntryProblem(raw);
      return problem === null ? null : stripAnsiAndControl(problem);
    },
    // JSON.stringify escapes only C0: strip DEL / C1 (incl. NEL) from a
    // script-controlled echo so it cannot fragment a rejection message.
    sanitizeForMessage: (raw: unknown): string =>
      typeof raw === 'string' ? stripAnsiAndControl(raw) : '',
    // PR #4947 R2 T7 (qwen-code-ci-bot): host-side log hook for reviveInRealm's
    // catch path. Mirrors the rejection-logging in settleToNullArray so an
    // operator running with debug logging can distinguish "thunk rejected"
    // (settleToNullArray.warn) from "thunk resolved to a non-JSON-serializable
    // value" (this warn). Receives only primitive strings/numbers — the bridge
    // contract forbids host objects crossing back to the script.
    logRevivalFailure: (idx: number, reason: string): void => {
      debugLogger.warn(
        `Workflow result revival failed at index ${idx}: ${reason}; ` +
          `slot set to null (non-JSON-serializable thunk return).`,
      );
    },
    // --- Unconsumed-rejection mirror bookkeeping ---
    wfRegisterRoot: (): number => {
      const id = nextUnconsumedId++;
      unconsumedRoots.set(id, { rejectionHandled: false, adoptedOut: false });
      return id;
    },
    wfMarkRejectionHandled: (rootId: number): void => {
      const root = unconsumedRoots.get(rootId);
      if (root) root.rejectionHandled = true;
    },
    wfIsRootHandled: (rootId: number): boolean =>
      unconsumedRoots.get(rootId)?.rejectionHandled === true,
    wfMarkAdopted: (rootId: number): void => {
      const root = unconsumedRoots.get(rootId);
      if (root) root.adoptedOut = true;
    },
    runId: opts.runId ?? '',
    wfReportUnconsumed: (
      rootId: number,
      isRoot: boolean,
      dispatchFailed: boolean,
      msg: string,
    ): number => {
      if (unconsumedSettled) {
        // Post-settlement rejection: the script can no longer consume it
        // (the run's finally already flushed), so mirror it immediately.
        const rec: UnconsumedRejectionEntry = {
          rootId,
          isRoot,
          dispatchFailed,
          msg,
        };
        const rootState = unconsumedRoots.get(rootId);
        if (
          !rootState?.rejectionHandled &&
          !(dispatchFailed && rootState?.adoptedOut)
        ) {
          safeLog(unconsumedRejectionLine(rec));
        }
        return 0;
      }
      const id = nextUnconsumedId++;
      unconsumedRejections.set(id, { rootId, isRoot, dispatchFailed, msg });
      return id;
    },
    wfClearUnconsumed: (id: number): void => {
      unconsumedRejections.delete(id);
    },
    // R10-1: teardown discrimination cannot key on the error name alone.
    // The dominant in-flight cancellation path (controller.abort() →
    // subagent returns terminateMode=CANCELLED → runSingleDispatch throws
    // a PLAIN Error) never produces an 'AbortError', so the mirror would
    // log a spurious dispatch failure for a correctly-cancelled run. Once
    // the run's abort signal has fired, the run is already settling as
    // cancelled / timed-out — every rejection still crossing the boundary
    // is teardown noise regardless of its shape.
    isRunAborted: (): boolean => opts.abortOnTimeout?.signal.aborted === true,
    // The truthy flags distinguish "injected" from "default stub" inside the
    // init script without leaking the host function itself when not used.
    hasParallel: !!opts.parallel,
    hasPipeline: !!opts.pipeline,
    hasWorkflow: !!opts.workflow,
    hasBudget: !!opts.budget,
    hostParallel: opts.parallel,
    hostPipeline: opts.pipeline,
    batchLimit: WORKFLOW_BATCH_LIMIT,
    describeOversizedBatch,
    hostWorkflow: (
      ref: string | { scriptPath: string },
      args: unknown,
      stepId: unknown,
    ) => {
      const validated = readWorkflowStepId(stepId);
      return validated === undefined
        ? opts.workflow!(ref, args)
        : opts.workflow!(ref, args, validated);
    },
    budgetTotal: opts.budget ? opts.budget.total : null,
    hostBudgetSpent: opts.budget ? opts.budget.spent.bind(opts.budget) : null,
    hostBudgetRemaining: opts.budget
      ? opts.budget.remaining.bind(opts.budget)
      : null,
  };

  // T22 (PR #4732 R2): sever the host Object.prototype on both the
  // bridge AND the sandboxGlobals container. Without this,
  // `globalThis.constructor.constructor("return process")()` inside the
  // sandbox reaches the host Object → host Function → host process,
  // bypassing every other vm-realm hardening measure in this file.
  // PoC confirmed leak prior to fix; regression covered by
  // "globalThis.constructor cannot reach host process".
  Object.setPrototypeOf(bridge, null);
  const sandboxGlobals: { __workflowBridge: typeof bridge } = Object.assign(
    Object.create(null) as { __workflowBridge: typeof bridge },
    { __workflowBridge: bridge },
  );
  const ctx = vm.createContext(sandboxGlobals);

  // FIX-D + FIX-Round1: build Math, Date, args, all async/sync globals,
  // and the console object entirely inside the vm-realm. After this init
  // script completes, `globalThis.__workflowBridge` is deleted so the user
  // script cannot reach it.
  vm.runInContext(
    `(() => {
      const __b = globalThis.__workflowBridge;
      delete globalThis.__workflowBridge;

      // --- Math (vm-realm, random throws) ---
      const realMath = Math;
      const safeMath = Object.create(null);
      for (const k of Object.getOwnPropertyNames(realMath)) {
        if (k === 'random' || k === 'constructor') continue;
        safeMath[k] = realMath[k];
      }
      safeMath.random = () => {
        throw new Error(
          'Math.random() is unavailable in workflow scripts (breaks resume). ' +
          'For N independent samples, include the index in the agent label or prompt.'
        );
      };
      globalThis.Math = safeMath;

      // --- Date (vm-realm function that throws on any access) ---
      const dateMsg = 'Date.now() / new Date() are unavailable in workflow ' +
        'scripts (breaks resume). Stamp results after the workflow returns, ' +
        'or pass timestamps via args.';
      const safeDate = function Date() { throw new Error(dateMsg); };
      safeDate.now = () => { throw new Error(dateMsg); };
      safeDate.UTC = () => { throw new Error(dateMsg); };
      safeDate.parse = () => { throw new Error(dateMsg); };
      Object.setPrototypeOf(safeDate, null);
      Object.defineProperty(safeDate, 'constructor', {
        value: undefined, writable: false, configurable: false,
      });
      globalThis.Date = safeDate;

      // --- args (parsed via vm-realm JSON → vm-realm objects/arrays) ---
      // FIX-Round1-T2: vm-realm arrays keep their vm-realm Array.prototype,
      // so for...of, .map, .forEach, spread, destructuring all work — and
      // their inherited methods' constructors are vm-realm Function, which
      // cannot reach host process.
      globalThis.args = __b.argsJson === null ? undefined : JSON.parse(__b.argsJson);

      // --- Wrap a host async function so it returns a vm-realm Promise ---
      // FIX-Round1-T1/T8/T14: success and failure both cross the boundary
      // as vm-realm values: resolve with the host's value (a primitive
      // string for dispatch; vm-realm arrays for parallel/pipeline because
      // those wrappers will produce vm-realm results); reject with a
      // freshly-constructed vm-realm Error so e.constructor.constructor
      // stays in the vm realm.
      // Dispatch promises are ObservedPromise instances (a vm-realm
      // Promise subclass). Its then override marks the result consumed
      // and re-attaches the teardown observer to the derived promise, so
      // script-derived chains (agent(...).then(...), await, and the
      // ELEMENTS of static-combinator aggregates — everything that
      // funnels through then) stay observed at every depth. The
      // AGGREGATES of Promise.all/race/any are built by the native
      // statics and never pass through the observed then, so those
      // statics are wrapped explicitly below (observeAggregate).
      // Without this, a correctly-cancelled run holding a pending derived
      // chain fired a process-level unhandledRejection even though the
      // bare dispatch promise was observed.
      //
      // Unconsumed rejections of an observed node are recorded through
      // the bridge and mirrored into the run log at run settlement (a
      // later consumption clears the record first) — a dispatch refused
      // at the entry gate (budget / agent cap) or failing mid-run reaches
      // no other surface, so without the mirror the failure leaves no
      // log, alarm, or telemetry.
      function mapDispatchError(hostErr) {
        var msg;
        try {
          msg = (hostErr && hostErr.message != null)
            ? String(hostErr.message)
            : String(hostErr);
        } catch (e) {
          msg = '[unserializable rejection value]';
        }
        const vmErr = new Error(msg);
        // Teardown discrimination at the host boundary — before the error
        // is flattened into a vm-realm Error. Two shapes count as
        // teardown: an error NAMED 'AbortError' (the scheduler's
        // abortError() DOMException), and ANY rejection that crosses
        // after the run's abort signal has fired — the dominant
        // cancellation path rejects with a plain Error ('did not complete
        // (terminate mode: CANCELLED).'), which a name-only match would
        // mirror as a spurious dispatch failure on a correctly-cancelled
        // run. Matching the name here (rather than the message text)
        // still suppresses teardown noise without swallowing genuine
        // failures whose message merely contains 'aborted' (e.g. a
        // network-layer 'connection aborted by peer').
        var isAbort = false;
        try {
          isAbort = !!(hostErr && hostErr.name === 'AbortError');
        } catch (e) {
          isAbort = false;
        }
        if (isAbort || __b.isRunAborted()) vmErr.__wfAbort = true;
        var isRunFailure = false;
        try {
          isRunFailure = !!(hostErr && (
            hostErr.__wfRunFailure === true ||
            hostErr.name === 'WorkflowBudgetExceededError' ||
            hostErr.name === 'WorkflowAgentCapExceededError'
          ));
        } catch (e) {
          isRunFailure = false;
        }
        if (isRunFailure) vmErr.__wfRunFailure = true;
        vmErr.__wfDispatchFailed = true;
        return vmErr;
      }
      function readFlag(value, name) {
        try {
          return !!(value && value[name]);
        } catch (e) {
          return false;
        }
      }
      function observeDispatch(promise) {
        // Direct native-then call: routing through ObservedPromise.then
        // would mark the promise consumed and recurse the observer. The
        // observer body must be exception-safe on ANY rejection value:
        // a script handler can throw an exotic value (a message getter
        // that throws, a Proxy with throwing traps), and an observer
        // killed mid-body would turn the very rejection it watches into
        // a process-level unhandledRejection — the exact failure class
        // the observer exists to remove.
        Promise.prototype.then.call(promise, undefined, function (err) {
          if (promise.__wfConsumed) return;
          // R11-30: also suppress on the run-level abort state, not just
          // the rejection's own marker — a wrapped Promise.any aggregate
          // rejects with a natively built AggregateError that carries
          // neither marker, so teardown rejections of a correctly-
          // cancelled run would still be mirrored when it is unconsumed.
          if (readFlag(err, '__wfAbort') || __b.isRunAborted()) return;
          var dispatchFailed = readFlag(err, '__wfDispatchFailed');
          var errors = null;
          try {
            if (err && Array.isArray(err.errors)) errors = err.errors;
          } catch (e) {
            errors = null;
          }
          if (!dispatchFailed && errors) {
            // R11-4: Promise.any rejects with a fresh vm-realm
            // AggregateError carrying no flags; the element errors are
            // reachable on .errors with their markers preserved. Derive
            // the attribution from the causes instead of blaming the
            // script for a dispatch failure.
            for (var i = 0; i < errors.length; i++) {
              if (readFlag(errors[i], '__wfDispatchFailed')) {
                dispatchFailed = true;
                break;
              }
            }
          }
          // R11-15: cross-root suppression — aggregate roots track
          // rejectionHandled independently of their elements' roots, so
          // a forwarded dispatch failure whose originating element root
          // the script already handled must not mirror from the
          // aggregate. The element rootId is stamped in vmAsync;
          // Promise.all/race forward the element's own reason,
          // Promise.any surfaces them on .errors.
          try {
            var sourceIds = [];
            if (err && err.__wfRootId) {
              sourceIds.push(err.__wfRootId);
            } else if (errors) {
              for (var j = 0; j < errors.length; j++) {
                if (errors[j] && errors[j].__wfRootId) {
                  sourceIds.push(errors[j].__wfRootId);
                }
              }
            }
            for (var k = 0; k < sourceIds.length; k++) {
              if (
                sourceIds[k] !== promise.__wfRootId &&
                __b.wfIsRootHandled(sourceIds[k])
              ) {
                return;
              }
            }
          } catch (e) {
            // A throwing exotic value must not kill the observer; fall
            // through and mirror conservatively.
          }
          var msg;
          try {
            msg = String(err && err.message != null ? err.message : err);
          } catch (e) {
            msg = '[unserializable rejection value]';
          }
          promise.__wfUnconsumedId = __b.wfReportUnconsumed(
            promise.__wfRootId,
            promise.__wfIsRoot === true,
            dispatchFailed,
            msg,
          );
        });
      }
      // R11-3: await / Promise.resolve / returning a thenable from a
      // handler adopts an ObservedPromise through this then with the
      // adopting promise's capability (resolve, reject) pair — native
      // functions, indistinguishable from real handlers by arity. They
      // are detected by the native toString signature. Adoption
      // CONSUMES the result (a delayed adoption clears a recorded
      // verdict exactly like a delayed await) but is NOT a rejection
      // handler: the rejection transfers into the adopting promise —
      // typically an async wrapper's implicit promise, which is a plain
      // vm-realm Promise the mirror cannot observe. Marking adoption as
      // handling would silently disarm the mirror for the forgotten-
      // await failure class; the run-level escape hook in the host
      // surfaces those escapes instead. Bound script functions also
      // stringify as native code; misreading one as adoption only
      // forgoes the rejectionHandled marking, never native semantics.
      function isAdoptionAttach(handler) {
        try {
          return (
            typeof handler === 'function' &&
            Function.prototype.toString
              .call(handler)
              .indexOf('[native code]') !== -1
          );
        } catch (e) {
          return false;
        }
      }
      class ObservedPromise extends Promise {
        then(onFulfilled, onRejected) {
          // R11-26: introspect the handler BEFORE any state mutation.
          // The read is guarded because a script-supplied handler can
          // be exotic (a revoked Proxy wrapping a function, a throwing
          // accessor) — an unguarded read made .then() throw
          // synchronously, something native then never does, leaving
          // the promise marked consumed with no handler attached.
          var rethrows = false;
          try {
            rethrows = !!(onRejected && onRejected.__wfRethrows);
          } catch (e) {
            rethrows = false;
          }
          this.__wfConsumed = true;
          // An attached rejection handler means the script can surface the
          // root rejection itself; the mirror stays silent for it. The
          // finally override below routes through this then with marked
          // rethrow combinators — those re-raise the rejection instead of
          // handling it, so they must NOT set the flag (marking them
          // handled would silently drop a fire-and-forget
          // agent(...).finally(...) failure). Adoption attaches count
          // as consumption only, never handling (see isAdoptionAttach):
          // they mark adoptedOut so forwarded sibling entries defer to
          // the adopting chain / escape hook instead of mirroring.
          if (isAdoptionAttach(onRejected)) {
            __b.wfMarkAdopted(this.__wfRootId);
          } else if (typeof onRejected === 'function' && !rethrows) {
            __b.wfMarkRejectionHandled(this.__wfRootId);
          }
          // A delayed consumption clears a verdict recorded at
          // rejection-settlement time, so a late-but-real await is not
          // misreported as unconsumed.
          if (this.__wfUnconsumedId !== undefined) {
            __b.wfClearUnconsumed(this.__wfUnconsumedId);
            this.__wfUnconsumedId = undefined;
          }
          const derived = super.then(onFulfilled, onRejected);
          derived.__wfRootId = this.__wfRootId;
          observeDispatch(derived);
          return derived;
        }
        finally(onFinally) {
          // Native Promise.prototype.finally calls the observed then with
          // two function combinators, indistinguishable there from a real
          // then(f, g) — which would mark the root rejection handled even
          // though finally rethrows it. Implement finally through the
          // observed then with an explicitly-marked rethrow combinator so
          // the mirror stays armed for finally-only chains.
          if (typeof onFinally !== 'function') {
            return this.then(undefined, undefined);
          }
          const onRethrow = function (err) {
            return Promise.resolve(onFinally()).then(function () {
              throw err;
            });
          };
          onRethrow.__wfRethrows = true;
          return this.then(
            function (value) {
              return Promise.resolve(onFinally()).then(function () {
                return value;
              });
            },
            onRethrow,
          );
        }
      }
      // --- Static combinators: observe the aggregate promise ---
      // Promise.all/race/any build their aggregate via the native static;
      // it never passes through the observed then, so a fire-and-forget
      // aggregate holding a failed dispatch would escape the run-log
      // mirror. While the run is live the host's adoption-escape hook
      // (R11-3) still catches and mirrors the process-level
      // unhandledRejection — a round-14 A/B confirmed that hook, not
      // this wrap, is the live-run backstop — but only with the coarse
      // '(rejection not handled)' wording, and once the run's hook is
      // detached nothing in the sandbox catches the escape. R14-A:
      // wrapping the statics gives each aggregate its own observer, so
      // consumption tracking works through the aggregate's own observed
      // then (await / .catch / .then marks it handled) and the mirror
      // itself classifies the rejection; the elements still funnel
      // through the then override via the native static's internal
      // attach, so they stay marked consumed.
      function observeAggregate(nativeAggregate) {
        const rootId = __b.wfRegisterRoot();
        const observed = new ObservedPromise(function (resolve, reject) {
          Promise.prototype.then.call(nativeAggregate, resolve, reject);
        });
        observed.__wfRootId = rootId;
        observed.__wfIsRoot = true;
        observeDispatch(observed);
        return observed;
      }
      const nativePromiseAll = Promise.all;
      const nativePromiseRace = Promise.race;
      const nativePromiseAny = Promise.any;
      // R11-16: a static called on a script-defined Promise subclass
      // must honor the species contract and return a subclass instance,
      // so non-default receivers bypass observation (their elements
      // still funnel through the observed then, and a fire-and-forget
      // dispatch failure escaping such an aggregate is still caught by
      // the host's adoption-escape hook via its stamped markers).
      Promise.all = function (items) {
        if (this !== Promise) return nativePromiseAll.call(this, items);
        return observeAggregate(nativePromiseAll.call(this, items));
      };
      Promise.race = function (items) {
        if (this !== Promise) return nativePromiseRace.call(this, items);
        return observeAggregate(nativePromiseRace.call(this, items));
      };
      Promise.any = function (items) {
        if (this !== Promise) return nativePromiseAny.call(this, items);
        return observeAggregate(nativePromiseAny.call(this, items));
      };
      function vmAsync(hostFn) {
        return function (...vmArgs) {
          const rootId = __b.wfRegisterRoot();
          const p = new ObservedPromise(function (resolve, reject) {
            function rejectMapped(hostErr) {
              const vmErr = mapDispatchError(hostErr);
              // Stamp the originating root and run BEFORE the error can
              // be forwarded into aggregate promises: the observer's
              // cross-root suppression (R11-15) reads __wfRootId and
              // the host's adoption-escape hook (R11-3) attributes by
              // __wfRunId.
              try {
                vmErr.__wfRootId = rootId;
                vmErr.__wfRunId = __b.runId;
              } catch (e) {}
              reject(vmErr);
            }
            try {
              const hostPromise = hostFn.apply(null, vmArgs);
              hostPromise.then(
                function (value) { resolve(value); },
                rejectMapped
              );
            } catch (hostErr) {
              rejectMapped(hostErr);
            }
          });
          p.__wfRootId = rootId;
          p.__wfIsRoot = true;
          observeDispatch(p);
          return p;
        };
      }

      // --- phase / log ---
      globalThis.phase = function phase(title) {
        __b.pushPhase(String(title));
      };
      globalThis.log = function log(msg) {
        __b.pushLog(msg);
      };

      // --- console (object with hardened methods, all in vm-realm) ---
      const safeConsole = Object.create(null);
      safeConsole.log = function () {
        const parts = [];
        for (let i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
        __b.pushLog(parts.join(' '));
      };
      safeConsole.warn = safeConsole.log;
      safeConsole.error = safeConsole.log;
      globalThis.console = safeConsole;

      // --- agent (with runtime allowlist + named throws, all vm-realm) ---
      // FIX-Round1-T13: throw on any opts key not in the allowlist — catches
      // typos like { scema: ... } that previously slipped through the
      // [key:string]: unknown index signature.
      const KNOWN_AGENT_OPTS = ['stepId', 'label', 'phase', 'schema', 'model', 'effort', 'isolation', 'agentType', 'stallMs', 'workingDir', 'disallowedTools', 'tools'];
      globalThis.agent = vmAsync(function (prompt, agentOpts) {
        agentOpts = agentOpts || {};
        const keys = Object.keys(agentOpts);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (KNOWN_AGENT_OPTS.indexOf(k) === -1) {
            throw new Error(
              "agent({" + k + "}): unknown option. " +
              "Known options are: " + KNOWN_AGENT_OPTS.join(', ') + "."
            );
          }
        }
        // P3: schema + model + agentType + isolation are all wired through
        // createProductionDispatch → SubagentManager.createAgentHeadless.
        // The dispatch surfaces descriptive errors for "agent type not found",
        // "isolation:'remote' is not available in this build", parent-dirty
        // refuse, worktree creation failures, schemas refused before dispatch,
        // and structured_output contract violations (no valid result after
        // the failed submissions it names).
        if (
          agentOpts.isolation !== undefined &&
          agentOpts.isolation !== 'worktree' &&
          agentOpts.isolation !== 'remote'
        ) {
          throw new Error(
            "agent({isolation: '" + agentOpts.isolation + "'}): unknown isolation mode. " +
            "Known modes are: 'worktree', 'remote'."
          );
        }
        // NOTE: this init script is a host-side template literal — no
        // backticks anywhere below, in code or comments.
        //
        // A non-number stallMs is silently dropped downstream and the
        // default watchdog applies, contradicting "0 disables the watchdog"
        // — refuse it loudly like the other option gates.
        if (agentOpts.stallMs !== undefined && (typeof agentOpts.stallMs !== 'number' || !Number.isFinite(agentOpts.stallMs))) {
          throw new Error("agent({stallMs}): must be a finite number of milliseconds (0 disables the watchdog).");
        }
        // workingDir pins the agent to a worktree the CALLER already owns;
        // isolation creates and reaps one. Asking for both is a contradiction
        // about who owns the directory's lifetime, so name it here rather than
        // silently letting one win.
        if (agentOpts.workingDir !== undefined) {
          if (typeof agentOpts.workingDir !== 'string' || agentOpts.workingDir.trim().length === 0) {
            throw new Error(
              "agent({workingDir}): must be a non-empty string naming an existing " +
              "git worktree of this repository."
            );
          }
          if (agentOpts.isolation !== undefined) {
            throw new Error(
              "agent({workingDir, isolation}): incompatible options. workingDir " +
              "pins the agent to a worktree you already own; isolation creates " +
              "a fresh one and removes it afterwards. Pass one."
            );
          }
        }
        // SECURITY (P3 R2 self-review): user-script-controlled agentOpts
        // cross the vm/host boundary verbatim via vmAsync's hostFn.apply.
        // A Proxy / inherited-getter / non-plain object in agentOpts.schema
        // would let host-side code (SyntheticOutputTool constructor + AJV
        // compile) trigger user-controlled trap handlers that execute with
        // the host realm's full surface. Revive agentOpts through JSON
        // round-trip BEFORE crossing so the host only ever sees vm-realm
        // plain objects with vm-realm prototypes. Same mechanism that
        // makes args + parallel/pipeline results safe.
        var safeOpts;
        try {
          safeOpts = JSON.parse(JSON.stringify(agentOpts));
        } catch (e) {
          throw new Error(
            "agent() opts contain a non-JSON-serializable value: " +
            String(e && e.message != null ? e.message : e)
          );
        }
        // effort, disallowedTools and tools are validated on the REVIVED
        // copy: that is the object the host dispatch and the resume key see,
        // so a getter cannot show one value here and hand another to the
        // dispatch. All three are normalized in place (an effort alias becomes
        // its tier; a tool list has built-in display names mapped to tool
        // names and is sorted and de-duplicated) so equivalent spellings share
        // one resume key.
        if (safeOpts.effort !== undefined) {
          var tier = __b.normalizeEffort(safeOpts.effort);
          if (tier === null) {
            throw new Error(
              "agent({effort}): unknown effort tier " + __b.sanitizeForMessage(JSON.stringify(safeOpts.effort)) + ". " +
              "Known tiers are: " + __b.effortTiers + "."
            );
          }
          safeOpts.effort = tier;
        }
        if (safeOpts.disallowedTools !== undefined) {
          var denied = safeOpts.disallowedTools;
          if (
            !Array.isArray(denied) ||
            denied.some(function (name) {
              return typeof name !== 'string' || name.length === 0 || name !== name.trim();
            })
          ) {
            throw new Error(
              "agent({disallowedTools}): must be an array of non-empty tool-name strings " +
              "without surrounding whitespace, e.g. ['run_shell_command', 'write_file']."
            );
          }
          var uniqueDenied = [];
          for (var d = 0; d < denied.length; d++) {
            var deniedName = __b.canonicalToolName(denied[d]);
            if (uniqueDenied.indexOf(deniedName) === -1) uniqueDenied.push(deniedName);
          }
          uniqueDenied.sort();
          if (uniqueDenied.length === 0) {
            delete safeOpts.disallowedTools;
          } else {
            safeOpts.disallowedTools = uniqueDenied;
          }
        }
        // An empty allowlist would leave the agent nothing to call, so unlike
        // an empty deny list it is refused rather than dropped.
        if (safeOpts.tools !== undefined) {
          var allowed = safeOpts.tools;
          if (
            !Array.isArray(allowed) ||
            allowed.length === 0 ||
            allowed.some(function (name) {
              return typeof name !== 'string' || name.length === 0 || name !== name.trim();
            })
          ) {
            throw new Error(
              "agent({tools}): must be a non-empty array of tool-name strings " +
              "without surrounding whitespace, e.g. ['run_shell_command', 'read_file']. " +
              "Omit tools to keep every tool."
            );
          }
          var uniqueAllowed = [];
          for (var a = 0; a < allowed.length; a++) {
            var problem = __b.toolAllowEntryProblem(allowed[a]);
            if (problem !== null) {
              throw new Error("agent({tools}): " + problem);
            }
            var allowedName = __b.canonicalToolName(allowed[a]);
            if (uniqueAllowed.indexOf(allowedName) === -1) uniqueAllowed.push(allowedName);
          }
          uniqueAllowed.sort();
          safeOpts.tools = uniqueAllowed;
        }
        // The phase is recorded only once every option gate above has passed,
        // so a call its options rejected leaves no phase that dispatched
        // nothing.
        if (typeof agentOpts.phase === 'string' && agentOpts.phase.length > 0) {
          if (__b.lastPhase() !== agentOpts.phase) {
            __b.pushPhase(agentOpts.phase);
          }
        }
        // SECURITY (PR #4947 R1 wenshao, extended for P3): vmAsync's resolve
        // path is verbatim (no re-wrap of resolved values). Host-realm
        // strings cross the boundary harmlessly because primitives have no
        // prototype identity. But P3's schema-mode dispatch returns the
        // validated structured_output args as a host-realm OBJECT --
        // handing that to the script reopens the T1/T8/T14 escape:
        // result.constructor.constructor("return process")() would walk
        // the host Object.prototype chain to the host Function
        // constructor. Per-call JSON revival inside this vm runInContext
        // block makes the returned object carry vm-realm prototypes (same
        // mechanism as parallel/pipeline reviveInRealm and the args
        // global revival). The fallback to null on a non-serializable
        // resolve mirrors the errors-as-data convention parallel/pipeline
        // already use for individual slot failures.
        // R3 review (wenshao T3 [Suggestion]): the null fallback below is
        // a SECURITY backstop, not a contract path. In schema mode the
        // host return is the validated args of a structured_output tool
        // call -- LLM tool_call payloads are always JSON-serializable
        // (the model sends them through the OpenAI tool-call protocol
        // which serializes through JSON itself) and SyntheticOutputTool's
        // AJV validation runs over the parsed JSON, so a non-serializable
        // host return is unreachable in production schema mode. The
        // sentinel preserves the errors-as-data convention parallel /
        // pipeline already use for individual slot failures, and stays as
        // residual defense for any future dispatch path whose return
        // value isn't a tool_call payload. logRevivalFailure surfaces
        // the actionable detail (slot 0 + the error string) to operators
        // so a real trigger in production isn't silent.
        return __b.hostAgent(prompt, safeOpts, safeOpts.stepId).then(function (value) {
          if (value === null || typeof value !== 'object') {
            return value;
          }
          try {
            return JSON.parse(JSON.stringify(value));
          } catch (e) {
            __b.logRevivalFailure(0, String(e && e.message != null ? e.message : e));
            return null;
          }
        });
      });

      // --- parallel / pipeline ---
      // SECURITY (PR #4732 P2): the host impl resolves with a HOST-realm array.
      // vmAsync's resolve path is verbatim (it does NOT re-wrap resolved
      // values), so handing that host array to the script would reopen the
      // T1/T8/T14 escape: result.constructor.constructor('return process')()
      // walks the host Array.prototype chain to the host Function constructor.
      // We revive the array INSIDE the vm realm with JSON.parse(JSON.stringify)
      // -- the same mechanism that makes the args global safe (see the args
      // revival above) -- so the value the script sees has vm-realm prototypes
      // whose constructors can't reach host process. Agent results are JSON
      // strings (and null slots), so the round-trip is lossless for P2.
      //
      // EAD-1 (P2 self-review): revive PER-ELEMENT, not the whole array in one
      // JSON.stringify. A single slot whose VALUE is non-serializable (a thunk
      // that returns a BigInt or a circular object) must become null at its
      // index -- it must NOT throw on the whole array and destroy every sibling
      // result, which would defeat errors-as-data for return values. The outer
      // [] is built in-realm here, so the result keeps vm-realm prototypes.
      //
      // SECURITY (PR #4947 R1 wenshao): reviveInRealm MUST remain inside this
      // vm init runInContext block. JSON, Array, Object here are vm-realm
      // globals; extracting this function to a host-side utility (e.g. a
      // shared utils/jsonRevive.ts) would resolve those references against
      // the HOST realm, silently reopening the T1/T8/T14 escape that the
      // revival is designed to prevent. The textual identity to a host-side
      // util is exactly the trap.
      function reviveInRealm(hostArr) {
        const out = [];
        for (let i = 0; i < hostArr.length; i++) {
          try {
            out[i] = JSON.parse(JSON.stringify(hostArr[i]));
          } catch (e) {
            // Cross to host realm for debug logging. The bridge function
            // accepts only primitive strings/numbers; the error message is
            // coerced to a String here so no vm-realm Error object crosses.
            __b.logRevivalFailure(i, String(e?.message ?? e));
            out[i] = null;
          }
        }
        return out;
      }
      if (__b.hasParallel) {
        const callParallel = vmAsync(function (thunks) {
          return __b.hostParallel(thunks);
        });
        globalThis.parallel = function parallel(thunks) {
          return callParallel(thunks).then(reviveInRealm);
        };
      } else {
        globalThis.parallel = function parallel() {
          return new Promise(function (_, reject) {
            reject(new Error(
              'parallel() is unavailable: this sandbox was created without a ' +
              'parallel implementation. The orchestrator injects one; a bare ' +
              'sandbox has no concurrent-dispatch capability.'
            ));
          });
        };
      }
      if (__b.hasPipeline) {
        const callPipeline = vmAsync(function (items) {
          // Refuse before copying an oversized stage list; the host checks
          // the final list again.
          if (arguments.length - 1 > __b.batchLimit) {
            throw new Error(
              __b.describeOversizedBatch('pipeline() stages', arguments.length - 1)
            );
          }
          const stages = [];
          for (let i = 1; i < arguments.length; i++) stages.push(arguments[i]);
          return __b.hostPipeline.apply(null, [items].concat(stages));
        });
        globalThis.pipeline = function pipeline() {
          return callPipeline.apply(null, arguments).then(reviveInRealm);
        };
      } else {
        globalThis.pipeline = function pipeline() {
          return new Promise(function (_, reject) {
            reject(new Error(
              'pipeline() is unavailable: this sandbox was created without a ' +
              'pipeline implementation. The orchestrator injects one; a bare ' +
              'sandbox has no staggered multi-stage capability.'
            ));
          });
        };
      }
      // --- workflow (nested, single-level) ---
      // Mirrors agent(): args cross vm→host verbatim (safe direction), the
      // single result is revived back into the vm realm via JSON round-trip
      // (same T1/T8/T14 escape defense as agent / parallel / pipeline). The
      // host impl resolves a saved workflow and runs it sharing this run's
      // agent-count cap + token budget. When __b.hasWorkflow is false, the
      // sandbox is either bare (no resolver wired) OR is itself a nested
      // workflow — in both cases workflow() must throw, which is how the
      // single-level nesting limit is enforced (a nested sandbox is created
      // without a workflow impl, so its workflow() lands in the else branch).
      if (__b.hasWorkflow) {
        const callWorkflow = vmAsync(function (nameOrRef, wfArgs, wfOpts) {
          if (wfOpts !== undefined && (wfOpts === null || typeof wfOpts !== 'object' || Array.isArray(wfOpts) || Object.keys(wfOpts).some(function (key) { return key !== 'stepId'; }))) {
            throw new Error('workflow() options must be an object containing only stepId.');
          }
          const stepId = wfOpts === undefined ? undefined : wfOpts.stepId;
          // Sanitize args through a JSON round-trip BEFORE crossing so the
          // host only ever sees vm-realm plain objects (same defense as
          // agent()'s safeOpts). nameOrRef may be a string or {scriptPath}.
          var safeRef;
          var safeArgs;
          try {
            safeRef = nameOrRef === undefined
              ? undefined
              : JSON.parse(JSON.stringify(nameOrRef));
            safeArgs = wfArgs === undefined
              ? undefined
              : JSON.parse(JSON.stringify(wfArgs));
          } catch (e) {
            throw new Error(
              'workflow() received a non-JSON-serializable argument: ' +
              String(e && e.message != null ? e.message : e)
            );
          }
          return __b.hostWorkflow(safeRef, safeArgs, stepId).then(function (value) {
            if (value === null || typeof value !== 'object') {
              return value;
            }
            try {
              return JSON.parse(JSON.stringify(value));
            } catch (e) {
              __b.logRevivalFailure(0, String(e && e.message != null ? e.message : e));
              return null;
            }
          });
        });
        globalThis.workflow = function workflow(nameOrRef, wfArgs, wfOpts) {
          return callWorkflow(nameOrRef, wfArgs, wfOpts);
        };
      } else {
        globalThis.workflow = function workflow() {
          return new Promise(function (_, reject) {
            reject(new Error(
              "workflow() is unavailable here. Either this sandbox was created " +
              "without a saved-workflow resolver, or this script is already " +
              "running as a nested workflow — workflow() nesting is limited to " +
              "a single level (a workflow cannot call another workflow that " +
              "itself calls workflow())."
            ));
          });
        };
      }

      // --- budget ---
      const safeBudget = Object.create(null);
      Object.defineProperty(safeBudget, 'total', {
        value: __b.budgetTotal,
        writable: false, configurable: false,
      });
      if (__b.hasBudget) {
        Object.defineProperty(safeBudget, 'spent', {
          value: function spent() { return __b.hostBudgetSpent(); },
          writable: false, configurable: false,
        });
        Object.defineProperty(safeBudget, 'remaining', {
          value: function remaining() { return __b.hostBudgetRemaining(); },
          writable: false, configurable: false,
        });
      } else {
        Object.defineProperty(safeBudget, 'spent', {
          value: function spent() {
            throw new Error(
              'budget.spent() is not supported in P1. Token tracking is scheduled for P5.'
            );
          },
          writable: false, configurable: false,
        });
        Object.defineProperty(safeBudget, 'remaining', {
          value: function remaining() {
            throw new Error(
              'budget.remaining() is not supported in P1. Token tracking is scheduled for P5.'
            );
          },
          writable: false, configurable: false,
        });
      }
      globalThis.budget = safeBudget;
    })();`,
    ctx,
    { filename: 'workflow-sandbox-init.js' },
  );

  const maxWallClockMs = resolveMaxWallClockMs(opts);

  // Flush still-unconsumed rejection entries into the run log. Called from
  // `run()`'s finally: the one-macrotask yield lets rejection observers
  // queued behind the script's settlement microtasks land before the
  // verdict. When no dispatch root was ever registered the yield is skipped
  // — dispatch-free runs keep their settlement free of timer dependencies
  // (load-bearing for fake-timer tests of the wall-clock backstop).
  const flushUnconsumedRejections = async (): Promise<void> => {
    unconsumedSettled = true;
    if (nextUnconsumedId === 1) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    for (const rec of unconsumedRejections.values()) {
      // Contract: a rejection whose root the script attached a
      // rejection handler to anywhere in the chain is never mirrored —
      // regardless of attribution (R11-14). A forwarded dispatch
      // rejection whose root was adopted out defers to the adopting
      // chain too (see unconsumedRoots): handled there it needs no
      // signal, forgotten there the escape hook provides it, deduped
      // by the shared key below.
      const rootState = unconsumedRoots.get(rec.rootId);
      if (rootState?.rejectionHandled) {
        continue;
      }
      if (rec.dispatchFailed && rootState?.adoptedOut) {
        continue;
      }
      const key = rec.rootId + '\u0000' + rec.msg;
      if (mirroredEscapeKeys.has(key)) continue;
      mirroredEscapeKeys.add(key);
      safeLog(unconsumedRejectionLine(rec));
    }
    // Clear after flushing so a subsequent flush (a reused sandbox's next
    // run) does not re-log entries this run already reported.
    unconsumedRejections.clear();
  };

  // R11-3: adoption (await / Promise.resolve / returning a thenable
  // from a handler) forwards a root rejection into the adopting
  // promise — typically an async wrapper's implicit promise, a plain
  // vm-realm Promise the mirror cannot observe. When the script never
  // handles that promise, Node fires a process-level
  // 'unhandledRejection' carrying the marked vm-realm error; this hook
  // mirrors those escapes into the run log while the run is live, so a
  // forgotten dispatch failure no longer loses its only log / alarm /
  // telemetry surface. Roots whose rejection the script handled stay
  // silent here too (the contract keys on the root, same as the flush).
  // The hook is installed per run() and matches only this run's stamped
  // rejections, so concurrent runs don't log into each other. Known
  // limits: a rejection landing after this run's flush (a fire-and-
  // forget dispatch outliving the run) escapes as before, and the event
  // itself cannot be cancelled from inside the sandbox — a host with
  // its own unhandledRejection listener still observes it.
  const hookRunId = opts.runId ?? '';
  const adoptionEscapeHook = (
    reason: unknown,
    _promise: Promise<unknown>,
  ): void => {
    try {
      if (!reason || typeof reason !== 'object') return;
      const marked = reason as {
        __wfDispatchFailed?: unknown;
        __wfRunId?: unknown;
        __wfRootId?: unknown;
        message?: unknown;
      };
      if (marked.__wfDispatchFailed !== true) return;
      if (String(marked.__wfRunId ?? '') !== hookRunId) return;
      const rootId =
        typeof marked.__wfRootId === 'number' ? marked.__wfRootId : undefined;
      if (
        rootId !== undefined &&
        unconsumedRoots.get(rootId)?.rejectionHandled
      ) {
        return;
      }
      let msg: string;
      try {
        msg = marked.message != null ? String(marked.message) : String(reason);
      } catch {
        msg = '[unserializable rejection value]';
      }
      const key = String(rootId ?? '') + '\u0000' + msg;
      if (mirroredEscapeKeys.has(key)) return;
      mirroredEscapeKeys.add(key);
      safeLog('dispatch failed (rejection not handled): ' + msg);
    } catch (e) {
      debugLogger.warn('adoptionEscapeHook failed:', e);
    }
  };

  let extractedMeta: WorkflowMeta | null = null;
  return {
    async run(scriptSource: string): Promise<unknown> {
      // R10-7: the unconsumed-rejection bookkeeping is per-run. Reset it
      // here (not just in flush) so a second run() on the same sandbox
      // starts from the same clean slate as a fresh sandbox — otherwise
      // the first run's flush latches unconsumedSettled for the sandbox's
      // lifetime and every later rejection takes the immediate-mirror
      // path, bypassing the deferred verdict.
      unconsumedSettled = false;
      unconsumedRoots.clear();
      unconsumedRejections.clear();
      nextUnconsumedId = 1;
      mirroredEscapeKeys = new Set();

      let watchdog: WallClockWatchdog | undefined;
      let stopWatchingState: (() => void) | undefined;
      let rearmWatchdogOnAbort: (() => void) | undefined;
      let settleOnAbort: (() => void) | undefined;
      let wallClockFired = false;
      process.on('unhandledRejection', adoptionEscapeHook);
      try {
        // P4: extract `export const meta = {...}` once before the body runs.
        // The stripped source is what the vm executes; the meta object is
        // surfaced via `getMeta()` after the run (or after a malformed-meta
        // throw, in which case the caller's catch block sees a clear error).
        //
        // Compilation goes through the same exported helper the pre-launch
        // gate calls. Sharing the function is the whole point: a gate that
        // compiled the script even slightly differently from the run would
        // wave through something that then fails after the run is registered,
        // which is the failure the gate exists to prevent.
        const { script, meta } = compileWorkflowScript(scriptSource);
        extractedMeta = meta;
        // A run cancelled before its script started must not start it: the
        // registry pre-registers the run and shares this controller, so a
        // user cancel can land before `run()` is entered.
        if (opts.abortOnTimeout?.signal.aborted) {
          throw workflowCancelledError();
        }
        // 30s sync wall-clock cap inside vm — covers `while(true){}` style
        // synchronous loops only. Once the IIFE hits its first `await`,
        // `runInContext` returns and this timer is disarmed.
        const runOpts: vm.RunningScriptOptions = {
          timeout: WORKFLOW_SYNC_EVALUATION_TIMEOUT_MS,
        };
        const result = script.runInContext(ctx, runOpts) as Promise<unknown>;

        // T23 (PR #4732 R2): async wall-clock cap covers everything past the
        // first await — `return new Promise(() => {})`, async infinite loops,
        // hung network calls — none of which the vm timeout or future P5
        // budget can stop (a 0-token hang spends no budget). Permanent
        // defense-in-depth; default 30 min, env-tunable.
        const timeoutPromise = new Promise<never>((_, reject) => {
          watchdog = new WallClockWatchdog(maxWallClockMs, () => {
            // T40 (PR #4732 R4): abort linked controller BEFORE rejecting so
            // in-flight subagents see the cancellation and stop. Order
            // matters: rejecting first then aborting would race the
            // caller's finally block. The abort arm below must let this
            // abort through untouched — a timeout is not a cancellation,
            // and it has to be reported as the timeout it is.
            wallClockFired = true;
            opts.abortOnTimeout?.abort();
            reject(
              new Error(
                `Workflow execution exceeded ${maxWallClockMs} ms of active time (paused time is not counted). ` +
                  'Override via SandboxOptions.maxWallClockMs or QWEN_CODE_MAX_WORKFLOW_SECONDS env var.',
              ),
            );
          });
        });
        // Pause-aware watchdog: suspend only while the scheduler is
        // `paused` — once truly idle, the run must neither burn budget it
        // will need after resume nor be killed mid-pause (resume would
        // then be impossible). During `pausing` the backstop stays armed:
        // an in-flight dispatch is typically still executing real work.
        // Known edge: an in-flight dispatch parked on a tool approval
        // waits on the user, not on real work, yet still burns budget
        // until it is answered — see the `scheduler` option docs.
        // Note the suspension assumes the script is idle while paused
        // (blocked at a dispatch gate); ungated script awaits still run
        // and are not covered by the backstop until resume. Once the run
        // is aborted the watchdog must stay armed: a draining in-flight
        // dispatch can still land a `pausing` → `paused` transition after
        // the abort, and re-suspending would orphan a hung script.
        const aborted = (): boolean =>
          opts.abortOnTimeout?.signal.aborted === true;
        stopWatchingState = opts.scheduler?.onStateChange(({ state }) => {
          if (state === 'paused' && !aborted()) watchdog?.pause();
          else watchdog?.resume();
        });
        // A nested sandbox created while the scheduler is ALREADY `paused`
        // never receives a `paused` transition (the subscription only sees
        // future transitions), so seed the current state — otherwise the
        // watchdog stays armed and kills the nested run mid-pause.
        if (opts.scheduler?.snapshot().state === 'paused' && !aborted()) {
          watchdog?.pause();
        }
        // Belt to the abort arm's braces below: `registry.cancel()` aborts
        // this controller, but `abortPending()` emits no state transition,
        // so a pause-suspended watchdog would otherwise stay suspended.
        // Re-arm it with the banked remainder so the wall clock keeps
        // bounding the run independently of the abort arm.
        rearmWatchdogOnAbort = (): void => watchdog?.resume();
        opts.abortOnTimeout?.signal.addEventListener(
          'abort',
          rearmWatchdogOnAbort,
          { once: true },
        );
        // Cancellation settles the run now, not when the wall clock runs
        // out. Without this arm a script that is not currently blocked on a
        // dispatch — sitting in ungated `await`s, or simply hung — keeps the
        // run open until the banked remainder of the clock expires, and the
        // user watches a cancelled run refuse to end. The script's own
        // promise is left to settle by itself: its dispatches see the
        // aborted signal and reject, so its `finally` blocks still run, and
        // `Promise.race` keeps a handler attached so that later rejection
        // is never an unhandled one.
        const abortPromise = new Promise<never>((_, reject) => {
          const signal = opts.abortOnTimeout?.signal;
          if (!signal) return;
          settleOnAbort = (): void => {
            // The watchdog aborts the controller itself on the way to
            // rejecting with the timeout; that abort is not a cancellation.
            if (!wallClockFired) reject(workflowCancelledError());
          };
          signal.addEventListener('abort', settleOnAbort, { once: true });
        });
        return await Promise.race([result, timeoutPromise, abortPromise]);
      } finally {
        if (rearmWatchdogOnAbort) {
          opts.abortOnTimeout?.signal.removeEventListener(
            'abort',
            rearmWatchdogOnAbort,
          );
        }
        if (settleOnAbort) {
          opts.abortOnTimeout?.signal.removeEventListener(
            'abort',
            settleOnAbort,
          );
        }
        stopWatchingState?.();
        watchdog?.stop();
        // R11-10: the flush shares the finally that wraps the ENTIRE
        // run body, so a synchronous throw before the race — most
        // notably runInContext's 30s sync vm timeout, which precedes
        // it — still surfaces already-queued mirror entries instead of
        // discarding them with the per-run sandbox.
        await flushUnconsumedRejections();
        process.off('unhandledRejection', adoptionEscapeHook);
      }
    },
    getPhases: () => [...phases],
    getLogs: () => [...logs],
    appendLog: (line: string) => safeLog(line, false),
    getMeta: () => extractedMeta,
  };
}
