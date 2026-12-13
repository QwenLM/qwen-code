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
 * A wait can name 20 tasks whose cached results are each capped at 8000 UTF-16
 * units, so its payload is far too large for the UI display path. The model
 * still gets the full JSON; the display keeps one line per task.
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
      const snapshot = await query(this.params, signal);
      const text = JSON.stringify(snapshot);
      return {
        llmContent: text,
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
