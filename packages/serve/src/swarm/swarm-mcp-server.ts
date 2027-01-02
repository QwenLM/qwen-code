/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_LIVE_WORKERS,
  SWARM_REASONING_EFFORTS,
  type SwarmAddParams,
  type SwarmApplyWorkerPatchParams,
  type SwarmBoardMessage,
  type SwarmBoardMessageType,
  type SwarmForkResetParams,
  type SwarmInspectWorkerDiffParams,
  type SwarmKvCacheWarmingStatus,
  type SwarmMemberRole,
  type SwarmMemberStatusEntry,
  type SwarmOpenFailEntry,
  type SwarmPlanDocument,
  type SwarmPlanPatch,
  type SwarmPostMessageParams,
  type SwarmReadBoardParams,
  type SwarmReasoningEffort,
  type SwarmSearchBoardParams,
  type SwarmSendDirectMessageParams,
  type SwarmUsageLedger,
  type SwarmWaitParams,
  type SwarmWorkItem,
  type SwarmWorkflowBatchParams,
  type SwarmWorkflowBatchResult,
} from './types.js';
import { isPrototypeKey } from './swarm-store.js';
import { HARD_MAX_TOKENS_CEILING } from '@qwen-code/qwen-code-core/agents/runtime/workflow-budget.js';
import type { SwarmBoardSearchResult } from './swarm-board-index.js';
import type { SwarmBudgetSummary } from './swarm-budget.js';
import type {
  ApplyWorkerPatchResult,
  InspectWorkerDiffResult,
} from './swarm-diff.js';
import {
  SWARM_BOARD_MESSAGE_TYPES,
  formatOpenFailsLine,
  isSwarmBoardMessageType,
} from './swarm-evidence.js';
import {
  SWARM_WORKFLOW_MAX_ID_CHARS,
  SWARM_WORKFLOW_MAX_ITEMS,
  SWARM_WORKFLOW_MAX_WALL_CLOCK_MS,
} from './swarm-workflow-bridge.js';

export type JsonRpcMessage = Record<string, unknown>;

export interface SwarmMcpCallerContext {
  readonly swarmId: string;
  readonly sessionId: string;
  readonly memberName: string;
  readonly role: SwarmMemberRole;
}

export interface SwarmMcpToolBackend {
  addWorkers(
    swarmId: string,
    callerName: string,
    params: SwarmAddParams,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    added: Array<{
      name: string;
      sessionId?: string;
      worktreeBranch?: string;
      forkedFrom?: string;
    }>;
    briefPosts: SwarmBoardMessage[];
    failed?: Array<{ name: string; error: string }>;
    resumed?: boolean;
  }>;
  forkResetWorker(
    swarmId: string,
    callerName: string,
    params: SwarmForkResetParams,
  ): Promise<{
    name: string;
    previousSessionId?: string;
    sessionId: string;
    resetCount: number;
    auditPostSeq: number;
    head: number;
    worktreeBranch?: string;
  }>;
  getStatus(
    swarmId: string,
    callerName: string,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    members: SwarmMemberStatusEntry[];
    openFails?: SwarmOpenFailEntry[];
    budgetSummary?: SwarmBudgetSummary;
    kpiLines?: string[];
    usage?: SwarmUsageLedger;
    kvCacheWarming?: SwarmKvCacheWarmingStatus;
  }>;
  listModels(
    swarmId: string,
    all: boolean,
    sessionId: string,
  ): Promise<{
    currentModel: string;
    models: Array<{
      id: string;
      label?: string;
      provider?: string;
      isCurrent?: boolean;
    }>;
  }>;
  switchModel(
    swarmId: string,
    callerName: string,
    params: { name: string; model: string; reason?: string },
  ): Promise<{
    switched: Array<{
      name: string;
      previousModel?: string;
      newModel: string;
      state: string;
    }>;
    skipped: Array<{ name: string; reason: string }>;
  }>;
  killWorker(
    swarmId: string,
    callerName: string,
    name: string,
  ): Promise<{
    name: string;
    worktreeRemoved?: boolean;
    worktreeError?: string;
  }>;
  setTitle(
    swarmId: string,
    callerName: string,
    title: string,
  ): Promise<{ swarmId: string; title: string }>;
  postMessage(
    swarmId: string,
    callerName: string,
    params: SwarmPostMessageParams,
  ): Promise<{
    seq: number;
    head: number;
    mentions: string[];
    all: boolean;
    deduplicated: boolean;
    warnings?: string[];
  }>;
  sendAgentDirectMessage(
    swarmId: string,
    callerName: string,
    params: SwarmSendDirectMessageParams,
  ): Promise<{
    seq: number;
    to: string;
    delivered: boolean;
    queued: boolean;
    deduplicated: boolean;
    warning?: string;
  }>;
  readBoard(
    swarmId: string,
    callerName: string,
    params: SwarmReadBoardParams,
  ): Promise<{ head: number; messages: SwarmBoardMessage[] }>;
  wait(
    swarmId: string,
    callerName: string,
    params: SwarmWaitParams,
  ): Promise<{
    parked: boolean;
    head: number;
    waitSince: number;
    mentionsOnly: boolean;
    messages: SwarmBoardMessage[];
    digestMessages?: SwarmBoardMessage[];
    omittedDigestCount?: number;
  }>;
  updatePlan(
    swarmId: string,
    callerName: string,
    patch: SwarmPlanPatch,
  ): Promise<{
    revision: number;
    doneWorkItems: number;
    totalWorkItems: number;
    threadsCount: number;
  }>;
  readPlan(
    swarmId: string,
    callerName: string,
  ): Promise<{
    plan: SwarmPlanDocument | null;
    summary: string;
  }>;
  claimWorkItem(
    swarmId: string,
    callerName: string,
    workItemId: string,
  ): Promise<{
    claimed: boolean;
    revision?: number;
    workItem?: SwarmWorkItem;
    message: string;
  }>;
  searchBoard(
    swarmId: string,
    callerName: string,
    params: SwarmSearchBoardParams,
  ): Promise<{
    head: number;
    results: SwarmBoardSearchResult[];
  }>;
  inspectWorkerDiff(
    swarmId: string,
    callerName: string,
    params: SwarmInspectWorkerDiffParams,
  ): Promise<InspectWorkerDiffResult>;
  applyWorkerPatch(
    swarmId: string,
    callerName: string,
    params: SwarmApplyWorkerPatchParams,
  ): Promise<ApplyWorkerPatchResult>;
  runWorkflowBatch(
    swarmId: string,
    callerName: string,
    params: SwarmWorkflowBatchParams,
  ): Promise<SwarmWorkflowBatchResult>;
}

const SWARM_TOOL_DEF = {
  name: 'swarm',
  description: `Manage persistent Swarm peer workers sharing an ordered public message board. Actions: add (spawn worker(s), optionally with fork: "coordinator"|"<member>" for warm context inheritance, or re-attach a stopped worker with resume: true, max ${SWARM_MAX_LIVE_WORKERS} live workers excluding coordinator; supports workspace "inherit"|"branch", n, tasks, model, reasoning_effort), fork_reset (flush a worker's decayed trajectory into a fresh context seeded with a compact verified summary while preserving roster slot, worktree, and board history), status, models, model (switch waiting/stopped worker model), kill (permanently terminate worker and remove isolated worktree; land work first), title (Coordinator only).`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'add',
          'fork_reset',
          'status',
          'models',
          'model',
          'kill',
          'title',
        ],
        description: 'Lifecycle action to perform.',
      },
      name: {
        type: 'string',
        description:
          'Canonical worker roster name (lowercase [a-z0-9][a-z0-9-_]{0,23}) for add, fork_reset, model, or kill.',
      },
      brief: {
        type: 'string',
        description:
          'Public assignment brief for add (owned files, off-limits, done criteria). Optional when resume is true.',
      },
      fork: {
        type: 'string',
        description:
          'Optional roster member name (e.g. "coordinator" or an active worker name) to fork a warm conversation snapshot from during add for prefix-cache reuse. Cannot be combined with resume: true.',
      },
      summary: {
        type: 'string',
        description:
          'Compact verified summary of progress, decisions, and next steps to seed the reset context for fork_reset.',
      },
      n: {
        type: 'integer',
        maximum: SWARM_MAX_LIVE_WORKERS,
        minimum: 1,
        description: 'Number of homogeneous copies (<name>-1..n) for add.',
      },
      tasks: {
        type: 'array',
        maxItems: SWARM_MAX_LIVE_WORKERS,
        items: { type: 'string' },
        description: 'Per-worker slice targets (<name>-1..k) for add.',
      },
      model: {
        type: 'string',
        description: 'Model ID to pin for add or switch to for model.',
      },
      reasoning_effort: {
        type: 'string',
        enum: [...SWARM_REASONING_EFFORTS],
        description:
          'Optional reasoning effort tier for add (e.g. "high" for implementers/verifiers, "medium" for read-only scouts).',
      },
      workspace: {
        type: 'string',
        enum: ['inherit', 'branch'],
        description:
          'Use inherit for the current workspace (default) or branch for a separate Git worktree and branch per worker.',
      },
      role: {
        type: 'string',
        enum: ['worker', 'verifier', 'monitor'],
        description: 'Optional worker role for add (default: worker).',
      },
      resume: {
        type: 'boolean',
        description:
          'When true, re-attach a stopped worker by its existing roster name and sessionId instead of spawning a fresh worker.',
      },
      title: {
        type: 'string',
        description: 'Short Swarm title for title.',
      },
      all: {
        type: 'boolean',
        description: 'Return full model catalog for models.',
      },
      reason: {
        type: 'string',
        description: 'Optional rationale for switching model in model.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

const planId = z
  .string()
  .min(1)
  .refine((id) => !isPrototypeKey(id));
const planEntry = {
  id: planId,
  title: z.string(),
  description: z.string().optional(),
};
const planPatch = z.strictObject({
  goal: z.string().describe('High-level Swarm goal.').optional(),
  goalSummary: z
    .string()
    .describe('Concise summary of the goal and current milestone.')
    .optional(),
  threads: z
    .array(z.strictObject({ ...planEntry, workItemIds: z.array(planId) }))
    .describe(
      'Thread groups to add or replace by id. Groups you do not list are kept.',
    )
    .optional(),
  removeThreadIds: z.array(planId).optional(),
  upsertWorkItems: z
    .array(
      z.strictObject({
        ...planEntry,
        owners: z.array(z.string()),
        status: z.enum(['queued', 'running', 'blocked', 'done', 'stopped']),
        submissionState: z
          .enum(['not_submitted', 'submitted', 'rejected'])
          .optional(),
        verificationState: z
          .enum(['unverified', 'pending', 'in_progress', 'passed', 'failed'])
          .describe(
            'Verification of the assigned deliverable. A checked review that correctly reports defects passes. Put the findings in description and on the board. Use failed when the work itself needs correction.',
          )
          .optional(),
        blockedReason: z.string().optional(),
      }),
    )
    .optional(),
  removeWorkItemIds: z.array(planId).optional(),
});

const SWARM_PLAN_TOOL_DEF = {
  name: 'swarm_plan',
  description:
    'Coordinator-only tool for atomic partial updates to the Swarm plan (plan.json) powering Overview and workstream progress. Set submissionState when a member hands off work. Set verificationState after evaluating the deliverable against its assignment. A negative review verdict can be a verified success.',
  inputSchema: z.toJSONSchema(planPatch, { target: 'draft-7' }),
};

const workflowItemId = z
  .string()
  .min(1)
  .max(SWARM_WORKFLOW_MAX_ID_CHARS)
  .refine((id) => id.trim().length > 0 && !isPrototypeKey(id.trim()));

const workflowBatchSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: workflowItemId.describe('Unique input item identifier.'),
        payload: z
          .unknown()
          .optional()
          .describe('Optional structured input payload for this item.'),
      }),
    )
    .min(1)
    .max(SWARM_WORKFLOW_MAX_ITEMS)
    .describe(
      'Enumerable input manifest. Every item id must be dispatched once via `agent(prompt, { stepId: item.id })` and returned in the collected results.',
    ),
  script: z
    .string()
    .min(1)
    .describe(
      'JavaScript workflow script executed in the Workflow sandbox. Reads `args.items` / `args.itemIds` and returns `[{ id, result }]` covering every input id.',
    ),
  args: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional extra parameters exposed as `args.extra`.'),
  max_tokens: z
    .number()
    .int()
    .positive()
    .max(HARD_MAX_TOKENS_CEILING)
    .optional()
    .describe(
      'Optional per-run output token cap (further bounded by the Swarm team budget).',
    ),
  max_wall_clock_ms: z
    .number()
    .int()
    .positive()
    .max(SWARM_WORKFLOW_MAX_WALL_CLOCK_MS)
    .optional()
    .describe('Optional wall-clock timeout in milliseconds.'),
  title: z
    .string()
    .optional()
    .describe('Optional short title recorded in the Swarm usage ledger.'),
});

const SWARM_WORKFLOW_TOOL_DEF = {
  name: 'swarm_workflow',
  description:
    'Coordinator-only tool to delegate an enumerable N-item batch to ephemeral Dynamic Workflow workers instead of spawning persistent Swarm peers. Enforces pre-dispatch and post-collection input-ID set-equality verification, counts token spend against the Swarm team budget, and propagates Swarm stop/cancel.',
  inputSchema: z.toJSONSchema(workflowBatchSchema, { target: 'draft-7' }),
};

const POST_MESSAGE_TOOL_DEF = {
  name: 'post_message',
  description:
    'Post a message to the shared Swarm message board, tagged with your daemon-bound member name. Use @member to wake specific peers (or @all only for swarm-wide decisions) and #seq to reference earlier posts. Supports typed evidence (`fact`, `fail`, `patch_summary`) with `basis`, `scope`, and `resolves_fail_seqs`.',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Message body to post to the public board.',
      },
      message_type: {
        type: 'string',
        enum: [...SWARM_BOARD_MESSAGE_TYPES],
        description:
          'Optional post classification: "post" (default), "fact" (verified finding; requires basis), "fail" (reproducible defect/blocker; requires basis), or "patch_summary" (concise change handoff).',
      },
      scope: {
        type: 'string',
        description:
          'Optional module/subsystem scope label (e.g. "auth", "swarm-store").',
      },
      basis: {
        type: 'string',
        description:
          'Required for "fact" and "fail" posts: concrete grounding evidence (file:line, command, or test output).',
      },
      resolves_fail_seqs: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        description:
          'Optional list of earlier FAIL post #seqs resolved by this post.',
      },
      request_id: {
        type: 'string',
        description: 'Optional idempotency key for retry-safe posting.',
      },
      waiting_on: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional peer names you are waiting on after this post.',
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
};

const SEND_DIRECT_MESSAGE_TOOL_DEF = {
  name: 'send_direct_message',
  description:
    'Send a private 1-on-1 direct message to a specific live Swarm peer (including "coordinator") without broadcasting to the public board. Use for focused review fixes, debugging back-and-forth, or private clarifications.',
  inputSchema: {
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description:
          'Target Swarm member name (e.g. "coordinator" or a worker roster name).',
      },
      text: {
        type: 'string',
        description: 'Private message body to send to the target member.',
      },
      urgent: {
        type: 'boolean',
        description:
          'When true, deliver as a mid-turn live steer if the target is currently working (use only for stop-loss/blocking alerts, not routine chatter).',
      },
      request_id: {
        type: 'string',
        description: 'Optional idempotency key for retry-safe delivery.',
      },
    },
    required: ['to', 'text'],
    additionalProperties: false,
  },
};

const READ_PLAN_TOOL_DEF = {
  name: 'read_plan',
  description:
    'Read-only summary of the current Swarm plan (plan.json), including goal, threads, and work item statuses/owners.',
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
};

const CLAIM_WORK_ITEM_TOOL_DEF = {
  name: 'claim_work_item',
  description:
    'Atomically claim an unassigned queued work item from plan.json. Succeeds only when the item is "queued" with no active owner and you currently own 0 "running" work items.',
  inputSchema: {
    type: 'object',
    properties: {
      work_item_id: {
        type: 'string',
        description: 'ID of the queued work item to claim.',
      },
    },
    required: ['work_item_id'],
    additionalProperties: false,
  },
};

const SEARCH_BOARD_TOOL_DEF = {
  name: 'search_board',
  description:
    'Search the Swarm board with BM25 lexical relevance + decaying peer-citation ranking. Strictly filters to lexically matching posts (Rel > 0) and includes downstream referenced_by citations.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query keywords.',
      },
      top_k: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Maximum number of ranked posts to return (default: 8).',
      },
      message_types: {
        type: 'array',
        items: { type: 'string', enum: [...SWARM_BOARD_MESSAGE_TYPES] },
        description:
          'Optional filter restricting search to specific post types (e.g. ["fact", "fail"]).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

const INSPECT_WORKER_DIFF_TOOL_DEF = {
  name: 'inspect_worker_diff',
  description:
    'Inspect `git diff --stat HEAD...<workerBranch>` and optional scoped file diffs for a Swarm worker running in an isolated branch worktree.',
  inputSchema: {
    type: 'object',
    properties: {
      member: {
        type: 'string',
        description: 'Target worker roster name with an isolated branch.',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional relative repository file paths to expand full diffs for.',
      },
      max_chars: {
        type: 'integer',
        minimum: 100,
        maximum: 50000,
        description:
          'Maximum diff output length in characters (default: 6000).',
      },
    },
    required: ['member'],
    additionalProperties: false,
  },
};

const APPLY_WORKER_PATCH_TOOL_DEF = {
  name: 'apply_worker_patch',
  description:
    'Safely copy selected relative file paths from another worker branch into your own isolated branch worktree. Refuses the entire batch if any requested path has local uncommitted modifications.',
  inputSchema: {
    type: 'object',
    properties: {
      member: {
        type: 'string',
        description: 'Source worker roster name with an isolated branch.',
      },
      paths: {
        type: 'array',
        minItems: 1,
        items: { type: 'string' },
        description: 'Relative file paths to copy from the source branch.',
      },
    },
    required: ['member', 'paths'],
    additionalProperties: false,
  },
};

const READ_BOARD_TOOL_DEF = {
  name: 'read_board',
  description:
    'Read messages from the shared Swarm message board in ascending seq order. Pass since to read only posts after your last seen seq, seqs to read specific post numbers, or optional from/mentions/search filters.',
  inputSchema: {
    type: 'object',
    properties: {
      since: {
        type: 'integer',
        minimum: 0,
        description: 'Return oldest posts with seq > since.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum number of posts to return (default: 20).',
      },
      seqs: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        description: 'Return only these exact post sequence numbers.',
      },
      from: {
        type: 'string',
        description:
          'Optional filter: only return posts authored by this member name.',
      },
      mentions: {
        type: 'string',
        description:
          'Optional filter: only return posts mentioning this member name (or "all" for @all broadcasts).',
      },
      search: {
        type: 'string',
        description:
          'Optional filter: case-insensitive substring match against post text.',
      },
    },
    additionalProperties: false,
  },
};

const SWARM_WAIT_TOOL_DEF = {
  name: 'swarm_wait',
  description:
    'Register non-blocking wait intent on the Swarm board and conclude your turn cleanly at zero idle token cost. Pass since as the highest seq you have read.',
  inputSchema: {
    type: 'object',
    properties: {
      since: {
        type: 'integer',
        minimum: 0,
        description:
          'Highest seq already read; wake for qualifying posts after this seq.',
      },
      mentions_only: {
        type: 'boolean',
        description: 'Wake only on @your-name or @all (default: true).',
      },
      waiting_on: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional peer names you are waiting on.',
      },
    },
    additionalProperties: false,
  },
};

export interface WakePostPartition {
  fullPosts: SwarmBoardMessage[];
  digestPosts: SwarmBoardMessage[];
  omittedDigestCount: number;
}

const DIGEST_SNIPPET_MAX_CHARS = 80;

function formatTargetsSuffix(m: SwarmBoardMessage): string {
  return m.all
    ? ' -> @all'
    : m.mentions.length > 0
      ? ` -> ${m.mentions.map((x) => `@${x}`).join(' ')}`
      : '';
}

export function formatBoardMessages(
  messages: readonly SwarmBoardMessage[],
): string {
  if (messages.length === 0) return '(no matching posts)';
  return messages
    .map((m) => {
      const badge =
        m.messageType && m.messageType !== 'post'
          ? ` [${m.messageType.toUpperCase()}]`
          : '';
      const scope = m.scope ? ` (scope: ${m.scope})` : '';
      const extras: string[] = [];
      if (m.basis) extras.push(`Basis: ${m.basis}`);
      if (m.resolvesFailSeqs && m.resolvesFailSeqs.length > 0) {
        extras.push(
          `Resolves FAIL: ${m.resolvesFailSeqs.map((s) => `#${s}`).join(', ')}`,
        );
      }
      const suffix = extras.length > 0 ? `\n${extras.join('\n')}` : '';
      return `#${m.seq}${badge}${scope} @${m.agent}${formatTargetsSuffix(m)}:\n${m.text}${suffix}`;
    })
    .join('\n\n');
}

export function formatDigestMessages(
  digestPosts: readonly SwarmBoardMessage[],
  omittedDigestCount = 0,
): string {
  const lines = digestPosts.map((m) => {
    const singleLine = m.text.replace(/\s+/g, ' ').trim();
    const snippet =
      singleLine.length > DIGEST_SNIPPET_MAX_CHARS
        ? `${singleLine.slice(0, DIGEST_SNIPPET_MAX_CHARS)}...`
        : singleLine;
    return `#${m.seq} @${m.agent}${formatTargetsSuffix(m)}: ${snippet}`;
  });
  if (omittedDigestCount > 0) {
    lines.push(
      `... and ${omittedDigestCount} older posts not delivered; call read_board(seqs) if needed`,
    );
  }
  return lines.join('\n');
}

export function formatWakePartition(partition: WakePostPartition): string {
  const hasDigest =
    partition.digestPosts.length > 0 || partition.omittedDigestCount > 0;
  if (!hasDigest) {
    return formatBoardMessages(partition.fullPosts);
  }
  const sections: string[] = [];
  if (partition.fullPosts.length > 0) {
    sections.push(
      `[Direct / Mentioned Messages]\n${formatBoardMessages(partition.fullPosts)}`,
    );
  }
  sections.push(
    `[Other Board Activity (digest only; call read_board(seqs) if relevant)]\n${formatDigestMessages(partition.digestPosts, partition.omittedDigestCount)}`,
  );
  return sections.join('\n\n');
}

function formatStatusLines(
  title: string,
  head: number,
  members: readonly SwarmMemberStatusEntry[],
  usage?: SwarmUsageLedger,
  kvCacheWarming?: SwarmKvCacheWarmingStatus,
): string {
  const lines: string[] = [`Swarm "${title}" (head: #${head})`];
  if (
    usage &&
    (usage.budgetTokens !== null ||
      usage.totalOutputTokens > 0 ||
      usage.workflowRuns.length > 0)
  ) {
    const budgetPart =
      usage.budgetTokens !== null
        ? `${usage.totalOutputTokens} / ${usage.budgetTokens} output tokens`
        : `${usage.totalOutputTokens} output tokens`;
    lines.push(
      `Usage: ${budgetPart} (workflows: ${usage.workflowOutputTokens}, peers: ${usage.memberOutputTokens}, runs: ${usage.workflowRuns.length})`,
    );
  }
  if (kvCacheWarming?.enabled) {
    lines.push(
      `KV warming: ${kvCacheWarming.warmingActive ? 'active' : 'idle'} (interval=${kvCacheWarming.intervalMs}ms, threshold=${kvCacheWarming.minContextTokens} tokens, warms=${kvCacheWarming.warmCount})`,
    );
  }
  for (const m of members) {
    const flags: string[] = [m.state];
    if (m.awaitingApproval) flags.push('awaiting_approval');
    if (m.model) flags.push(`model=${m.model}`);
    if (m.forkedFrom) flags.push(`fork=${m.forkedFrom}`);
    if (m.resetCount && m.resetCount > 0) flags.push(`resets=${m.resetCount}`);
    if (m.workspaceMode !== 'inherit') {
      flags.push(
        m.worktreeBranch
          ? `${m.workspaceMode}:${m.worktreeBranch}`
          : m.workspaceMode,
      );
    }
    if (m.unread > 0) flags.push(`unread=${m.unread}`);
    const activity = m.activity ? ` — ${m.activity}` : '';
    lines.push(`- ${m.name} (${m.role}): ${flags.join(', ')}${activity}`);
  }
  return lines.join('\n');
}

function toolSuccess(
  text: string,
  structuredContent?: Record<string, unknown>,
): {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
} {
  return structuredContent
    ? { content: [{ type: 'text', text }], structuredContent }
    : { content: [{ type: 'text', text }] };
}

function toolError(text: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * In-process JSON-RPC 2.0 MCP server for daemon-managed Swarm sessions.
 *
 * Mounted per session through `ClientMcpSenderRegistry.setSession(..., { firstParty: true })`
 * and `bridge.addSessionRuntimeMcpServer(..., { firstParty: true })`, requiring
 * zero built-in core tools and zero `packages/harness` changes.
 */
export class SwarmMcpServer {
  constructor(private readonly backend: SwarmMcpToolBackend) {}

  listTools(role: SwarmMemberRole): unknown[] {
    return role === 'coordinator'
      ? [
          SWARM_TOOL_DEF,
          SWARM_PLAN_TOOL_DEF,
          READ_PLAN_TOOL_DEF,
          SWARM_WORKFLOW_TOOL_DEF,
          POST_MESSAGE_TOOL_DEF,
          SEND_DIRECT_MESSAGE_TOOL_DEF,
          READ_BOARD_TOOL_DEF,
          SEARCH_BOARD_TOOL_DEF,
          INSPECT_WORKER_DIFF_TOOL_DEF,
          SWARM_WAIT_TOOL_DEF,
        ]
      : [
          SWARM_TOOL_DEF,
          READ_PLAN_TOOL_DEF,
          CLAIM_WORK_ITEM_TOOL_DEF,
          POST_MESSAGE_TOOL_DEF,
          SEND_DIRECT_MESSAGE_TOOL_DEF,
          READ_BOARD_TOOL_DEF,
          SEARCH_BOARD_TOOL_DEF,
          INSPECT_WORKER_DIFF_TOOL_DEF,
          APPLY_WORKER_PATCH_TOOL_DEF,
          SWARM_WAIT_TOOL_DEF,
        ];
  }

  async handleMessage(
    rawMessage: unknown,
    context: SwarmMcpCallerContext,
  ): Promise<JsonRpcMessage> {
    if (typeof rawMessage !== 'object' || rawMessage === null) {
      return { jsonrpc: '2.0', result: {} };
    }
    const message = rawMessage as JsonRpcMessage;
    const id = message['id'];
    if (id === undefined || id === null) {
      // MCP notifications (e.g. notifications/initialized) have no id;
      // ACP's client_mcp/message transport expects a non-null JSON-RPC ack payload.
      return { jsonrpc: '2.0', result: {} };
    }

    try {
      const result = await this.dispatch(message, context);
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private async dispatch(
    message: JsonRpcMessage,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const method = message['method'];
    if (method === 'initialize') {
      const params = (message['params'] as Record<string, unknown>) ?? {};
      const protocolVersion =
        typeof params['protocolVersion'] === 'string'
          ? params['protocolVersion']
          : '2025-03-26';
      return {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'qwen-daemon-swarm', version: '1.0.0' },
      };
    }

    if (method === 'ping') {
      return {};
    }

    if (method === 'tools/list') {
      return { tools: this.listTools(context.role) };
    }

    if (method === 'tools/call') {
      const params = (message['params'] as Record<string, unknown>) ?? {};
      const name = typeof params['name'] === 'string' ? params['name'] : '';
      const args =
        typeof params['arguments'] === 'object' && params['arguments'] !== null
          ? (params['arguments'] as Record<string, unknown>)
          : {};
      return this.callTool(name, args, context);
    }

    throw new Error(`Unsupported MCP method "${String(method)}".`);
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    try {
      switch (name) {
        case 'swarm':
          return await this.handleSwarmTool(args, context);
        case 'swarm_plan':
          return await this.handleSwarmPlanTool(args, context);
        case 'read_plan':
          return await this.handleReadPlanTool(context);
        case 'claim_work_item':
          return await this.handleClaimWorkItemTool(args, context);
        case 'swarm_workflow':
          return await this.handleSwarmWorkflowTool(args, context);
        case 'post_message':
          return await this.handlePostMessageTool(args, context);
        case 'send_direct_message':
          return await this.handleSendDirectMessageTool(args, context);
        case 'read_board':
          return await this.handleReadBoardTool(args, context);
        case 'search_board':
          return await this.handleSearchBoardTool(args, context);
        case 'inspect_worker_diff':
          return await this.handleInspectWorkerDiffTool(args, context);
        case 'apply_worker_patch':
          return await this.handleApplyWorkerPatchTool(args, context);
        case 'swarm_wait':
          return await this.handleSwarmWaitTool(args, context);
        default:
          return toolError(`Unknown swarm MCP tool "${name}".`);
      }
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error));
    }
  }

  private async handleSwarmTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const action = typeof args['action'] === 'string' ? args['action'] : '';
    switch (action) {
      case 'add': {
        const trimmedName =
          typeof args['name'] === 'string' ? args['name'].trim() : '';
        if (!trimmedName) {
          return toolError('`name` is required for swarm action "add".');
        }
        if (isPrototypeKey(trimmedName)) {
          return toolError(
            `Invalid swarm member name "${trimmedName}". Reserved prototype key.`,
          );
        }
        const resume = args['resume'] === true;
        const brief = typeof args['brief'] === 'string' ? args['brief'] : '';
        if (!resume && !brief.trim()) {
          return toolError('`brief` is required for swarm action "add".');
        }
        let forkFrom: string | undefined;
        if (args['fork'] !== undefined) {
          if (typeof args['fork'] !== 'string') {
            return toolError(
              '`fork` must be a non-empty roster member name (e.g. "coordinator").',
            );
          }
          const normalizedFork = args['fork'].trim().replace(/^@/, '').trim();
          if (!normalizedFork) {
            return toolError(
              '`fork` must be a non-empty roster member name (e.g. "coordinator").',
            );
          }
          if (isPrototypeKey(normalizedFork)) {
            return toolError(
              `Invalid swarm member name "${normalizedFork}". Reserved prototype key.`,
            );
          }
          if (resume) {
            return toolError('Cannot combine `fork` with `resume: true`.');
          }
          forkFrom = normalizedFork;
        }
        const workspace = args['workspace'];
        if (
          workspace !== undefined &&
          workspace !== 'inherit' &&
          workspace !== 'branch' &&
          workspace !== 'share'
        ) {
          return toolError('Workspace must be "inherit" or "branch".');
        }
        let reasoningEffort: SwarmReasoningEffort | undefined;
        if (args['reasoning_effort'] !== undefined) {
          if (
            typeof args['reasoning_effort'] !== 'string' ||
            !(SWARM_REASONING_EFFORTS as readonly string[]).includes(
              args['reasoning_effort'],
            )
          ) {
            return toolError(
              `\`reasoning_effort\` must be one of: ${SWARM_REASONING_EFFORTS.join(', ')}.`,
            );
          }
          reasoningEffort = args['reasoning_effort'] as SwarmReasoningEffort;
        }
        const res = await this.backend.addWorkers(
          context.swarmId,
          context.memberName,
          {
            name: trimmedName,
            ...(brief.trim() ? { brief } : {}),
            ...(resume ? { resume: true } : {}),
            ...(forkFrom ? { fork: forkFrom } : {}),
            ...(typeof args['n'] === 'number' ? { n: args['n'] } : {}),
            ...(Array.isArray(args['tasks'])
              ? {
                  tasks: args['tasks'].filter(
                    (t): t is string => typeof t === 'string',
                  ),
                }
              : {}),
            ...(typeof args['model'] === 'string'
              ? { model: args['model'] }
              : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(workspace !== undefined ? { workspace } : {}),
            ...(args['role'] === 'worker' ||
            args['role'] === 'verifier' ||
            args['role'] === 'monitor'
              ? { role: args['role'] }
              : {}),
          },
        );
        const names = res.added.map((m) => m.name).join(', ');
        const seqs = res.briefPosts.map((p) => `#${p.seq}`).join(', ');
        const verb = res.resumed
          ? `Resumed worker ${names}`
          : forkFrom
            ? `Added ${res.added.length} warm-forked worker(s) from @${forkFrom}: ${names}`
            : `Added ${res.added.length} worker(s): ${names}`;
        const briefNote = seqs ? `brief ${seqs}, ` : '';
        const failedNote =
          res.failed && res.failed.length > 0
            ? `\nFailed (${res.failed.length}): ${res.failed.map((f) => `${f.name} (${f.error})`).join('; ')}`
            : '';
        return toolSuccess(
          `${verb} (${briefNote}head #${res.head}, swarmId: ${res.swarmId}).${failedNote}`,
          {
            type: 'swarm_result',
            action: 'add',
            swarmId: res.swarmId,
            title: res.title,
            head: res.head,
            ...(forkFrom ? { forkedFrom: forkFrom } : {}),
          },
        );
      }

      case 'fork_reset': {
        const rawName =
          typeof args['name'] === 'string' ? args['name'].trim() : '';
        const targetName = rawName.startsWith('@')
          ? rawName.slice(1).trim()
          : rawName;
        if (!targetName) {
          return toolError('`name` is required for swarm action "fork_reset".');
        }
        if (isPrototypeKey(targetName)) {
          return toolError(
            `Invalid swarm member name "${targetName}". Reserved prototype key.`,
          );
        }
        if (targetName === SWARM_COORDINATOR_NAME) {
          return toolError(
            'Resetting the coordinator session via `swarm(action: "fork_reset")` is not supported because the coordinator is bound to the host conversation; pass a worker roster name.',
          );
        }
        const summary =
          typeof args['summary'] === 'string' ? args['summary'].trim() : '';
        if (!summary) {
          return toolError(
            '`summary` is required for swarm action "fork_reset".',
          );
        }
        const res = await this.backend.forkResetWorker(
          context.swarmId,
          context.memberName,
          { name: targetName, summary },
        );
        const branchNote = res.worktreeBranch
          ? `, worktree ${res.worktreeBranch} preserved`
          : '';
        return toolSuccess(
          `Reset context for worker "${res.name}" (reset #${res.resetCount}, audit post #${res.auditPostSeq}, head #${res.head}${branchNote}).`,
          {
            type: 'swarm_result',
            action: 'fork_reset',
            swarmId: context.swarmId,
            name: res.name,
            sessionId: res.sessionId,
            resetCount: res.resetCount,
            auditPostSeq: res.auditPostSeq,
            head: res.head,
          },
        );
      }

      case 'status': {
        const status = await this.backend.getStatus(
          context.swarmId,
          context.memberName,
        );
        const sections = [
          formatStatusLines(
            status.title,
            status.head,
            status.members,
            status.usage,
            status.kvCacheWarming,
          ),
          formatOpenFailsLine(status.openFails ?? []),
          ...(status.kpiLines ?? []),
          `swarmId: ${status.swarmId}`,
        ];
        return toolSuccess(sections.join('\n'), {
          type: 'swarm_result',
          action: 'status',
          swarmId: status.swarmId,
          title: status.title,
          head: status.head,
          ...(status.openFails ? { openFails: status.openFails } : {}),
          ...(status.budgetSummary ? { budget: status.budgetSummary } : {}),
          ...(status.usage ? { usage: status.usage } : {}),
          ...(status.kvCacheWarming
            ? { kvCacheWarming: status.kvCacheWarming }
            : {}),
        });
      }

      case 'models': {
        const res = await this.backend.listModels(
          context.swarmId,
          args['all'] === true,
          context.sessionId,
        );
        const lines = [
          `Current model: ${res.currentModel}`,
          ...res.models.map(
            (m) =>
              `- ${m.id}${m.label && m.label !== m.id ? ` (${m.label})` : ''}${m.provider ? ` [${m.provider}]` : ''}${m.isCurrent ? ' *current*' : ''}`,
          ),
        ];
        return toolSuccess(lines.join('\n'));
      }

      case 'model': {
        const model =
          typeof args['model'] === 'string' ? args['model'].trim() : '';
        if (!model) {
          return toolError('`model` is required for swarm action "model".');
        }
        const targetName =
          typeof args['name'] === 'string' ? args['name'].trim() : '';
        if (!targetName || targetName === SWARM_COORDINATOR_NAME) {
          return toolError(
            'Switching the coordinator model via `swarm(action: "model")` is not supported; pass a worker name (or "all" / "<base>-*") or use `/model` for the coordinator.',
          );
        }
        if (isPrototypeKey(targetName)) {
          return toolError(
            `Invalid swarm member name "${targetName}". Reserved prototype key.`,
          );
        }
        const res = await this.backend.switchModel(
          context.swarmId,
          context.memberName,
          {
            name: targetName,
            model,
            ...(typeof args['reason'] === 'string'
              ? { reason: args['reason'] }
              : {}),
          },
        );
        const parts: string[] = [];
        if (res.switched.length > 0) {
          parts.push(
            `Switched: ${res.switched
              .map(
                (s) =>
                  `${s.name} (${s.previousModel ?? 'default'} -> ${s.newModel}, ${s.state})`,
              )
              .join(', ')}`,
          );
        }
        if (res.skipped.length > 0) {
          parts.push(
            `Skipped: ${res.skipped
              .map((s) => `${s.name} (${s.reason})`)
              .join(', ')}`,
          );
        }
        return toolSuccess(
          parts.join('\n') || 'No members matched model switch.',
        );
      }

      case 'kill': {
        const targetName =
          typeof args['name'] === 'string' ? args['name'].trim() : '';
        if (!targetName) {
          return toolError('`name` is required for swarm action "kill".');
        }
        if (isPrototypeKey(targetName)) {
          return toolError(
            `Invalid swarm member name "${targetName}". Reserved prototype key.`,
          );
        }
        const res = await this.backend.killWorker(
          context.swarmId,
          context.memberName,
          targetName,
        );
        const wtNote = res.worktreeRemoved
          ? ' (isolated worktree removed)'
          : res.worktreeError
            ? ` (worktree cleanup warning: ${res.worktreeError})`
            : '';
        return toolSuccess(`Permanently killed worker "${res.name}"${wtNote}.`);
      }

      case 'title': {
        if (context.role !== 'coordinator') {
          return toolError('Only the Swarm Coordinator may set the title.');
        }
        const title =
          typeof args['title'] === 'string' ? args['title'].trim() : '';
        if (!title) {
          return toolError('`title` is required for swarm action "title".');
        }
        const res = await this.backend.setTitle(
          context.swarmId,
          context.memberName,
          title,
        );
        return toolSuccess(`Swarm title set to "${res.title}".`);
      }

      default:
        return toolError(`Unknown swarm action "${action}".`);
    }
  }

  private async handleSwarmPlanTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    if (context.role !== 'coordinator') {
      return toolError(
        'Only the Swarm Coordinator may call `swarm_plan`. Post status updates to the board with `post_message` instead.',
      );
    }
    const patch = planPatch.safeParse(args);
    if (!patch.success) return toolError(patch.error.message);
    const res = await this.backend.updatePlan(
      context.swarmId,
      context.memberName,
      patch.data,
    );
    return toolSuccess(
      `Swarm plan updated (rev ${res.revision}): ${res.doneWorkItems}/${res.totalWorkItems} work items done across ${res.threadsCount} thread(s).`,
    );
  }

  private async handleSwarmWorkflowTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    if (context.role !== 'coordinator') {
      return toolError('Only the Swarm Coordinator may call `swarm_workflow`.');
    }
    const parsed = workflowBatchSchema.safeParse(args);
    if (!parsed.success) return toolError(parsed.error.message);
    const data = parsed.data;
    const res = await this.backend.runWorkflowBatch(
      context.swarmId,
      context.memberName,
      {
        items: data.items,
        script: data.script,
        ...(data.args !== undefined ? { args: data.args } : {}),
        ...(data.max_tokens !== undefined
          ? { maxTokens: data.max_tokens }
          : {}),
        ...(data.max_wall_clock_ms !== undefined
          ? { maxWallClockMs: data.max_wall_clock_ms }
          : {}),
        ...(data.title !== undefined && data.title.trim()
          ? { title: data.title.trim() }
          : {}),
      },
    );
    const budgetSummary =
      res.usage.teamBudgetTokens !== null
        ? `${res.usage.teamTotalOutputTokens}/${res.usage.teamBudgetTokens} team tokens`
        : `${res.usage.teamTotalOutputTokens} team tokens`;
    const header = `Swarm workflow ${res.runId} verified ${res.verification.collectedCount}/${res.verification.expectedCount} items (${res.usage.outputTokens} run output tokens; ${budgetSummary}).`;
    const preview = res.results
      .map((item) => {
        const rendered =
          typeof item.result === 'string'
            ? item.result
            : (JSON.stringify(item.result) ?? 'null');
        return `- ${item.id}: ${rendered}`;
      })
      .join('\n');
    return toolSuccess(`${header}\n${preview}`, {
      type: 'swarm_workflow_result',
      ...res,
    });
  }

  private async handlePostMessageTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const text = typeof args['text'] === 'string' ? args['text'] : '';
    if (!text.trim()) {
      return toolError('`text` must be a non-empty string.');
    }
    let messageType: SwarmBoardMessageType | undefined;
    if (args['message_type'] !== undefined) {
      if (!isSwarmBoardMessageType(args['message_type'])) {
        return toolError(
          `\`message_type\` must be one of: ${SWARM_BOARD_MESSAGE_TYPES.join(', ')}.`,
        );
      }
      messageType = args['message_type'];
    }
    let resolvesFailSeqs: number[] | undefined;
    if (args['resolves_fail_seqs'] !== undefined) {
      if (!Array.isArray(args['resolves_fail_seqs'])) {
        return toolError('`resolves_fail_seqs` must be an array of integers.');
      }
      resolvesFailSeqs = [];
      for (const entry of args['resolves_fail_seqs']) {
        if (
          typeof entry !== 'number' ||
          !Number.isInteger(entry) ||
          entry < 1
        ) {
          return toolError(
            '`resolves_fail_seqs` must contain positive integer sequence numbers.',
          );
        }
        resolvesFailSeqs.push(entry);
      }
    }
    const res = await this.backend.postMessage(
      context.swarmId,
      context.memberName,
      {
        text,
        ...(messageType ? { messageType } : {}),
        ...(typeof args['scope'] === 'string' && args['scope'].trim()
          ? { scope: args['scope'].trim() }
          : {}),
        ...(typeof args['basis'] === 'string' && args['basis'].trim()
          ? { basis: args['basis'].trim() }
          : {}),
        ...(resolvesFailSeqs && resolvesFailSeqs.length > 0
          ? { resolvesFailSeqs }
          : {}),
        ...(typeof args['request_id'] === 'string' && args['request_id'].trim()
          ? { requestId: args['request_id'].trim() }
          : {}),
        ...(Array.isArray(args['waiting_on'])
          ? {
              waitingOn: args['waiting_on'].filter(
                (w): w is string => typeof w === 'string',
              ),
            }
          : {}),
      },
    );
    const targets = res.all
      ? '@all'
      : res.mentions.length > 0
        ? res.mentions.map((m) => `@${m}`).join(', ')
        : 'none';
    const lines = [
      `Posted #${res.seq} (head #${res.head}, mentions: ${targets}${res.deduplicated ? ', deduplicated' : ''}).`,
    ];
    if (res.warnings && res.warnings.length > 0) {
      lines.push(`Warnings: ${res.warnings.join('; ')}`);
    }
    return toolSuccess(lines.join('\n'));
  }

  private async handleReadPlanTool(
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const res = await this.backend.readPlan(
      context.swarmId,
      context.memberName,
    );
    return toolSuccess(res.summary);
  }

  private async handleClaimWorkItemTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    if (context.role === 'coordinator') {
      return toolError(
        'Only Swarm workers may call `claim_work_item`; use `swarm_plan` as Coordinator.',
      );
    }
    const workItemId =
      typeof args['work_item_id'] === 'string'
        ? args['work_item_id'].trim()
        : '';
    if (!workItemId) {
      return toolError('`work_item_id` is required for claim_work_item.');
    }
    const res = await this.backend.claimWorkItem(
      context.swarmId,
      context.memberName,
      workItemId,
    );
    return res.claimed ? toolSuccess(res.message) : toolError(res.message);
  }

  private async handleSearchBoardTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
    if (!query) {
      return toolError('`query` must be a non-empty string.');
    }
    let messageTypes: SwarmBoardMessageType[] | undefined;
    if (args['message_types'] !== undefined) {
      if (!Array.isArray(args['message_types'])) {
        return toolError('`message_types` must be an array of post types.');
      }
      messageTypes = [];
      for (const entry of args['message_types']) {
        if (!isSwarmBoardMessageType(entry)) {
          return toolError(
            `Invalid message_types entry "${String(entry)}". Must be one of: ${SWARM_BOARD_MESSAGE_TYPES.join(', ')}.`,
          );
        }
        messageTypes.push(entry);
      }
    }
    const res = await this.backend.searchBoard(
      context.swarmId,
      context.memberName,
      {
        query,
        ...(typeof args['top_k'] === 'number' ? { topK: args['top_k'] } : {}),
        ...(messageTypes && messageTypes.length > 0 ? { messageTypes } : {}),
      },
    );
    if (res.results.length === 0) {
      return toolSuccess(
        `Board head: #${res.head} — no matching posts for "${query}".`,
      );
    }
    const blocks = res.results.map((r) => {
      const badge =
        r.post.messageType && r.post.messageType !== 'post'
          ? ` [${r.post.messageType.toUpperCase()}]`
          : '';
      const scope = r.post.scope ? ` (scope: ${r.post.scope})` : '';
      const cited =
        r.referencedBy.length > 0
          ? `, referenced_by: [${r.referencedBy.map((s) => `#${s}`).join(', ')}]`
          : '';
      const basis = r.post.basis ? `\nBasis: ${r.post.basis}` : '';
      return `#${r.post.seq}${badge}${scope} @${r.post.agent} (score=${r.score.toFixed(3)}, bm25=${r.bm25.toFixed(3)}, citation=${r.citationWeight.toFixed(3)}${cited}):\n${r.post.text}${basis}`;
    });
    return toolSuccess(
      `Board head: #${res.head} (${res.results.length} ranked hit(s) for "${query}"):\n\n${blocks.join('\n\n')}`,
    );
  }

  private async handleInspectWorkerDiffTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const rawMember =
      typeof args['member'] === 'string' ? args['member'].trim() : '';
    const member = rawMember.startsWith('@')
      ? rawMember.slice(1).trim()
      : rawMember;
    if (!member) {
      return toolError('`member` is required for inspect_worker_diff.');
    }
    if (isPrototypeKey(member)) {
      return toolError(
        `Invalid swarm member name "${member}". Reserved prototype key.`,
      );
    }
    const paths = Array.isArray(args['paths'])
      ? args['paths'].filter((p): p is string => typeof p === 'string')
      : undefined;
    const res = await this.backend.inspectWorkerDiff(
      context.swarmId,
      context.memberName,
      {
        member,
        ...(paths && paths.length > 0 ? { paths } : {}),
        ...(typeof args['max_chars'] === 'number'
          ? { maxChars: args['max_chars'] }
          : {}),
      },
    );
    const sections = [
      `Diff ${res.baseRef}...${res.targetBranch}:`,
      res.stat || '(no file changes)',
    ];
    if (res.diff) {
      sections.push('', res.diff);
    }
    return toolSuccess(sections.join('\n'));
  }

  private async handleApplyWorkerPatchTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const rawMember =
      typeof args['member'] === 'string' ? args['member'].trim() : '';
    const member = rawMember.startsWith('@')
      ? rawMember.slice(1).trim()
      : rawMember;
    if (!member) {
      return toolError('`member` is required for apply_worker_patch.');
    }
    if (isPrototypeKey(member)) {
      return toolError(
        `Invalid swarm member name "${member}". Reserved prototype key.`,
      );
    }
    const paths = Array.isArray(args['paths'])
      ? args['paths'].filter((p): p is string => typeof p === 'string')
      : [];
    if (paths.length === 0) {
      return toolError(
        '`paths` must be a non-empty array of relative file paths.',
      );
    }
    const res = await this.backend.applyWorkerPatch(
      context.swarmId,
      context.memberName,
      { member, paths },
    );
    return toolSuccess(
      `Applied ${res.appliedPaths.length} file(s) from ${res.targetBranch}: ${res.appliedPaths.join(', ')}`,
    );
  }

  private async handleSendDirectMessageTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const rawTo = typeof args['to'] === 'string' ? args['to'].trim() : '';
    const to = rawTo.startsWith('@') ? rawTo.slice(1).trim() : rawTo;
    if (!to) {
      return toolError('`to` is required for send_direct_message.');
    }
    if (isPrototypeKey(to)) {
      return toolError(
        `Invalid swarm member name "${to}". Reserved prototype key.`,
      );
    }
    if (to === context.memberName) {
      return toolError('Cannot send a direct message to yourself.');
    }
    const text = typeof args['text'] === 'string' ? args['text'] : '';
    if (!text.trim()) {
      return toolError('`text` must be a non-empty string.');
    }
    const res = await this.backend.sendAgentDirectMessage(
      context.swarmId,
      context.memberName,
      {
        to,
        text,
        ...(args['urgent'] === true ? { urgent: true } : {}),
        ...(typeof args['request_id'] === 'string' && args['request_id'].trim()
          ? { requestId: args['request_id'].trim() }
          : {}),
      },
    );
    const status = res.deduplicated
      ? 'deduplicated'
      : res.delivered
        ? 'delivered'
        : 'queued for next turn';
    const warningNote = res.warning ? `\nWarning: ${res.warning}` : '';
    return toolSuccess(
      `Direct message #${res.seq} to @${res.to} (${status}).${warningNote}`,
    );
  }

  private async handleReadBoardTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const res = await this.backend.readBoard(
      context.swarmId,
      context.memberName,
      {
        ...(typeof args['since'] === 'number' ? { since: args['since'] } : {}),
        ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
        ...(Array.isArray(args['seqs'])
          ? {
              seqs: args['seqs'].filter(
                (s): s is number =>
                  typeof s === 'number' && Number.isInteger(s),
              ),
            }
          : {}),
        ...(typeof args['from'] === 'string' && args['from'].trim()
          ? { from: args['from'].trim() }
          : {}),
        ...(typeof args['mentions'] === 'string' && args['mentions'].trim()
          ? { mentions: args['mentions'].trim() }
          : {}),
        ...(typeof args['search'] === 'string' && args['search'].trim()
          ? { search: args['search'].trim() }
          : {}),
      },
    );
    return toolSuccess(
      `Board head: #${res.head} (${res.messages.length} post(s)):\n\n${formatBoardMessages(res.messages)}`,
    );
  }

  private async handleSwarmWaitTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const res = await this.backend.wait(context.swarmId, context.memberName, {
      ...(typeof args['since'] === 'number' ? { since: args['since'] } : {}),
      ...(typeof args['mentions_only'] === 'boolean'
        ? { mentionsOnly: args['mentions_only'] }
        : {}),
      ...(Array.isArray(args['waiting_on'])
        ? {
            waitingOn: args['waiting_on'].filter(
              (w): w is string => typeof w === 'string',
            ),
          }
        : {}),
    });
    if (!res.parked && res.messages.length > 0) {
      const formatted = formatWakePartition({
        fullPosts: res.messages,
        digestPosts: res.digestMessages ?? [],
        omittedDigestCount: res.omittedDigestCount ?? 0,
      });
      return toolSuccess(
        `Qualifying board messages already arrived (head #${res.head}, waitSince #${res.waitSince}):\n\n${formatted}`,
      );
    }
    const mode = res.mentionsOnly ? 'mentions-only' : 'all posts';
    return toolSuccess(
      `Deferred park armed (since #${res.waitSince}, head #${res.head}, mode: ${mode}). End your turn now without polling; you will be woken automatically when a qualifying message arrives.`,
    );
  }
}
