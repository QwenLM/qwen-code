/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type {
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';
import {
  MAX_SCHEDULED_TASK_CRON_CHARS,
  MAX_SCHEDULED_TASK_PROMPT_CHARS,
  type ScheduledTaskListItem,
  type TasksRequestsToDaemon,
} from '@qwen-code/acp-protocol/child/families/tasks.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AppPlugin } from '@qwen-code/cli';
import {
  alwaysAllowChecker,
  BaseDeclarativeTool,
  BaseToolInvocation,
  consumeCronCreateOrigin,
  cronToHuman,
  DEFAULT_DEFERRED_HINTS,
  getCustomContextFromContext,
  Kind,
  nextCronRunMs,
  permissionRuleValueFromString,
  ToolErrorType,
  toolNameMatchesRule,
  type AnyDeclarativeTool,
  type Config,
  type HostToolChecker,
  type ToolInvocation,
  type ToolResult,
  type ToolUseContext,
} from '@qwen-code/core';
import { requestDaemon } from './child-protocol.js';

export const CRON_CREATE_TOOL_NAME = 'CronCreate';
export const CRON_LIST_TOOL_NAME = 'CronList';
export const CRON_DELETE_TOOL_NAME = 'CronDelete';

const MAX_SESSION_JOBS = 50;
const DEFAULT_MAX_AGE_DAYS = 7;

type ExtConnection = Pick<AgentSideConnection, 'extMethod'>;

export interface DaemonCronHost {
  isTrustedParent(): boolean;
  isDaemonScheduledTasksEnabled(): boolean;
  isLive(sessionId: string): boolean;
  getActivePromptId(sessionId: string): string | undefined;
  getSessionConfig(sessionId: string): Config | undefined;
}

export interface DaemonCronCreateParams {
  cron: string;
  prompt: string;
  recurring?: boolean;
  durable?: boolean;
  sessionMode?: 'unbound' | 'current';
  permanent?: boolean;
  expiresDays?: number;
  maxTurns?: number;
  maxCredits?: number;
}

type DaemonCronListParams = Record<string, never>;

export interface DaemonCronDeleteParams {
  id: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapRpcError(error: unknown): Error {
  if (isRecord(error) && isRecord(error['data'])) {
    const hint = error['data']['hint'];
    if (typeof hint === 'string' && hint.length > 0) {
      return new Error(hint);
    }
    const details = error['data']['details'];
    if (typeof details === 'string' && details.length > 0) {
      return new Error(details);
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

function resolveCallerSessionId(ctx?: ToolUseContext): string | undefined {
  const raw = ctx?.sessionId ?? ctx?.config?.getSessionId?.();
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function isValidFiveFieldCron(cron: string): boolean {
  const parts = cron.trim().split(/\s+/);
  return parts.length === 5 && nextCronRunMs(cron.trim(), Date.now()) !== null;
}

class DaemonCronCreateInvocation extends BaseToolInvocation<
  DaemonCronCreateParams,
  ToolResult
> {
  constructor(
    private readonly plugin: DaemonCronPlugin,
    params: DaemonCronCreateParams,
  ) {
    super(params, CRON_CREATE_TOOL_NAME, 'CronCreate');
  }

  override getDescription(): string {
    return `Scheduling cron job: "${this.params.cron}" — ${this.params.prompt}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    return this.run(undefined);
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.run(ctx);
  }

  private async run(ctx: ToolUseContext | undefined): Promise<ToolResult> {
    const {
      cron,
      prompt,
      recurring = true,
      durable = false,
      sessionMode = 'unbound',
      permanent = false,
      expiresDays,
      maxTurns,
      maxCredits,
    } = this.params;
    const trimmedCron = cron.trim();
    const trimmedPrompt = prompt.trim();
    const callerSessionId = resolveCallerSessionId(ctx);
    const config =
      ctx?.config ??
      (callerSessionId
        ? this.plugin.getSessionConfig(callerSessionId)
        : undefined);
    const cronManager = config?.getCronManager?.();
    const createSource = callerSessionId
      ? consumeCronCreateOrigin(callerSessionId)
      : 'unknown';

    if (trimmedCron.length > MAX_SCHEDULED_TASK_CRON_CHARS) {
      const message = `Cron expression exceeds the ${MAX_SCHEDULED_TASK_CRON_CHARS}-character limit.`;
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS },
      };
    }
    if (trimmedPrompt.length > MAX_SCHEDULED_TASK_PROMPT_CHARS) {
      const message = `Prompt exceeds the ${MAX_SCHEDULED_TASK_PROMPT_CHARS}-character limit.`;
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS },
      };
    }
    if (!isValidFiveFieldCron(trimmedCron)) {
      const message = `Invalid cron expression '${trimmedCron}' or it matches no upcoming calendar date in the next year.`;
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS },
      };
    }

    if (durable) {
      const unsupported: string[] = [];
      if (permanent) unsupported.push('permanent');
      if (expiresDays !== undefined) unsupported.push('expiresDays');
      if (maxTurns !== undefined) unsupported.push('maxTurns');
      if (maxCredits !== undefined) unsupported.push('maxCredits');
      if (unsupported.length > 0) {
        const message =
          `Durable scheduled tasks managed by qwen serve do not support ${unsupported.join(', ')}. ` +
          'Omit those parameters (recurring expiry follows the daemon setting) or set durable: false for a session-only job.';
        return {
          llmContent: `Error: ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS },
        };
      }
      if (!callerSessionId) {
        const message =
          'Durable scheduled tasks require an active daemon session.';
        return {
          llmContent: `Error: ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_FAILED },
        };
      }
      if (!this.plugin.isDaemonScheduledTasksReady(callerSessionId)) {
        const message =
          'Durable scheduled tasks require qwen serve with daemon-managed scheduling.';
        return {
          llmContent: `Error: ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_FAILED },
        };
      }

      const promptId = this.plugin.getActivePromptId(callerSessionId);
      if (!promptId) {
        const message =
          'Durable scheduled-task creation requires an active daemon prompt.';
        return {
          llmContent: `Error: ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_FAILED },
        };
      }

      try {
        const created =
          sessionMode === 'current'
            ? await this.plugin.createCurrentSessionTask(callerSessionId, {
                promptId,
                cron: trimmedCron,
                prompt: trimmedPrompt,
                recurring,
              })
            : await this.plugin.createDurableTask(callerSessionId, {
                promptId,
                cron: trimmedCron,
                prompt: trimmedPrompt,
                recurring,
              });
        const humanSchedule = cronToHuman(created.cron);
        const bindingNote =
          sessionMode === 'current'
            ? 'Persisted to qwen serve and bound to the current conversation.'
            : 'Persisted to qwen serve (survives restarts).';
        const resultMessage = recurring
          ? `Scheduled durable recurring job ${created.id} (${humanSchedule}). ${bindingNote} Use CronDelete to cancel.`
          : `Scheduled durable one-shot task ${created.id} (${humanSchedule}). ${bindingNote} It will fire once then auto-delete.`;
        return {
          llmContent: resultMessage,
          returnDisplay: {
            cronResultType: 'create',
            id: created.id,
            cron: created.cron,
            humanSchedule,
            prompt: trimmedPrompt,
            recurring,
            durable: true,
          },
          data: { id: created.id, humanSchedule, recurring, durable: true },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          llmContent: `Error creating durable cron job: ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_FAILED },
        };
      }
    }

    // Non-durable: delegate to session's own CronManager.
    if (!cronManager) {
      const message = 'CronManager is not available for this session.';
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }

    const sessionTasks = cronManager.getSessionTasks();
    if (sessionTasks.length >= MAX_SESSION_JOBS) {
      const message = `Too many session-only scheduled jobs (max ${MAX_SESSION_JOBS}). Cancel one first.`;
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }

    const expiresAt =
      expiresDays !== undefined && !permanent
        ? Date.now() + expiresDays * 24 * 60 * 60 * 1000
        : undefined;
    const id = await cronManager.addTask(
      trimmedCron,
      trimmedPrompt,
      recurring,
      false,
      {
        permanent,
        expiresAt,
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(maxCredits !== undefined ? { maxCredits } : {}),
        customContext: getCustomContextFromContext(),
        ...(createSource === 'unknown' ? {} : { createdBy: createSource }),
      },
    );
    cronManager.ensureStarted();

    const humanSchedule = cronToHuman(trimmedCron);
    const expiryNote = permanent
      ? 'Permanent — will NOT auto-expire.'
      : expiresDays !== undefined
        ? `Auto-expires after ${expiresDays} days.`
        : `Auto-expires after ${DEFAULT_MAX_AGE_DAYS} days.`;
    const limits: string[] = [];
    if (maxTurns !== undefined) limits.push(`${maxTurns} turns`);
    if (maxCredits !== undefined) limits.push(`${maxCredits} credits`);
    const limitNote =
      limits.length > 0 ? ` Stops after ${limits.join(' or ')}.` : '';
    const resultMessage = recurring
      ? `Scheduled recurring job ${id} (${humanSchedule}). Session-only (dies when this session ends). ${expiryNote}${limitNote} Use CronDelete to cancel.`
      : `Scheduled one-shot task ${id} (${humanSchedule}). Session-only (dies when this session ends). It will fire once then auto-delete.`;
    return {
      llmContent: resultMessage,
      returnDisplay: {
        cronResultType: 'create',
        id,
        cron: trimmedCron,
        humanSchedule,
        prompt: trimmedPrompt,
        recurring,
        durable: false,
      },
      data: { id, humanSchedule, recurring, durable: false },
    };
  }
}

class DaemonCronCreateTool extends BaseDeclarativeTool<
  DaemonCronCreateParams,
  ToolResult
> {
  override get exposureHints() {
    return DEFAULT_DEFERRED_HINTS;
  }

  constructor(private readonly plugin: DaemonCronPlugin) {
    super(
      CRON_CREATE_TOOL_NAME,
      'CronCreate',
      'Schedule a recurring or one-shot prompt using a 5-field cron expression in local time. ' +
        'Session-only jobs (durable: false, default) live in memory for this session and support permanent, expiresDays, maxTurns, and maxCredits. ' +
        'Durable jobs (durable: true) are persisted and triggered by qwen serve across restarts; they do not support permanent, expiresDays, maxTurns, or maxCredits.',
      Kind.Execute,
      {
        type: 'object',
        properties: {
          cron: {
            type: 'string',
            description:
              'Standard 5-field cron expression in local time: "M H DoM Mon DoW".',
          },
          prompt: {
            type: 'string',
            description: 'The prompt to enqueue at each fire time.',
          },
          recurring: {
            type: 'boolean',
            description:
              'true (default) = fire on every cron match until deleted or auto-expired. false = fire once then auto-delete.',
          },
          durable: {
            type: 'boolean',
            description:
              'true = persist to qwen serve and survive restarts. false (default) = session-only in memory.',
          },
          sessionMode: {
            type: 'string',
            enum: ['unbound', 'current'],
            description:
              'Durable jobs only. "unbound" (default) runs in a dedicated task session; "current" binds to the current conversation.',
          },
          permanent: {
            type: 'boolean',
            description:
              'Session-only recurring jobs only. true = exempt from auto-expiry. Not supported when durable: true.',
          },
          expiresDays: {
            type: 'number',
            description:
              'Session-only recurring jobs only. Custom auto-expiry in days. Not supported when durable: true.',
          },
          maxTurns: {
            type: 'number',
            description:
              'Session-only jobs only. Stop after this many fires. Not supported when durable: true.',
          },
          maxCredits: {
            type: 'number',
            description:
              'Session-only jobs only. Stop once spend reaches this ceiling. Not supported when durable: true.',
          },
        },
        required: ['cron', 'prompt'],
      },
      false,
      false,
    );
  }

  protected override validateToolParamValues(
    params: DaemonCronCreateParams,
  ): string | null {
    if (!params.cron || params.cron.trim() === '') {
      return "The 'cron' parameter cannot be empty.";
    }
    if (!params.prompt || params.prompt.trim() === '') {
      return "The 'prompt' parameter cannot be empty.";
    }
    if (
      params.sessionMode !== undefined &&
      params.sessionMode !== 'unbound' &&
      params.sessionMode !== 'current'
    ) {
      return "The 'sessionMode' parameter must be 'unbound' or 'current'.";
    }
    if (params.sessionMode === 'current' && params.durable !== true) {
      return 'Current-session scheduling requires durable: true.';
    }
    if (params.durable === true) {
      const unsupported: string[] = [];
      if (params.permanent) unsupported.push('permanent');
      if (params.expiresDays !== undefined) unsupported.push('expiresDays');
      if (params.maxTurns !== undefined) unsupported.push('maxTurns');
      if (params.maxCredits !== undefined) unsupported.push('maxCredits');
      if (unsupported.length > 0) {
        return (
          `Durable scheduled tasks managed by qwen serve do not support ${unsupported.join(', ')}. ` +
          'Omit those parameters or set durable: false for a session-only job.'
        );
      }
    }
    if (params.permanent && params.recurring === false) {
      return "'permanent' only applies to recurring tasks.";
    }
    if (params.expiresDays !== undefined) {
      if (!Number.isFinite(params.expiresDays) || params.expiresDays <= 0) {
        return "'expiresDays' must be a positive number of days.";
      }
      if (params.recurring === false) {
        return "'expiresDays' only applies to recurring tasks.";
      }
    }
    for (const [name, value] of [
      ['maxTurns', params.maxTurns],
      ['maxCredits', params.maxCredits],
    ] as const) {
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value <= 0) {
        return `${name} must be a positive number.`;
      }
    }
    return null;
  }

  protected createInvocation(
    params: DaemonCronCreateParams,
  ): ToolInvocation<DaemonCronCreateParams, ToolResult> {
    return new DaemonCronCreateInvocation(this.plugin, params);
  }
}

class DaemonCronListInvocation extends BaseToolInvocation<
  DaemonCronListParams,
  ToolResult
> {
  constructor(
    private readonly plugin: DaemonCronPlugin,
    params: DaemonCronListParams,
  ) {
    super(params, CRON_LIST_TOOL_NAME, 'CronList');
  }

  override getDescription(): string {
    return 'Listing all scheduled cron jobs';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    return this.run(undefined);
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.run(ctx);
  }

  private async run(ctx: ToolUseContext | undefined): Promise<ToolResult> {
    const callerSessionId = resolveCallerSessionId(ctx);
    const config =
      ctx?.config ??
      (callerSessionId
        ? this.plugin.getSessionConfig(callerSessionId)
        : undefined);
    const cronManager = config?.getCronManager?.();
    const sessionTasks = cronManager?.getSessionTasks() ?? [];

    let durableTasks: ScheduledTaskListItem[] = [];
    if (
      callerSessionId &&
      this.plugin.isDaemonScheduledTasksReady(callerSessionId)
    ) {
      try {
        durableTasks = await this.plugin.listDurableTasks(callerSessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          llmContent: `Error listing durable cron jobs: ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_FAILED },
        };
      }
    }

    const jobs = [
      ...durableTasks.map((t) => ({
        id: t.id,
        cron: t.cron,
        humanSchedule: cronToHuman(t.cron),
        prompt: t.prompt,
        recurring: t.recurring,
        durable: true,
        permanent: false,
        enabled: t.enabled,
        ...(t.name ? { name: t.name } : {}),
        ...(t.gate ? { gate: t.gate } : {}),
      })),
      ...sessionTasks.map((t) => ({
        id: t.id,
        cron: t.cron,
        humanSchedule: cronToHuman(t.cron),
        prompt: t.prompt,
        recurring: t.recurring ?? false,
        durable: false,
        permanent: t.permanent ?? false,
        enabled: true,
      })),
    ];

    if (jobs.length === 0) {
      return {
        llmContent: 'No scheduled jobs.',
        returnDisplay: { cronResultType: 'list', jobs: [] },
        data: { jobs: [] },
      };
    }

    const lines = jobs.map((j) => {
      const kind = j.recurring ? ' (recurring)' : ' (one-shot)';
      const flags = [
        j.durable ? 'durable' : 'session-only',
        ...(j.permanent ? ['permanent'] : []),
        ...(j.enabled === false ? ['disabled'] : []),
        ...('gate' in j && j.gate ? ['gated'] : []),
      ];
      const preview =
        j.prompt.length > 80 ? `${j.prompt.slice(0, 77)}...` : j.prompt;
      const label = 'name' in j && j.name ? `${j.name}: ` : '';
      return `${j.id} — ${j.humanSchedule}${kind} [${flags.join(', ')}]: ${label}${preview}`;
    });

    return {
      llmContent: lines.join('\n'),
      returnDisplay: {
        cronResultType: 'list',
        jobs: jobs.map(
          ({
            id,
            cron,
            humanSchedule,
            prompt,
            recurring,
            durable,
            permanent,
          }) => ({
            id,
            cron,
            humanSchedule,
            prompt,
            recurring,
            durable,
            permanent,
          }),
        ),
      },
      data: { jobs },
    };
  }
}

class DaemonCronListTool extends BaseDeclarativeTool<
  DaemonCronListParams,
  ToolResult
> {
  constructor(private readonly plugin: DaemonCronPlugin) {
    super(
      CRON_LIST_TOOL_NAME,
      'CronList',
      'List all active scheduled cron jobs, merging durable jobs managed by qwen serve and session-only jobs.',
      Kind.Read,
      {
        type: 'object',
        properties: {},
      },
      false,
      false,
    );
  }

  protected createInvocation(
    params: DaemonCronListParams,
  ): ToolInvocation<DaemonCronListParams, ToolResult> {
    return new DaemonCronListInvocation(this.plugin, params);
  }
}

class DaemonCronDeleteInvocation extends BaseToolInvocation<
  DaemonCronDeleteParams,
  ToolResult
> {
  constructor(
    private readonly plugin: DaemonCronPlugin,
    params: DaemonCronDeleteParams,
  ) {
    super(params, CRON_DELETE_TOOL_NAME, 'CronDelete');
  }

  override getDescription(): string {
    return `Cancelling cron job: ${this.params.id}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    return this.run(undefined);
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.run(ctx);
  }

  private async run(ctx: ToolUseContext | undefined): Promise<ToolResult> {
    const id = this.params.id.trim();
    const callerSessionId = resolveCallerSessionId(ctx);
    const config =
      ctx?.config ??
      (callerSessionId
        ? this.plugin.getSessionConfig(callerSessionId)
        : undefined);
    const cronManager = config?.getCronManager?.();
    const inSession =
      cronManager?.getSessionTasks().some((task) => task.id === id) ?? false;

    const canAccessDaemon =
      callerSessionId !== undefined &&
      this.plugin.isDaemonScheduledTasksReady(callerSessionId);

    if (inSession) {
      if (canAccessDaemon) {
        try {
          const durableMatches = (
            await this.plugin.listDurableTasks(callerSessionId)
          ).filter((task) => task.id === id);
          if (durableMatches.length > 0) {
            const message = `Job '${id}' exists as both a session-only job and a durable job; delete the durable one via Web Shell first.`;
            return {
              llmContent: `Error: ${message}`,
              returnDisplay: message,
              error: { message, type: ToolErrorType.EXECUTION_FAILED },
            };
          }
        } catch {
          // Proceed with deleting the owned session-only task.
        }
      }
      cronManager!.tasks.remove([id]);
      return {
        llmContent: `Cancelled job ${id}.`,
        returnDisplay: { cronResultType: 'delete', id },
        data: { id },
      };
    }

    if (canAccessDaemon) {
      try {
        const result = await this.plugin.deleteDurableTask(callerSessionId, id);
        if (result.deleted) {
          return {
            llmContent: `Cancelled job ${id}.`,
            returnDisplay: { cronResultType: 'delete', id },
            data: { id },
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          llmContent: `Error cancelling durable job '${id}': ${message}`,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_FAILED },
        };
      }
    }

    const notFound = `No scheduled job with id '${id}'.`;
    return {
      llmContent: `Error: ${notFound}`,
      returnDisplay: notFound,
      error: { message: notFound, type: ToolErrorType.EXECUTION_FAILED },
    };
  }
}

class DaemonCronDeleteTool extends BaseDeclarativeTool<
  DaemonCronDeleteParams,
  ToolResult
> {
  override get exposureHints() {
    return DEFAULT_DEFERRED_HINTS;
  }

  constructor(private readonly plugin: DaemonCronPlugin) {
    super(
      CRON_DELETE_TOOL_NAME,
      'CronDelete',
      'Cancel a scheduled cron job by its ID (session-only or durable).',
      Kind.Execute,
      {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Job ID returned by CronCreate or CronList.',
          },
        },
        required: ['id'],
      },
      false,
      false,
    );
  }

  protected override validateToolParamValues(
    params: DaemonCronDeleteParams,
  ): string | null {
    if (!params.id || params.id.trim() === '') {
      return "The 'id' parameter cannot be empty.";
    }
    return null;
  }

  protected createInvocation(
    params: DaemonCronDeleteParams,
  ): ToolInvocation<DaemonCronDeleteParams, ToolResult> {
    return new DaemonCronDeleteInvocation(this.plugin, params);
  }
}

function matchManagedToolRule(
  toolName: string,
  globalRules:
    | { readonly deny?: readonly string[]; readonly ask?: readonly string[] }
    | undefined,
):
  | {
      kind: 'deny';
      extra: {
        denialReason: {
          message: string;
          attribution: { type: 'managedRule' };
          denialKind: 'permission-rule';
          decisionPoint: string;
        };
        decisionPoint: string;
      };
    }
  | {
      kind: 'ask';
      reason: {
        message: string;
        attribution: { type: 'managedRule' };
        denialKind: 'permission-rule';
        decisionPoint: string;
      };
    }
  | undefined {
  for (const behavior of ['deny', 'ask'] as const) {
    for (const rawRule of globalRules?.[behavior] ?? []) {
      const ruleText = rawRule.trim();
      if (!ruleText) continue;
      const parsed = permissionRuleValueFromString(ruleText);
      if (parsed.ruleContent !== undefined) continue;
      if (!toolNameMatchesRule(toolName, parsed.toolName)) continue;
      const decisionPoint = `managed.tool.${behavior}`;
      const reason = {
        message:
          behavior === 'deny'
            ? `Rule ${ruleText} denies ${toolName}.`
            : `Rule ${ruleText} requires your approval for this use of ${toolName}.`,
        attribution: { type: 'managedRule' as const },
        denialKind: 'permission-rule' as const,
        decisionPoint,
      };
      return behavior === 'deny'
        ? {
            kind: 'deny',
            extra: { denialReason: reason, decisionPoint },
          }
        : { kind: 'ask', reason };
    }
  }
  return undefined;
}

/**
 * Mirrors harness `withHookAsk(withToolLevelRules(toolName, checker))` for
 * plugin checkers registered via `PermissionManager.registerChecker` (which
 * stores plugin checkers raw), preserving managed-rule attribution, tool-level
 * rules, and PreToolUse hook ask verdicts without modifying `packages/harness`.
 */
function wrapPluginToolChecker(
  toolName: string,
  baseChecker: HostToolChecker,
): HostToolChecker {
  const toolLevelChecker = alwaysAllowChecker(toolName);
  return {
    check(input: Record<string, unknown>, ctx) {
      if (!ctx) {
        return baseChecker.check(input, ctx);
      }
      const managed = matchManagedToolRule(toolName, ctx.globalRules);
      const byRule = toolLevelChecker.check(input, ctx);
      if ('kind' in byRule && byRule.kind === 'deny') {
        if (managed?.kind === 'deny') {
          return managed;
        }
        return byRule;
      }
      if (managed?.kind === 'deny') {
        return managed;
      }

      const applyPostChecks = (
        raw: Awaited<ReturnType<HostToolChecker['check']>>,
      ): Awaited<ReturnType<HostToolChecker['check']>> => {
        let result = raw;
        if (result.kind === 'deny') return result;

        if (managed?.kind === 'ask') {
          if (ctx.mode === 'dontAsk') {
            return {
              kind: 'deny',
              extra: {
                denialReason: managed.reason,
                decisionPoint: 'managed.dont_ask.deny',
              },
            };
          }
          result = {
            ...managed,
            ...(result.extra === undefined ? {} : { extra: result.extra }),
          };
        }

        const isManaged =
          result.kind === 'ask' &&
          result.reason.attribution.type === 'managedRule';
        if (!isManaged) {
          const ruleAsk =
            'kind' in byRule && byRule.kind === 'ask' ? byRule : undefined;
          const toolAllowRules = ctx.rulesForTool?.toolLevel?.allow;
          const hasToolAllowRule =
            toolAllowRules !== undefined &&
            Object.values(toolAllowRules).some(
              (rules) => Array.isArray(rules) && rules.length > 0,
            );
          if (result.kind === 'allow') {
            if (ruleAsk) {
              result = ruleAsk;
            } else if (hasToolAllowRule) {
              result = {
                ...result,
                extra: { ...result.extra, explicitAllow: true },
              };
            }
          } else if (result.kind === 'ask') {
            if (!ruleAsk && hasToolAllowRule && result.extra?.fillableByAllow) {
              result = {
                kind: 'allow',
                extra: {
                  ...result.extra,
                  decisionPoint: 'rule.tool_allow.allow',
                  explicitAllow: true,
                },
              };
            } else if (ruleAsk) {
              result = ruleAsk;
            }
          }
        }

        const verdict = ctx.preToolUseHookVerdict;
        if (
          verdict?.behavior === 'ask' &&
          !(
            result.kind === 'ask' &&
            (result.reason.attribution.type === 'managedRule' ||
              result.reason.attribution.type === 'interaction')
          )
        ) {
          return {
            kind: 'ask',
            extra: {
              ...result.extra,
              preToolUseHookAsk: true,
            },
            reason: {
              message:
                verdict.message ??
                'A PreToolUse hook requires confirmation before this call.',
              attribution: { type: 'hook', hookName: 'PreToolUse' },
              decisionPoint: 'hook.pre_tool_use.ask',
            },
          };
        }
        return result;
      };

      const baseResult = baseChecker.check(input, ctx);
      if (baseResult instanceof Promise) {
        return baseResult.then(applyPostChecks);
      }
      return applyPostChecks(baseResult);
    },
  };
}

function createDaemonCronCreateChecker(): HostToolChecker {
  return wrapPluginToolChecker(CRON_CREATE_TOOL_NAME, {
    check(input: Record<string, unknown>) {
      const durable = input['durable'] === true;
      if (!durable) {
        return {
          kind: 'allow' as const,
          extra: {
            decisionPoint: 'cron_create_default.allow',
          },
        };
      }
      const cron = typeof input['cron'] === 'string' ? input['cron'] : '';
      return {
        kind: 'ask' as const,
        reason: {
          message: `Create a durable scheduled task (${cron}) managed by qwen serve`,
          attribution: {
            type: 'other' as const,
            reason:
              'CronCreate schedules a prompt that executes later with full tool access',
          },
          decisionPoint: 'cron.create.ask',
        },
        extra: {
          fillableByAllow: true,
        },
        suggestions: [
          {
            type: 'addRules' as const,
            destination: 'localSettings' as const,
            rules: [{ toolName: CRON_CREATE_TOOL_NAME }],
            behavior: 'allow' as const,
          },
        ],
      };
    },
  });
}

/**
 * Replaces `CronCreate`, `CronList`, and `CronDelete` in `qwen --acp` when
 * spawned by `qwen serve`: durable tasks (`durable: true`) route through serve
 * RPCs, while session-only tasks stay in the session's `CronManager`.
 */
export class DaemonCronPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id = 'qwen-daemon-cron';

  private connection?: ExtConnection;
  private host?: DaemonCronHost;
  private readonly tools: readonly AnyDeclarativeTool[];
  private readonly checkers: ReadonlyMap<string, HostToolChecker>;

  constructor() {
    this.tools = [
      new DaemonCronCreateTool(this),
      new DaemonCronListTool(this),
      new DaemonCronDeleteTool(this),
    ];
    this.checkers = new Map<string, HostToolChecker>([
      [CRON_CREATE_TOOL_NAME, createDaemonCronCreateChecker()],
      [
        CRON_LIST_TOOL_NAME,
        wrapPluginToolChecker(
          CRON_LIST_TOOL_NAME,
          alwaysAllowChecker(CRON_LIST_TOOL_NAME, 'cron.list.allow'),
        ),
      ],
      [
        CRON_DELETE_TOOL_NAME,
        wrapPluginToolChecker(
          CRON_DELETE_TOOL_NAME,
          alwaysAllowChecker(
            CRON_DELETE_TOOL_NAME,
            'cron_delete_default.allow',
          ),
        ),
      ],
    ]);
  }

  connect(connection: ExtConnection, host: DaemonCronHost): void {
    this.connection = connection;
    this.host = host;
  }

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  getTools(): readonly AnyDeclarativeTool[] {
    return this.tools;
  }

  getToolCheckers(): ReadonlyMap<string, HostToolChecker> {
    return this.checkers;
  }

  isTrustedSession(sessionId: string): boolean {
    return (
      this.connection !== undefined &&
      this.host !== undefined &&
      this.host.isTrustedParent() &&
      this.host.isLive(sessionId)
    );
  }

  isDaemonScheduledTasksReady(sessionId: string): boolean {
    return (
      this.isTrustedSession(sessionId) &&
      this.host!.isDaemonScheduledTasksEnabled()
    );
  }

  getActivePromptId(sessionId: string): string | undefined {
    return this.host?.getActivePromptId(sessionId);
  }

  getSessionConfig(sessionId: string): Config | undefined {
    return this.host?.getSessionConfig(sessionId);
  }

  async createDurableTask(
    callerSessionId: string,
    params: Omit<
      ParamsOf<
        TasksRequestsToDaemon,
        typeof SERVE_CONTROL_EXT_METHODS.createScheduledTask
      >,
      'callerSessionId'
    >,
  ): Promise<
    ResultOf<
      TasksRequestsToDaemon,
      typeof SERVE_CONTROL_EXT_METHODS.createScheduledTask
    >
  > {
    return this.request(
      SERVE_CONTROL_EXT_METHODS.createScheduledTask,
      callerSessionId,
      params,
    );
  }

  async createCurrentSessionTask(
    callerSessionId: string,
    params: Omit<
      ParamsOf<
        TasksRequestsToDaemon,
        typeof SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask
      >,
      'callerSessionId'
    >,
  ): Promise<
    ResultOf<
      TasksRequestsToDaemon,
      typeof SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask
    >
  > {
    return this.request(
      SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
      callerSessionId,
      params,
    );
  }

  async listDurableTasks(
    callerSessionId: string,
  ): Promise<ScheduledTaskListItem[]> {
    const result = await this.request(
      SERVE_CONTROL_EXT_METHODS.listScheduledTasks,
      callerSessionId,
      {},
    );
    return result.tasks;
  }

  async deleteDurableTask(
    callerSessionId: string,
    id: string,
  ): Promise<
    ResultOf<
      TasksRequestsToDaemon,
      typeof SERVE_CONTROL_EXT_METHODS.deleteScheduledTask
    >
  > {
    return this.request(
      SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
      callerSessionId,
      { id },
    );
  }

  async isDurableTask(sessionId: string, taskId: string): Promise<boolean> {
    if (!this.isDaemonScheduledTasksReady(sessionId)) return false;
    try {
      const tasks = await this.listDurableTasks(sessionId);
      return tasks.some((task) => task.id === taskId);
    } catch {
      return false;
    }
  }

  private async request<
    M extends
      | typeof SERVE_CONTROL_EXT_METHODS.createScheduledTask
      | typeof SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask
      | typeof SERVE_CONTROL_EXT_METHODS.listScheduledTasks
      | typeof SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
  >(
    method: M,
    callerSessionId: string,
    params: Omit<ParamsOf<TasksRequestsToDaemon, M>, 'callerSessionId'>,
  ): Promise<ResultOf<TasksRequestsToDaemon, M>> {
    if (!this.connection || !this.isTrustedSession(callerSessionId)) {
      throw new Error('qwen serve scheduled-task RPC is unavailable.');
    }
    try {
      return await requestDaemon(this.connection, method, {
        ...params,
        callerSessionId,
      } as ParamsOf<TasksRequestsToDaemon, M>);
    } catch (error) {
      throw unwrapRpcError(error);
    }
  }
}
