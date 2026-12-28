/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * autofix_ci — runs one deterministic `qwen autofix-ci` helper from typed
 * parameters without a shell so permission rules and guardrails remain enforced
 * in code. Registered lazily only when the bundled `/autofix-ci` skill activates.
 */

import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from '../core/permission-helpers.js';
import type { PermissionDecision } from '../permissions/types.js';
import { getShellContextEnvVars } from '../services/shellContextEnv.js';
import {
  ShellExecutionService,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import { getErrorMessage } from '../utils/errors.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import { resolveAutofixPrLaunch } from './autofix-pr.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';

export const AUTOFIX_CI_COMMANDS = [
  'probe',
  'ci-log',
  'rerun',
  'prepare',
  'publish',
  'reconcile',
  'status',
  'cleanup',
] as const;

export type AutofixCiCommand = (typeof AUTOFIX_CI_COMMANDS)[number];

export interface AutofixCiParams {
  command: AutofixCiCommand;
  repo?: string;
  host?: string;
  branch?: string;
  run_id?: number;
  lines?: number;
  gate?: boolean;
  apply_rerun?: boolean;
  force?: boolean;
  title?: string;
  summary?: string;
  strategy?: 'fix' | 'revert';
  repro_cmd?: string;
  verify_cmd?: string;
  all?: boolean;
}

type OptionName = Exclude<keyof AutofixCiParams, 'command'>;

const ALLOWED_OPTIONS: Readonly<
  Record<AutofixCiCommand, readonly OptionName[]>
> = {
  probe: ['repo', 'host', 'branch', 'gate', 'apply_rerun', 'force'],
  'ci-log': ['run_id', 'repo', 'host', 'branch', 'lines'],
  rerun: ['run_id', 'repo', 'host', 'branch'],
  prepare: ['repo', 'host', 'branch', 'run_id'],
  publish: [
    'repo',
    'host',
    'branch',
    'title',
    'summary',
    'strategy',
    'repro_cmd',
    'verify_cmd',
  ],
  reconcile: ['repo', 'host', 'branch'],
  status: ['repo', 'host', 'branch'],
  cleanup: ['repo', 'host', 'branch', 'all'],
};

const READ_ONLY_COMMANDS = new Set<AutofixCiCommand>([
  'probe',
  'ci-log',
  'status',
]);

export const AUTOFIX_CI_TIMEOUT_MS = 25 * 60 * 1000;
const OUTPUT_CAP_BYTES = 2 * 1024 * 1024;
const STDERR_CAP_CHARS = 32 * 1024;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function buildAutofixCiArgs(params: AutofixCiParams): string[] {
  const args: string[] = [params.command];
  if (params.command === 'ci-log' || params.command === 'rerun') {
    args.push(String(params.run_id));
  }
  if (params.repo) args.push(`--repo=${params.repo}`);
  if (params.host) args.push(`--host=${params.host}`);
  if (params.branch) args.push(`--branch=${params.branch}`);
  if (params.command === 'prepare' && params.run_id !== undefined) {
    args.push(`--run-id=${params.run_id}`);
  }
  if (params.lines !== undefined) args.push(`--lines=${params.lines}`);
  if (params.gate) args.push('--gate');
  if (params.apply_rerun) args.push('--apply-rerun');
  if (params.force) args.push('--force');
  if (params.title) args.push(`--title=${params.title}`);
  if (params.summary) args.push(`--summary=${params.summary}`);
  if (params.strategy) args.push(`--strategy=${params.strategy}`);
  if (params.repro_cmd) args.push(`--repro-cmd=${params.repro_cmd}`);
  if (params.verify_cmd) args.push(`--verify-cmd=${params.verify_cmd}`);
  if (params.all) args.push('--all');
  return args;
}

function lastCodedRefusal(stderr: string): string | null {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.startsWith('{') && line.includes('"refused"')) {
      return line;
    }
  }
  return null;
}

class AutofixCiInvocation extends BaseToolInvocation<
  AutofixCiParams,
  ToolResult
> {
  private shellChecked = false;
  private shellDenial: string | null = null;
  private shellAsks = false;
  private confirmed = false;
  private confirmationRequested = false;

  constructor(
    private readonly config: Config,
    params: AutofixCiParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const parts = [`autofix-ci ${this.params.command}`];
    if (this.params.branch) parts.push(`--branch ${this.params.branch}`);
    if (this.params.run_id !== undefined) parts.push(`#${this.params.run_id}`);
    return parts.join(' ');
  }

  private virtualShellCommand(): string {
    const safeArgs = buildAutofixCiArgs(this.params).map((arg) => {
      const escaped = arg.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
      if (/^[A-Za-z0-9._/:=-]+$/.test(escaped)) return escaped;
      return `'${escaped.replace(/'/g, "'\\''")}'`;
    });
    return `qwen autofix-ci ${safeArgs.join(' ')}`;
  }

  private async evaluateShellRules(): Promise<{
    denial: string | null;
    asks: boolean;
  }> {
    const pm = this.config.getPermissionManager?.();
    if (!pm) return { denial: null, asks: false };
    const commandsToCheck = [this.virtualShellCommand()];
    if (this.params.command === 'publish') {
      if (this.params.repro_cmd?.trim()) {
        commandsToCheck.push(this.params.repro_cmd.trim());
      }
      if (this.params.verify_cmd?.trim()) {
        commandsToCheck.push(this.params.verify_cmd.trim());
      }
    }
    let asks = false;
    for (const command of commandsToCheck) {
      const ctx = buildPermissionCheckContext(
        ToolNames.SHELL,
        { command },
        this.config.getTargetDir(),
      );
      const { finalPermission, pmForcedAsk } = await evaluatePermissionRules(
        pm,
        'ask',
        ctx,
      );
      if (finalPermission === 'deny') {
        return {
          denial: `Permission rules deny \`${command}\` as a shell command.`,
          asks: false,
        };
      }
      if (pmForcedAsk) asks = true;
    }
    return { denial: null, asks };
  }

  private yolo(): boolean {
    return this.config.getApprovalMode() === ApprovalMode.YOLO;
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    const shell = await this.evaluateShellRules();
    this.shellChecked = true;
    this.shellDenial = shell.denial;
    this.shellAsks = shell.asks;
    if (this.shellDenial) return 'allow';
    const isReadOnly =
      READ_ONLY_COMMANDS.has(this.params.command) && !this.params.apply_rerun;
    if (isReadOnly && !this.shellAsks) return 'allow';
    return 'ask';
  }

  override requiresUserInteraction(): boolean {
    return this.shellAsks && !this.yolo();
  }

  override async getConfirmationDetails(): Promise<ToolCallConfirmationDetails> {
    this.confirmationRequested = true;
    const command = this.virtualShellCommand();
    // Always omit persistent tool-wide rules so confirming a read-only helper
    // cannot persist a blanket `AutofixCi` allow rule covering mutating calls.
    const details: ToolCallConfirmationDetails = {
      type: 'exec',
      title: `Confirm autofix-ci ${this.params.command}`,
      command,
      rootCommand: 'qwen',
      hideAlwaysAllow: true,
      permissionRules: [],
      onAutoConfirm: async () => {},
      onConfirm: async (outcome: ToolConfirmationOutcome) => {
        if (String(outcome).startsWith('proceed_')) {
          this.confirmed = true;
        }
      },
    };
    return details;
  }

  private async assertPublishCommandsApproved(): Promise<string | null> {
    if (this.params.command !== 'publish' || this.confirmed || this.yolo()) {
      return null;
    }
    const pm = this.config.getPermissionManager?.();
    if (!pm) return null;
    const cwd = this.config.getTargetDir();
    const mode = this.config.getApprovalMode();
    if (mode === ApprovalMode.AUTO) {
      const toolDecision = await pm.evaluate(
        buildPermissionCheckContext(
          ToolNames.AUTOFIX_CI,
          this.params as unknown as Record<string, unknown>,
          cwd,
        ),
      );
      // Only a direct classifier allow skips shell allow-rule checks. If a
      // confirmation flow was entered (hook or portable auto-confirm), the
      // publish commands still need explicit shell allow rules.
      if (toolDecision === 'allow' && !this.confirmationRequested) {
        return null;
      }
    }
    const shellCommands = [
      this.params.repro_cmd?.trim(),
      this.params.verify_cmd?.trim(),
    ].filter((cmd): cmd is string => Boolean(cmd));
    for (const command of shellCommands) {
      const decision = await pm.evaluate(
        buildPermissionCheckContext(ToolNames.SHELL, { command }, cwd),
      );
      if (decision !== 'allow') {
        return `Publish verification command \`${command}\` was not approved: a saved ${ToolNames.AUTOFIX_CI} rule auto-approves autofix_ci but does not cover shell commands. Add an explicit shell allow rule for this command for ${ToolNames.AUTOFIX_CI} to run unattended (or remove the saved ${ToolNames.AUTOFIX_CI} rule so a human confirmation is required).`;
      }
    }
    return null;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const refuse = (
      message: string,
      type: ToolErrorType = ToolErrorType.EXECUTION_FAILED,
    ): ToolResult => ({
      llmContent: message,
      returnDisplay: message,
      error: { message, type },
    });

    if (!this.shellChecked) {
      const shell = await this.evaluateShellRules();
      this.shellChecked = true;
      this.shellDenial = shell.denial;
    }
    if (this.shellDenial) {
      return refuse(this.shellDenial, ToolErrorType.EXECUTION_DENIED);
    }

    if (
      this.params.command !== 'status' &&
      this.config.getApprovalMode() === ApprovalMode.PLAN
    ) {
      return refuse(
        `autofix-ci ${this.params.command} writes state or mutates git/GitHub: not allowed in plan mode.`,
        ToolErrorType.EXECUTION_DENIED,
      );
    }

    const publishBlock = await this.assertPublishCommandsApproved();
    if (publishBlock) {
      return refuse(publishBlock, ToolErrorType.EXECUTION_DENIED);
    }

    if (signal.aborted) {
      return refuse('autofix-ci invocation cancelled.');
    }

    const cwd = this.config.getTargetDir();
    const sessionId = this.config.getSessionId();
    const env = Object.fromEntries(
      Object.entries({
        ...normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
        QWEN_CODE: '1',
        ...sessionIdContext.run(sessionId, getShellContextEnvVars),
        QWEN_CODE_SESSION_ID: sessionId,
        NODE_NO_WARNINGS: '1',
      }).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );

    const args = buildAutofixCiArgs(this.params);
    const timeout = AbortSignal.timeout(AUTOFIX_CI_TIMEOUT_MS);
    const combined = AbortSignal.any([signal, timeout]);
    let stdout = '';
    let stdoutBytes = 0;
    let stderr = '';

    const onOutput = (event: ShellOutputEvent) => {
      if (event.type !== 'data' || typeof event.chunk !== 'string') return;
      if (event.stream === 'stderr') {
        stderr = (stderr + event.chunk).slice(-STDERR_CAP_CHARS);
        return;
      }
      const remaining = OUTPUT_CAP_BYTES - stdoutBytes;
      if (remaining <= 0) return;
      const bytes = Buffer.from(event.chunk, 'utf8');
      if (bytes.length > remaining) {
        stdout += bytes.subarray(0, remaining).toString('utf8');
        stdoutBytes = OUTPUT_CAP_BYTES;
        return;
      }
      stdoutBytes += bytes.length;
      stdout += event.chunk;
    };

    try {
      const cli = resolveAutofixPrLaunch();
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: cli.executable,
          args: [...cli.args, 'autofix-ci', ...args],
          cwd,
          env,
        },
        onOutput,
        combined,
        false,
        {},
        { streamStdout: true },
      );
      const outcome = await handle.result;
      if (outcome.aborted) {
        return refuse(
          timeout.aborted
            ? `autofix-ci ${this.params.command} timed out.`
            : `autofix-ci ${this.params.command} cancelled.`,
        );
      }
      if (outcome.error) {
        return refuse(
          `autofix-ci ${this.params.command} failed to launch: ${getErrorMessage(outcome.error)}`,
        );
      }
      const trimmedOut = stdout.trim();
      if (outcome.exitCode !== 0) {
        const coded = lastCodedRefusal(stderr);
        const detail =
          coded ??
          (stderr.trim() ||
            `exited with status ${outcome.exitCode ?? 'unknown'}`);
        return refuse(`autofix-ci ${this.params.command} refused: ${detail}`);
      }
      return {
        llmContent: trimmedOut || '{}',
        returnDisplay: trimmedOut || '{}',
      };
    } catch (err) {
      return refuse(
        `autofix-ci ${this.params.command} failed: ${getErrorMessage(err)}`,
      );
    }
  }
}

export class AutofixCiTool extends BaseDeclarativeTool<
  AutofixCiParams,
  ToolResult
> {
  static readonly Name = ToolNames.AUTOFIX_CI;

  constructor(private readonly config: Config) {
    super(
      AutofixCiTool.Name,
      ToolDisplayNames.AUTOFIX_CI,
      [
        'Runs one deterministic `qwen autofix-ci` helper of the /autofix-ci skill and returns its JSON output.',
        'Use this tool for branch CI guard probing, log fetching, infrastructure rerun, isolated worktree preparation, guardrail-checked Draft PR publishing, and stale Draft PR reconciliation.',
        'Never bypass this tool with raw `git push` or `gh pr create`.',
      ].join(' '),
      Kind.Execute,
      {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            enum: [...AUTOFIX_CI_COMMANDS],
            description: 'The autofix-ci helper subcommand to execute.',
          },
          repo: {
            type: 'string',
            description: 'Optional GitHub <owner>/<repo> override.',
          },
          host: {
            type: 'string',
            description: 'Optional GitHub host override (for GHES).',
          },
          branch: {
            type: 'string',
            description:
              'Optional target branch override (defaults to ciGuard.branch or repository default branch).',
          },
          run_id: {
            type: 'integer',
            description:
              'GitHub Actions workflow run ID (required for ci-log and rerun; optional for prepare).',
          },
          lines: {
            type: 'integer',
            description: 'Max log lines kept per failed job (ci-log).',
          },
          gate: {
            type: 'boolean',
            description: 'probe --gate mode.',
          },
          apply_rerun: {
            type: 'boolean',
            description:
              'probe --apply-rerun: execute single rerun on attempt-1 infrastructure failures.',
          },
          force: {
            type: 'boolean',
            description: 'probe --force: bypass local cooldown backoff.',
          },
          title: {
            type: 'string',
            description: 'Draft PR title (publish).',
          },
          summary: {
            type: 'string',
            description:
              'Concise root-cause and fix/revert rationale (publish).',
          },
          strategy: {
            type: 'string',
            enum: ['fix', 'revert'],
            description: 'Remediation strategy recorded in Draft PR (publish).',
          },
          repro_cmd: {
            type: 'string',
            description:
              'Exact local command that reproduced the failure fail-before (required for publish).',
          },
          verify_cmd: {
            type: 'string',
            description:
              'Exact local command that passed pass-after (required for publish).',
          },
          all: {
            type: 'boolean',
            description: 'cleanup --all: also remove persisted guard state.',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      false, // isOutputMarkdown — a helper prints JSON
      false, // canUpdateOutput
      true, // shouldDefer — only the /autofix-ci skill calls it
      false, // alwaysLoad
      'autofix ci branch guard main ci fix draft pr',
    );
  }

  protected override validateToolParamValues(
    params: AutofixCiParams,
  ): string | null {
    if (!AUTOFIX_CI_COMMANDS.includes(params.command)) {
      return `Unsupported autofix-ci command "${String(params.command)}".`;
    }
    const allowed = new Set<string>(ALLOWED_OPTIONS[params.command]);
    for (const [key, value] of Object.entries(params)) {
      if (key === 'command' || value === undefined || value === false) continue;
      if (!allowed.has(key)) {
        return `Option "${key}" is not allowed for autofix-ci ${params.command}.`;
      }
    }
    if (
      (params.command === 'ci-log' || params.command === 'rerun') &&
      !isPositiveSafeInt(params.run_id)
    ) {
      return `autofix-ci ${params.command} requires a positive integer run_id.`;
    }
    if (
      params.command === 'prepare' &&
      params.run_id !== undefined &&
      !isPositiveSafeInt(params.run_id)
    ) {
      return 'run_id must be a positive integer.';
    }
    if (params.command === 'publish') {
      if (!params.repro_cmd?.trim() || !params.verify_cmd?.trim()) {
        return 'autofix-ci publish requires both repro_cmd (fail-before) and verify_cmd (pass-after).';
      }
    }
    return null;
  }

  protected createInvocation(
    params: AutofixCiParams,
  ): ToolInvocation<AutofixCiParams, ToolResult> {
    return new AutofixCiInvocation(this.config, params);
  }

  /**
   * Forward command and verification shell commands to the AUTO-mode
   * classifier so `publish`'s `repro_cmd`/`verify_cmd` and mutating helpers
   * are scrutinized instead of projecting to the empty default sentinel.
   */
  override toAutoClassifierInput(
    params: AutofixCiParams,
  ): Record<string, unknown> {
    return {
      command: params.command,
      ...(params.repo ? { repo: params.repo } : {}),
      ...(params.host ? { host: params.host } : {}),
      ...(params.branch ? { branch: params.branch } : {}),
      ...(params.run_id !== undefined ? { run_id: params.run_id } : {}),
      ...(params.apply_rerun !== undefined
        ? { apply_rerun: params.apply_rerun }
        : {}),
      ...(params.force !== undefined ? { force: params.force } : {}),
      ...(params.strategy ? { strategy: params.strategy } : {}),
      ...(params.repro_cmd ? { repro_cmd: params.repro_cmd } : {}),
      ...(params.verify_cmd ? { verify_cmd: params.verify_cmd } : {}),
      ...(params.title ? { title: params.title } : {}),
      ...(params.all !== undefined ? { all: params.all } : {}),
    };
  }
}
