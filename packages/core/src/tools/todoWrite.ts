/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type { ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { FunctionDeclaration } from '@google/genai';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';

import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { detectTodoChanges, HookPhase, type TodoItem } from '../hooks/types.js';
import { escapeSystemReminderTags } from '../utils/xml.js';
import { promptIdContext } from '../utils/promptIdContext.js';
export type { TodoItem } from '../hooks/types.js';

const debugLogger = createDebugLogger('TODO_WRITE');
const MAX_ACTIVE_TODO_CONTEXT_CHARS = 800;

export interface TodoWriteParams {
  todos: TodoItem[];
  modified_by_user?: boolean;
  modified_content?: string;
}

const todoWriteToolSchemaData: FunctionDeclaration = {
  name: 'todo_write',
  description:
    'Creates and manages a concise, user-visible task list for complex or multi-step work.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: {
              type: 'string',
              minLength: 1,
            },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
            },
            id: {
              type: 'string',
              maxLength: 500,
            },
            blockedBy: {
              type: 'array',
              items: { type: 'string', maxLength: 500 },
              uniqueItems: true,
              description:
                'Todo IDs that must be completed before this item. Active-plan updates preserve omitted dependencies for existing IDs; use [] to remove them.',
            },
          },
          required: ['content', 'status', 'id'],
          additionalProperties: false,
        },
        description: 'The updated todo list',
      },
    },
    required: ['todos'],
    $schema: 'http://json-schema.org/draft-07/schema#',
  },
};

const todoWriteToolDescription = `
Use this tool to create and manage a user-visible task list when explicit progress tracking improves clarity.

## When to Use This Tool
Use this tool for work that is complex, ambiguous, or multi-phase; has multiple independent outcomes or important dependencies; benefits from checkpoints; or when the user explicitly asks for a todo list.

Do not use it for simple or single-step work, purely conversational or informational requests, or tasks that can be answered or completed directly unless the user explicitly requests a todo list.

## Planning with Todos

Keep the list short and outcome-oriented. Use a small number of meaningful, logically ordered, verifiable steps. Do not create a separate todo for every error, file, command, or minor edit.

Use blockedBy only when the work has real dependencies. Reference Todo IDs from the same list and keep independent work unblocked.

Keep at most one task in_progress. When a plan exists, keep its statuses current, mark finished work completed, revise the plan when the scope or approach changes, and remove items that are no longer relevant. Do not mark incomplete or blocked work completed.
`;

const TODO_SUBDIR = 'todos';

function getTodoFilePath(sessionId?: string): string {
  const todoDir = path.join(Storage.getRuntimeBaseDir(), TODO_SUBDIR);

  // Use sessionId if provided, otherwise fall back to 'default'
  const filename = `${sessionId || 'default'}.json`;
  return path.join(todoDir, filename);
}

interface TodoPlanState {
  planId?: string;
  todos: TodoItem[];
}

async function readTodoPlanFromFile(
  sessionId?: string,
): Promise<TodoPlanState> {
  try {
    const todoFilePath = getTodoFilePath(sessionId);
    const content = await fs.readFile(todoFilePath, 'utf-8');
    const data = JSON.parse(content) as Record<string, unknown>;
    return {
      ...(typeof data['planId'] === 'string' ? { planId: data['planId'] } : {}),
      todos: Array.isArray(data['todos']) ? (data['todos'] as TodoItem[]) : [],
    };
  } catch (err) {
    const error = err as Error & { code?: string };
    if (!(error instanceof Error) || error.code !== 'ENOENT') {
      throw err;
    }
    return { todos: [] };
  }
}

/**
 * Writes todos to the file system
 */
async function writeTodosToFile(
  todos: TodoItem[],
  planId: string | undefined,
  sessionId?: string,
): Promise<void> {
  const todoFilePath = getTodoFilePath(sessionId);
  const todoDir = path.dirname(todoFilePath);

  await fs.mkdir(todoDir, { recursive: true });

  const data = {
    ...(planId ? { planId } : {}),
    todos,
    sessionId: sessionId || 'default',
  };

  await atomicWriteFile(todoFilePath, JSON.stringify(data, null, 2), {
    encoding: 'utf-8',
  });
}

const TODO_DEPENDENCY_CYCLE_ERROR =
  'Todo dependencies must not contain a cycle.';

export function validateTodos(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return 'Parameter "todos" must be an array.';
  }

  const todos = value as TodoItem[];
  for (const todo of todos) {
    if (!todo || typeof todo !== 'object') {
      return 'Each todo must be an object.';
    }
    if (
      !todo.id ||
      typeof todo.id !== 'string' ||
      todo.id.trim() === '' ||
      todo.id.length > 500
    ) {
      return 'Each todo must have a non-empty "id" string of at most 500 characters.';
    }
    if (
      !todo.content ||
      typeof todo.content !== 'string' ||
      todo.content.trim() === ''
    ) {
      return 'Each todo must have a non-empty "content" string.';
    }
    if (!['pending', 'in_progress', 'completed'].includes(todo.status)) {
      return 'Each todo must have a valid "status" (pending, in_progress, completed).';
    }
    if (
      todo.blockedBy !== undefined &&
      (!Array.isArray(todo.blockedBy) ||
        todo.blockedBy.some(
          (dependency) =>
            typeof dependency !== 'string' ||
            dependency.trim() === '' ||
            dependency.length > 500,
        ))
    ) {
      return 'Each todo "blockedBy" value must be an array of non-empty Todo IDs of at most 500 characters.';
    }
  }

  const ids = todos.map((todo) => todo.id);
  const uniqueIds = new Set(ids);
  if (ids.length !== uniqueIds.size) {
    return 'Todo IDs must be unique within the array.';
  }

  for (const todo of todos) {
    const dependencies = todo.blockedBy ?? [];
    if (new Set(dependencies).size !== dependencies.length) {
      return `Todo "${todo.id}" must not contain duplicate blockedBy references.`;
    }
    if (dependencies.includes(todo.id)) {
      return `Todo "${todo.id}" must not depend on itself.`;
    }
    const missing = dependencies.find(
      (dependency) => !uniqueIds.has(dependency),
    );
    if (missing) {
      return `Todo "${todo.id}" references unknown dependency "${missing}".`;
    }
  }

  const remainingDependencies = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const todo of todos) {
    remainingDependencies.set(todo.id, todo.blockedBy?.length ?? 0);
    for (const dependency of todo.blockedBy ?? []) {
      const children = dependents.get(dependency) ?? [];
      children.push(todo.id);
      dependents.set(dependency, children);
    }
  }
  const queue = todos
    .filter((todo) => remainingDependencies.get(todo.id) === 0)
    .map((todo) => todo.id);
  for (let index = 0; index < queue.length; index++) {
    for (const dependent of dependents.get(queue[index]) ?? []) {
      const remaining = (remainingDependencies.get(dependent) ?? 1) - 1;
      remainingDependencies.set(dependent, remaining);
      if (remaining === 0) queue.push(dependent);
    }
  }
  if (queue.length !== todos.length) {
    return TODO_DEPENDENCY_CYCLE_ERROR;
  }

  return null;
}

export function preserveTodoDependencies(
  todos: TodoItem[],
  oldTodos: TodoItem[],
): TodoItem[] {
  const oldTodosMap = new Map(oldTodos.map((todo) => [todo.id, todo]));
  // Not gated on `isSessionWorkflowEnabled()` on purpose, and neither is
  // the `blockedBy` schema description: dependencies are plan data-model
  // semantics, not presentation. Gating them on a visualization switch
  // would make the same `todo_write` call store a different plan
  // depending on whether anyone is looking at the graph.
  const hasActivePlan = oldTodos.some((todo) => todo.status !== 'completed');
  // Preservation only fires when the previous plan still has an
  // unfinished item and the same id carried a non-empty `blockedBy`
  // that this call omits; `[]` is not nullish, so it still clears.
  let preservedAnyBlockedBy = false;
  let candidateTodos = todos.map((todo) => {
    // Preserved edges may only reference ids that survive this update:
    // dropping a dependency target is a valid plan-shrinking edit, and
    // re-injecting the stale edge would make validateTodos reject the
    // entire call with 'references unknown dependency' mid-execute.
    const blockedBy =
      todo.blockedBy ??
      (hasActivePlan
        ? oldTodosMap
            .get(todo.id)
            ?.blockedBy?.filter((dependency) =>
              todos.some((incoming) => incoming.id === dependency),
            )
        : undefined);
    if (blockedBy === undefined) return todo;
    if (todo.blockedBy === undefined) preservedAnyBlockedBy = true;
    return { ...todo, blockedBy };
  });
  if (preservedAnyBlockedBy) {
    const preservedValidationError = validateTodos(candidateTodos);
    if (preservedValidationError === TODO_DEPENDENCY_CYCLE_ERROR) {
      // A preserved edge that survives the update can close a cycle
      // with incoming explicit edges when the model reorders or
      // reverses a dependency chain (flipping chain a<-b<-c re-injects
      // c.blockedBy=['b'], producing b<->c). The incoming list itself
      // passed validateToolParams before execute, so fall back to the
      // edges the caller actually sent instead of failing the entire
      // call mid-execute on an edge it never sent.
      candidateTodos = todos;
    }
  }
  return candidateTodos;
}

function createBlockedTodoResult(
  message: string,
  systemMessage: string,
): ToolResult {
  return {
    ...codeModeFields(() => ({ write_status: 'blocked' })),
    llmContent: `${message}

<system-reminder>
${systemMessage}
</system-reminder>`,
    returnDisplay: message,
    // A hook block must classify as a failure: Session.runTool derives the
    // status from `error` alone, so without it a blocked todo_write is
    // persisted as success and no failure frame reaches the wire.
    error: { message, type: ToolErrorType.EXECUTION_FAILED },
  };
}

class TodoWriteToolInvocation extends BaseToolInvocation<
  TodoWriteParams,
  ToolResult
> {
  private operationType: 'create' | 'update';

  constructor(
    private readonly config: Config,
    params: TodoWriteParams,
    operationType: 'create' | 'update' = 'update',
  ) {
    super(params);
    this.operationType = operationType;
  }

  private refreshActiveTodoReminder(
    todos: TodoItem[],
    recordWriter = false,
  ): void {
    const promptId = promptIdContext.getStore();
    if (!promptId) return;

    const unfinishedTodos = todos.filter((todo) => todo.status !== 'completed');
    const serializedTodos = escapeSystemReminderTags(
      unfinishedTodos
        .map((todo) => `- [${todo.status}] ${todo.content}`)
        .join('\n'),
    );
    const todoContext = serializedTodos.slice(0, MAX_ACTIVE_TODO_CONTEXT_CHARS);

    this.config.setActiveTodoReminder(
      promptId,
      unfinishedTodos.length > 0
        ? `<system-reminder>\nThe current task still has unfinished todo items:\n${todoContext}${serializedTodos.length > todoContext.length ? '\n[truncated]' : ''}\nKeep the todo list current and continue the task. Do not treat a successful intermediate tool call as task completion.\n</system-reminder>`
        : undefined,
    );

    if (recordWriter && unfinishedTodos.length > 0) {
      this.config.recordActiveTodoPlanWriter?.(promptId);
    }
  }

  getDescription(): string {
    return this.operationType === 'create' ? 'Create todos' : 'Update todos';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const { todos, modified_by_user, modified_content } = this.params;
    const sessionId = this.config.getSessionId();

    try {
      // 1. Read current todos (for change detection)
      const previousPlan = await readTodoPlanFromFile(sessionId);
      const oldTodos = previousPlan.todos;
      const oldTodosMap = new Map(oldTodos.map((todo) => [todo.id, todo]));
      let candidateTodos: unknown;

      if (modified_by_user && modified_content !== undefined) {
        // User modified the content in external editor, parse it directly
        const data = JSON.parse(modified_content) as Record<string, unknown>;
        candidateTodos = data['todos'];
      } else {
        candidateTodos = preserveTodoDependencies(todos, oldTodos);
      }

      const validationError = validateTodos(candidateTodos);
      if (validationError) throw new Error(validationError);
      const finalTodos = candidateTodos as TodoItem[];
      const boundWorkflowRevision =
        this.config.getSessionWorkflowPlanRevision?.();
      // Approved/pending status is stamped on the session-global revision by
      // the approved exit_plan_mode transition
      // (Config.approveSessionWorkflowPlanRevision), not derived from this
      // config's approval mode: per-agent Config wrappers carry their OWN
      // approvalMode (e.g. an `approvalMode: plan` subagent frontmatter)
      // while the revision is session-global, so a mode-based heuristic would
      // misread an already-approved revision as a pending draft inside such
      // a wrapper and unconstrain its membership here. An unstamped revision
      // is still a pending draft: refining membership before approval is
      // ordinary drafting, not divergence.
      const approvedWorkflowRevision = boundWorkflowRevision?.approved
        ? boundWorkflowRevision
        : undefined;
      const matchesApprovedTodoIds =
        !approvedWorkflowRevision ||
        (finalTodos.length === approvedWorkflowRevision.todoIds.length &&
          finalTodos.every((todo) =>
            approvedWorkflowRevision.todoIds.includes(todo.id),
          ));

      if (isDeepStrictEqual(oldTodos, finalTodos)) {
        debugLogger.debug(
          '[TodoWriteTool] No-op: todos unchanged, skipping write/hooks',
        );

        this.refreshActiveTodoReminder(finalTodos);

        const todoResultDisplay = {
          type: 'todo_list' as const,
          ...(previousPlan.planId ? { planId: previousPlan.planId } : {}),
          todos: finalTodos,
          changes: { created: [], completed: [] },
          ...(this.config.isSessionWorkflowTodoContextActive?.() === true
            ? { sessionWorkflow: true }
            : {}),
          unchanged: true,
        };

        return {
          ...codeModeFields(() => ({ write_status: 'unchanged' })),
          llmContent: `Todo list is already up to date. No changes were needed.

<system-reminder>
Your todo list was not modified because it is already current. Continue with your existing tasks.
</system-reminder>`,
          returnDisplay: todoResultDisplay,
        };
      }

      // 2. Detect changes
      const changes = detectTodoChanges(oldTodos, finalTodos);

      // 3. VALIDATION PHASE: Execute all hooks with Validation phase
      // Hooks should only check and return block/approve decisions, no side effects
      const hookSystem = this.config.getHookSystem();

      // Validate TodoCreated hooks
      if (hookSystem && changes.created.length > 0) {
        const createdResults = await Promise.all(
          changes.created.map((todo) =>
            hookSystem.fireTodoCreatedEvent(
              todo.id,
              todo.content,
              todo.status,
              finalTodos,
              HookPhase.Validation,
              _signal,
            ),
          ),
        );

        const blockedCreatedResult = createdResults.find(
          (result) => result.finalOutput?.decision === 'block',
        );
        if (blockedCreatedResult?.finalOutput) {
          const reason =
            blockedCreatedResult.finalOutput.reason ||
            'Hook blocked todo creation';
          return createBlockedTodoResult(
            `Todo creation blocked: ${reason}`,
            `Todo list was not modified because a TodoCreated hook blocked the operation: ${reason}`,
          );
        }
      }

      // Validate TodoCompleted hooks
      if (hookSystem && changes.completed.length > 0) {
        const completedResults = await Promise.all(
          changes.completed.map((todo) => {
            const oldTodo = oldTodosMap.get(todo.id);
            const previousStatus = oldTodo?.status ?? 'pending';

            return hookSystem.fireTodoCompletedEvent(
              todo.id,
              todo.content,
              previousStatus as 'pending' | 'in_progress',
              finalTodos,
              HookPhase.Validation,
              _signal,
            );
          }),
        );

        const blockedCompletedResult = completedResults.find(
          (result) => result.finalOutput?.decision === 'block',
        );
        if (blockedCompletedResult?.finalOutput) {
          const reason =
            blockedCompletedResult.finalOutput.reason ||
            'Hook blocked todo completion';
          return createBlockedTodoResult(
            `Todo completion blocked: ${reason}`,
            `Todo list was not modified because a TodoCompleted hook blocked the operation: ${reason}`,
          );
        }
      }

      const startsNewPlan =
        finalTodos.length > 0 &&
        (oldTodos.length === 0 ||
          (oldTodos.every((todo) => todo.status === 'completed') &&
            !isDeepStrictEqual(finalTodos, oldTodos)) ||
          (previousPlan.planId === approvedWorkflowRevision?.planId &&
            !matchesApprovedTodoIds));
      const activePlanId =
        finalTodos.length === 0
          ? undefined
          : startsNewPlan || !previousPlan.planId
            ? randomUUID()
            : previousPlan.planId;
      const resultPlanId = activePlanId ?? previousPlan.planId;

      // 4. Write new todos AFTER all validation passes
      await writeTodosToFile(finalTodos, activePlanId, sessionId);
      const continuesApprovedWorkflow =
        !approvedWorkflowRevision ||
        (resultPlanId === approvedWorkflowRevision.planId &&
          matchesApprovedTodoIds);
      if (!continuesApprovedWorkflow) {
        this.config.clearSessionWorkflowPlanRevision?.();
      }
      this.refreshActiveTodoReminder(finalTodos, true);

      // 5. POST-WRITE PHASE: Execute hooks for side effects (logging, HTTP sync, etc.)
      // These hooks can now safely perform side effects knowing data is persisted
      // We don't check for blocking here since validation already passed.
      //
      // Dispatch sequentially in list order (NOT Promise.all). A single
      // todo_write call can change several items' statuses at once (the model is
      // encouraged to batch status updates that complete together), and these
      // post-write hooks run real side effects — logging, external HTTP sync,
      // stateful read-modify-write. Firing them concurrently for sibling items
      // could interleave a shared stateful/external-sync hook, lose an update,
      // or publish completions out of order. Serial, in-order dispatch keeps
      // the observable side effects deterministic.
      let postWriteError: Error | undefined;
      try {
        if (hookSystem && changes.created.length > 0) {
          for (const todo of changes.created) {
            await hookSystem.fireTodoCreatedEvent(
              todo.id,
              todo.content,
              todo.status,
              finalTodos,
              HookPhase.PostWrite,
              _signal,
            );
          }
        }

        if (hookSystem && changes.completed.length > 0) {
          for (const todo of changes.completed) {
            const oldTodo = oldTodosMap.get(todo.id);
            const previousStatus = oldTodo?.status ?? 'pending';

            await hookSystem.fireTodoCompletedEvent(
              todo.id,
              todo.content,
              previousStatus as 'pending' | 'in_progress',
              finalTodos,
              HookPhase.PostWrite,
              _signal,
            );
          }
        }
      } catch (error) {
        postWriteError =
          error instanceof Error ? error : new Error(String(error));
        debugLogger.error(
          `[TodoWriteTool] Post-write hooks failed after todos were persisted: ${postWriteError.message}`,
        );
      }

      // 6. Create structured display object for rich UI rendering
      const workflowContextActive =
        continuesApprovedWorkflow &&
        this.config.isSessionWorkflowTodoContextActive?.() === true;
      const todoResultDisplay = {
        type: 'todo_list' as const,
        ...(resultPlanId ? { planId: resultPlanId } : {}),
        ...(workflowContextActive ? { sessionWorkflow: true } : {}),
        todos: finalTodos,
        changes,
      };

      // Create plain string format with system reminder
      const todosJson = JSON.stringify(finalTodos);
      let llmContent: string;
      const postWriteReminder = postWriteError
        ? `

<system-reminder>
Todos were persisted successfully, but post-write hooks failed with error: ${postWriteError.message}. Do not tell the user the write failed; only handle any follow-up hook issues if needed.
</system-reminder>`
        : '';

      if (finalTodos.length === 0) {
        // Special message for empty todos
        llmContent = `Todo list has been cleared.

<system-reminder>
Your todo list is now empty. DO NOT mention this explicitly to the user. You have no pending tasks in your todo list.
</system-reminder>${postWriteReminder}`;
      } else {
        // Normal message for todos with items
        llmContent = `Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable

<system-reminder>
Your todo list has changed. DO NOT mention this explicitly to the user. Here are the latest contents of your todo list:

${todosJson}. Continue on with the tasks at hand if applicable.
</system-reminder>${postWriteReminder}`;
      }

      return {
        ...codeModeFields(() => ({
          write_status: 'updated',
          todos: finalTodos,
        })),
        llmContent,
        returnDisplay: todoResultDisplay,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[TodoWriteTool] Error executing todo_write: ${errorMessage}`,
      );

      // Create plain string format for error with system reminder
      const errorLlmContent = `Failed to modify todos. An error occurred during the operation.

<system-reminder>
Todo list modification failed with error: ${errorMessage}. You may need to retry or handle this error appropriately.
</system-reminder>`;

      return {
        ...codeModeFields(() => ({ write_status: 'failed' })),
        llmContent: errorLlmContent,
        returnDisplay: `Error writing todos: ${errorMessage}`,
        error: {
          message: `Error writing todos: ${errorMessage}`,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
  }
}

/**
 * Utility function to read todos for a specific session (useful for session recovery)
 */
export async function readTodosForSession(
  sessionId?: string,
): Promise<TodoItem[]> {
  return (await readTodoPlanFromFile(sessionId)).todos;
}

/**
 * Utility function to list all todo files in the todos directory
 */
export async function listTodoSessions(): Promise<string[]> {
  try {
    const todoDir = path.join(Storage.getRuntimeBaseDir(), TODO_SUBDIR);
    const files = await fs.readdir(todoDir);
    return files
      .filter((file: string) => file.endsWith('.json'))
      .map((file: string) => file.replace('.json', ''));
  } catch (err) {
    const error = err as Error & { code?: string };
    if (!(error instanceof Error) || error.code !== 'ENOENT') {
      throw err;
    }
    return [];
  }
}

export class TodoWriteTool extends BaseDeclarativeTool<
  TodoWriteParams,
  ToolResult
> {
  override readonly codeModeResultSignature =
    'todos?: Array<{ id: string; content: string; status: "pending" | "in_progress" | "completed"; blockedBy?: string[] }>; write_status?: "updated" | "unchanged" | "blocked" | "failed"; truncated?: boolean';
  static readonly Name: string = ToolNames.TODO_WRITE;

  constructor(private readonly config: Config) {
    super(
      TodoWriteTool.Name,
      ToolDisplayNames.TODO_WRITE,
      todoWriteToolDescription,
      Kind.Think,
      todoWriteToolSchemaData.parametersJsonSchema as Record<string, unknown>,
    );
  }

  override validateToolParams(params: TodoWriteParams): string | null {
    return validateTodos(params.todos);
  }

  protected createInvocation(params: TodoWriteParams) {
    // Determine if this is a create or update operation by checking if todos file exists
    const sessionId = this.config.getSessionId();
    const todoFilePath = getTodoFilePath(sessionId);
    const operationType = fsSync.existsSync(todoFilePath) ? 'update' : 'create';

    return new TodoWriteToolInvocation(this.config, params, operationType);
  }
}
