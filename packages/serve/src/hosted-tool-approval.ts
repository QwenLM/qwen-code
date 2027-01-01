/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  type ManagedSessionDurableRef,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  parseManagedSessionRecordJson,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  ManagedSessionConflictError,
  type ManagedSessionAction,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  assertHostedQuestions,
  HOSTED_QUESTION_POLICY,
  hostedQuestionDecisionBytes,
  normalizeHostedQuestionAnswers,
  HostedQuestionInputError,
  type HostedActionQuestion,
  type HostedQuestionAnswer,
} from './hosted-user-question.js';

export const HOSTED_TOOL_APPROVAL_POLICY = 'hosted-tool-approval/1';
export const HOSTED_APPROVAL_TIMEOUT_MS = 10 * 60_000;
const MIN_APPROVAL_TIMEOUT_MS = 1_000;
const MAX_APPROVAL_TIMEOUT_MS = 24 * 60 * 60_000;
// How often a waiter re-checks, so a Session whose writes stopped for any
// reason is noticed without an answer.
const WAIT_POLL_MS = 1_000;

export const HOSTED_APPROVAL_OPTIONS = [
  { id: 'allow', label: 'Allow' },
  { id: 'deny', label: 'Deny' },
] as const;

export type HostedApprovalMode = 'yolo' | 'default' | 'auto-edit' | 'auto';

export interface HostedApprovalSettings {
  readonly mode: HostedApprovalMode;
  readonly timeoutMs: number;
  readonly permissionRules?: ManagedPermissionRules;
}

// Listing what each mode pre-approves means a tool added to a profile later
// is asked about until someone decides otherwise. `task_list` only reads the
// Session's own team board (H4e-b1). `todo_write` only writes the Session's
// own task list, so it is as safe to pre-approve as a read. A tool that
// reaches the network would not join this list: it contacts a URL nobody in
// the Session chose. `cron_list` reads the Session's own pending loop wakeups
// and `cron_delete` cancels one — the autonomous loop's list/cancel arm must
// not stall on an operator dialog (its sibling loop_wakeup is exempt via the
// funnel admission instead). `get_worker_info` only returns the labels the
// turn already injected, so asking about them is as safe as a read.
const PREAPPROVED_TOOLS: Readonly<
  Record<Exclude<HostedApprovalMode, 'yolo'>, readonly string[]>
> = {
  default: [
    'read_file',
    'get_worker_info',
    'task_list',
    'todo_write',
    'record_artifact',
    'exit_plan_mode',
    'team_plan_approval',
    'cron_list',
    'cron_delete',
  ],
  auto: [
    'read_file',
    'get_worker_info',
    'task_list',
    'todo_write',
    'record_artifact',
    'exit_plan_mode',
    'team_plan_approval',
    'cron_list',
    'cron_delete',
  ],
  'auto-edit': [
    'read_file',
    'get_worker_info',
    'write_file',
    'edit',
    'task_list',
    'todo_write',
    'record_artifact',
    'exit_plan_mode',
    'team_plan_approval',
    'cron_list',
    'cron_delete',
  ],
};

// Native glob is pre-approved only for profiles that support search.
// Undeclared calls are refused before approval; MCP names stay namespaced.
const SEARCH_PREAPPROVED_TOOLS: readonly string[] = ['glob'];

/**
 * Reads a tool profile's approval settings. `plan` needs its own planning
 * semantics and is refused as an execution approval mode. `yolo` retains a
 * valid timeout for
 * a later policy selection, while preserving its legacy invalid-timeout fallback.
 */
export function parseHostedApprovalSettings(
  mode: unknown,
  timeoutMs: unknown,
): HostedApprovalSettings | undefined {
  const parsed = mode === undefined ? 'yolo' : mode;
  if (
    parsed !== 'yolo' &&
    parsed !== 'default' &&
    parsed !== 'auto-edit' &&
    parsed !== 'auto'
  )
    return undefined;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < MIN_APPROVAL_TIMEOUT_MS ||
      timeoutMs > MAX_APPROVAL_TIMEOUT_MS)
  )
    return parsed === 'yolo'
      ? { mode: parsed, timeoutMs: HOSTED_APPROVAL_TIMEOUT_MS }
      : undefined;
  return {
    mode: parsed,
    timeoutMs: (timeoutMs as number | undefined) ?? HOSTED_APPROVAL_TIMEOUT_MS,
  };
}

/**
 * Reads the settings a Session definition pinned. A mode saved without its
 * timeout, or the reverse, was not written by this Harness and fails closed.
 */
export function readHostedApprovalDefinition(
  definition: Record<string, unknown> | null,
): HostedApprovalSettings | undefined {
  const mode = definition?.['approvalMode'];
  const timeoutMs = definition?.['approvalTimeoutMs'];
  if ((mode === undefined) !== (timeoutMs === undefined)) return undefined;
  return parseHostedApprovalSettings(mode, timeoutMs);
}

/** Legacy fixed `yolo` definitions stay empty; selectable ones retain the timeout. */
export function hostedApprovalDefinition(
  settings: HostedApprovalSettings,
  selectable = false,
): Record<string, unknown> {
  return settings.mode === 'yolo' && !selectable
    ? {}
    : { approvalMode: settings.mode, approvalTimeoutMs: settings.timeoutMs };
}

/**
 * Whether a call asks the operator. `globProfile` is the Session's own
 * search or read profile, the only places `glob` is pre-approved.
 */
export function hostedApprovalAsks(
  settings: HostedApprovalSettings,
  toolName: string,
  globProfile: boolean = false,
): boolean {
  if (settings.mode === 'yolo') return false;
  return (
    !PREAPPROVED_TOOLS[settings.mode].includes(toolName) &&
    !(globProfile && SEARCH_PREAPPROVED_TOOLS.includes(toolName))
  );
}

/** The Action's `optionsRef` resource, enough to project it without asking. */
interface HostedActionOptionsBase {
  readonly requestId: string;
  readonly turnId: string;
  readonly functionCallId: string;
  readonly toolName: string;
  readonly policyRevision: string;
  readonly inputRevision: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly requiresHumanDecision?: true;
}

export type HostedActionOptions = HostedActionOptionsBase &
  (
    | {
        readonly v: 3;
        readonly options: ReadonlyArray<{
          readonly id: string;
          readonly label: string;
        }>;
        readonly inputRef?: ManagedSessionDurableRef;
        readonly continuationRef?: ManagedSessionDurableRef;
      }
    | {
        readonly v: 4;
        readonly questions: readonly HostedActionQuestion[];
        readonly requiresHumanDecision: true;
        readonly inputRef: ManagedSessionDurableRef;
        readonly continuationRef: ManagedSessionDurableRef;
      }
  );

export function parseHostedActionOptions(bytes: Buffer): HostedActionOptions {
  const value = parseManagedSessionRecordJson(
    bytes.toString('utf8'),
    64 * 1024,
  );
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted Action options.');
  const options = value as Record<string, ManagedSessionJsonValue>;
  const question = options['v'] === 4;
  if (question) assertHostedQuestions(options['questions']);
  const fields = [
    'v',
    'requestId',
    'turnId',
    'functionCallId',
    'toolName',
    'policyRevision',
    'inputRevision',
    'createdAt',
    'expiresAt',
    question ? 'questions' : 'options',
  ];
  if (options['requiresHumanDecision'] !== undefined) {
    if (options['requiresHumanDecision'] !== true)
      throw new Error('Invalid Hosted Action human decision floor.');
    fields.push('requiresHumanDecision');
  }
  if (Object.hasOwn(options, 'inputRef')) fields.push('inputRef');
  if (Object.hasOwn(options, 'continuationRef')) fields.push('continuationRef');
  if (
    ![3, 4].includes(options['v'] as number) ||
    (question &&
      (!Object.hasOwn(options, 'inputRef') ||
        !Object.hasOwn(options, 'continuationRef'))) ||
    Object.keys(options).length !== fields.length ||
    fields.some((field) => !Object.hasOwn(options, field)) ||
    !Number.isSafeInteger(options['inputRevision']) ||
    (options['inputRevision'] as number) < 1 ||
    options['policyRevision'] !==
      (question ? HOSTED_QUESTION_POLICY : HOSTED_TOOL_APPROVAL_POLICY) ||
    (question &&
      (options['requiresHumanDecision'] !== true ||
        options['toolName'] !== 'ask_user_question')) ||
    !Number.isSafeInteger(options['createdAt']) ||
    !Number.isSafeInteger(options['expiresAt']) ||
    (options['createdAt'] as number) < 0 ||
    (options['expiresAt'] as number) <= (options['createdAt'] as number) ||
    (!question &&
      (!Array.isArray(options['options']) ||
        options['options'].length !== 2 ||
        !isDeepStrictEqual(
          options['options'].map((option) =>
            option && typeof option === 'object' && !Array.isArray(option)
              ? option['id']
              : null,
          ),
          ['allow', 'deny'],
        ) ||
        options['options'].some(
          (option) =>
            !option ||
            typeof option !== 'object' ||
            Array.isArray(option) ||
            Object.keys(option).length !== 2 ||
            typeof option['label'] !== 'string' ||
            !option['label'],
        )))
  )
    throw new Error('Invalid Hosted Action options.');
  for (const field of ['requestId', 'turnId', 'functionCallId', 'toolName'])
    assertManagedSessionStableId(options[field], field);
  for (const [field, kind] of [
    ['inputRef', 'managed-tool-input'],
    ['continuationRef', 'hosted-approval-continuation'],
  ]) {
    if (!Object.hasOwn(options, field)) continue;
    const ref = assertManagedSessionDurableRef(options[field], field);
    if (
      (ref.kind !== kind &&
        !(
          field === 'inputRef' &&
          options['v'] === 3 &&
          ref.kind === 'managed-extension-command-input'
        )) ||
      ref.schemaVersion !== 1
    )
      throw new Error('Invalid Hosted Action reference.');
  }
  if (
    Object.hasOwn(options, 'inputRef') &&
    (options['inputRef'] as { kind?: unknown }).kind ===
      'managed-extension-command-input' &&
    !Object.hasOwn(options, 'continuationRef')
  )
    throw new Error('Invalid Hosted Action reference.');
  return options as unknown as HostedActionOptions;
}

function decisionBytes(
  optionId: string,
  inputRevision: number,
  policyRevision: string,
): Buffer {
  return Buffer.from(
    JSON.stringify({ v: 1, optionId, inputRevision, policyRevision }),
  );
}

export function hostedActionDenied(
  action: ManagedSessionAction,
  policyRevision: string,
): boolean {
  return (
    action.state === 'decided' &&
    action.decisionRef?.digest ===
      createHash('sha256')
        .update(decisionBytes('deny', action.inputRevision, policyRevision))
        .digest('hex')
  );
}

/**
 * Whether a decided Action chose `allow` under the policy revision its options
 * recorded. Decision bytes are deterministic, so their recorded digest says
 * which option was chosen without reading them.
 */
export function hostedActionAllowed(
  action: ManagedSessionAction,
  policyRevision: string,
): boolean {
  return (
    action.state === 'decided' &&
    action.decisionRef?.digest ===
      createHash('sha256')
        .update(decisionBytes('allow', action.inputRevision, policyRevision))
        .digest('hex')
  );
}

interface HostedApprovalWaiter {
  readonly resolve: () => void;
  readonly clear: () => void;
  readonly polling: () => boolean;
}

/** Wakes a waiting tool turn when its Action is answered. */
export class HostedApprovalWaiters {
  private readonly waiting = new Map<string, HostedApprovalWaiter>();
  private readonly resolving = new Map<string, number>();

  /**
   * Resolves once `isFinal` holds, the expiry passes, or the signal aborts.
   * The caller settles an Action that is still requested.
   */
  async wait(
    requestId: string,
    expiresAt: number,
    signal: AbortSignal,
    isFinal: () => boolean,
    onPoll?: () => Promise<void>,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let polling = false;
        const clear = (): void => {
          clearTimeout(timer);
          clearInterval(poll);
          signal.removeEventListener('abort', onAbort);
        };
        this.waiting.set(requestId, {
          resolve,
          clear,
          polling: () => polling,
        });
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(resolve, Math.max(0, expiresAt - Date.now()));
        timer.unref();
        poll = setInterval(() => {
          if (isFinal()) resolve();
          else if (
            onPoll &&
            !polling &&
            !signal.aborted &&
            Date.now() < expiresAt
          ) {
            polling = true;
            void onPoll()
              .catch(reject)
              .finally(() => {
                polling = false;
              });
          }
        }, WAIT_POLL_MS);
        poll.unref();
        // An answer may have landed before the waiter was registered.
        if (isFinal() || signal.aborted) resolve();
      });
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      signal.removeEventListener('abort', onAbort);
      this.waiting.delete(requestId);
    }
  }

  park(requestId: string): boolean {
    const waiter = this.waiting.get(requestId);
    if (!waiter || waiter.polling() || (this.resolving.get(requestId) ?? 0) > 0)
      return false;
    waiter.clear();
    this.waiting.delete(requestId);
    return true;
  }

  beginResolution(requestId: string): void {
    this.resolving.set(requestId, (this.resolving.get(requestId) ?? 0) + 1);
  }

  endResolution(requestId: string): void {
    const remaining = (this.resolving.get(requestId) ?? 0) - 1;
    if (remaining > 0) this.resolving.set(requestId, remaining);
    else this.resolving.delete(requestId);
  }

  notify(requestId: string): void {
    this.waiting.get(requestId)?.resolve();
  }
}

/**
 * Ends a requested Action as expired or cancelled. A decision that won the
 * race is kept; the caller reads the final state afterwards.
 */
export async function endHostedAction(
  session: ManagedSession,
  requestId: string,
  state: 'expired' | 'cancelled',
  admit?: () => boolean,
): Promise<void> {
  const authority = session.authority;
  try {
    await authority.resolveAction(
      {
        operation: 'resolveAction',
        commandId: `resolveAction:${requestId}:${state}`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256').update(state).digest('hex'),
      },
      { requestId, state, decisionRef: null },
      admit,
    );
  } catch (cause) {
    if (
      !(cause instanceof ManagedSessionConflictError) ||
      authority.action(requestId)?.state === 'requested'
    )
      throw cause;
  }
}

export async function readHostedActionOptions(
  session: ManagedSession,
  action: ManagedSessionAction,
): Promise<HostedActionOptions> {
  if (action.optionsRef === null)
    throw new Error(`Action ${action.requestId} has no options.`);
  const options = parseHostedActionOptions(
    await session.resources.read(action.optionsRef),
  );
  if (
    options.requestId !== action.requestId ||
    options.inputRevision !== action.inputRevision ||
    action.kind !== (options.v === 4 ? 'question' : 'permission')
  )
    throw new Error('Hosted Action options do not match the Action.');
  return options;
}

/** The closed vocabulary the Hosted refusals carry in 'reason'. */
export type HostedRefusalReason =
  | 'authorization_unreadable'
  | 'activation_inactive'
  | 'continuation_not_ready'
  | 'file_history_unsettled'
  | 'hook_operations_pending'
  | 'inputs_unsettled'
  | 'mcp_operations_pending'
  | 'not_runnable'
  | 'publication_incomplete'
  | 'recovery_unsupported'
  | 'restore_blocked'
  | 'restore_verification_failed'
  | 'takeover_failed'
  | 'takeover_unrecovered'
  | 'takeover_unsupported'
  | 'tenant_guard_contended'
  | 'turn_blocked'
  | 'turn_unsettled'
  | 'undo_unsettled'
  | 'workspace_not_writable'
  | 'writes_stopped';

export type HostedActionResolution =
  | {
      readonly status: 200;
      readonly body: {
        readonly requestId: string;
        readonly state: 'decided';
        readonly optionId?: string;
        readonly answers?: readonly HostedQuestionAnswer[];
      };
    }
  | {
      readonly status: 400 | 404 | 409;
      readonly code: string;
      readonly reason?: HostedRefusalReason;
    };

const recoveryRequired = (session: ManagedSession): HostedActionResolution => ({
  status: 409,
  code: 'hosted_turn_recovery_required',
  // A stopped writer is the narrower state, so it is named even when the
  // Session is also recovery-blocked.
  reason: session.authority.writesStopped ? 'writes_stopped' : 'turn_blocked',
});

const ENDED_CODES = {
  expired: 'action_expired',
  cancelled: 'action_cancelled',
} as const;

/**
 * Records a trusted final decision for a Hosted tool approval. The same
 * decision is idempotent; a different or late one is refused. A blocked
 * Session still answers what is already recorded but writes nothing; it is
 * checked just before each write, since the Turn may block meanwhile.
 */
export async function resolveHostedAction(
  session: ManagedSession,
  waiters: HostedApprovalWaiters,
  requestId: string,
  body: unknown,
  isBlocked: () => boolean = () => false,
  onCommitted?: () => void,
): Promise<HostedActionResolution> {
  waiters.beginResolution(requestId);
  try {
    return await resolveHostedActionRegistered(
      session,
      waiters,
      requestId,
      body,
      isBlocked,
      onCommitted,
    );
  } finally {
    waiters.endResolution(requestId);
  }
}

async function resolveHostedActionRegistered(
  session: ManagedSession,
  waiters: HostedApprovalWaiters,
  requestId: string,
  body: unknown,
  isBlocked: () => boolean = () => false,
  onCommitted?: () => void,
): Promise<HostedActionResolution> {
  const authority = session.authority;
  const existing = authority.action(requestId);
  if (existing === undefined) return { status: 404, code: 'action_not_found' };
  const options = await readHostedActionOptions(session, existing);
  const request =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  const optionId = request?.['optionId'];
  if (
    request === undefined ||
    Object.keys(request).length !== 3 ||
    (options.v === 4
      ? !Object.hasOwn(request, 'answers')
      : typeof optionId !== 'string' ||
        !options.options.some((option) => option.id === optionId)) ||
    request['inputRevision'] !== existing.inputRevision ||
    request['policyRevision'] !== options.policyRevision
  )
    return { status: 400, code: 'invalid_action_response' };
  const writable = () => !isBlocked() && !authority.writesStopped;
  let answers: HostedQuestionAnswer[] | undefined;
  try {
    if (options.v === 4)
      answers = normalizeHostedQuestionAnswers(
        options.questions,
        request['answers'],
      );
  } catch (cause) {
    if (!(cause instanceof HostedQuestionInputError)) throw cause;
    return { status: 400, code: 'invalid_action_response' };
  }
  const bytes = answers
    ? hostedQuestionDecisionBytes(
        answers,
        existing.inputRevision,
        options.policyRevision,
      )
    : decisionBytes(
        optionId as string,
        existing.inputRevision,
        options.policyRevision,
      );
  const response = {
    requestId,
    state: 'decided' as const,
    ...(answers ? { answers } : { optionId: optionId as string }),
  };
  const digest = createHash('sha256').update(bytes).digest('hex');
  const decided = (action: ManagedSessionAction): HostedActionResolution =>
    action.decisionRef?.digest === digest
      ? { status: 200, body: response }
      : { status: 409, code: 'action_already_resolved' };
  // What is already recorded is answered as it stands, blocked or not.
  const recorded = (): HostedActionResolution | undefined => {
    const action = authority.action(requestId)!;
    if (action.state === 'expired' || action.state === 'cancelled')
      return { status: 409, code: ENDED_CODES[action.state] };
    return action.state === 'decided' ? decided(action) : undefined;
  };
  // A write that failed: answer what won the race, or report a Session that
  // can no longer write, where no retry can succeed, and wake the waiting
  // Turn so it stops now rather than at the expiry. Anything else is
  // retryable.
  const failed = (cause: unknown): HostedActionResolution => {
    const raced = recorded();
    if (raced) {
      if (authority.action(requestId)!.state === 'decided')
        waiters.notify(requestId);
      return raced;
    }
    if (writable()) throw cause;
    waiters.notify(requestId);
    return recoveryRequired(session);
  };
  if (
    authority.action(requestId)!.state === 'requested' &&
    Date.now() >= options.expiresAt
  ) {
    if (!writable()) return recoveryRequired(session);
    try {
      await endHostedAction(session, requestId, 'expired', writable);
    } catch (cause) {
      return failed(cause);
    }
    waiters.notify(requestId);
  }
  const current = recorded();
  if (current) return current;
  if (!writable()) return recoveryRequired(session);
  const decisionRef = await session.resources.publish(
    'managed-action-decision',
    bytes,
  );
  // Another answer, the expiry or a cancel may have landed meanwhile.
  const landed = recorded();
  if (landed) return landed;
  if (!writable()) return recoveryRequired(session);
  try {
    await authority.resolveAction(
      {
        operation: 'resolveAction',
        commandId: `resolveAction:${requestId}:decided`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: digest,
      },
      { requestId, state: 'decided', decisionRef },
      // Asked again inside the authority's queue, since the Turn may block
      // while this write waits behind others.
      writable,
    );
  } catch (cause) {
    return failed(cause);
  }
  // Signal the caller before waking waiters so live-poll auto-approval is
  // visible to the resumed wait on the same turn.
  onCommitted?.();
  waiters.notify(requestId);
  return { status: 200, body: response };
}

export function hostedLiveApprovalPoll(
  session: ManagedSession,
  waiters: HostedApprovalWaiters,
  options: HostedActionOptions,
  readSettings: () => Promise<HostedApprovalSettings>,
  signal: AbortSignal,
  globProfile = false,
  isBlocked: () => boolean = () => false,
  onAutoApproved?: () => void,
): () => Promise<void> {
  return async () => {
    if (isBlocked())
      throw new Error('Hosted approval policy is recovery blocked.');
    const settings = await readSettings();
    if (isBlocked())
      throw new Error('Hosted approval policy is recovery blocked.');
    if (
      options.requiresHumanDecision === true ||
      signal.aborted ||
      session.authority.writesStopped ||
      session.authority.action(options.requestId)?.state !== 'requested' ||
      hostedApprovalAsks(settings, options.toolName, globProfile)
    )
      return;
    const result = await resolveHostedAction(
      session,
      waiters,
      options.requestId,
      {
        optionId: 'allow',
        inputRevision: options.inputRevision,
        policyRevision: options.policyRevision,
      },
      () => signal.aborted || isBlocked(),
      onAutoApproved,
    );
    if (result.status !== 200 && result.status !== 409)
      throw new Error(`Hosted live approval failed: ${result.code}`);
  };
}
