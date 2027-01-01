/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * task_update tool — update an existing task's fields.
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type {
  ToolCallConfirmationDetails,
  ToolInfoConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { getAgentName, isTeammate } from '../agents/team/identity.js';
import { resolveTaskScope } from '../agents/team/goal-stages.js';
import { sanitizeName } from '../agents/team/teamHelpers.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammatePreApprovalAllowedTool,
  isPlanRequiredTeammateAwaitingApproval,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  updateTask,
  deleteTask,
  assertValidTaskId,
  getTask,
  listTasks,
  TaskOwnershipError,
  TaskSnapshotChangedError,
  RECIPROCAL_CALLER,
} from '../agents/team/tasks.js';
import { LEADER_NAME, type SwarmTask } from '../agents/team/types.js';
import { truncateForConfirmation } from './task-create.js';

export interface TaskUpdateParams {
  taskId: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'deleted';
  owner?: string;
  subject?: string;
  description?: string;
  activeForm?: string;
  metadata?: Record<string, unknown>;
  addBlocks?: string[];
  addBlockedBy?: string[];
}

/**
 * Detect whether adding the given edges to task `taskId` closes a
 * dependency cycle. Builds the adjacency from both `blocks` and
 * `blockedBy` (mirrored on disk, but a half-mirrored write window
 * must not hide an edge) plus the proposed edges, then walks the
 * "blocks" direction from `taskId`. Any new cycle necessarily passes
 * through `taskId`, so re-reaching it proves the cycle; the returned
 * path starts and ends at `taskId` for the error message.
 */
async function findDependencyCycle(
  teamName: string,
  taskId: string,
  addBlocks: string[],
  addBlockedBy: string[],
): Promise<string[] | null> {
  const tasks = await listTasks(teamName);
  const adjacency = new Map<string, Set<string>>();
  const edge = (from: string, to: string) => {
    let set = adjacency.get(from);
    if (!set) {
      set = new Set();
      adjacency.set(from, set);
    }
    set.add(to);
  };
  for (const task of tasks as SwarmTask[]) {
    for (const id of task.blocks) edge(task.id, id);
    for (const id of task.blockedBy) edge(id, task.id);
  }
  for (const id of addBlocks) edge(taskId, id);
  for (const id of addBlockedBy) edge(id, taskId);

  // Iterative DFS from taskId along "blocks" edges.
  const path: string[] = [];
  const visited = new Set<string>();
  const walk = (node: string): string[] | null => {
    path.push(node);
    for (const next of adjacency.get(node) ?? []) {
      if (next === taskId) return [...path, taskId];
      if (visited.has(next)) continue;
      visited.add(next);
      const found = walk(next);
      if (found) return found;
    }
    path.pop();
    return null;
  };
  visited.add(taskId);
  return walk(taskId);
}

class TaskUpdateInvocation extends BaseToolInvocation<
  TaskUpdateParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TaskUpdateParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const parts: string[] = [`Task #${this.params.taskId}`];
    if (this.params.status) {
      parts.push(`→ ${this.params.status}`);
    }
    if (this.params.owner) {
      parts.push(`owner: ${this.params.owner}`);
    }
    return parts.join(' ');
  }

  /**
   * Mutating a task's `subject`/`description` rewrites the prompt an idle
   * teammate will auto-claim and execute with full tool access — the same
   * privileged-sink shape as `send_message` and `task_create`. The base
   * default `'allow'` short-circuits the classifier in AUTO mode, so
   * override to `'ask'` to keep that injection path under the classifier /
   * human-in-the-loop.
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (resolveTaskScope(this.config)?.kind === 'goal-stages') {
      return 'allow';
    }
    return 'ask';
  }

  /**
   * Surface the rewritten instruction text at approval time: an updated
   * `description` is what a claiming teammate will execute, so the
   * dialog must show it — getDescription()'s one-liner only carries
   * status/owner. See task-create.ts for the same rationale.
   */
  override getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const lines = [this.getDescription()];
    if (this.params.subject !== undefined) {
      lines.push(`subject: ${this.params.subject}`);
    }
    if (this.params.addBlocks?.length) {
      lines.push(`blocks: ${this.params.addBlocks.join(', ')}`);
    }
    if (this.params.addBlockedBy?.length) {
      lines.push(`blocked by: ${this.params.addBlockedBy.join(', ')}`);
    }
    if (this.params.description !== undefined) {
      lines.push('', truncateForConfirmation(this.params.description));
    }
    const details: ToolInfoConfirmationDetails = {
      type: 'info',
      title: 'Confirm TaskUpdate',
      prompt: lines.join('\n'),
      onConfirm: async () => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
      },
    };
    return Promise.resolve(details);
  }

  async execute(): Promise<ToolResult> {
    const awaitingPlanApproval = isPlanRequiredTeammateAwaitingApproval(
      this.config,
    );
    if (
      awaitingPlanApproval &&
      !isPlanRequiredTeammatePreApprovalAllowedTool(
        ToolNames.TASK_UPDATE,
        this.params,
      )
    ) {
      const msg = getPlanRequiredTeammatePreApprovalMessage(
        ToolNames.TASK_UPDATE,
      );
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const scope = resolveTaskScope(this.config);
    if (!scope) {
      const msg = 'No active team. Create a team first.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }
    const listName = scope.listName;

    const { taskId } = this.params;

    // Validate every referenced ID up-front so an invalid id in
    // addBlocks / addBlockedBy rejects the whole call before we
    // mutate the primary task. Without this, a half-mirrored
    // dependency graph would be persisted (the primary update
    // succeeds, then the reciprocal updateTask throws on the bad
    // id) — exactly what the comment below the reciprocal block
    // says must not happen.
    try {
      assertValidTaskId(taskId);
      for (const id of this.params.addBlocks ?? []) {
        assertValidTaskId(id);
      }
      for (const id of this.params.addBlockedBy ?? []) {
        assertValidTaskId(id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    if (awaitingPlanApproval) {
      const existing = await getTask(listName, taskId);
      if (existing && (existing.status !== 'pending' || existing.owner)) {
        const msg =
          'task_update can only claim an unowned pending task while this ' +
          'plan-required teammate is waiting for leader approval.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // Ownership guard for non-leader callers is now enforced inside
    // `updateTask` under the per-task lock. Doing it pre-lock used to
    // race: two teammates could both observe an unowned task and pass,
    // then the second writer would silently overwrite the first one's
    // claim. We compute the caller name here and pass it through so
    // the in-lock check has the identity it needs.
    const teammateCallerName = isTeammate() ? getAgentName() : undefined;

    // status: 'deleted' → delete the task file.
    if (this.params.status === 'deleted') {
      let ok: boolean;
      try {
        ok = await deleteTask(
          listName,
          taskId,
          teammateCallerName !== undefined
            ? { callerName: teammateCallerName }
            : undefined,
        );
      } catch (err) {
        if (err instanceof TaskOwnershipError) {
          return {
            llmContent: err.message,
            returnDisplay: err.message,
            error: { message: err.message },
          };
        }
        throw err;
      }
      if (!ok) {
        const msg = `Task #${taskId} not found.`;
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      const msg = `Task #${taskId} deleted.`;
      return {
        ...codeModeFields(() => ({ task_id: taskId, task_status: 'deleted' })),
        llmContent: msg,
        returnDisplay: msg,
      };
    }

    // Reject self-edges. They pass the existence check below (the
    // task plainly exists) and the reciprocal loops skip them, but
    // the primary `updateTask` would merge `taskId` into its own
    // `blockedBy` — and `tryAutoClaimTask` skips any task with a
    // non-empty `blockedBy`, so the task silently becomes
    // unclaimable forever (it can never complete to unblock itself).
    if (
      this.params.addBlocks?.includes(taskId) ||
      this.params.addBlockedBy?.includes(taskId)
    ) {
      const msg =
        `Cannot update task #${taskId}: a task cannot block ` +
        `or be blocked by itself.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Reject dependency edges that point at tasks which don't
    // exist yet. Without this the primary `updateTask` happily
    // persists the bad id into `blocks` / `blockedBy`, while the
    // reciprocal `updateTask` returns undefined silently — so
    // the tool reports success but the task is now permanently
    // blocked by a phantom id and auto-claim will never unblock
    // it.
    const referencedIds = new Set<string>();
    for (const id of this.params.addBlocks ?? []) {
      if (id !== taskId) referencedIds.add(id);
    }
    for (const id of this.params.addBlockedBy ?? []) {
      if (id !== taskId) referencedIds.add(id);
    }
    if (referencedIds.size > 0) {
      const missing: string[] = [];
      await Promise.all(
        Array.from(referencedIds).map(async (id) => {
          const t = await getTask(listName, id);
          if (!t) missing.push(id);
        }),
      );
      if (missing.length > 0) {
        const ids = missing
          .sort()
          .map((id) => `#${id}`)
          .join(', ');
        const msg =
          `Cannot update task #${taskId}: ` +
          `referenced task${missing.length === 1 ? '' : 's'} ` +
          `${ids} not found.`;
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }

      // Reject edges that would close a dependency cycle. Every task
      // on a cycle has a non-empty `blockedBy` that no completion can
      // ever clear, so auto-claim skips the whole ring forever with no
      // error surfaced anywhere. Best-effort (a concurrent task_update
      // could race in a conflicting edge between this check and the
      // write), but it catches the realistic case: one agent wiring up
      // a graph one call at a time.
      const cycle = await findDependencyCycle(
        listName,
        taskId,
        this.params.addBlocks ?? [],
        this.params.addBlockedBy ?? [],
      );
      if (cycle) {
        const msg =
          `Cannot update task #${taskId}: this would create a ` +
          `dependency cycle (${cycle.map((id) => `#${id}`).join(' → ')}).`;
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // Auto-assign owner on in_progress if caller doesn't
    // specify one. In the leader context getAgentName() is
    // undefined, so require an explicit owner to avoid
    // orphaning the task.
    const autoOwner =
      this.params.status === 'in_progress' && this.params.owner === undefined
        ? getAgentName()
        : undefined;
    const explicitOwner =
      this.params.owner === undefined
        ? undefined
        : sanitizeName(this.params.owner);
    if (
      this.params.owner !== undefined &&
      this.params.owner !== '' &&
      !explicitOwner
    ) {
      const msg =
        `Cannot assign task #${taskId}: owner must include at least one ` +
        `letter, number, or hyphen.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    if (
      scope.kind === 'team' &&
      this.params.status === 'in_progress' &&
      !this.params.owner &&
      !autoOwner
    ) {
      const msg =
        `Cannot move task #${taskId} to in_progress without ` +
        `an owner. Specify the "owner" parameter.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // The pre-update snapshot feeds the assignment checks below (#9282):
    // what matters is whether THIS call changed the owner or moved the
    // task into in_progress, not the post-update state alone.
    const existing = await getTask(listName, taskId);
    if (!existing) {
      // Answer existence BEFORE the assignment gates below, so a call on
      // a missing task reports "not found" instead of a wrong reason
      // derived from the empty snapshot (e.g. a phantom blocked-by
      // refusal built from this same call's addBlockedBy).
      const msg = `Task #${taskId} not found.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // A manual owner assignment can only be delivered to an existing,
    // non-shutting-down teammate (#9282): auto-claim consumes pending,
    // UNOWNED tasks only, so an owned in_progress task has no delivery
    // path other than the direct dispatch. Validate before the write —
    // persisting any other assignment would report success for a task
    // that can never arrive.
    const teamManager =
      scope.kind === 'team' ? (this.config.getTeamManager?.() ?? null) : null;
    const existingOwner = existing?.owner
      ? sanitizeName(existing.owner)
      : undefined;
    const nextOwner = explicitOwner ?? autoOwner ?? existing?.owner;
    const nextStatus = this.params.status ?? existing?.status;
    const statusBecameInProgress =
      this.params.status === 'in_progress' &&
      existing?.status !== 'in_progress';
    const ownerChanged =
      explicitOwner !== undefined && explicitOwner !== existingOwner;
    const nextBlockedBy = new Set(existing?.blockedBy ?? []);
    for (const blockedBy of this.params.addBlockedBy ?? []) {
      nextBlockedBy.add(blockedBy);
    }
    const shouldDispatchAssignment =
      scope.kind === 'team' &&
      nextStatus === 'in_progress' &&
      !!nextOwner &&
      nextOwner !== teammateCallerName &&
      (ownerChanged || statusBecameInProgress);
    if (shouldDispatchAssignment && nextBlockedBy.size > 0) {
      const msg =
        `Cannot assign task #${taskId} to "${nextOwner}" while it is ` +
        `blocked by ${Array.from(nextBlockedBy)
          .map((id) => `#${id}`)
          .join(', ')}. Complete or remove the blocker first.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }
    if (explicitOwner && teamManager && shouldDispatchAssignment) {
      const refusal = teamManager.validateTaskOwner(explicitOwner);
      if (refusal) {
        return {
          llmContent: refusal,
          returnDisplay: refusal,
          error: { message: refusal },
        };
      }
    }

    let task;
    try {
      const updateOptions =
        teammateCallerName !== undefined
          ? { callerName: teammateCallerName }
          : explicitOwner !== undefined || this.params.status !== undefined
            ? {
                expectedOwner: existingOwner ?? null,
                expectedStatus: existing.status,
              }
            : undefined;
      task = await updateTask(
        listName,
        taskId,
        {
          status: this.params.status,
          owner: explicitOwner ?? autoOwner,
          subject: this.params.subject,
          description: this.params.description,
          activeForm: this.params.activeForm,
          metadata: this.params.metadata,
          addBlocks: this.params.addBlocks,
          addBlockedBy: this.params.addBlockedBy,
        },
        updateOptions,
      );
    } catch (err) {
      if (
        err instanceof TaskOwnershipError ||
        err instanceof TaskSnapshotChangedError
      ) {
        const dispatchHint =
          err instanceof TaskSnapshotChangedError && explicitOwner !== undefined
            ? ' A content-only task_update persists changes without ' +
              're-delivering the assignment.'
            : '';
        const message = err.message + dispatchHint;
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message },
        };
      }
      throw err;
    }

    if (!task) {
      const msg = `Task #${taskId} not found.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Dispatch the manual assignment (#9282). Auto-claim only consumes
    // pending, unowned tasks, so an owned in_progress task has exactly
    // one delivery path: this prompt. Fire it when THIS call assigned
    // the work — the owner changed, or the task moved into in_progress
    // under its owner — and never for a self-claim (the caller already
    // knows; it just made the call). Re-asserting an unchanged
    // owner+status dispatches nothing, so a retried task_update cannot
    // double-deliver the same assignment.
    let dispatchFailure:
      | {
          llmContent: string;
          returnDisplay: string;
          error: { message: string };
        }
      | undefined;
    // Compare on the sanitized owner: tasks persisted before the
    // canonicalization above landed keep their raw spelling, and a
    // raw-vs-sanitized comparison would fire a fresh assignment prompt
    // on every innocent touch of such a task.
    const persistedOwner = task.owner ? sanitizeName(task.owner) : undefined;
    if (
      teamManager &&
      task.status === 'in_progress' &&
      persistedOwner &&
      // Leader-owned tasks need no delivery: the leader has no backend
      // agent handle to receive a dispatch prompt, so nothing can be
      // delivered; the exclusion keeps a leader's self-assignment from
      // surfacing a dispatch failure. When a teammate assigns to the
      // leader the update persists with a plain success and the leader
      // sees the task on its next task_list (no notification path).
      persistedOwner !== LEADER_NAME &&
      persistedOwner !== teammateCallerName &&
      (explicitOwner !== undefined || this.params.status !== undefined) &&
      (persistedOwner !== existingOwner || statusBecameInProgress)
    ) {
      const dispatched = await teamManager.dispatchAssignedTask(task);
      if (!dispatched) {
        const msg =
          `Task #${taskId} was updated (status: ${task.status}, ` +
          `owner: ${task.owner}), but the assignment prompt could not ` +
          `be delivered. Reassign the task to a different active ` +
          `teammate to retry delivery.`;
        dispatchFailure = {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // Mirror dependency edges so auto-claim and completion-unblock
    // see a consistent graph: A.blocks=[B] implies B.blockedBy=[A]
    // and vice versa. Updating only one side leaves dependents either
    // permanently blocked or runnable too early.
    //
    // Exception: when this same call also completes the task, do NOT
    // mirror addBlocks into the dependents' blockedBy. A completed task
    // can't block anything, and the primary updateTask's
    // completion-unblock already ran (before this reciprocal), so it
    // couldn't clear an edge that didn't exist yet — adding it here
    // would leave the dependent permanently blocked by an already-
    // completed task (verified repro: task_update({status:'completed',
    // addBlocks:['X']}) left X blockedBy the just-completed task).
    // The reciprocal mirror must bypass the ownership guard (a teammate
    // editing its own task's edges has to touch the neighbor it points
    // at, which it may not own). Pass the RECIPROCAL_CALLER sentinel
    // rather than an empty callerName so the intentional bypass is
    // greppable in logs; it can never collide with a real teammate
    // identity (agent names are sanitized to [a-z0-9-]).
    const reciprocalUpdates: Array<Promise<unknown>> = [];
    if (this.params.addBlocks?.length && this.params.status !== 'completed') {
      for (const blockedId of this.params.addBlocks) {
        if (blockedId === taskId) continue;
        reciprocalUpdates.push(
          updateTask(
            listName,
            blockedId,
            { addBlockedBy: [taskId] },
            { callerName: RECIPROCAL_CALLER },
          ),
        );
      }
    }
    if (this.params.addBlockedBy?.length) {
      for (const blockerId of this.params.addBlockedBy) {
        if (blockerId === taskId) continue;
        reciprocalUpdates.push(
          updateTask(
            listName,
            blockerId,
            { addBlocks: [taskId] },
            { callerName: RECIPROCAL_CALLER },
          ),
        );
      }
    }
    if (reciprocalUpdates.length > 0) {
      await Promise.all(reciprocalUpdates);
    }
    if (dispatchFailure) return dispatchFailure;

    const llmContent =
      `Task #${taskId} updated (status: ${task.status}` +
      (task.owner ? `, owner: ${task.owner}` : '') +
      ').';
    return {
      ...codeModeFields(() => ({
        task_id: taskId,
        task_status: task.status,
        ...(task.owner ? { owner: task.owner } : {}),
      })),
      llmContent,
      returnDisplay: llmContent,
    };
  }
}

export class TaskUpdateTool extends BaseDeclarativeTool<
  TaskUpdateParams,
  ToolResult
> {
  override readonly codeModeResultSignature =
    'task_id?: string; task_status?: string; owner?: string; truncated?: boolean';
  static readonly Name = ToolNames.TASK_UPDATE;

  constructor(private config: Config) {
    super(
      TaskUpdateTool.Name,
      ToolDisplayNames.TASK_UPDATE,
      'Update an existing task. Can change status, owner, ' +
        'subject, description, and blocking relationships. ' +
        'Set status to "deleted" to remove a task. ' +
        'Setting status to "in_progress" auto-assigns you ' +
        'as owner if no owner is set.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            description: 'ID of the task to update.',
          },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed', 'deleted'],
            description: 'New task status.',
          },
          owner: {
            type: 'string',
            description:
              'New owner agent name. ' + 'Set to empty string to unassign.',
          },
          subject: {
            type: 'string',
            maxLength: 200,
            description: 'Updated task title.',
          },
          description: {
            type: 'string',
            maxLength: 10000,
            description: 'Updated task description.',
          },
          activeForm: {
            type: 'string',
            maxLength: 200,
            description: 'Present tense label for UI.',
          },
          metadata: {
            type: 'object',
            description:
              'Metadata to merge. Set a key to null ' + 'to delete it.',
          },
          addBlocks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Task IDs that this task blocks.',
          },
          addBlockedBy: {
            type: 'array',
            items: { type: 'string' },
            description: 'Task IDs that block this task.',
          },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TaskUpdateParams,
  ): ToolInvocation<TaskUpdateParams, ToolResult> {
    return new TaskUpdateInvocation(this.config, params);
  }

  /**
   * Forward the mutating fields to the classifier. Without this the
   * base `''` sentinel projects to `task_update({})` and the AUTO
   * classifier rules on an empty call — the rewritten instruction
   * text and ownership/edge changes that `'ask'` exists to inspect
   * would be invisible to it. See task-create.ts / send-message.ts.
   */
  override toAutoClassifierInput(
    params: TaskUpdateParams,
  ): Record<string, unknown> {
    return {
      taskId: params.taskId,
      status: params.status,
      owner: params.owner,
      subject: params.subject,
      description: params.description,
      addBlocks: params.addBlocks,
      addBlockedBy: params.addBlockedBy,
    };
  }
}
