/**
 * cron_list tool — lists all active cron jobs (in-session and durable).
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { humanReadableCron } from '../utils/cronDisplay.js';
import type {
  CronGateStatus,
  DurableCronTask,
} from '../services/cronTasksFile.js';
import {
  CRON_TASKS_DISPLAY_PATH,
  readCronTasks,
  taskHasLegacyCondition,
} from '../services/cronTasksFile.js';

export type CronListParams = Record<string, never>;

interface ListedJob {
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
  fireAtMs?: number;
  /** Optional display name (durable tasks created via the management UI). */
  name?: string;
  /** Absent (session-only jobs) or true = active; false = kept on disk but
   * skipped by the scheduler. Surfaced so the agent can tell a disabled task
   * apart from an active one. */
  enabled?: boolean;
  /** The task's gate command and the summary of its recent runs. */
  gate?: string;
  gateStatus?: CronGateStatus;
}

function truncatePrompt(prompt: string): string {
  return prompt.length > 60 ? prompt.slice(0, 57) + '...' : prompt;
}

/** "quiet ×41, last delivered 2026-10-21T05:05:00.000Z, 0 failures" */
export function describeGateStatus(status: CronGateStatus | undefined): string {
  if (!status) return 'not run yet';
  const parts = [
    `last ${status.lastOutcome} at ${new Date(status.lastAt).toISOString()}`,
    `quiet ×${status.quietSinceDelivery}`,
    status.lastDeliveredAt !== undefined
      ? `last delivered ${new Date(status.lastDeliveredAt).toISOString()}`
      : 'never delivered',
    status.consecutiveFailures > 0
      ? `${status.consecutiveFailures} consecutive failure${status.consecutiveFailures === 1 ? '' : 's'}${status.lastError ? ` (${status.lastError})` : ''}`
      : '0 failures',
  ];
  return parts.join(', ');
}

function displaySchedule(cron: string, fireAtMs?: number): string {
  if (cron === '@wakeup' && fireAtMs !== undefined) {
    return `wakeup at ${new Date(fireAtMs).toISOString()}`;
  }
  return humanReadableCron(cron);
}

class CronListInvocation extends BaseToolInvocation<
  CronListParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: CronListParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return '';
  }

  async execute(): Promise<ToolResult> {
    // File-first: durable jobs come straight from the durable tasks file
    // so management works in every mode — headless included — regardless
    // of what the scheduler has loaded.
    // The scheduler contributes only this process's session-only jobs.
    const scheduler = this.config.getCronScheduler();
    // readCronTasks maps a missing file to [] internally, so anything
    // thrown here is a real failure (corrupted file, permissions).
    // Surface it instead of presenting durable jobs as absent.
    let fileTasks: DurableCronTask[];
    try {
      fileTasks = await readCronTasks(this.config.getProjectRoot());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Error listing cron jobs: ${message}`,
        returnDisplay: message,
        error: { message },
      };
    }
    const live = new Map(
      scheduler
        .list()
        .filter((job) => job.durable)
        .map((job) => [
          JSON.stringify([job.boundSessionId ?? null, job.id]),
          job,
        ]),
    );
    const gateStatusOf = (status: CronGateStatus | undefined) =>
      status ? { gateStatus: status } : {};
    const jobs: ListedJob[] = [
      ...fileTasks.map((task) => ({
        id: task.id,
        cron: task.cron,
        prompt: task.prompt,
        recurring: task.recurring,
        durable: true,
        ...(task.name ? { name: task.name } : {}),
        // A legacy guarded task (removed isolated mode + precondition) can never
        // fire — the scheduler skips it — so report it disabled here too rather
        // than as an enabled task that silently never runs.
        enabled: task.enabled !== false && !taskHasLegacyCondition(task),
        ...(task.gate ? { gate: task.gate } : {}),
        // The scheduler's in-memory summary is newer than the file's after a
        // quiet fire, which is persisted only with the next slot stamp.
        ...gateStatusOf(
          live.get(JSON.stringify([task.sessionId ?? null, task.id]))
            ?.gateStatus ?? task.gateStatus,
        ),
      })),
      ...scheduler
        .list()
        .filter((job) => !job.durable)
        .map((job) => ({
          id: job.id,
          cron: job.cronExpr,
          prompt: job.prompt,
          recurring: job.recurring,
          durable: false,
          fireAtMs: job.fireAtMs,
          ...(job.gate ? { gate: job.gate } : {}),
          ...gateStatusOf(job.gateStatus),
        })),
    ];

    if (jobs.length === 0) {
      const result = 'No active cron jobs or loop wakeups.';
      return {
        ...codeModeFields(() => ({ jobs: [] })),
        llmContent: result,
        returnDisplay: result,
      };
    }

    const publicJobs = jobs.map((job) => ({
      id: job.id,
      schedule:
        job.cron === '@wakeup'
          ? displaySchedule(job.cron, job.fireAtMs)
          : job.cron,
      ...(job.cron === '@wakeup' && job.fireAtMs !== undefined
        ? { scheduled_for: new Date(job.fireAtMs).toISOString() }
        : {}),
      prompt: job.cron === '@wakeup' ? truncatePrompt(job.prompt) : job.prompt,
      ...(job.cron === '@wakeup' && job.prompt.length > 60
        ? { prompt_truncated: true }
        : {}),
      recurring: job.recurring,
      durable: job.durable,
      enabled: job.enabled !== false,
      ...(job.name ? { name: job.name } : {}),
      ...(job.gate ? { gate: job.gate } : {}),
      ...(job.gate && job.gateStatus
        ? {
            gate_status: {
              lastAt: job.gateStatus.lastAt,
              lastOutcome: job.gateStatus.lastOutcome,
              quietSinceDelivery: job.gateStatus.quietSinceDelivery,
              consecutiveFailures: job.gateStatus.consecutiveFailures,
              ...(job.gateStatus.lastDeliveredAt !== undefined
                ? { lastDeliveredAt: job.gateStatus.lastDeliveredAt }
                : {}),
              ...(job.gateStatus.consecutiveFailures > 0 &&
              job.gateStatus.lastError
                ? { lastError: job.gateStatus.lastError }
                : {}),
            },
          }
        : {}),
    }));
    const llmLines = publicJobs.map((job) => {
      const type = job.recurring ? 'recurring' : 'one-shot';
      const durability = job.durable ? 'durable' : 'session-only';
      const status = job.enabled ? '' : ', disabled';
      const label = job.name ? `${job.name}: ` : '';
      const gate = job.gate
        ? `\n    gate: ${job.gate} — ${describeGateStatus(job.gate_status)}`
        : '';
      return `${job.id} — ${job.schedule} (${type}) [${durability}${status}]: ${label}${job.prompt}${gate}`;
    });
    const llmContent = llmLines.join('\n');

    const displayLines = jobs.map(
      (job) =>
        `${job.id} ${displaySchedule(job.cron, job.fireAtMs)} [${job.durable ? 'durable' : 'session-only'}${job.enabled === false ? ', disabled' : ''}${job.gate ? ', gated' : ''}]${job.name ? `: ${job.name}` : ''}`,
    );
    const returnDisplay = displayLines.join('\n');

    return {
      ...codeModeFields(() => ({ jobs: publicJobs })),
      llmContent,
      returnDisplay,
    };
  }
}

export class CronListTool extends BaseDeclarativeTool<
  CronListParams,
  ToolResult
> {
  override readonly codeModeResultSignature =
    'jobs?: Array<{ id: string; schedule: string; scheduled_for?: string; prompt: string; prompt_truncated?: boolean; recurring: boolean; durable: boolean; enabled: boolean; name?: string; gate?: string; gate_status?: { lastAt: number; lastOutcome: string; quietSinceDelivery: number; lastDeliveredAt?: number; consecutiveFailures: number; lastError?: string } }>; truncated?: boolean';
  static readonly Name = ToolNames.CRON_LIST;

  constructor(private config: Config) {
    super(
      CronListTool.Name,
      ToolDisplayNames.CRON_LIST,
      'List all cron jobs scheduled via CronCreate (session-only, or ' +
        `durable under ${CRON_TASKS_DISPLAY_PATH}) and pending loop wakeups ` +
        'scheduled via LoopWakeup (always session-only).',
      Kind.Other,
      {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      true, // isOutputMarkdown
      false, // canUpdateOutput
      true, // shouldDefer — low-frequency inspection tool
      false, // alwaysLoad
      'cron list show active scheduled tasks loop jobs wakeups',
    );
  }

  protected createInvocation(
    params: CronListParams,
  ): ToolInvocation<CronListParams, ToolResult> {
    return new CronListInvocation(this.config, params);
  }
}
