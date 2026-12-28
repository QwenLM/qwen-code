/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import {
  DEFAULT_SUB_SESSION_QUERY_TIMEOUT_MS,
  MAX_SUB_SESSION_QUERY_TASK_IDS,
  MAX_SUB_SESSION_QUERY_TIMEOUT_MS,
  MAX_SUB_SESSION_TASK_ID_CHARS,
} from './sub-session-constants.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';

type ListParams = Record<string, never>;
interface WaitParams {
  taskIds: string[];
  mode?: 'all' | 'any';
  timeoutMs?: number;
}

/**
 * Cap on one wait's serialized JSON body, under the scheduler's default
 * 25,000-unit truncation threshold; a smaller configured threshold wins. The
 * daemon caps each cached result at 8000 UTF-16 units and a wait may name 20
 * tasks, so the raw payload can reach ~160k — past that threshold, where the
 * gate would replace the JSON with an envelope the model cannot parse. This
 * tool therefore sizes its own body: it measures the metadata the daemon adds,
 * then shares what is left across the results, shortest first, so a long result
 * keeps the room the short ones do not need. Sizes are measured in the form
 * JSON emits them, where escaping expands quotes and control characters, and a
 * shortened result keeps a tail-heavy head-and-tail split and is marked
 * `resultTruncated`. Metadata is not bounded here: when a cut would erase an
 * answer rather than shorten it, nothing is cut and the scheduler's gate owns
 * the body's size.
 */
const WAIT_BODY_BUDGET_CHARS = 24_000;

/** `,"resultTruncated":true`, reserved for every result that may be cut. */
const TRUNCATION_MARKER_CHARS = ',"resultTruncated":true'.length;

/** Length of `text` as JSON emits it, without the surrounding quotes. */
function jsonTextLength(text: string): number {
  return JSON.stringify(text).length - 2;
}

/** Sits between the kept head and tail, charged against the same budget. */
const RESULT_TRUNCATION_SEPARATOR = '\n...[truncated]...\n';

/** Shorten `text` to `limit` emitted units, keeping its start or its end. */
function clampEmitted(text: string, limit: number, keepEnd: boolean): string {
  if (limit <= 0) return '';
  let count = Math.min(text.length, limit);
  const part = () =>
    keepEnd ? text.slice(text.length - count) : text.slice(0, count);
  let emitted = jsonTextLength(part());
  while (count > 0 && emitted > limit) {
    count = Math.floor((count * limit) / emitted);
    emitted = jsonTextLength(part());
  }
  const kept = part();
  if (!kept) return '';
  // The cut can land inside a surrogate pair; drop the orphaned half.
  const edge = keepEnd ? kept.charCodeAt(0) : kept.charCodeAt(kept.length - 1);
  const orphaned = keepEnd
    ? edge >= 0xdc00 && edge <= 0xdfff
    : edge >= 0xd800 && edge <= 0xdbff;
  if (!orphaned) return kept;
  return keepEnd ? kept.slice(1) : kept.slice(0, -1);
}

/**
 * A result is the child's final answer, so its ending is what answers the
 * question. Keep a tail-heavy head-and-tail split — the same 1/5 : 4/5 ratio
 * the repo's other model-facing truncators use — rather than dropping every
 * ending. With no room for the separator, keep the end alone.
 *
 * This preserves the ending of the text the daemon cached, which is itself
 * head-cut at 8000 UTF-16 units: an answer longer than that has already lost
 * its conclusion upstream, and no cut here can bring it back.
 */
function clampResult(text: string, limit: number): string {
  if (jsonTextLength(text) <= limit) return text;
  const room = limit - jsonTextLength(RESULT_TRUNCATION_SEPARATOR);
  if (room <= 0) return clampEmitted(text, limit, true);
  const head = Math.floor(room / 5);
  return (
    clampEmitted(text, head, false) +
    RESULT_TRUNCATION_SEPARATOR +
    clampEmitted(text, room - head, true)
  );
}

/**
 * Bound a wait's body so its JSON stays parseable and inside the budget, or
 * return it whole when no cut can be afforded without erasing answers.
 */
function boundWaitResults(
  snapshot: Record<string, unknown>,
  budget: number,
): Record<string, unknown> {
  // A body that already fits must not be cut. Reserving the truncation marker
  // for every result would shrink the room below the results' own length and
  // flag — and grow — a payload that needed nothing.
  if (JSON.stringify(snapshot).length <= budget) return snapshot;
  const tasks = Array.isArray(snapshot['tasks']) ? snapshot['tasks'] : [];
  const carried = tasks
    .map((task, index) => ({ index, entry: task as Record<string, unknown> }))
    .filter(({ entry }) => typeof entry?.['result'] === 'string');
  if (!carried.length) return snapshot;
  const sized = carried
    .map(({ index, entry }) => ({
      index,
      length: jsonTextLength(entry['result'] as string),
    }))
    .sort((a, b) => a.length - b.length);
  const overhead =
    JSON.stringify(snapshot).length -
    sized.reduce((total, { length }) => total + length, 0) +
    sized.length * TRUNCATION_MARKER_CHARS;
  let room = Math.max(0, budget - overhead);
  const limits = new Map<number, number>();
  sized.forEach(({ index, length }, position) => {
    const keep = Math.min(length, Math.floor(room / (sized.length - position)));
    limits.set(index, keep);
    room -= keep;
  });
  let changed = false;
  let erased = false;
  const bounded = tasks.map((task, index) => {
    const limit = limits.get(index);
    if (limit === undefined) return task;
    const entry = task as Record<string, unknown>;
    const result = entry['result'] as string;
    if (jsonTextLength(result) <= limit) return task;
    const clamped = clampResult(result, limit);
    // Affordability is what the clamp kept, not the units it was given: one
    // character can cost six emitted units, so a share of a few units can
    // afford no character at all. Only a non-empty result reaches here.
    if (clamped === '' || clamped === RESULT_TRUNCATION_SEPARATOR)
      erased = true;
    changed = true;
    return { ...entry, result: clamped, resultTruncated: true };
  });
  // Erasing answers is worse than overshooting: the emptied body would fit
  // the budget, get marked, and stand the persistence gate down, leaving the
  // answers neither in the reply nor on disk. Leave the snapshot whole and
  // unmarked so the scheduler's gate owns its size.
  if (erased) return snapshot;
  return changed ? { ...snapshot, tasks: bounded } : snapshot;
}

/**
 * A wait can name 20 tasks whose cached results are each capped at 8000 UTF-16
 * units, so its payload is far too large for the UI display path. The model
 * gets the whole snapshot as JSON, its body sized against
 * {@link WAIT_BODY_BUDGET_CHARS}; the display keeps one line per task.
 */
function summarizeSnapshot(snapshot: Record<string, unknown>): string {
  const tasks = Array.isArray(snapshot['tasks']) ? snapshot['tasks'] : [];
  const lines = tasks.map((task) => {
    const { taskId, status, trackingStatus } = (task ?? {}) as Record<
      string,
      unknown
    >;
    return trackingStatus === undefined
      ? `${String(taskId)}: ${String(status)}`
      : `${String(taskId)}: ${String(status)} (${String(trackingStatus)})`;
  });
  const results = tasks.filter(
    (task) => (task as Record<string, unknown>)?.['result'] !== undefined,
  ).length;
  const suffix = snapshot['timedOut'] === true ? ' (timed out)' : '';
  return `${lines.join('\n')}${lines.length ? '\n' : ''}${results} result(s)${suffix}`;
}

class QueryInvocation<
  T extends ListParams | WaitParams,
> extends BaseToolInvocation<T, ToolResult> {
  constructor(
    private readonly config: Config,
    params: T,
  ) {
    super(params);
  }

  getDescription(): string {
    return this.params.taskIds
      ? 'Wait for sub-session tasks'
      : 'List sub-session tasks';
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      const query = this.config.getSubSessionQuerier();
      if (!query) throw new Error('Sub-session queries require qwen serve.');
      const raw = await query(this.params, signal);
      let snapshot = raw;
      let budget: number | undefined;
      if (this.params.taskIds) {
        // Both gates that would honour a configured threshold stand down for a
        // marked body, so the budget has to honour it here. The getter returns
        // Infinity when the setting is disabled: no gate would have fired then,
        // so the cap must not discard output the caller opted out of losing.
        const threshold = this.config.getTruncateToolOutputThreshold();
        budget = Number.isFinite(threshold)
          ? Math.min(WAIT_BODY_BUDGET_CHARS, threshold)
          : Number.POSITIVE_INFINITY;
        snapshot = boundWaitResults(raw, budget);
      }
      const text = JSON.stringify(snapshot);
      return {
        llmContent: text,
        // A body inside the budget is self-sized, so the generic persistence
        // gate must stand down: its envelope is not JSON. Metadata alone can
        // fill the budget and leave the body over it; that body was not sized,
        // so the gate still owns it.
        ...(budget !== undefined && text.length <= budget
          ? { outputBudgetApplied: true }
          : {}),
        // A list carries metadata only and is not self-sized, so the
        // scheduler's gate still owns its size; its display keeps every field.
        returnDisplay: this.params.taskIds ? summarizeSnapshot(snapshot) : text,
      };
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ error: message }),
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }
  }
}

export class ListSubSessionsTool extends BaseDeclarativeTool<
  ListParams,
  ToolResult
> {
  static readonly Name = ToolNames.LIST_SUB_SESSIONS;

  constructor(private readonly config: Config) {
    super(
      ListSubSessionsTool.Name,
      ToolDisplayNames.LIST_SUB_SESSIONS,
      'List metadata for sub-session tasks started by this session. Use wait_sub_sessions with their taskIds to read results.',
      Kind.Read,
      { type: 'object', properties: {}, additionalProperties: false },
      false,
      false,
      true, // shouldDefer
    );
  }

  override validateToolParams(params: ListParams): string | null {
    return SchemaValidator.validateStrict(
      this.schema.parametersJsonSchema,
      params,
    );
  }

  protected createInvocation() {
    return new QueryInvocation<ListParams>(this.config, {});
  }
}

export class WaitSubSessionsTool extends BaseDeclarativeTool<
  WaitParams,
  ToolResult
> {
  static readonly Name = ToolNames.WAIT_SUB_SESSIONS;

  // Self-managed: boundWaitResults bounds the body, and a body that fits marks
  // outputBudgetApplied to stand the persistence gate down. A body it will not
  // shrink without erasing answers stays unmarked for that gate to own.
  override get maxOutputChars(): number {
    return Infinity;
  }

  constructor(private readonly config: Config) {
    super(
      WaitSubSessionsTool.Name,
      ToolDisplayNames.WAIT_SUB_SESSIONS,
      'Wait for all (default) or any sub-session tasks by taskId from create_sub_session or list_sub_sessions. Set timeoutMs to 0 for a snapshot (default 30000). Timing out or stopping the wait does not cancel tasks.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          taskIds: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_SUB_SESSION_QUERY_TASK_IDS,
            uniqueItems: true,
            items: {
              type: 'string',
              pattern: '^\\S+$',
              maxLength: MAX_SUB_SESSION_TASK_ID_CHARS,
            },
          },
          mode: { type: 'string', enum: ['all', 'any'] },
          timeoutMs: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_SUB_SESSION_QUERY_TIMEOUT_MS,
          },
        },
        required: ['taskIds'],
        additionalProperties: false,
      },
      false,
      false,
      true, // shouldDefer
    );
  }

  override validateToolParams(params: WaitParams): string | null {
    return SchemaValidator.validateStrict(
      this.schema.parametersJsonSchema,
      params,
    );
  }

  protected createInvocation({
    taskIds,
    mode = 'all',
    timeoutMs = DEFAULT_SUB_SESSION_QUERY_TIMEOUT_MS,
  }: WaitParams) {
    return new QueryInvocation<WaitParams>(this.config, {
      taskIds,
      mode,
      timeoutMs,
    });
  }
}
