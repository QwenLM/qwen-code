/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `create_sub_session` tool — spawns a FRESH top-level sub-session (a sibling
 * of the current session, its own transcript) and runs a prompt in it.
 *
 * Daemon-only: it only ever exists under `qwen serve`, where the ACP session
 * both wires a {@link SubSessionSpawner} (routing the request to the daemon
 * bridge via `spawnOrAttach` + `sendPrompt`) and registers this tool. In
 * interactive TUI / headless there is no bridge, so the tool is never
 * registered and never pollutes the model's action space. The
 * spawner-missing check in `execute()` stays as a defensive guard for the
 * one path that can still reach it — a daemon session whose spawner was
 * cleared mid-flight (yielding `DAEMON_ONLY_MESSAGE`). In non-daemon
 * sessions the tool is absent from the registry entirely, so a stale
 * direct call is rejected by the registry-miss error before `execute()`
 * is ever reached.
 *
 * Two completion modes:
 *  - `'sent'`      — resolve as soon as the prompt is dispatched (fire-and-
 *                    forget); the sub-session keeps running independently.
 *  - `'first-turn'`— wait for the sub-session's first turn to finish and return
 *                    its result to the caller (default).
 */

import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { StructuredToolError, ToolErrorType } from './tool-error.js';
import { buildPermissionCheckContext } from '../core/permission-helpers.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config, SubSessionWorkspaceBinding } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { toolCallIdContext } from '../utils/promptIdContext.js';
import {
  formatManagedSessionTarget,
  managedWorkspaceError,
  parseManagedSubSessionWorkspace,
} from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import {
  isValidSubSessionBaseRef,
  MAX_SUB_SESSION_DEPENDENCIES,
  MAX_SUB_SESSION_PROMPT_CHARS,
  MAX_SUB_SESSION_WORKSPACE_CHARS,
  mergeSubSessionDependencies,
} from './sub-session-constants.js';
import { remoteSessionMarkdownLink } from './remote-session-link.js';
import {
  isValidCronTaskRoutingId,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
} from '../services/cronTasksFile.js';
import {
  isSessionReasoningEffort,
  REASONING_EFFORT_TIERS,
} from '../core/reasoning-effort.js';

export { MAX_SUB_SESSION_PROMPT_CHARS } from './sub-session-constants.js';

export interface CreateSubSessionParams {
  prompt: string;
  completion?: 'sent' | 'first-turn';
  notifyOnCompletion?: boolean;
  isolation?: 'worktree';
  baseSessionId?: string;
  baseRef?: string;
  dependsOnSessionIds?: string[];
  model?: string;
  reasoningEffort?:
    | 'none'
    | 'default'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max';
  name?: string;
  workspace?: string;
  daemon?: string;
  sessionId?: string;
}

/** A link name, as `qwen daemon link add` accepts it. */
const DAEMON_LINK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const DAEMON_ONLY_MESSAGE =
  'create_sub_session is only available when running under `qwen serve` ' +
  '(daemon mode). There is no session bridge in this environment, so a ' +
  'sub-session cannot be spawned.';

function recoveryGuidance(taskId?: string): string {
  const check = taskId
    ? `First take a wait_sub_sessions snapshot with ${JSON.stringify({ taskIds: [taskId], timeoutMs: 0 })}.`
    : 'First use list_sub_sessions in this session to match the request, then check the matching taskId with wait_sub_sessions ({"taskIds":["<matching-taskId>"],"timeoutMs":0}).';
  return `${check} A missing or unavailable result does not prove the prompt was not sent. Do not resend while uncertain. Using sessionId sends a new follow-up, not a status query.`;
}

/** Added to the result of a `sent` call that asked for a notice. */
const COMPLETION_NOTICE =
  ' You will be told when it ends, with its result. Do not wait or poll for it.';

/** Sentinel for "the caller's turn was cancelled while the spawn was in
 * flight". A symbol, so it can never collide with a spawner result. */
const CANCELLED = Symbol('create_sub_session:cancelled');

/**
 * Resolve as soon as EITHER the spawn settles or `signal` aborts.
 *
 * `Session.ts` awaits `invocation.execute(signal)` without racing the abort
 * itself, so a tool that ignores its signal pins the caller's tool loop for as
 * long as it runs — here, up to the daemon's 5-minute `first-turn` ceiling.
 *
 * Takes a thunk, not a promise: an already-aborted turn must not create daemon
 * work at all. Passing `spawner(…)` directly would evaluate it as an argument,
 * spawning a sub-session before the abort was ever checked.
 */
async function raceCancellation<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof CANCELLED> {
  if (signal.aborted) return CANCELLED;
  const spawn = start();
  // The losing branch's rejection still needs a handler, or Node reports an
  // unhandled rejection once the cancel branch wins.
  void spawn.catch(() => {});
  return new Promise<T | typeof CANCELLED>((resolve, reject) => {
    const onAbort = (): void => resolve(CANCELLED);
    signal.addEventListener('abort', onAbort, { once: true });
    spawn.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

class CreateSubSessionInvocation extends BaseToolInvocation<
  CreateSubSessionParams,
  ToolResult
> {
  private destination?: SubSessionWorkspaceBinding;
  private approvedDestination?: SubSessionWorkspaceBinding;
  private automaticApprovalMode?: ApprovalMode;
  private isAutomaticallyApproved = false;
  private permissionApprovalMode?: ApprovalMode;
  private requestedWorkspaceAsk = false;

  constructor(
    private config: Config,
    params: CreateSubSessionParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const mode = this.params.completion ?? 'first-turn';
    // Sanitize: strip control chars / markdown-injection from user-controlled
    // label so the description can't break tool-call UI or prompt injection.
    const raw = this.params.name ?? this.params.prompt;
    // eslint-disable-next-line no-control-regex -- stripping C0 control chars
    const cleaned = raw.replace(/[\r\n\t\x00-\x1f]/g, ' ').trim();
    const label = cleaned.length > 80 ? cleaned.slice(0, 77) + '…' : cleaned;
    const workspace = this.destination?.workspaceCwd ?? this.params.workspace;
    const target = [
      this.params.sessionId
        ? `to ${JSON.stringify(this.params.sessionId)}`
        : undefined,
      workspace ? `in ${JSON.stringify(workspace)}` : undefined,
      this.params.daemon
        ? `on daemon ${JSON.stringify(this.params.daemon)}`
        : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(' ');
    return target ? `[${mode}] ${target}: ${label}` : `[${mode}] ${label}`;
  }

  /**
   * `create_sub_session` runs a model-authored prompt with full tool access in
   * a fresh session — the same privileged-sink shape as `cron_create`,
   * `send_message` and `task_create`, which all return `'ask'`. The L3 default
   * must NOT be `'allow'`: AUTO mode short-circuits before the L5 classifier
   * when `finalPermission === 'allow'`, and DEFAULT mode skips confirmation,
   * so the delegated prompt would never be reviewed. `'ask'` lets AUTO route
   * the call through the classifier, which resolves it without a human.
   */
  override async getDefaultPermission(
    abortSignal?: AbortSignal,
  ): Promise<PermissionDecision> {
    abortSignal?.throwIfAborted();
    if (this.params.workspace !== undefined) {
      const permissions = this.config.getPermissionManager?.();
      if (permissions) {
        const context = buildPermissionCheckContext(
          ToolNames.CREATE_SUB_SESSION,
          { ...this.params },
          this.config.getTargetDir?.() ?? '',
        );
        this.requestedWorkspaceAsk = permissions.hasMatchingAskRule(context);
        if (permissions.findMatchingDenyRule(context)) return 'ask';
      }
      await this.resolveDestination(abortSignal);
      this.permissionApprovalMode = this.config.getApprovalMode();
    }
    return 'ask';
  }

  override requiresAutoReviewOnAllow(): boolean {
    return (
      this.params.workspace !== undefined &&
      this.destination?.sameWorkspace !== true
    );
  }

  override requiresUserInteraction(): boolean {
    if (this.params.workspace === undefined) return false;
    if (this.destination) {
      this.updateRequestedWorkspaceAsk(this.destination);
    }
    const approvalMode = this.config.getApprovalMode();
    if (approvalMode === ApprovalMode.PLAN || this.requestedWorkspaceAsk) {
      return true;
    }
    if (this.destination?.sameWorkspace === true) return false;
    return !this.isYolo() && approvalMode !== ApprovalMode.AUTO;
  }

  private isYolo(): boolean {
    return this.config.getApprovalMode() === ApprovalMode.YOLO;
  }

  override async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    if (this.params.workspace === undefined) {
      return super.getConfirmationDetails(abortSignal);
    }
    const destination = await this.resolveDestination(abortSignal);
    if (
      destination.sameWorkspace &&
      this.config.getApprovalMode() !== ApprovalMode.PLAN
    ) {
      const confirmation = await super.getConfirmationDetails(abortSignal);
      return {
        ...confirmation,
        onAutoConfirm: async () => {
          this.updateRequestedWorkspaceAsk(destination);
          if (this.requestedWorkspaceAsk) {
            throw new StructuredToolError(
              'This named workspace requires one-time human approval under the current permission rules.',
              ToolErrorType.EXECUTION_DENIED,
            );
          }
          this.automaticApprovalMode = undefined;
          this.approvedDestination = destination;
          this.isAutomaticallyApproved = true;
        },
        onConfirm: async (outcome, payload) => {
          this.automaticApprovalMode = undefined;
          this.isAutomaticallyApproved = false;
          this.approvedDestination =
            outcome === ToolConfirmationOutcome.ProceedOnce ||
            outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault
              ? destination
              : undefined;
          await confirmation.onConfirm(outcome, payload);
        },
      };
    }
    const targetLines = destination.managedWorkspaceId
      ? `Managed Workspace: ${
          destination.managedWorkspaceDisplayName
            ? `${JSON.stringify(destination.managedWorkspaceDisplayName)} (${destination.managedWorkspaceId})`
            : destination.managedWorkspaceId
        }\n` +
        (destination.managedApprovalMode
          ? `Approval Mode: ${destination.managedApprovalMode}\n`
          : '')
      : (this.params.daemon
          ? `Daemon: ${JSON.stringify(this.params.daemon)}\n`
          : '') + `Workspace: ${JSON.stringify(destination.workspaceCwd)}\n`;
    return {
      type: 'exec',
      title: this.getDescription(),
      command: this.params.prompt.trim(),
      approvalText:
        targetLines +
        (this.params.sessionId
          ? `Session: ${JSON.stringify(this.params.sessionId)}\n`
          : '') +
        `\n${this.params.prompt.trim()}`,
      rootCommand: ToolNames.CREATE_SUB_SESSION,
      // A tool-wide rule cannot record which workspace the user approved.
      hideAlwaysAllow: true,
      permissionRules: [],
      onAutoConfirm: async (approvalMode) => {
        this.updateRequestedWorkspaceAsk(destination);
        if (this.requestedWorkspaceAsk) {
          throw new StructuredToolError(
            'This named workspace requires one-time human approval under the current permission rules.',
            ToolErrorType.EXECUTION_DENIED,
          );
        }
        this.approvedDestination = destination;
        this.automaticApprovalMode = approvalMode;
        this.isAutomaticallyApproved = true;
      },
      onConfirm: async (outcome) => {
        this.automaticApprovalMode = undefined;
        this.isAutomaticallyApproved = false;
        this.approvedDestination =
          outcome === ToolConfirmationOutcome.ProceedOnce ||
          outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault
            ? destination
            : undefined;
      },
    };
  }

  private async resolveDestination(
    abortSignal?: AbortSignal,
  ): Promise<SubSessionWorkspaceBinding> {
    abortSignal?.throwIfAborted();
    if (this.destination) {
      this.assertWorkspaceAllowed(this.destination);
      this.updateRequestedWorkspaceAsk(this.destination);
      return this.destination;
    }
    const resolveWorkspace = this.config.getSubSessionWorkspaceResolver();
    if (!resolveWorkspace) throw new Error(DAEMON_ONLY_MESSAGE);
    const resolve = () =>
      this.params.sessionId &&
      parseManagedSubSessionWorkspace(this.params.workspace!.trim())
        ? resolveWorkspace(
            this.params.workspace!,
            this.params.daemon,
            this.params.sessionId,
          )
        : resolveWorkspace(this.params.workspace!, this.params.daemon);
    const destination = abortSignal
      ? await raceCancellation(resolve, abortSignal)
      : await resolve();
    if (destination === CANCELLED) throw abortSignal!.reason;
    abortSignal?.throwIfAborted();
    this.assertWorkspaceAllowed(destination);
    this.updateRequestedWorkspaceAsk(destination);
    this.destination = destination;
    return destination;
  }

  private updateRequestedWorkspaceAsk(
    destination: SubSessionWorkspaceBinding,
  ): void {
    const permissions = this.config.getPermissionManager?.();
    if (!permissions) {
      this.requestedWorkspaceAsk = false;
      return;
    }
    const selectors = new Set([
      this.params.workspace,
      destination.workspaceCwd,
      destination.workspaceId,
    ]);
    this.requestedWorkspaceAsk = [...selectors].some((workspace) => {
      if (workspace === undefined) return false;
      const context = buildPermissionCheckContext(
        ToolNames.CREATE_SUB_SESSION,
        { ...this.params, workspace },
        this.config.getTargetDir?.() ?? '',
      );
      return permissions.hasMatchingAskRule(context);
    });
  }

  private assertWorkspaceAllowed(
    destination: SubSessionWorkspaceBinding,
  ): void {
    const permissions = this.config.getPermissionManager?.();
    if (!permissions) return;

    // Rules apply to both the requested selector and the registered identity.
    const selectors = new Set([
      this.params.workspace,
      destination.workspaceCwd,
      destination.workspaceId,
    ]);
    for (const workspace of selectors) {
      const context = buildPermissionCheckContext(
        ToolNames.CREATE_SUB_SESSION,
        { ...this.params, workspace },
        this.config.getTargetDir?.() ?? '',
      );
      if (permissions.findMatchingDenyRule(context)) {
        throw new StructuredToolError(
          'This create_sub_session destination was denied by permission rules.',
          ToolErrorType.EXECUTION_DENIED,
        );
      }
    }
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const spawner = this.config.getSubSessionSpawner();
    if (!spawner) {
      const message = `Prompt not sent. ${DAEMON_ONLY_MESSAGE}`;
      return {
        llmContent: message,
        returnDisplay: 'Unavailable (daemon-only)',
        error: { message },
      };
    }

    const completion = this.params.completion ?? 'first-turn';
    const prompt = this.params.prompt.trim();
    const followUp = this.params.sessionId !== undefined;

    let requestStarted = false;

    try {
      const resolution =
        this.params.workspace !== undefined && !this.destination
          ? await raceCancellation(
              () => this.resolveDestination(signal),
              signal,
            )
          : undefined;
      const res =
        resolution === CANCELLED
          ? CANCELLED
          : await raceCancellation(async () => {
              const approvedDestination = this.approvedDestination;
              const isAutomaticallyApproved = this.isAutomaticallyApproved;
              this.approvedDestination = undefined;
              this.isAutomaticallyApproved = false;
              const approvalMode = this.config.getApprovalMode();
              this.permissionApprovalMode ??= approvalMode;
              const autoApproved =
                (approvalMode === ApprovalMode.AUTO &&
                  this.permissionApprovalMode === ApprovalMode.AUTO) ||
                (approvalMode === ApprovalMode.YOLO &&
                  (this.permissionApprovalMode === ApprovalMode.AUTO ||
                    this.permissionApprovalMode === ApprovalMode.YOLO));
              const destination =
                approvalMode === ApprovalMode.PLAN
                  ? undefined
                  : (approvedDestination ??
                    (this.destination?.sameWorkspace === true || autoApproved
                      ? this.destination
                      : undefined));
              const requiresYolo =
                approvalMode === ApprovalMode.YOLO &&
                (this.automaticApprovalMode === ApprovalMode.YOLO ||
                  (approvedDestination === undefined && autoApproved));
              const requiresAutoMode =
                this.params.workspace !== undefined &&
                this.destination?.sameWorkspace !== true &&
                !requiresYolo &&
                (this.automaticApprovalMode === ApprovalMode.AUTO ||
                  (approvedDestination === undefined &&
                    autoApproved &&
                    approvalMode === ApprovalMode.AUTO));
              const automaticApprovalMode = this.automaticApprovalMode;
              if (
                automaticApprovalMode !== undefined &&
                automaticApprovalMode !== approvalMode
              ) {
                this.approvedDestination = undefined;
                this.automaticApprovalMode = undefined;
                throw new StructuredToolError(
                  'Approval mode changed before execution. Please retry.',
                  ToolErrorType.EXECUTION_DENIED,
                );
              }
              this.automaticApprovalMode = undefined;
              if (this.params.workspace !== undefined && !destination) {
                throw new Error(
                  'A named workspace requires one-time approval.',
                );
              }
              if (destination) {
                this.assertWorkspaceAllowed(destination);
                if (
                  !approvedDestination ||
                  automaticApprovalMode !== undefined ||
                  isAutomaticallyApproved
                ) {
                  this.updateRequestedWorkspaceAsk(destination);
                  if (this.requestedWorkspaceAsk) {
                    this.approvedDestination = undefined;
                    this.automaticApprovalMode = undefined;
                    throw new StructuredToolError(
                      'This named workspace requires one-time human approval under the current permission rules.',
                      ToolErrorType.EXECUTION_DENIED,
                    );
                  }
                }
              }
              requestStarted = true;
              return spawner({
                prompt,
                completion,
                ...(this.params.notifyOnCompletion
                  ? { notifyOnCompletion: true }
                  : {}),
                ...(this.params.isolation
                  ? { isolation: this.params.isolation }
                  : {}),
                ...(this.params.baseSessionId
                  ? { baseSessionId: this.params.baseSessionId }
                  : {}),
                ...(this.params.baseRef
                  ? { baseRef: this.params.baseRef }
                  : {}),
                ...(this.params.dependsOnSessionIds
                  ? { dependsOnSessionIds: this.params.dependsOnSessionIds }
                  : {}),
                ...(this.params.model ? { model: this.params.model } : {}),
                ...(this.params.reasoningEffort
                  ? { reasoningEffort: this.params.reasoningEffort }
                  : {}),
                ...(this.params.name ? { name: this.params.name } : {}),
                ...(this.params.workspace !== undefined
                  ? {
                      workspace: this.params.workspace,
                      workspaceGeneration: destination?.workspaceGeneration,
                      ...(destination?.managedWorkspaceId &&
                      toolCallIdContext.getStore()
                        ? { idempotencyKey: toolCallIdContext.getStore() }
                        : {}),
                      ...(this.params.daemon
                        ? { daemon: this.params.daemon }
                        : {}),
                      ...(requiresYolo ? { requiresYolo: true } : {}),
                      ...(requiresAutoMode ? { requiresAutoMode: true } : {}),
                    }
                  : {}),
                ...(this.params.sessionId
                  ? { sessionId: this.params.sessionId }
                  : {}),
              });
            }, signal);

      if (res === CANCELLED) {
        // Cancellation here stops the caller's wait. The daemon owns any
        // admitted prompt and its concurrency slot.
        const message = followUp
          ? requestStarted
            ? 'create_sub_session was cancelled. The follow-up prompt may already be queued and can still run.'
            : 'create_sub_session was cancelled before sending the follow-up.'
          : requestStarted
            ? 'create_sub_session was cancelled. A sub-session may already have ' +
              'been created; it runs independently and is not cancelled.'
            : 'create_sub_session was cancelled before it started. No ' +
              'sub-session was created.';
        return {
          llmContent: requestStarted
            ? `${message} Dispatch outcome unknown. ${recoveryGuidance()}`
            : message,
          returnDisplay: 'Cancelled',
          // The turn was cancelled mid-flight, so the call never reported a
          // spawn result; the scheduler must not call it completed.
          interruptedBeforeCompletion: true,
        };
      }

      // Embed a clickable session link in the display output so the web shell
      // can render a "jump to session" button. The `qwen-session://` scheme is
      // intercepted by the markdown renderer and dispatched as a DOM event.
      const workspaceQuery = res.workspaceCwd
        ? `?${new URLSearchParams({ workspace: res.workspaceCwd })}`
        : '';
      // A session on another daemon links by its workspace binding there.
      const daemon = this.params.daemon;
      const location = res.worktreePath
        ? ` (workspace: ${JSON.stringify(res.workspaceCwd)}, worktree: ${JSON.stringify(res.worktreePath)})`
        : '';
      const managedTarget = formatManagedSessionTarget(res);
      const sessionLink = managedTarget
        ? managedTarget
        : !daemon
          ? `[${res.sessionId.slice(0, 8)}](qwen-session://${res.sessionId}${workspaceQuery})${location}`
          : `${
              this.destination
                ? remoteSessionMarkdownLink({
                    daemon,
                    sessionId: res.sessionId,
                    ...this.destination,
                  })
                : res.sessionId
            } on daemon ${JSON.stringify(daemon)}`;

      // The sub-session exists and is linked in memory, but the daemon reported
      // that the parent lineage was NOT durably written to its transcript — so
      // the parent→child relationship will disappear from the persisted session
      // list after a daemon restart. Surface it (rather than reporting an
      // indistinguishable success) so the caller knows the link is degraded.
      const parentWarning =
        res.parentSessionPersisted === false
          ? ' Note: the parent-session link could not be persisted and is ' +
            'live-only — it will not survive a daemon restart.'
          : '';

      const taskId = res.taskId ?? (followUp ? undefined : res.sessionId);
      const taskLine = taskId ? `\ntaskId: ${taskId}` : '';
      if (completion === 'sent') {
        // Fire-and-forget: report the id; the caller did not wait for a result.
        return {
          llmContent:
            `Sub-session ${sessionLink} ` +
            (followUp
              ? 'accepted the prompt into its queue. '
              : 'created and the prompt was dispatched. ') +
            'It runs independently — this call did not wait for a ' +
            `result.${this.params.notifyOnCompletion ? COMPLETION_NOTICE : ''}${parentWarning}${taskLine}`,
          returnDisplay: `${sessionLink} ${followUp ? 'queued' : 'started'}`,
        };
      }

      if (res.stopReason === 'timeout') {
        return {
          llmContent:
            (followUp
              ? `Timed out waiting for ${sessionLink}. The original prompt may still be queued or running.`
              : `Timed out waiting for the first turn of ${sessionLink}. It may still be running.`) +
            parentWarning +
            taskLine +
            `\n${recoveryGuidance(taskId)}` +
            (res.result ? `\n\nPartial output:\n\n${res.result}` : ''),
          returnDisplay: `${sessionLink} timed out`,
        };
      }

      // first-turn: return the output of the turn this prompt started.
      const stop = res.stopReason ? ` (stopReason: ${res.stopReason})` : '';
      const body =
        res.result && res.result.length > 0
          ? res.result
          : `Sub-session ${sessionLink} completed its ` +
            `${followUp ? 'turn' : 'first turn'} but produced no text output.`;
      return {
        llmContent: `Sub-session ${sessionLink} ${followUp ? 'result' : 'first-turn result'}${stop}:${taskLine}\n\n${body}${parentWarning}`,
        returnDisplay: `${sessionLink} completed${stop}`,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const action = followUp
        ? `Follow-up to ${this.params.sessionId}`
        : 'Sub-session creation';
      const summary = requestStarted
        ? `${action}: Dispatch outcome unknown. Diagnostic only: ${JSON.stringify(detail)}. Do not retry before verifying dispatch.`
        : `${action}: Prompt not sent. ${detail}`;
      const message = requestStarted
        ? `${summary}\n${recoveryGuidance()}`
        : summary;
      return {
        llmContent: message,
        returnDisplay: summary,
        error: {
          message,
          ...(error instanceof StructuredToolError
            ? { type: error.errorType }
            : {}),
        },
      };
    }
  }
}

export class CreateSubSessionTool extends BaseDeclarativeTool<
  CreateSubSessionParams,
  ToolResult
> {
  static readonly Name = ToolNames.CREATE_SUB_SESSION;
  override readonly alwaysListsWhenToUse = true;

  constructor(private config: Config) {
    const restrictions = config.getSubSessionRestrictions?.();
    const hint = restrictions?.standalone
      ? 'Prefer create_sub_session for substantial independent tasks in a separate conversation.\n'
      : 'Prefer create_sub_session for independent features, fixes, and PRs instead of implementing them sequentially yourself. Use isolated or stacked worktrees.\n';
    const dispatch = restrictions?.recordingDisabled
      ? 'Use `completion: "first-turn"` to receive the result when chat recording is disabled. '
      : restrictions?.standalone
        ? 'For independent asynchronous work use `completion: "sent"` with `notifyOnCompletion: true`. '
        : 'For independent local edits prefer `isolation: "worktree"`, `completion: "sent"` and `notifyOnCompletion: true`. ';
    const completion = restrictions?.recordingDisabled
      ? '\n'
      : restrictions?.standalone
        ? '- `sent`: returns without waiting. When notified automatically, do not poll for the result.\n\n'
        : '- `sent`: returns without waiting for the result. A follow-up ' +
          'returns once queued. When the sub-session runs in another workspace, or ' +
          'when you follow one up, you are told when it finishes, with its ' +
          'result. For a new sub-session in the current workspace, set ' +
          '`notifyOnCompletion: true` to be told as well. That result comes ' +
          'back on its own: when nothing else is left to do, end your turn ' +
          'instead of waiting or polling, and do not ask the sub-session to ' +
          'report back (for example with send_message).\n\n';
    const workspace = restrictions?.standalone
      ? 'Create a new local session. Omit `workspace`, `daemon`, and `sessionId`.'
      : 'A sessionId addresses a new follow-up, not a status check.\n\n' +
        '## Workspace and isolation\n' +
        'Omit `workspace` to inherit the current workspace. Use ' +
        '`isolation: "worktree"` for parallel edits in the current workspace.\n' +
        'Set `workspace` when the delegated task needs to run in another ' +
        'workspace registered with this daemon. The sub-session uses the ' +
        "destination workspace's own instructions, skills and settings. " +
        'A selector for the current workspace follows ' +
        'the ordinary permission flow; explicitly named workspaces stay ' +
        'blocked in Plan mode. Cross-workspace calls need one-time ' +
        'approval in default/auto-edit, use the classifier in auto, and are ' +
        'auto-approved in yolo; deny and explicit ask rules still apply. ' +
        'Both workspaces must be trusted; an unknown name is refused with ' +
        'the list of workspaces you can use.' +
        '\n\n' +
        '## Stacked worktrees\n' +
        'For separately reviewable layers, start downstream work from a verified ' +
        'upstream commit without waiting for merge when safe. Check the base ' +
        'contains all prerequisites; dependency labels do not merge code. ' +
        'Verify the PR target separately and publish only with authorization.\n' +
        'With `isolation: "worktree"`, set `baseSessionId` to stack on another ' +
        "session in this workspace: the new checkout starts at that session's " +
        'committed HEAD (never its uncommitted edits) and records its branch ' +
        'as the base, so the change overview shows only the new work. Or set ' +
        '`baseRef` to start from an existing branch, tag or commit. The two ' +
        'are mutually exclusive, and an unresolvable base is refused rather ' +
        'than silently falling back to the parent HEAD.\n' +
        '`dependsOnSessionIds` records read-only stack metadata for the ' +
        'session list; `baseSessionId` is merged into it. It does not order ' +
        'or block execution — the parent session coordinates that itself.' +
        '\n\n' +
        '## Another daemon\n' +
        'Set `daemon` to the name of a daemon the operator linked, and ' +
        '`workspace` to a workspace on it, to run the sub-session there ' +
        "under that daemon's own runtime. The same approval rules apply. " +
        'To continue a sub-session started here through the same link, ' +
        'include its `sessionId` with the same `daemon` and `workspace`.' +
        '\n\n' +
        '## Following up\n' +
        'Set `sessionId` to send the prompt to an existing session instead ' +
        "of creating a new one. It keeps that session's context. On this " +
        'daemon you can name any other active session. The destination must ' +
        'support follow-ups and have a compatible approval mode. ' +
        'Also set `workspace` if it is ' +
        'in another workspace.';
    const description =
      hint +
      'Reuse one owner per PR and check for an existing owner before creating another. ' +
      dispatch +
      'Keep delegated work within its assigned scope. ' +
      'Omit `sessionId` to create ' +
      'a fresh session with its own context and transcript. Give a new ' +
      'sub-session a self-contained prompt.\n\n' +
      'ONLY available when running under `qwen serve` (daemon mode); it is ' +
      'not declared at all in plain interactive or headless sessions.\n\n' +
      '## Completion modes\n' +
      '- `first-turn` (default): waits for the turn started by this prompt ' +
      'and returns its result.\n' +
      completion +
      '## Recovery\n' +
      'After a wait timeout or unknown dispatch, check before resending. ' +
      'With a taskId, first use wait_sub_sessions (taskIds: [taskId], timeoutMs: 0); ' +
      'otherwise first check list_sub_sessions. No match does not prove non-dispatch. ' +
      workspace;
    super(
      CreateSubSessionTool.Name,
      ToolDisplayNames.CREATE_SUB_SESSION,
      restrictions?.depthLimited
        ? 'Further sub-session delegation is unavailable in this session. Complete the assigned work here.'
        : description,
      Kind.Other,
      {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description:
              'The prompt to run. Give a new sub-session all the context ' +
              "it needs. A follow-up can use the target session's prior turns.",
          },
          completion: {
            type: 'string',
            enum: ['sent', 'first-turn'],
            description:
              "'first-turn' (default) waits for this prompt's turn and " +
              "returns its result. 'sent' submits the prompt and returns " +
              'without waiting for the result.',
          },
          notifyOnCompletion: {
            type: 'boolean',
            description:
              "With completion 'sent', start a turn here when the " +
              'sub-session completes, fails or is cancelled, and pass its ' +
              'result. Only needed for a new sub-session in the current ' +
              'workspace; other `sent` calls always do this.',
          },
          model: {
            type: 'string',
            description:
              'Optional model service id. Omit to use the target workspace sub-session policy; ' +
              'when no policy overrides it, local same-workspace launches inherit the current ' +
              'model and reasoning effort (including worktrees), while other workspaces or ' +
              'daemons use destination defaults. Must be a non-empty string of at most ' +
              `${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control ` +
              'characters; the daemon rejects the call otherwise.',
          },
          reasoningEffort: {
            type: 'string',
            enum: ['none', 'default', ...REASONING_EFFORT_TIERS],
            description:
              'Optional reasoning effort for a new sub-session: none, default, ' +
              'low, medium, high, xhigh, or max. Omit to inherit or follow the ' +
              'target workspace sub-session effort policy (same rules as `model`). ' +
              'Cannot be combined with `sessionId`. The target model must support ' +
              'the selection; otherwise the launch is refused.',
          },
          name: {
            type: 'string',
            description:
              'Optional display name for the sub-session in the session list.',
          },
          isolation: {
            type: 'string',
            enum: ['worktree'],
            description:
              'New local session only. Create a separate Git checkout from the parent HEAD without uncommitted edits. Omit workspace, daemon and sessionId. Not a filesystem sandbox.',
          },
          baseSessionId: {
            type: 'string',
            description:
              'Stack on another session in this workspace: create the worktree at that session\'s committed HEAD and record its branch as the base, so the change overview shows only this session\'s own work. Requires isolation: "worktree". Mutually exclusive with baseRef. The session must be in this workspace with a live Git checkout; it is never resumed or modified.',
          },
          baseRef: {
            type: 'string',
            description:
              'Create the worktree at an existing Git revision in this workspace (branch, tag, commit SHA, or an ancestor selector such as HEAD~1). Requires isolation: "worktree". Mutually exclusive with baseSessionId. It must resolve to exactly one commit — no ranges, reflog selectors or options.',
          },
          dependsOnSessionIds: {
            type: 'array',
            items: { type: 'string' },
            maxItems: MAX_SUB_SESSION_DEPENDENCIES,
            description: `Read-only stack metadata: up to ${MAX_SUB_SESSION_DEPENDENCIES} session ids this one builds on, shown in the session list. Requires isolation: "worktree". baseSessionId is merged in automatically. It does NOT schedule, block or order execution; the parent session coordinates that itself.`,
          },
          workspace: {
            type: 'string',
            description:
              'Absolute path or ID of the registered workspace where the ' +
              'delegated task should run, or "managed:<workspaceId>" to ' +
              'delegate to a Managed Agent workspace on the same ' +
              '`qwen serve --managed` instance. Omit to use the current workspace.',
          },
          daemon: {
            type: 'string',
            description:
              'Optional name of a linked daemon to run the sub-session on. ' +
              'Requires `workspace`, which then names a workspace on that daemon.',
          },
          sessionId: {
            type: 'string',
            description:
              'Optional id of an existing session to send this prompt to ' +
              'instead of creating a new one. Cannot be combined ' +
              'with `model`, `name` or `reasoningEffort`.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown
      false, // canUpdateOutput
      true, // shouldDefer — spawning is infrequent
      false, // alwaysLoad
      'sub-session spawn delegate fan-out isolated session',
    );
  }

  protected createInvocation(
    params: CreateSubSessionParams,
  ): ToolInvocation<CreateSubSessionParams, ToolResult> {
    return new CreateSubSessionInvocation(this.config, params);
  }

  protected override validateToolParamValues(
    params: CreateSubSessionParams,
  ): string | null {
    if (!params.prompt || params.prompt.trim() === '') {
      return 'Parameter "prompt" must be a non-empty string.';
    }
    if (params.prompt.length > MAX_SUB_SESSION_PROMPT_CHARS) {
      return `Parameter "prompt" exceeds the ${MAX_SUB_SESSION_PROMPT_CHARS}-character limit.`;
    }
    if (
      params.completion !== undefined &&
      params.completion !== 'sent' &&
      params.completion !== 'first-turn'
    ) {
      return 'Parameter "completion" must be "sent" or "first-turn".';
    }
    if (params.notifyOnCompletion && params.completion !== 'sent') {
      return 'Parameter "notifyOnCompletion" requires completion: "sent". A first-turn call returns the result itself.';
    }
    // Mirror the daemon's boundary check so the model gets the rejection
    // here, with the limit, instead of as an opaque spawn failure.
    if (params.model !== undefined && !isValidCronTaskRoutingId(params.model)) {
      return `Parameter "model" must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters.`;
    }
    if (
      params.reasoningEffort !== undefined &&
      !isSessionReasoningEffort(params.reasoningEffort)
    ) {
      return 'Parameter "reasoningEffort" must be "none", "default", "low", "medium", "high", "xhigh" or "max".';
    }
    if (
      params.isolation !== undefined &&
      (params.isolation !== 'worktree' ||
        params.workspace !== undefined ||
        params.daemon !== undefined ||
        params.sessionId !== undefined)
    ) {
      return 'Use isolation: "worktree" without workspace, daemon or sessionId.';
    }
    if (params.baseSessionId !== undefined && params.baseRef !== undefined) {
      return 'Parameters "baseSessionId" and "baseRef" are mutually exclusive.';
    }
    if (
      (params.baseSessionId !== undefined ||
        params.baseRef !== undefined ||
        params.dependsOnSessionIds !== undefined) &&
      params.isolation !== 'worktree'
    ) {
      return 'Parameters "baseSessionId", "baseRef" and "dependsOnSessionIds" require isolation: "worktree".';
    }
    if (
      params.baseSessionId !== undefined &&
      !isValidCronTaskRoutingId(params.baseSessionId)
    ) {
      return `Parameter "baseSessionId" must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters.`;
    }
    if (
      params.baseRef !== undefined &&
      !isValidSubSessionBaseRef(params.baseRef)
    ) {
      return 'Parameter "baseRef" must be a single Git ref or commit SHA: no leading "-", no whitespace or control characters, and no "..", "@{" or "\\".';
    }
    if (params.dependsOnSessionIds !== undefined) {
      const ids = params.dependsOnSessionIds;
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        !ids.every((id) => isValidCronTaskRoutingId(id))
      ) {
        return `Parameter "dependsOnSessionIds" must be a non-empty array of at most ${MAX_SUB_SESSION_DEPENDENCIES} session ids, each a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters.`;
      }
      const merged = mergeSubSessionDependencies(ids, params.baseSessionId);
      if (merged && merged.length > MAX_SUB_SESSION_DEPENDENCIES) {
        return `Parameter "dependsOnSessionIds" plus "baseSessionId" exceeds the ${MAX_SUB_SESSION_DEPENDENCIES}-dependency limit after deduplication.`;
      }
    }
    if (
      params.workspace !== undefined &&
      !isValidWorkspaceSelector(params.workspace)
    ) {
      return `Parameter "workspace" must be a non-empty string of at most ${MAX_SUB_SESSION_WORKSPACE_CHARS} characters without control characters.`;
    }
    if (params.workspace !== undefined) {
      const error = managedWorkspaceError(params.workspace, params.daemon);
      if (error) return error;
    }
    if (params.daemon !== undefined) {
      if (!DAEMON_LINK_NAME.test(params.daemon)) {
        return 'Parameter "daemon" must be a link name: letters, digits, ".", "_" or "-", at most 64 characters.';
      }
      if (params.workspace === undefined) {
        return 'Parameter "daemon" requires "workspace", a workspace on that daemon.';
      }
    }
    if (
      params.sessionId !== undefined &&
      !isValidCronTaskRoutingId(params.sessionId)
    ) {
      return `Parameter "sessionId" must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters.`;
    }
    if (
      params.sessionId !== undefined &&
      (params.model !== undefined ||
        params.name !== undefined ||
        params.reasoningEffort !== undefined)
    ) {
      return 'Parameters "model", "name" and "reasoningEffort" apply to a new sub-session and cannot be combined with "sessionId".';
    }
    return null;
  }

  /**
   * Surface the delegated prompt + mode to the AUTO classifier. The sub-session
   * executes this prompt with tool access, so it must face the same scrutiny as
   * a direct command — without this the classifier sees `create_sub_session({})`
   * and is blind to what the sub-session will be asked to do.
   */
  override toAutoClassifierInput(
    params: CreateSubSessionParams,
  ): Record<string, unknown> {
    return {
      prompt: params.prompt,
      completion: params.completion ?? 'first-turn',
      ...(params.notifyOnCompletion ? { notifyOnCompletion: true } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.reasoningEffort
        ? { reasoningEffort: params.reasoningEffort }
        : {}),
      ...(params.isolation ? { isolation: params.isolation } : {}),
      ...(params.baseSessionId ? { baseSessionId: params.baseSessionId } : {}),
      ...(params.baseRef ? { baseRef: params.baseRef } : {}),
      ...(params.dependsOnSessionIds
        ? { dependsOnSessionIds: params.dependsOnSessionIds }
        : {}),
      ...(params.workspace ? { workspace: params.workspace } : {}),
      ...(params.daemon ? { daemon: params.daemon } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    };
  }
}

function isValidWorkspaceSelector(value: string): boolean {
  return (
    value.trim().length > 0 &&
    value.length <= MAX_SUB_SESSION_WORKSPACE_CHARS &&
    // eslint-disable-next-line no-control-regex -- rejecting C0 control chars
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
