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
  type SwarmBoardMessage,
  type SwarmMemberRole,
  type SwarmMemberStatusEntry,
  type SwarmPlanPatch,
  type SwarmPostMessageParams,
  type SwarmReadBoardParams,
  type SwarmReasoningEffort,
  type SwarmSendDirectMessageParams,
  type SwarmWaitParams,
} from './types.js';
import { isPrototypeKey } from './swarm-store.js';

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
    added: Array<{ name: string; sessionId?: string; worktreeBranch?: string }>;
    briefPosts: SwarmBoardMessage[];
    failed?: Array<{ name: string; error: string }>;
    resumed?: boolean;
  }>;
  getStatus(
    swarmId: string,
    callerName: string,
  ): Promise<{
    swarmId: string;
    title: string;
    head: number;
    members: SwarmMemberStatusEntry[];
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
}

const SWARM_TOOL_DEF = {
  name: 'swarm',
  description: `Manage persistent Swarm peer workers sharing an ordered public message board. Actions: add (spawn worker(s) or re-attach a stopped worker with resume: true, max ${SWARM_MAX_LIVE_WORKERS} live workers excluding coordinator; supports workspace "inherit"|"branch", n, tasks, model, reasoning_effort), status, models, model (switch waiting/stopped worker model), kill (permanently terminate worker and remove isolated worktree; land work first), title (Coordinator only).`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'status', 'models', 'model', 'kill', 'title'],
        description: 'Lifecycle action to perform.',
      },
      name: {
        type: 'string',
        description:
          'Canonical worker roster name (lowercase [a-z0-9][a-z0-9-_]{0,23}) for add, model, or kill.',
      },
      brief: {
        type: 'string',
        description:
          'Public assignment brief for add (owned files, off-limits, done criteria). Optional when resume is true.',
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

const POST_MESSAGE_TOOL_DEF = {
  name: 'post_message',
  description:
    'Post a message to the shared Swarm message board, tagged with your daemon-bound member name. Use @member to wake specific peers (or @all only for swarm-wide decisions) and #seq to reference earlier posts.',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Message body to post to the public board.',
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
      request_id: {
        type: 'string',
        description: 'Optional idempotency key for retry-safe delivery.',
      },
    },
    required: ['to', 'text'],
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
    .map((m) => `#${m.seq} @${m.agent}${formatTargetsSuffix(m)}:\n${m.text}`)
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
): string {
  const lines: string[] = [`Swarm "${title}" (head: #${head})`];
  for (const m of members) {
    const flags: string[] = [m.state];
    if (m.awaitingApproval) flags.push('awaiting_approval');
    if (m.model) flags.push(`model=${m.model}`);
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
          POST_MESSAGE_TOOL_DEF,
          SEND_DIRECT_MESSAGE_TOOL_DEF,
          READ_BOARD_TOOL_DEF,
          SWARM_WAIT_TOOL_DEF,
        ]
      : [
          SWARM_TOOL_DEF,
          POST_MESSAGE_TOOL_DEF,
          SEND_DIRECT_MESSAGE_TOOL_DEF,
          READ_BOARD_TOOL_DEF,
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
        case 'post_message':
          return await this.handlePostMessageTool(args, context);
        case 'send_direct_message':
          return await this.handleSendDirectMessageTool(args, context);
        case 'read_board':
          return await this.handleReadBoardTool(args, context);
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
        if (args['fork'] !== undefined) {
          return toolError('Forking Swarm conversations is unsupported.');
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
          },
        );
      }

      case 'status': {
        const status = await this.backend.getStatus(
          context.swarmId,
          context.memberName,
        );
        return toolSuccess(
          `${formatStatusLines(status.title, status.head, status.members)}\nswarmId: ${status.swarmId}`,
          {
            type: 'swarm_result',
            action: 'status',
            swarmId: status.swarmId,
            title: status.title,
            head: status.head,
          },
        );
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

  private async handlePostMessageTool(
    args: Record<string, unknown>,
    context: SwarmMcpCallerContext,
  ): Promise<unknown> {
    const text = typeof args['text'] === 'string' ? args['text'] : '';
    if (!text.trim()) {
      return toolError('`text` must be a non-empty string.');
    }
    const res = await this.backend.postMessage(
      context.swarmId,
      context.memberName,
      {
        text,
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
