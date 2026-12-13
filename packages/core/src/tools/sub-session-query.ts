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
 * Total room for result text in one wait's `llmContent`. The daemon caps each
 * cached result at 8000 UTF-16 units and a wait may name 20 tasks, so the raw
 * payload can reach ~160k — past the scheduler's truncation threshold, which
 * would replace the JSON with an envelope the model cannot parse. This tool
 * therefore manages its own size and shares this budget across the tasks that
 * actually carry a result, marking any it had to shorten. The budget leaves
 * room for the per-task metadata the daemon adds (~9k for 20 tasks), so the
 * whole body stays under the scheduler's threshold as well.
 */
const WAIT_RESULT_BUDGET_CHARS = 14_000;

/** Shorten `text` to `limit` UTF-16 units without splitting a surrogate pair. */
function clampResult(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end =
    limit > 0 &&
    text.charCodeAt(limit - 1) >= 0xd800 &&
    text.charCodeAt(limit - 1) <= 0xdbff
      ? limit - 1
      : limit;
  return text.slice(0, Math.max(0, end));
}

/** Bound a wait's result text so its JSON stays parseable and under budget. */
function boundWaitResults(
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  const tasks = Array.isArray(snapshot['tasks']) ? snapshot['tasks'] : [];
  const withResult = tasks.filter(
    (task) => typeof (task as Record<string, unknown>)?.['result'] === 'string',
  ) as Array<Record<string, unknown>>;
  if (!withResult.length) return snapshot;
  const share = Math.floor(WAIT_RESULT_BUDGET_CHARS / withResult.length);
  let changed = false;
  const bounded = tasks.map((task) => {
    const entry = task as Record<string, unknown>;
    const result = entry?.['result'];
    if (typeof result !== 'string' || result.length <= share) return task;
    changed = true;
    return {
      ...entry,
      result: clampResult(result, share),
      resultTruncated: true,
    };
  });
  return changed ? { ...snapshot, tasks: bounded } : snapshot;
}

/**
 * A wait can name 20 tasks whose cached results are each capped at 8000 UTF-16
 * units, so its payload is far too large for the UI display path. The model
 * gets the whole snapshot as JSON with result text bounded by
 * {@link WAIT_RESULT_BUDGET_CHARS}; the display keeps one line per task.
 */
function summarizeSnapshot(snapshot: Record<string, unknown>): string {
  const tasks = Array.isArray(snapshot['tasks']) ? snapshot['tasks'] : [];
  const lines = tasks.map((task) => {
    const { taskId, status } = (task ?? {}) as Record<string, unknown>;
    return `${String(taskId)}: ${String(status)}`;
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
      const snapshot = this.params.taskIds ? boundWaitResults(raw) : raw;
      const text = JSON.stringify(snapshot);
      return {
        llmContent: text,
        // boundWaitResults ran the size check, so the generic persistence gate
        // must stand down: its envelope is not JSON.
        ...(this.params.taskIds ? { outputBudgetApplied: true } : {}),
        // A list carries only bounded metadata, so it stays readable as-is.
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

  // Self-managed: boundWaitResults bounds the body and the result marks
  // outputBudgetApplied, which is what stands the persistence gate down.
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
