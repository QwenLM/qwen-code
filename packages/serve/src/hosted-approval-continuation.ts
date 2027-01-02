/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parsePublicChildModelRoute,
  type PublicChildModelRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Part } from '@google/genai';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { parseHostedRecoveryResource } from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  hostedActionAllowed,
  hostedActionDenied,
  readHostedActionOptions,
} from './hosted-tool-approval.js';
import {
  hostedQuestions,
  readHostedQuestionDecision,
} from './hosted-user-question.js';

import { isHostedMemoryTool } from './hosted-memory-session.js';
import {
  HOSTED_DELEGATION_LIST_TOOL,
  HOSTED_DELEGATION_TOOL,
  HOSTED_DELEGATION_WAIT_TOOL,
  validDelegationWait,
} from './hosted-session-delegation.js';
import { isLocalInfoTool } from './hosted-worker-info.js';
import { hostedRuntimeSessionId } from './hosted-workspace-broker.js';
import {
  isHostedActivationHookOwner,
  isHostedConfigScopedOwner,
} from './hosted-hook-session.js';
import { isHostedDurableMcpOwner } from './hosted-mcp-session.js';
import { MANAGED_MCP_TOOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { readHostedTurnApprovalSelection } from './hosted-approval-selection.js';
import { isHostedWorkspacePublicShellProfile } from './hosted-workspace-profiles.js';
import { CONFINED_SHELL_PROFILE } from './managed-private-root.js';

/**
 * #17260: the saved continuation was captured under a public-child
 * topology this Session no longer runs (a `hosted-workspace-shell/*`
 * child profile after the move off the shell topology). The mismatch is
 * a durable property of the journal, not a transient fault: the load
 * route answers the typed terminal decline instead of the retriable
 * refusal, so the coordinator abandons the stale recovery once.
 */
export class HostedPublicChildRecoveryProfileChanged extends Error {
  constructor() {
    super('Public child recovery profile changed.');
  }
}

// An MCP tool's model name, built by HostedMcpSession from its catalog.
function isHostedMcpModelToolName(name: unknown): boolean {
  return typeof name === 'string' && /^mcp_[0-9a-f]{32}$/u.test(name);
}

const NATIVE_TOOLS = new Set([
  'get_worker_info',
  HOSTED_DELEGATION_LIST_TOOL.name,
  HOSTED_DELEGATION_WAIT_TOOL.name,
  'read_file',
  'write_file',
  'edit',
  'glob',
  'todo_write',
  'record_artifact',
  'web_fetch',
  'ask_user_question',
]);

export interface HostedNativePlannedCall {
  readonly call: ToolCallRequestInfo;
  readonly runtimeCallId: string;
  readonly inputRef: ManagedSessionDurableRef;
  readonly definitionRef: ManagedSessionDurableRef;
  readonly requestDigest: string;
  readonly argsDigest: string;
  readonly prepareKey: string;
  readonly prepareReference: {
    readonly sessionId: string;
    readonly promptId: string;
    readonly callId: string;
    readonly argsDigest: string;
  };
  readonly partIndex: number;
  readonly refusal: string | null;
  readonly actionId: string | null;
  readonly publicationId?: string | null;
  /** Set on every call of a Hooks Session's plan, and only there. */
  readonly hookResults?: readonly HostedSavedHookResult[];
}

/** A tool Hook occurrence the call completed before the wait. */
export interface HostedSavedHookResult {
  readonly event: (typeof HOOK_RESULT_EVENTS)[number];
  readonly resultDigest: string;
}

const HOOK_RESULT_EVENTS = ['PreToolUse', 'PermissionRequest'] as const;

export interface HostedApprovalContinuation {
  readonly v: 1;
  readonly publicChildModel?: {
    readonly modelId: string;
    readonly route: PublicChildModelRoute;
  };
  readonly sessionKey: ManagedSessionKey;
  readonly promptId: string;
  readonly definitionRef: ManagedSessionDurableRef;
  readonly rootSnapshotRef: ManagedSessionDurableRef;
  readonly sourceActivation: {
    readonly activationId: string;
    readonly epoch: number;
  };
  readonly runtime: {
    readonly runtimeSessionId: string;
    readonly bindingId: string;
    readonly generation: string;
    readonly workspaceGeneration: string;
    readonly provisionerKind?: 'local-process';
  } | null;
  readonly batchId: string;
  readonly assistantRef: ManagedSessionDurableRef;
  readonly model: string;
  readonly round: number;
  readonly stage: 'approval' | 'final';
  readonly approvalOrdinal: number;
  readonly actionId: string | null;
  readonly commandStep?: {
    readonly toolStageId: string;
    readonly toolName: 'read_file' | 'shell';
    readonly inputRef: ManagedSessionDurableRef;
    readonly configRevision: number;
  };
  readonly calls: readonly HostedNativePlannedCall[];
}

export interface RestoredHostedApprovalContinuation {
  readonly plan: HostedApprovalContinuation;
  readonly parts: Part[];
  readonly inputs: ReadonlyArray<{
    readonly bytes: Buffer;
    readonly payloadJson: string;
    readonly input: Record<string, unknown>;
  }>;
}

// Each event at most once, in the order the producer reads them.
function validHookResults(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let next = 0;
  for (const entry of value as unknown[]) {
    const result = entry as Partial<HostedSavedHookResult> | null;
    const index = HOOK_RESULT_EVENTS.indexOf(
      result?.event as HostedSavedHookResult['event'],
    );
    if (
      index < next ||
      Object.keys(result!).sort().join(',') !== 'event,resultDigest' ||
      typeof result!.resultDigest !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(result!.resultDigest)
    )
      return false;
    next = index + 1;
  }
  return true;
}

export async function readHostedApprovalContinuation(
  session: ManagedSession,
  ref: ManagedSessionDurableRef,
  promptId: string,
): Promise<RestoredHostedApprovalContinuation> {
  if (ref.kind !== 'hosted-approval-continuation' || ref.schemaVersion !== 1)
    throw new Error('Unsupported Hosted approval continuation.');
  const raw = parseHostedRecoveryResource(
    await session.resources.read(ref),
    session.authority.sessionHeader.sessionKey,
  );
  const plan = raw as unknown as HostedApprovalContinuation;
  const header = session.authority.sessionHeader;
  const conflict =
    'Hosted approval continuation conflicts with the original Turn.';
  const runtimeSessionId =
    plan.runtime?.runtimeSessionId ?? hostedRuntimeSessionId(promptId);
  if (
    Object.keys(raw).length !==
      15 + (plan.publicChildModel ? 1 : 0) + (plan.commandStep ? 1 : 0) ||
    plan.promptId !== promptId ||
    !['approval', 'final'].includes(plan.stage) ||
    !isDeepStrictEqual(plan.definitionRef, header.definitionRef) ||
    !isDeepStrictEqual(plan.rootSnapshotRef, header.rootSnapshotRef) ||
    !Number.isSafeInteger(plan.round) ||
    plan.round < 0 ||
    !Array.isArray(plan.calls) ||
    plan.calls.length < 1 ||
    !Number.isSafeInteger(plan.approvalOrdinal) ||
    plan.approvalOrdinal < 0 ||
    plan.approvalOrdinal >= plan.calls.length ||
    !plan.sourceActivation ||
    Object.keys(plan.sourceActivation).length !== 2 ||
    !Number.isSafeInteger(plan.sourceActivation.epoch) ||
    plan.sourceActivation.epoch < 1
  )
    throw new Error(conflict);
  const hooksPlan = plan.calls.some((item) =>
    Object.hasOwn(item ?? {}, 'hookResults'),
  );
  const publicPlanExit =
    plan.calls.length === 1 &&
    plan.calls[0]?.call?.name === 'exit_plan_mode' &&
    (await readHostedTurnApprovalSelection(session, promptId))?.planMode ===
      true;
  if (plan.runtime === null) {
    if (
      plan.commandStep ||
      plan.publicChildModel ||
      hooksPlan ||
      plan.calls.some((item) => !isHostedMemoryTool(item.call?.name))
    )
      throw new Error(conflict);
  } else {
    const providerPinned = Object.hasOwn(plan.runtime ?? {}, 'provisionerKind');
    if (
      !plan.runtime ||
      Object.keys(plan.runtime).sort().join(',') !==
        (providerPinned
          ? 'bindingId,generation,provisionerKind,runtimeSessionId,workspaceGeneration'
          : 'bindingId,generation,runtimeSessionId,workspaceGeneration') ||
      (providerPinned &&
        (plan.runtime.provisionerKind !== 'local-process' ||
          plan.commandStep !== undefined ||
          plan.calls.length !== 1 ||
          plan.calls[0]?.call?.name !== 'ask_user_question')) ||
      // A Hooks or MCP Session's batch runs on the durable MCP owner or a
      // config-scoped one; any other batch on its Turn's Runtime session.
      // A single public plan exit also records an activation-scoped Hook owner
      // so live approval verification can prove the batch; parking and cold
      // takeover still refuse that owner.
      (!plan.commandStep &&
        !(
          isHostedDurableMcpOwner(runtimeSessionId) ||
          isHostedConfigScopedOwner(runtimeSessionId) ||
          (publicPlanExit && isHostedActivationHookOwner(runtimeSessionId)) ||
          (!hooksPlan && runtimeSessionId === hostedRuntimeSessionId(promptId))
        )) ||
      !/^[1-9][0-9]{0,18}$/u.test(plan.runtime.generation) ||
      !/^[1-9][0-9]{0,18}$/u.test(plan.runtime.workspaceGeneration) ||
      BigInt(plan.runtime.generation) > 2n ** 63n - 1n ||
      BigInt(plan.runtime.workspaceGeneration) > 2n ** 63n - 1n
    )
      throw new Error(conflict);
  }
  if (plan.commandStep) {
    if (
      Object.keys(plan.commandStep).sort().join(',') !==
        'configRevision,inputRef,toolName,toolStageId' ||
      !Number.isSafeInteger(plan.commandStep.configRevision) ||
      plan.commandStep.configRevision < 1 ||
      !['read_file', 'shell'].includes(plan.commandStep.toolName) ||
      plan.stage !== 'approval' ||
      hooksPlan ||
      plan.calls.some((item) => item.call.name !== 'skill')
    )
      throw new Error('Invalid command step continuation.');
    assertManagedSessionStableId(plan.commandStep.toolStageId, 'command step');
    assertManagedSessionStableId(runtimeSessionId, 'command owner');
    assertManagedSessionDurableRef(
      plan.commandStep.inputRef as unknown as ManagedSessionJsonValue,
      'command approval input',
    );
  }
  if (hooksPlan) assertManagedSessionStableId(runtimeSessionId, 'Hook owner');
  for (const id of [
    plan.batchId,
    ...(plan.runtime ? [plan.runtime.bindingId] : []),
    plan.sourceActivation.activationId,
    plan.model,
  ])
    assertManagedSessionStableId(id, 'Hosted continuation identity');
  const assistant = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find(
      (event) =>
        event.kind === 'message.committed' &&
        event.payload['messageId'] === plan.batchId &&
        event.payload['role'] === 'assistant',
    );
  if (
    !assistant ||
    !isDeepStrictEqual(assistant.payload['contentRef'], plan.assistantRef)
  )
    throw new Error('Original assistant batch is missing.');
  const record = JSON.parse(
    (await session.resources.read(plan.assistantRef)).toString('utf8'),
  ) as { daemonPromptId?: string; message?: { parts?: Part[] } };
  const parts = record.message?.parts;
  if (
    record.daemonPromptId !== promptId ||
    !Array.isArray(parts) ||
    parts.filter((part) => part.functionCall).length !== plan.calls.length
  )
    throw new Error(
      'Original assistant batch does not match the continuation.',
    );
  const publicChildren = plan.publicChildModel !== undefined;
  const shellPlan = plan.calls.some(
    (item) =>
      item?.call?.name === 'run_shell_command' ||
      Object.hasOwn(item ?? {}, 'publicationId'),
  );
  // The pinned definition records the profile and Shell lane the plan was
  // captured under, and a load cannot change either.
  const definition =
    publicChildren || shellPlan
      ? (JSON.parse(
          (await session.resources.read(header.definitionRef)).toString('utf8'),
        ) as {
          toolProfile?: unknown;
          publicChildAgentsVersion?: unknown;
          captureBytes?: unknown;
          foregroundOnly?: unknown;
        })
      : undefined;
  const confinedShell =
    plan.runtime !== null &&
    definition?.toolProfile === CONFINED_SHELL_PROFILE &&
    definition.foregroundOnly === true;
  if (publicChildren) {
    const model = plan.publicChildModel!;
    parsePublicChildModelRoute(model.route);
    if (
      Object.keys(model).sort().join(',') !== 'modelId,route' ||
      typeof model.modelId !== 'string' ||
      !model.modelId.trim() ||
      Buffer.byteLength(model.modelId) > 512
    )
      throw new Error('Invalid public child model pin.');
    if (
      definition!.publicChildAgentsVersion !== 1 ||
      !isHostedWorkspacePublicShellProfile(definition!.toolProfile)
    )
      throw new HostedPublicChildRecoveryProfileChanged();
  }
  if (
    shellPlan &&
    !confinedShell &&
    !isHostedWorkspacePublicShellProfile(definition!.toolProfile)
  )
    throw new Error(conflict);
  const publicationLane = definition?.captureBytes !== undefined;
  const ids = new Set<string>();
  const runtimeIds = new Set<string>();
  const partIndexes = new Set<number>();
  const inputs = [];
  const questionBatch =
    plan.calls.length === 1 && plan.calls[0].call?.name === 'ask_user_question';
  if (
    !questionBatch &&
    plan.calls.some((item) => item.call?.name === 'ask_user_question')
  )
    throw new Error('Saved question cannot share a tool batch.');
  for (const [ordinal, item] of plan.calls.entries()) {
    if (
      Object.keys(item).length !==
        11 +
          (Object.hasOwn(item, 'publicationId') ? 1 : 0) +
          (hooksPlan ? 1 : 0) ||
      (hooksPlan && !validHookResults(item.hookResults)) ||
      Object.hasOwn(item, 'publicationId') !==
        (!confinedShell && item.call?.name === 'run_shell_command') ||
      (Object.hasOwn(item, 'publicationId') &&
        (publicationLane
          ? typeof item.publicationId !== 'string' ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
              item.publicationId,
            )
          : item.publicationId !== null)) ||
      !item.call ||
      (confinedShell && item.call.name !== 'run_shell_command') ||
      !(
        NATIVE_TOOLS.has(item.call.name) ||
        isHostedMemoryTool(item.call.name) ||
        isHostedMcpModelToolName(item.call.name) ||
        (plan.commandStep && item.call.name === 'skill') ||
        publicPlanExit ||
        (publicChildren && item.call.name === 'agent') ||
        item.call.name === HOSTED_DELEGATION_TOOL.name ||
        item.call.name === 'run_shell_command'
      ) ||
      item.call.prompt_id !== promptId ||
      item.call.wasOutputTruncated ||
      item.call.hadIncompleteArguments ||
      ids.has(item.call.callId) ||
      runtimeIds.has(item.runtimeCallId) ||
      partIndexes.has(item.partIndex) ||
      !/^sha256:[a-f0-9]{64}$/u.test(item.argsDigest) ||
      !/^sha256:[a-f0-9]{64}$/u.test(item.requestDigest) ||
      !Number.isSafeInteger(item.partIndex) ||
      item.partIndex < 0 ||
      parts[item.partIndex]?.functionCall?.id !== item.call.callId ||
      parts[item.partIndex]?.functionCall?.name !== item.call.name ||
      item.prepareKey !== `${runtimeSessionId}:${item.runtimeCallId}` ||
      item.prepareReference?.sessionId !== runtimeSessionId ||
      item.prepareReference.promptId !== promptId ||
      item.prepareReference.callId !== item.runtimeCallId ||
      item.prepareReference.argsDigest !== item.requestDigest ||
      (item.refusal !== null && typeof item.refusal !== 'string') ||
      (item.actionId !== null && typeof item.actionId !== 'string')
    )
      throw new Error('Invalid Hosted native batch member.');
    ids.add(item.call.callId);
    runtimeIds.add(item.runtimeCallId);
    partIndexes.add(item.partIndex);
    assertManagedSessionStableId(item.call.callId, 'model call ID');
    assertManagedSessionStableId(item.runtimeCallId, 'Runtime call ID');
    for (const [resource, kind] of [
      [item.inputRef, 'managed-tool-input'],
      [item.definitionRef, 'managed-tool-definition'],
    ] as const) {
      const checked = assertManagedSessionDurableRef(
        resource,
        'Hosted batch resource',
      );
      if (checked.kind !== kind || checked.schemaVersion !== 1)
        throw new Error('Invalid Hosted batch resource kind.');
    }
    const bytes = await session.resources.read(item.inputRef);
    const saved = JSON.parse(bytes.toString('utf8')) as {
      harnessSessionId?: string;
      runtimeSessionId?: string;
      payloadJson?: string;
    };
    if (
      saved.harnessSessionId !== header.sessionKey.sessionId ||
      saved.runtimeSessionId !== runtimeSessionId ||
      typeof saved.payloadJson !== 'string' ||
      item.requestDigest !==
        `sha256:${createHash('sha256').update(saved.payloadJson).digest('hex')}`
    )
      throw new Error('Saved native request digest conflicts.');
    const payload = JSON.parse(saved.payloadJson) as {
      toolName?: string;
      input?: Record<string, unknown>;
    };
    const mcpCall = isHostedMcpModelToolName(item.call.name);
    if (
      payload.toolName !== (mcpCall ? MANAGED_MCP_TOOL : item.call.name) ||
      !payload.input ||
      typeof payload.input !== 'object' ||
      Array.isArray(payload.input) ||
      (isLocalInfoTool(item.call.name) &&
        (!isDeepStrictEqual(payload.input, item.call.args) ||
          (item.call.name === HOSTED_DELEGATION_WAIT_TOOL.name
            ? !validDelegationWait(payload.input)
            : !isDeepStrictEqual(payload.input, {})))) ||
      (mcpCall &&
        (payload.input['kind'] !== 'mcp-invoke' ||
          payload.input['operationId'] !== item.runtimeCallId)) ||
      item.argsDigest !== `sha256:${managedToolDigest(payload.input)}`
    )
      throw new Error('Saved native request is invalid.');
    if (
      publicPlanExit &&
      (Object.keys(payload.input).length !== 1 ||
        typeof payload.input['plan'] !== 'string' ||
        !payload.input['plan'].trim() ||
        payload.input['plan'].length > 24000 ||
        !isDeepStrictEqual(item.call.args, payload.input))
    )
      throw new Error('Saved public plan is invalid.');
    if (
      questionBatch &&
      (!isDeepStrictEqual(item.call.args, payload.input) ||
        (item.actionId === null && item.refusal === null))
    )
      throw new Error('Saved question input or Action is missing.');
    const definition = JSON.parse(
      (await session.resources.read(item.definitionRef)).toString('utf8'),
    ) as { name?: string };
    if (definition.name !== item.call.name)
      throw new Error('Saved tool definition conflicts.');
    if (item.actionId) {
      const action = session.authority.action(item.actionId);
      if (!action) throw new Error('Original approval is missing.');
      const options = await readHostedActionOptions(session, action);
      if (options.v === 4) {
        if (
          !questionBatch ||
          !isDeepStrictEqual(hostedQuestions(payload.input), options.questions)
        )
          throw new Error('Saved question does not match its original input.');
        if (action.state === 'decided')
          await readHostedQuestionDecision(session, action, options);
      }
      if (
        !options.continuationRef ||
        (questionBatch && options.v !== 4) ||
        options.functionCallId !== item.call.callId ||
        options.turnId !== promptId ||
        options.toolName !==
          (plan.commandStep && ordinal === plan.approvalOrdinal
            ? plan.commandStep.toolName === 'shell'
              ? 'run_shell_command'
              : 'read_file'
            : item.call.name) ||
        (options.inputRef &&
          !isDeepStrictEqual(
            options.inputRef,
            plan.commandStep && ordinal === plan.approvalOrdinal
              ? plan.commandStep.inputRef
              : item.inputRef,
          )) ||
        (action.state === 'decided' &&
          options.v !== 4 &&
          !hostedActionAllowed(action, options.policyRevision) &&
          !hostedActionDenied(action, options.policyRevision)) ||
        (plan.stage === 'approval' &&
          ordinal < plan.approvalOrdinal &&
          action.state !== 'decided') ||
        (plan.stage === 'final' && action.state === 'requested') ||
        (plan.stage === 'final' &&
          ['expired', 'cancelled'].includes(action.state) &&
          item.refusal === null) ||
        (action.state === 'decided' &&
          hostedActionDenied(action, options.policyRevision) &&
          item.refusal === null &&
          (plan.stage === 'final' || ordinal !== plan.approvalOrdinal))
      )
        throw new Error('Original approval verdict conflicts.');
    }
    inputs.push({
      bytes,
      payloadJson: saved.payloadJson,
      input: payload.input,
    });
  }
  if (
    plan.stage === 'approval' &&
    (!plan.actionId ||
      plan.calls[plan.approvalOrdinal].actionId !== plan.actionId)
  )
    throw new Error('Original approval ordinal conflicts.');
  return { plan, parts, inputs };
}

export async function findHostedApprovalContinuation(
  session: ManagedSession,
  promptId: string,
): Promise<RestoredHostedApprovalContinuation | undefined> {
  const authorization = await session.authority.harnessRunAuthorization();
  if (
    authorization.status !== 'runnable' ||
    !['before_model', 'await_action', 'model_output_committed'].includes(
      authorization.checkpoint.continuation.phase,
    )
  )
    return undefined;
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const projected = await session.sink.project();
  const latestAssistant = projected.findLast(
    (item) => item.type === 'assistant' && item.daemonPromptId === promptId,
  );
  if (!latestAssistant?.message?.parts?.some((part) => part.functionCall))
    return undefined;
  const callIds = latestAssistant.message.parts.flatMap((part) =>
    part.functionCall?.id ? [part.functionCall.id] : [],
  );
  const answered = new Set(
    projected
      .filter(
        (item) =>
          item.type === 'tool_result' && item.daemonPromptId === promptId,
      )
      .flatMap(
        (item) =>
          item.message?.parts?.flatMap((part) =>
            part.functionResponse?.id ? [part.functionResponse.id] : [],
          ) ?? [],
      ),
  );
  if (callIds.every((id) => answered.has(id))) return undefined;
  const assistantSequence = events.findLast(
    (event) =>
      event.kind === 'message.committed' &&
      event.payload['messageId'] === latestAssistant.uuid &&
      event.payload['role'] === 'assistant',
  )?.sequence;
  if (assistantSequence === undefined) return undefined;
  const batch = [...events]
    .reverse()
    .find(
      (event) =>
        event.sequence > assistantSequence &&
        event.kind === 'hosted.batch.planned' &&
        event.payload['batchId'] === latestAssistant.uuid,
    );
  let approvalRef: ManagedSessionDurableRef | undefined;
  for (const event of [...events].reverse()) {
    if (event.sequence <= assistantSequence) break;
    if (
      event.kind !== 'action.changed' ||
      event.payload['source'] !== 'tool_call' ||
      event.payload['state'] !== 'requested'
    )
      continue;
    const action = session.authority.action(
      event.payload['requestId'] as string,
    );
    if (!action) continue;
    const options = await readHostedActionOptions(session, action);
    if (
      options.turnId !== promptId ||
      !callIds.includes(options.functionCallId)
    )
      continue;
    if (!options.continuationRef) return undefined;
    approvalRef ??= options.continuationRef;
  }
  const planRef = batch
    ? (batch.payload['planRef'] as unknown as ManagedSessionDurableRef)
    : approvalRef;
  return planRef
    ? readHostedApprovalContinuation(session, planRef, promptId)
    : undefined;
}
