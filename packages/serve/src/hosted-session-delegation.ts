/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import type { FunctionDeclaration } from '@google/genai';
import type {
  ChildCompletion,
  SessionDelegationRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import {
  MANAGED_CHILD_LIMITS,
  childStopRequestedBody,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedDelegationAnswer } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store-wire.js';
import {
  type LocalManagedSessionAuthority,
  ManagedSessionConflictError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { managedChildTaskId } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import { resolveToolName } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import {
  MAX_WORKTREE_DELEGATION_DEPENDENCIES,
  delegationAttachBody,
  delegationDispatchBody,
  delegationEndBody,
  encodeDelegationLaunchEnvelope,
  validWorktreeDelegationReferences,
  type DelegationLaunchEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-delegation-operations.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  childLaunchAdmission,
  childRunEndedText,
  type HostedChildAgentSession,
} from './hosted-child-agent-session.js';
import { HOSTED_AGENT_WAIT_ABANDONED_TEXT } from './hosted-child-call-answers.js';
import { HostedChildChains } from './hosted-member-chain.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';

// #22906: `create_sub_session` on a Hosted Session. The delegating Session's
// journal holds one record per delegation, the control plane starts its target
// in the destination Workspace, and the same relay that settles child runs
// settles it. See docs/design/2026-12-29-managed-cross-workspace-delegation.md.

/** Asks the control plane to start one committed delegation, idempotently. */
export type HostedDelegationDispatch = (
  childRunId: string,
) => Promise<ManagedDelegationAnswer>;

export const HOSTED_DELEGATION_TOOL: FunctionDeclaration = {
  name: ToolNames.CREATE_SUB_SESSION,
  description:
    "Hand one task to an independent Session in another Workspace: a new one, or with sessionId an existing one that keeps its own context. That Session sees neither this conversation nor this Workspace, so the prompt must hold everything it needs from here. The result comes back into this Session, where everyone who can read this Session can read it. Whether the people behind this Session may use the destination is checked only after the call is approved, so a call can still be refused then. For work in this Session's own Workspace, use the agent tool instead.",
  parametersJsonSchema: {
    type: 'object',
    properties: {
      workspace: {
        type: 'string',
        description: 'The ID of the destination Workspace.',
      },
      prompt: {
        type: 'string',
        description: 'The complete prompt that Session runs as one Turn.',
      },
      sessionId: {
        type: 'string',
        description:
          'The ID of an existing Session in that Workspace to continue, such as one an earlier call named. Omit it to start a new Session. This sends a further prompt and is no status check. If that Session is busy, the prompt waits until it is free, for up to 10 minutes.',
      },
      completion: {
        type: 'string',
        enum: ['first-turn', 'sent'],
        description:
          '"first-turn" (default) waits for the Turn this prompt starts and returns its result. "sent" returns without waiting for it; the result arrives later as a notification input.',
      },
      name: {
        type: 'string',
        description:
          'An optional title for a new Session. Not allowed with sessionId.',
      },
    },
    required: ['workspace', 'prompt'],
    additionalProperties: false,
  },
};

export function hostedDelegationTool(
  cross: boolean,
  local: boolean,
): FunctionDeclaration | undefined {
  if (!local) return cross ? HOSTED_DELEGATION_TOOL : undefined;
  const { properties } = HOSTED_DELEGATION_TOOL.parametersJsonSchema as {
    properties: Record<string, unknown>;
  };
  return {
    name: HOSTED_DELEGATION_TOOL.name,
    description:
      'Start a new independent Session here from committed HEAD with isolation "worktree" and prompt (completion sent); optionally pass baseSessionId (a settled sent worktree Session in this repository to seed from) and/or dependsOnSessionIds (settled sent worktree Sessions recorded as metadata only, without waiting, dispatch or merge; at most 16 distinct IDs in total, including baseSessionId). To continue your own local worktree, supply current workspace, its sessionId and prompt without isolation. Use sent for a durable completion notification or first-turn (default for continuation) to wait.' +
      (cross
        ? ' Alternatively omit isolation and specify another workspace to create or continue a Session there.'
        : ''),
    parametersJsonSchema: {
      type: 'object',
      properties: {
        ...(cross
          ? properties
          : {
              prompt: properties['prompt'],
              completion: properties['completion'],
              sessionId: properties['sessionId'],
            }),
        workspace: {
          type: 'string',
          description:
            'Optional matching Workspace ID for worktree isolation; required for cross-Workspace delegation.',
        },
        isolation: { type: 'string', enum: ['worktree'] },
        baseSessionId: {
          type: 'string',
          description:
            'Optional settled local worktree Session ID (completion "sent") whose confirmed delivery commit seeds this new worktree. Only with isolation "worktree".',
        },
        dependsOnSessionIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_WORKTREE_DELEGATION_DEPENDENCIES,
          description:
            'Optional settled local worktree Session IDs (completion "sent") recorded as metadata-only dependencies; baseSessionId is merged in, and the merged set including baseSessionId may contain at most 16 distinct IDs after deduplication (duplicates are allowed). Does not wait, dispatch or merge. Only with isolation "worktree".',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  };
}

export function matchingHostedDelegationTool(
  definition: unknown,
): FunctionDeclaration | undefined {
  return [
    HOSTED_DELEGATION_TOOL,
    hostedDelegationTool(true, true),
    hostedDelegationTool(false, true),
  ].find((tool) => isDeepStrictEqual(definition, tool));
}

export const HOSTED_DELEGATION_WAIT_TOOL = {
  name: ToolNames.WAIT_SUB_SESSIONS,
  description:
    'Wait for one local worktree task by taskId. Returns recorded status only. Default 30000 ms, 0 for a snapshot. Timeout does not stop the task; do not resend. Successful sent results arrive separately as notifications.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      timeoutMs: { type: 'integer', minimum: 0, maximum: 60000 },
    },
    required: ['taskId'],
    additionalProperties: false,
  },
} satisfies FunctionDeclaration;

export function validDelegationWait(
  args: Readonly<Record<string, unknown>>,
): args is { taskId: string; timeoutMs?: number } {
  const { taskId, timeoutMs = 30000 } = args;
  return (
    Object.keys(args).every((key) => key === 'taskId' || key === 'timeoutMs') &&
    typeof taskId === 'string' &&
    /^task_[a-f0-9]{64}$/u.test(taskId) &&
    typeof timeoutMs === 'number' &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs >= 0 &&
    timeoutMs <= 60000
  );
}

function localDelegations(authority: LocalManagedSessionAuthority) {
  const { sessionId, workspaceId } = authority.sessionHeader.sessionKey;
  return new HostedChildChains(authority.extensionRecordsInDomain('child_run'))
    .delegations()
    .filter(
      (row) =>
        row.ownerScopeId === sessionId &&
        row.targetWorkspaceId === workspaceId &&
        row.targetSessionId !== sessionId,
    );
}

export async function readHostedDelegation(
  authority: LocalManagedSessionAuthority,
  name: string,
  args: Readonly<Record<string, unknown>>,
  allowed: (wait: boolean) => boolean,
  childWait: () => () => void,
  signal: AbortSignal,
) {
  const unavailable = { error: DELEGATION_STATUS_UNAVAILABLE };
  if (name === ToolNames.LIST_SUB_SESSIONS)
    return allowed(false) ? listHostedDelegations(authority) : unavailable;
  if (!validDelegationWait(args)) return unavailable;
  const { taskId, timeoutMs = 30000 } = args;
  const until = performance.now() + timeoutMs;
  const { sessionId } = authority.sessionHeader.sessionKey;
  let endWait: (() => void) | undefined;
  try {
    while (!signal.aborted && allowed(true)) {
      let row;
      try {
        row = localDelegations(authority).find(
          (item) => managedChildTaskId(sessionId, item.childRunId) === taskId,
        );
      } catch {
        return unavailable;
      }
      if (!row) return unavailable;
      const status =
        row.run.state === 'admitted' ? 'unconfirmed' : row.run.state;
      if (isTerminalRunState(row.run.state)) return { taskId, status };
      const left = until - performance.now();
      if (left <= 0) return { taskId, status, timedOut: true };
      endWait ??= childWait();
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
    }
    return signal.aborted
      ? { error: HOSTED_DELEGATION_WAIT_CANCELLED_TEXT }
      : unavailable;
  } finally {
    endWait?.();
  }
}

export const HOSTED_DELEGATION_LIST_TOOL = {
  name: ToolNames.LIST_SUB_SESSIONS,
  description:
    `Check this Session's latest ${MANAGED_CHILD_LIMITS.maxLaunchesPerScope} create_sub_session tasks, newest first. ` +
    'Returns taskId and last recorded status only: unconfirmed (do not resend), running, settled (result recorded), failed or cancelled. No arguments. Does not wait, retrieve results or send a prompt.',
  parametersJsonSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
} satisfies FunctionDeclaration;

export const DELEGATION_STATUS_UNAVAILABLE =
  'Delegation status is unavailable. Do not resend the task.';
export const HOSTED_DELEGATION_WAIT_CANCELLED_TEXT =
  'Waiting for the delegation was cancelled; the task was not stopped. Check its status before sending another prompt.';

export function delegationListAllowed(
  allowedTools: readonly string[] | undefined,
  deniedTools: readonly string[] | undefined,
  toolName: string = ToolNames.LIST_SUB_SESSIONS,
): boolean {
  // Managed permission rules for these two tools admit only bare names or aliases.
  return (
    (!allowedTools || allowedTools.includes(ToolNames.CREATE_SUB_SESSION)) &&
    !deniedTools?.some((name) => {
      const resolved = resolveToolName(name);
      return resolved === ToolNames.CREATE_SUB_SESSION || resolved === toolName;
    })
  );
}

function listHostedDelegations(authority: LocalManagedSessionAuthority) {
  try {
    const { sessionId } = authority.sessionHeader.sessionKey;
    const delegations = new HostedChildChains(
      authority.extensionRecordsInDomain('child_run'),
    )
      .delegations()
      .filter((record) => record.ownerScopeId === sessionId);
    const limit = MANAGED_CHILD_LIMITS.maxLaunchesPerScope;
    return {
      tasks: delegations
        .slice(-limit)
        .reverse()
        .map(({ childRunId, run }) => ({
          taskId: managedChildTaskId(sessionId, childRunId),
          status: run.state === 'admitted' ? 'unconfirmed' : run.state,
        })),
      truncated: delegations.length > limit,
    };
  } catch {
    return { error: DELEGATION_STATUS_UNAVAILABLE };
  }
}

const ARGUMENTS = Object.keys(
  (
    HOSTED_DELEGATION_TOOL.parametersJsonSchema as {
      properties: Record<string, unknown>;
    }
  ).properties,
);
const MAX_WORKSPACE_ID_LENGTH = 128;

export const HOSTED_DELEGATION_UNAVAILABLE_TEXT =
  'Delegation to another Workspace is unavailable in this Session; do the work here instead.';
export const HOSTED_DELEGATION_NOT_STARTED_TEXT =
  'The turn was cancelled before this delegation was recorded; nothing was started.';
/** Nobody reads the result of an abandoned wait, so the work is stopped. */
export const HOSTED_DELEGATION_WAIT_ABANDONED_TEXT =
  'The turn was cancelled before the delegated Session finished; that work was asked to stop. The delegated Session itself stays open in its own Workspace.';

/** An External Workspace has one holder, so two Sessions that keep theirs
 * while waiting for each other would never finish. */
export const HOSTED_DELEGATION_MOUNT_HELD_TEXT =
  'Hosted create_sub_session cannot wait for its result while this Session holds its External Workspace; use completion "sent".';

/** Why a call's arguments cannot start a delegation, if they cannot. */
export function hostedDelegationArgumentError(
  args: Readonly<Record<string, unknown>>,
  ownWorkspaceId: string,
  authority?: LocalManagedSessionAuthority,
): string | undefined {
  if ('isolation' in args) {
    if (
      args['isolation'] !== 'worktree' ||
      ('workspace' in args && args['workspace'] !== ownWorkspaceId) ||
      ('completion' in args && args['completion'] !== 'sent') ||
      Object.keys(args).some(
        (key) =>
          ![
            'workspace',
            'prompt',
            'isolation',
            'completion',
            'baseSessionId',
            'dependsOnSessionIds',
          ].includes(key),
      ) ||
      validWorktreeDelegationReferences(
        args,
        authority?.sessionHeader.sessionKey.sessionId,
      ) === undefined ||
      typeof args['prompt'] !== 'string' ||
      !args['prompt'].trim() ||
      Buffer.byteLength(args['prompt']) > MANAGED_CHILD_LIMITS.maxEnvelopeBytes
    )
      return 'Hosted worktree delegation requires only isolation "worktree", a nonempty prompt, optional current workspace, completion "sent", and valid baseSessionId / dependsOnSessionIds (at most 16 distinct non-self IDs in total including baseSessionId; duplicates allowed).';
    return undefined;
  }
  for (const key of ['baseSessionId', 'dependsOnSessionIds'] as const) {
    if (key in args)
      return `Hosted create_sub_session takes ${key} only with isolation "worktree".`;
  }
  const unsupported = Object.keys(args).find((key) => !ARGUMENTS.includes(key));
  if (unsupported !== undefined)
    return `Hosted create_sub_session received unsupported argument ${JSON.stringify(unsupported)}. It takes only ${ARGUMENTS.join(', ')}.`;
  const { workspace, prompt, sessionId, completion, name } = args;
  try {
    if (
      assertManagedSessionStableId(workspace as string, 'workspace').length >
      MAX_WORKSPACE_ID_LENGTH
    )
      return `Hosted create_sub_session workspace exceeds ${MAX_WORKSPACE_ID_LENGTH} characters.`;
  } catch (cause) {
    if (!(cause instanceof ManagedSessionRecordError)) throw cause;
    return 'Hosted create_sub_session requires the ID of the destination Workspace as workspace.';
  }
  if ((workspace as string).trim() !== workspace)
    return 'Hosted create_sub_session workspace must not begin or end with a space.';
  if (workspace === ownWorkspaceId) {
    if (typeof sessionId !== 'string' || !authority)
      return "Hosted create_sub_session cannot target this Session's own Workspace without a previously attached worktree Session; use the agent tool for work here.";
    let attached: boolean;
    try {
      attached = localDelegations(authority).some(
        (row) => row.targetSessionId === sessionId && row.targetTurnId !== null,
      );
    } catch {
      return 'Hosted create_sub_session could not read its recorded delegations; nothing was started.';
    }
    if (!attached)
      return "Hosted create_sub_session cannot target this Session's own Workspace without a previously attached worktree Session; use the agent tool for work here.";
  }
  if (typeof prompt !== 'string' || !prompt.trim())
    return 'Hosted create_sub_session requires a nonempty prompt.';
  if (
    completion !== undefined &&
    completion !== 'first-turn' &&
    completion !== 'sent'
  )
    return 'Hosted create_sub_session completion must be "first-turn" or "sent".';
  if (name !== undefined && (typeof name !== 'string' || !name.trim()))
    return 'Hosted create_sub_session name must be a nonempty string.';
  if (sessionId !== undefined) {
    if (name !== undefined)
      return 'Hosted create_sub_session takes no name with sessionId; an existing Session keeps its title.';
    try {
      assertManagedSessionStableId(sessionId as string, 'sessionId');
    } catch (cause) {
      if (!(cause instanceof ManagedSessionRecordError)) throw cause;
      return 'Hosted create_sub_session sessionId must be the ID of an existing Session in that Workspace.';
    }
    if ((sessionId as string).trim() !== sessionId)
      return 'Hosted create_sub_session sessionId must not begin or end with a space.';
  }
  if (Buffer.byteLength(prompt, 'utf8') > MANAGED_CHILD_LIMITS.maxEnvelopeBytes)
    return `Hosted create_sub_session prompt exceeds ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`;
  return undefined;
}

/**
 * Commits the launch record of one call whose arguments were accepted, or
 * says why it may not launch. A call that already has its record is only
 * restated: the limits gate new work.
 */
export async function admitHostedDelegation(
  children: HostedChildAgentSession,
  launch: {
    readonly childRunId: string;
    readonly ownerScopeId: string;
    readonly authority: LocalManagedSessionAuthority;
    readonly completion: ChildCompletion;
    readonly sourcePromptId: string;
    readonly args: Readonly<Record<string, unknown>>;
    /** Whether the Session may start one now. */
    readonly available: boolean;
    readonly closing: boolean;
  },
): Promise<
  | { readonly inputRef: ManagedSessionDurableRef }
  | { readonly refusal: string; readonly admission: 'invalid' | 'denied' }
> {
  const { childRunId, completion, args } = launch;
  const { workspaceId } = launch.authority.sessionHeader.sessionKey;
  const invalid = hostedDelegationArgumentError(
    args,
    workspaceId,
    launch.authority,
  );
  if (invalid) return { refusal: invalid, admission: 'invalid' };
  const local = args['isolation'] === 'worktree';
  const envelope: DelegationLaunchEnvelope = {
    sourcePromptId: launch.sourcePromptId,
    ...(local
      ? {
          isolation: 'worktree' as const,
          ...(typeof args['baseSessionId'] === 'string'
            ? { baseSessionId: args['baseSessionId'] }
            : {}),
          ...(Array.isArray(args['dependsOnSessionIds'])
            ? {
                dependsOnSessionIds: [
                  ...(args['dependsOnSessionIds'] as string[]),
                ],
              }
            : {}),
        }
      : {}),
    targetWorkspaceId: local ? workspaceId : (args['workspace'] as string),
    targetSessionId: (args['sessionId'] as string | undefined) ?? null,
    name: typeof args['name'] === 'string' ? args['name'].trim() : null,
    prompt: args['prompt'] as string,
  };
  if (children.delegation(childRunId) === undefined) {
    if (!launch.available)
      return {
        refusal: HOSTED_DELEGATION_UNAVAILABLE_TEXT,
        admission: 'denied',
      };
    let envelopeBytes: number;
    try {
      envelopeBytes = encodeDelegationLaunchEnvelope(envelope).byteLength;
    } catch (cause) {
      if (!(cause instanceof ManagedSessionRecordError)) throw cause;
      envelopeBytes = Number.POSITIVE_INFINITY;
    }
    const admission = childLaunchAdmission({
      workspaceMode: 'shared',
      childWorkspaces: false,
      childSnapshots: false,
      sameDefinition: true,
      closing: launch.closing,
      ...children.launchCounts(launch.ownerScopeId),
      envelopeBytes,
    });
    if (!admission.admitted)
      return {
        refusal: `Hosted create_sub_session refused this launch (${admission.reason}).`,
        admission: admission.reason === 'byte_limit' ? 'invalid' : 'denied',
      };
  }
  return {
    inputRef: await children.admitDelegation({
      childRunId,
      completion,
      envelope,
    }),
  };
}

function conflict(record: SessionDelegationRun): never {
  throw new ManagedSessionConflictError(
    `Delegation ${record.childRunId} already moved on differently.`,
  );
}

// The Turn that delegates and the relay may both report the same step, in
// either order, so a step that already happened changes nothing and one that
// contradicts the record is refused.

function dispatched(previous: SessionDelegationRun): SessionDelegationRun {
  return previous.run.execution === 'intent'
    ? delegationDispatchBody(previous)
    : previous;
}

function attached(
  previous: SessionDelegationRun,
  target: { readonly targetSessionId: string; readonly targetTurnId: string },
): SessionDelegationRun {
  if (
    previous.targetSessionId === target.targetSessionId &&
    previous.targetTurnId === target.targetTurnId
  )
    return previous;
  if (previous.run.state !== 'admitted') conflict(previous);
  return delegationAttachBody(previous, target);
}

function ended(
  previous: SessionDelegationRun,
  end: Parameters<typeof delegationEndBody>[1],
): SessionDelegationRun {
  if (!isTerminalRunState(previous.run.state))
    return delegationEndBody(previous, end);
  if (
    previous.stopReason !== end.stopReason ||
    previous.run.reason !== end.reason ||
    (previous.run.execution === 'settled') !== end.started
  )
    conflict(previous);
  return previous;
}

/** Asks for the work to stop; one that already ended needs no request. */
export function stopHostedDelegation(
  children: HostedChildAgentSession,
  childRunId: string,
): Promise<void> {
  return children.reviseDelegation(childRunId, (previous) =>
    isTerminalRunState(previous.run.state)
      ? previous
      : childStopRequestedBody(previous),
  );
}

/**
 * Gives up one foreground wait and says what becomes of the work. A child
 * keeps running in this Session's own scope; a delegation does its work in
 * another Workspace for this call alone, so it is asked to stop (#22906). One
 * that already ended is told as it ended.
 */
export async function abandonChildWait(
  children: HostedChildAgentSession | undefined,
  childRunId: string,
): Promise<string> {
  if (children?.delegation(childRunId) === undefined)
    return HOSTED_AGENT_WAIT_ABANDONED_TEXT;
  await stopHostedDelegation(children, childRunId);
  const record = children.delegation(childRunId)!;
  return isTerminalRunState(record.run.state)
    ? childRunEndedText(record)
    : HOSTED_DELEGATION_WAIT_ABANDONED_TEXT;
}

/**
 * Starts one committed delegation and records what became of it. Undefined
 * means the control plane gave no answer yet: a target may or may not exist,
 * so the record stays as it is and the relay settles it.
 */
export async function dispatchHostedDelegation(
  children: HostedChildAgentSession,
  dispatch: HostedDelegationDispatch,
  childRunId: string,
): Promise<ManagedDelegationAnswer | undefined> {
  await children.reviseDelegation(childRunId, dispatched);
  let answer: ManagedDelegationAnswer;
  try {
    answer = await dispatch(childRunId);
  } catch (cause) {
    if (
      cause instanceof ManagedSessionStoreTransportError ||
      (cause instanceof ManagedSessionStoreHttpError &&
        (cause.status >= 500 || cause.status === 429))
    ) {
      writeStderrLineSafe(
        `qwen serve: Hosted delegation ${childRunId} has no answer yet: ${String(cause)}`,
      );
      return undefined;
    }
    throw cause;
  }
  await children.reviseDelegation(childRunId, (previous) => {
    // A Session that closed meanwhile ended the record first.
    if (isTerminalRunState(previous.run.state)) return previous;
    return answer.state === 'dispatched'
      ? attached(previous, answer)
      : ended(previous, {
          stopReason:
            answer.state === 'refused' ? 'target_refused' : 'stop_requested',
          reason: null,
          started: false,
        });
  });
  return answer;
}

/** The answer of a call whose delegation never got a target, if it is that. */
export function hostedDelegationRefusedText(
  answer: ManagedDelegationAnswer | undefined,
): string | undefined {
  if (answer === undefined || answer.state === 'dispatched') return undefined;
  return answer.state === 'refused'
    ? `The delegation was refused (${answer.code}): ${answer.message} Nothing was started.`
    : 'The delegation was stopped before it started; nothing was started.';
}

/** What a `sent` call answers, live and when recovery answers for it. */
export function hostedDelegationSentAnswer(
  record: SessionDelegationRun,
  taskId: string,
  answer?: ManagedDelegationAnswer,
): { readonly error: boolean; readonly text: string } {
  const refusal = hostedDelegationRefusedText(answer);
  if (refusal !== undefined) return { error: true, text: refusal };
  if (record.run.execution === 'not_started_proven')
    return { error: true, text: childRunEndedText(record) };
  const started =
    record.targetSessionId === null
      ? `The delegation is recorded as ${taskId}, but its start is not confirmed yet; do not send it again. A Session that it continues may still be busy.`
      : `Session ${record.targetSessionId} in Workspace ${record.targetWorkspaceId} started on it as ${taskId}.`;
  return {
    error: false,
    text: `${started} A completed delegation delivers its result as a durable notification input; one that is refused, fails or is stopped produces no notification — check wait_sub_sessions for local tasks or list_sub_sessions if available instead of sending another prompt.`,
  };
}

/**
 * One relay operation on a delegation's record. The operations every kind
 * shares (the result, its acceptance and its delivery) answer 'shared' and
 * stay with the caller.
 */
export async function applyHostedDelegationOperation(
  children: HostedChildAgentSession,
  childRunId: string,
  kind: unknown,
  body: Readonly<Record<string, unknown>>,
): Promise<'done' | 'invalid' | 'shared'> {
  const { targetSessionId, targetTurnId, stopReason, reason, started } = body;
  switch (kind) {
    case 'commit_result':
    case 'accept':
    case 'mark_accepted':
      return 'shared';
    case 'dispatch_started':
      await children.reviseDelegation(childRunId, dispatched);
      return 'done';
    case 'attach':
      if (
        typeof targetSessionId !== 'string' ||
        typeof targetTurnId !== 'string' ||
        !targetSessionId ||
        !targetTurnId
      )
        return 'invalid';
      await children.reviseDelegation(childRunId, (previous) =>
        attached(previous, { targetSessionId, targetTurnId }),
      );
      return 'done';
    case 'cancel':
      await stopHostedDelegation(children, childRunId);
      return 'done';
    case 'fail': {
      if (
        (stopReason !== 'target_refused' &&
          stopReason !== 'target_failed' &&
          stopReason !== 'quota_exceeded') ||
        typeof started !== 'boolean' ||
        (reason !== null && reason !== 'byte_limit')
      )
        return 'invalid';
      await children.reviseDelegation(childRunId, (previous) =>
        ended(previous, {
          stopReason,
          reason,
          started,
        }),
      );
      return 'done';
    }
    case 'close_scope':
      if (typeof started !== 'boolean') return 'invalid';
      await children.reviseDelegation(childRunId, (previous) =>
        ended(previous, {
          stopReason: 'stop_requested',
          reason: null,
          started,
        }),
      );
      return 'done';
    default:
      return 'invalid';
  }
}
