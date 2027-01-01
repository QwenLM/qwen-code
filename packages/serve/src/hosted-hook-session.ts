/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { context as otelContext, trace as otelTrace } from '@opentelemetry/api';
import { HookAggregator } from '@qwen-code/qwen-code-core/hooks/hookAggregator.js';
import { applyHookOutputToInput } from '@qwen-code/qwen-code-core/hooks/hook-sequential-input.js';
import {
  getHookMatcherTarget,
  getToolMatcherTargets,
} from '@qwen-code/qwen-code-core/hooks/hookPlanner.js';
import { matchesHookPattern } from '@qwen-code/qwen-code-core/hooks/hook-matcher.js';
import {
  HookEventName,
  HookType,
  StopHookOutput,
  createHookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  HookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  PromptHookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
  type ManagedSessionKey,
  type ManagedSessionSubject,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedHookRestoreActivationId } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';
import {
  endHookSpan,
  startHookSpan,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { ExtensionRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  parseHookExecution,
  parseHookRegistration,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import type {
  HookExecution,
  HookRegistration,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { MANAGED_HOOK_MAX_REQUEST_BYTES } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type {
  ManagedHookCatalog,
  ManagedHookCatalogPin,
  ManagedHookControl,
  ManagedHookDescriptor,
  ManagedHookOperationView,
  ManagedHookResult,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  BROKER_CLAIM_WAIT_MS,
  fencedMountHandback,
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  isBrokerContention,
  isBrokerOutage,
  isRuntimeTerminated,
} from './hosted-workspace-broker.js';
import type { HostedWorkspaceBrokerOptions } from './hosted-workspace-broker.js';
import { waitForTurn } from './hosted-turn-wait.js';
import { hostedShellInputError } from './hosted-shell-input.js';
import {
  earlierFieldCandidates,
  type HostedHookEarlierFields,
} from './hosted-post-tool-response.js';

export class HostedHookRecoveryRequiredError extends Error {
  constructor() {
    super('Hosted Hook requires reconciliation of its original execution.');
  }
}

export class HostedHookInputConflictError extends Error {
  constructor() {
    super('Hook occurrence input conflict.');
  }
}

export type HostedPromptHookRunner = (
  config: PromptHookConfig,
  event: HookEventName,
  input: HookInput,
  signal: AbortSignal,
) => Promise<HookExecutionResult>;

/**
 * Marks the PreToolUse and PermissionRequest plans of a tool call whose
 * PermissionRequest ran on the input PreToolUse left. An untagged plan
 * belongs to the earlier order, which ran PermissionRequest first.
 */
export const HOSTED_TOOL_INPUT_ORDER = 'pre-permission/2';
export type HostedToolInputOrder = typeof HOSTED_TOOL_INPUT_ORDER;

interface HookPlan {
  readonly registrationId: string;
  readonly input?: HookInput;
  readonly inputRef?: ManagedSessionDurableRef;
  readonly hooks: readonly ManagedHookDescriptor[];
  readonly sequential: boolean;
  readonly sequentialScope?: 'group';
  readonly messagesRef?: ManagedSessionDurableRef;
  readonly refusedInputDigest?: string;
  readonly toolInputOrder?: HostedToolInputOrder;
}

const HOOK_RESOURCE_LIMIT_BYTES = 60 * 1024;
const HOOK_PAYLOAD_MAX_BYTES = MANAGED_HOOK_MAX_REQUEST_BYTES - 256 * 1024;
const MANAGED_HOOK_INPUT_KIND = 'managed-hook-input';
const MANAGED_HOOK_INPUT_CHUNKS_KIND = 'managed-hook-input-chunks';
const MANAGED_HOOK_INPUT_PART_KIND = 'managed-hook-input-part';

export async function readHostedHookInput<T = HookInput>(
  resources: Pick<ManagedSession['resources'], 'read'>,
  ref: ManagedSessionDurableRef,
): Promise<T> {
  if (ref.kind !== MANAGED_HOOK_INPUT_CHUNKS_KIND) {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        await resources.read(ref),
      ),
    ) as T;
  }
  const manifest: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(await resources.read(ref)),
  );
  const parts =
    manifest !== null &&
    typeof manifest === 'object' &&
    !Array.isArray(manifest)
      ? (manifest as { parts?: unknown }).parts
      : undefined;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error('Hosted Hook input manifest is invalid.');
  }
  const buffers: Buffer[] = [];
  for (const part of parts) {
    const partRef = assertManagedSessionDurableRef(
      part as ManagedSessionJsonValue,
      'Hook input part',
    );
    if (partRef.kind !== MANAGED_HOOK_INPUT_PART_KIND) {
      throw new Error('Hosted Hook input manifest part kind is invalid.');
    }
    buffers.push(await resources.read(partRef));
  }
  return JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)),
  ) as T;
}

export async function readHostedHookPlanInput<T = HookInput>(
  resources: Pick<ManagedSession['resources'], 'read'>,
  plan: {
    readonly input?: unknown;
    readonly inputRef?: ManagedSessionDurableRef;
  },
): Promise<T> {
  if (plan.inputRef !== undefined) {
    if (plan.input !== undefined) {
      throw new Error('Hosted Hook plan cannot carry both input and inputRef.');
    }
    const inputRef = assertManagedSessionDurableRef(
      plan.inputRef as unknown as ManagedSessionJsonValue,
      'Hook plan inputRef',
    );
    if (
      inputRef.kind !== MANAGED_HOOK_INPUT_KIND &&
      inputRef.kind !== MANAGED_HOOK_INPUT_CHUNKS_KIND
    ) {
      throw new Error('Hosted Hook plan input reference kind is invalid.');
    }
    return readHostedHookInput<T>(resources, inputRef);
  }
  if (plan.input === undefined) {
    throw new Error('Hosted Hook plan input is missing.');
  }
  return plan.input as T;
}

function isSynchronousCommand(hook: ManagedHookDescriptor): boolean {
  return !hook.async && hook.config.type === HookType.Command;
}

function synchronousCommandOrdinals(plan: HookPlan): number[] {
  return plan.hooks.flatMap((hook, index) =>
    isSynchronousCommand(hook) ? [index + 1] : [],
  );
}

function isLegacyCommandStopBlock(receipt: ManagedHookResult): boolean {
  // Older Stop consumers used the continue flag to recognize this block.
  return (
    !receipt.success &&
    receipt.outcome === 'blocking' &&
    receipt.output?.continue === false
  );
}

function asyncAdmission(): ManagedHookResult {
  return { success: true, outcome: 'success', duration: 0 };
}

function isCommandCompletion(result: ManagedHookResult): boolean {
  // The runner also synthesizes a deny decision for a silent exit 2.
  return (
    !result.notStarted &&
    (result.success ||
      result.stdout !== undefined ||
      result.stderr !== undefined ||
      (result.outcome === 'blocking' && result.output?.decision === 'deny'))
  );
}

function hookExecutionResult(
  result: ManagedHookResult,
  hook: ManagedHookDescriptor,
  event: HookEventName,
): HookExecutionResult {
  // A saved async receipt may settle after the occurrence was admitted.
  const { error, ...receipt } =
    event === HookEventName.Stop && hook.async && isCommandCompletion(result)
      ? asyncAdmission()
      : result;
  const output = receipt.output;
  if (
    isSynchronousCommand(hook) &&
    ((event === HookEventName.Stop && isLegacyCommandStopBlock(result)) ||
      (event === HookEventName.UserPromptSubmit &&
        !result.success &&
        result.outcome === 'blocking')) &&
    output?.decision !== 'block' &&
    output?.decision !== 'deny'
  ) {
    receipt.output = { ...output, decision: 'deny' };
  }
  return {
    ...receipt,
    hookConfig: hook.config as HookConfig,
    eventName: event,
    ...(error ? { error: new Error(error) } : {}),
  };
}

const CONFIG_SCOPED_OWNER_PREFIX = 'extensions-components-';
const ACTIVATION_HOOK_OWNER_PREFIX = 'hooks-activation-';
const HOOK_COMMIT_OPERATION = 'commitHookRecord';
const HOOK_DRAIN_POLL_WINDOW_MS = 10_000;
/**
 * How long a Turn repeats a refused Hook control. It also waits this long,
 * counted from the last answer, for a Hook that nobody answers for.
 */
const HOOK_CLAIM_WAIT_MS = BROKER_CLAIM_WAIT_MS;

/**
 * The config-scoped owner an active extension bundle names. The same id is
 * recomputed on every load of that configRevision, so a terminal release
 * tombstones the id a later load must re-acquire (R13-1). One builder for every
 * producer, so the predicate below cannot silently stop recognising an owner
 * the Harness still constructs. The Broker ties an owner to one Runtime, so a
 * bundle that `movedTo` another one names a new owner.
 */
export function hostedConfigScopedOwnerId(
  sessionKey: ManagedSessionKey,
  configRevision: number,
  movedTo?: string,
): string {
  return `${CONFIG_SCOPED_OWNER_PREFIX}${digest([sessionKey, configRevision, ...(movedTo === undefined ? [] : [movedTo])])}`;
}

/**
 * Recognises an id built by `hostedConfigScopedOwnerId`. Only trustworthy
 * for ids the Harness constructed: a channel `inputId` is client-chosen and
 * carries no prefix rule, so shape alone never proves ownership.
 */
export function isHostedConfigScopedOwner(runtimeSessionId: string): boolean {
  return runtimeSessionId.startsWith(CONFIG_SCOPED_OWNER_PREFIX);
}

const ACTIVATION_HOOK_OWNER_PATTERN = new RegExp(
  `^${ACTIVATION_HOOK_OWNER_PREFIX}[a-f0-9]{64}$`,
  'u',
);

/**
 * Recognises an activation-scoped Hook owner id built by `HostedHookSession`.
 */
export function isHostedActivationHookOwner(runtimeSessionId: string): boolean {
  return ACTIVATION_HOOK_OWNER_PATTERN.test(runtimeSessionId);
}

function exceedsHookResourceLimit(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value)) > HOOK_RESOURCE_LIMIT_BYTES;
}

function exceedsHookInputBudget(value: unknown, reservedBytes = 0): boolean {
  return (
    Buffer.byteLength(JSON.stringify(value)) + reservedBytes >
    HOOK_PAYLOAD_MAX_BYTES
  );
}

function byteLimitOutput(event: HookEventName): HookOutput {
  return {
    continue: false,
    decision: 'block',
    reason:
      'Hook data exceeds the 60 KiB resource or 8 MiB control/transaction limit.',
    ...(event === HookEventName.PermissionRequest
      ? {
          hookSpecificOutput: {
            decision: { behavior: 'deny', interrupt: true },
          },
        }
      : {}),
  };
}

function sequentialInput(
  input: HookInput,
  result: Pick<ManagedHookResult, 'success' | 'output'>,
  event: HookEventName,
): HookInput {
  if (!result.success || !result.output) return input;
  // An allow decides nothing about a question or public plan exit, so the next
  // Hook of the group must judge the payload that the user will see.
  if (
    event === HookEventName.PermissionRequest &&
    (Reflect.get(input, 'tool_name') === 'ask_user_question' ||
      Reflect.get(input, 'tool_name') === 'exit_plan_mode')
  )
    return input;
  const effective = applyHookOutputToInput(input, result.output, event);
  const output = result.output.hookSpecificOutput;
  const decision =
    event === HookEventName.PermissionRequest
      ? (output?.['decision'] as { updatedInput?: unknown } | undefined)
      : undefined;
  const updatedInput = decision?.updatedInput ?? output?.['updatedInput'];
  return {
    ...effective,
    // PreToolUse replacements are validated by the shared helper above.
    ...(event !== HookEventName.PreToolUse &&
    updatedInput &&
    typeof updatedInput === 'object'
      ? { tool_input: updatedInput }
      : {}),
    ...(typeof output?.['updatedPrompt'] === 'string'
      ? { prompt: output['updatedPrompt'] }
      : {}),
  };
}

interface PartitionedHostedPlanHook {
  readonly hook: ManagedHookDescriptor;
  readonly index: number;
}

function partitionHostedPlanHooks(hooks: readonly ManagedHookDescriptor[]): {
  parallel: PartitionedHostedPlanHook[];
  sequentialGroups: PartitionedHostedPlanHook[][];
} {
  const parallel: PartitionedHostedPlanHook[] = [];
  const groups = new Map<string, PartitionedHostedPlanHook[]>();
  for (const [index, hook] of hooks.entries()) {
    const entry: PartitionedHostedPlanHook = { hook, index };
    if (!hook.sequential) {
      parallel.push(entry);
      continue;
    }
    const key =
      hook.sequentialGroup !== undefined
        ? `group:${hook.source ?? ''}\0${hook.sequentialGroup}`
        : 'legacy';
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(entry);
  }
  return { parallel, sequentialGroups: [...groups.values()] };
}

function malformedShellInput(input: HookInput, event: HookEventName): boolean {
  return (
    (event === HookEventName.PreToolUse ||
      event === HookEventName.PermissionRequest) &&
    'tool_name' in input &&
    'tool_input' in input &&
    hostedShellInputError(input['tool_name'], input['tool_input']) !== undefined
  );
}

function shellRefusalOutput(
  output: HookOutput | undefined,
  input: HookInput,
  event: HookEventName,
): HookOutput | undefined {
  if (
    !('tool_name' in input) ||
    !('tool_input' in input) ||
    !malformedShellInput(input, event)
  )
    return output;
  const specific = { ...output?.hookSpecificOutput };
  delete specific['tool_input'];
  delete specific['updatedInput'];
  const refusal = {
    ...output,
    hookSpecificOutput: {
      ...specific,
      ...(event === HookEventName.PermissionRequest
        ? {
            decision: {
              ...(specific?.['decision'] as
                | Record<string, unknown>
                | undefined),
              updatedInput: input['tool_input'],
            },
          }
        : { updatedInput: input['tool_input'] }),
    },
  };
  return exceedsHookResourceLimit({ output: refusal })
    ? {
        ...byteLimitOutput(event),
        stopReason: hostedShellInputError(
          input['tool_name'],
          input['tool_input'],
        ),
      }
    : refusal;
}

function semanticInput(value: object): Record<string, unknown> {
  const fields = { ...value } as Record<string, unknown>;
  for (const key of [
    'session_id',
    'transcript_path',
    'cwd',
    'hook_event_name',
    'timestamp',
    'messages',
  ])
    delete fields[key];
  return JSON.parse(JSON.stringify(fields)) as Record<string, unknown>;
}

export function semanticInputDigest(value: object): string {
  return createHash('sha256')
    .update(
      JSON.stringify(semanticInput(value), (_key, item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([left], [right]) =>
                left < right ? -1 : left > right ? 1 : 0,
              ),
            )
          : item,
      ),
    )
    .digest('hex');
}

const RECORDED_TOOL_HOOK_MODES = [
  'default',
  'auto-edit',
  'auto',
  'yolo',
  'plan',
] as const;

export function recordedToolHookFields(
  plan: { input: Record<string, unknown>; refusedInputDigest?: string },
  fields: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const modes = plan.refusedInputDigest
    ? RECORDED_TOOL_HOOK_MODES
    : [plan.input['permission_mode']];
  for (const mode of modes) {
    if (
      typeof mode !== 'string' ||
      !(RECORDED_TOOL_HOOK_MODES as readonly string[]).includes(mode)
    )
      continue;
    const candidate = { ...fields, permission_mode: mode };
    if (
      (plan.refusedInputDigest ?? semanticInputDigest(plan.input)) ===
      semanticInputDigest(candidate)
    )
      return candidate;
  }
  return undefined;
}

/** Whether a saved plan was made for these event fields. */
function plannedFor(
  plan: HookPlan,
  planInput: HookInput,
  fields: object,
): boolean {
  return plan.refusedInputDigest
    ? plan.refusedInputDigest === semanticInputDigest(fields)
    : isDeepStrictEqual(semanticInput(planInput), semanticInput(fields));
}

function cancelledResult(): ManagedHookResult {
  return {
    success: false,
    outcome: 'cancelled',
    duration: 0,
    output: {
      continue: false,
      decision: 'block',
      reason: 'Hook execution cancelled.',
    },
  };
}

/**
 * Marks an unknown outcome that the Worker did not report. A `refused` control
 * never reached it, and one that went `unanswered` may have.
 */
type HookLookup = ManagedHookOperationView & {
  readonly refused?: boolean;
  readonly unanswered?: boolean;
};

function executionUnavailable(response: ManagedHookOperationView): boolean {
  return (
    response.state === 'settled' &&
    (response.error?.code === 'managed_hook_handler_unavailable' ||
      response.error?.code === 'managed_hook_command_isolation_unavailable')
  );
}

/**
 * A release the Broker refuses because the owner still holds unfinished work —
 * the shape an operation whose module evaluation was abandoned answers with
 * when its Runtime certified the cancellation as settled; a current Runtime
 * fences such an evaluation as outcome_unknown before any release is
 * attempted. The producers name that one condition with a dedicated code:
 * every other 409 stays a plain refusal, because the class defaults are
 * catch-alls an identity mismatch or any unexpected provider error shares —
 * absorbing those as fences wedged close() into a recovery-required error
 * for a Session holding no Hook work at all. `runtime_session_held` joins the
 * fence (#13856): a live background run holding the owner's Runtime is the
 * same "keep it attached, retry once it exits" shape as the module-evaluation
 * hold.
 */
function holdFencedRelease(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 409 &&
    (cause.code === 'managed_runtime_owner_hold_pending' ||
      cause.code === 'runtime_session_held')
  );
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const debugLogger = createDebugLogger('HOSTED_HOOK_SESSION');

// Committed record revisions are immutable objects, so each is validated
// once however often the Session's history is scanned.
const parsedExecutions = new WeakMap<object, HookExecution>();

function savedExecution(record: unknown): HookExecution {
  let parsed = parsedExecutions.get(record as object);
  if (parsed === undefined) {
    parsed = parseHookExecution(record);
    parsedExecutions.set(record as object, parsed);
  }
  return parsed;
}

export function hostedHookOccurrenceId(
  event: HookEventName,
  occurrenceId: string,
): string {
  return `hook-plan-${digest([event, occurrenceId])}`;
}

export function parseHostedHookPin(value: unknown): ManagedHookCatalogPin {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hook catalog pin.');
  const pin = value as Record<string, unknown>;
  if (
    Object.keys(pin).sort().join(',') !==
      'catalogId,catalogRevision,definitionDigest' ||
    typeof pin['catalogId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(pin['catalogId']) ||
    !Number.isSafeInteger(pin['catalogRevision']) ||
    (pin['catalogRevision'] as number) < 1 ||
    typeof pin['definitionDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(pin['definitionDigest'])
  )
    throw new Error('Invalid Hook catalog pin.');
  return {
    catalogId: pin['catalogId'],
    catalogRevision: pin['catalogRevision'] as number,
    definitionDigest: pin['definitionDigest'],
  };
}

export class HostedHookSession {
  readonly broker: HostedWorkspaceBroker;
  private ownsBroker: boolean;
  private detachDrainOwed = false;
  private acquired = false;
  private acquiring?: Promise<void>;
  private readonly aggregator = new HookAggregator();
  private catalog?: ManagedHookCatalog;
  private registration?: HookRegistration;
  private readonly pending = new Map<
    string,
    {
      result: Promise<ManagedHookResult>;
      admitted: Promise<void>;
      abort: AbortController;
    }
  >();
  private readonly recoveredBrokers = new Map<string, HostedWorkspaceBroker>();
  private readonly releasedOwners = new Set<string>();
  private readonly fencedOwners = new Set<string>();
  private retrying?: Promise<void>;
  private readonly occurrences = new Map<
    string,
    {
      input: Record<string, unknown>;
      toolInputOrder?: HostedToolInputOrder;
      result: Promise<HookOutput | undefined>;
    }
  >();
  private writes: Promise<void> = Promise.resolve();
  private occurrenceQueue: Promise<void> = Promise.resolve();
  private readonly stopPlans = new Map<
    string,
    { promptId: unknown; commandOrdinals: number[] }
  >();
  private children?: {
    readonly sequence: number;
    readonly byOccurrence: Map<string, HookExecution[]>;
  };
  private messagesProvider?: () => Array<Record<string, unknown>>;

  /**
   * Construct only on a load activation. Release finds earlier owners by
   * load activations alone, so an owner named after a Hook operation's
   * activation or its restore would never be released by a successor.
   */
  constructor(
    private readonly options: HostedWorkspaceBrokerOptions,
    private readonly session: ManagedSession,
    private readonly initialPin: ManagedHookCatalogPin,
    broker?: HostedWorkspaceBroker,
    private readonly lifecycleV2: () => boolean = () => false,
    runtimeSessionId?: string,
    private readonly requirePromptHooks = false,
  ) {
    this.ownsBroker = broker === undefined;
    const previous = lifecycleV2()
      ? session.authority.extensionRecordsInDomain('hook_execution').at(-1)
      : undefined;
    this.broker =
      broker ??
      new HostedWorkspaceBroker(
        options,
        this.key,
        runtimeSessionId ??
          (previous
            ? parseHookExecution(previous.record).runtimeSessionId
            : `${ACTIVATION_HOOK_OWNER_PREFIX}${digest([session.activation.activationId, session.activation.epoch])}`),
      );
    this.broker.beforeRequest ??= () =>
      this.session.authority.sendHeldCommits();
  }

  private get canBatchCommits(): boolean {
    return !this.options.lifecycleAuthority?.();
  }

  private get key() {
    return this.session.authority.sessionHeader.sessionKey;
  }

  async ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.catalog) return;
    const registrations =
      this.session.authority.extensionRecordsInDomain('hook_registration');
    const latest = registrations.at(-1);
    if (latest) {
      const registration = parseHookRegistration(latest.record);
      await this.settleRegistration(registration);
      this.registration = parseHookRegistration(
        this.session.authority.extensionRecord(
          'hook_registration',
          registration.registrationId,
        )!.record,
      );
      this.catalog = this.admitCatalog(
        await this.read<ManagedHookCatalog>(registration.catalogRef),
      );
      return;
    }
    await this.configure(
      `hook-catalog-${digest(this.initialPin)}`,
      this.initialPin,
      0,
      signal,
    );
  }

  private admitCatalog(catalog: ManagedHookCatalog): ManagedHookCatalog {
    if (
      this.requirePromptHooks &&
      catalog.hooks.some((hook) => hook.config.type !== HookType.Prompt)
    )
      throw new Error(
        'External package children cannot execute process Hooks.',
      );
    return catalog;
  }

  get selectedPin(): ManagedHookCatalogPin {
    const latest = this.session.authority
      .extensionRecordsInDomain('hook_registration')
      .filter((entry) => entry.run.state === 'settled')
      .at(-1);
    if (!latest) return this.initialPin;
    const registration = parseHookRegistration(latest.record);
    return {
      catalogId: registration.catalogId,
      catalogRevision: registration.catalogRevision,
      definitionDigest: registration.run.definition!.definitionDigest,
    };
  }

  /** A restarted worker lost this owner's context: the next Hook acquires it again. */
  workerRestarted(): void {
    this.acquired = false;
  }

  async acquire(): Promise<void> {
    if (this.acquired) {
      // A release absorbed on an earlier turn is retried here, so a fenced
      // owner does not stay attached for the rest of this instance's life.
      await this.retryFencedOwners();
      return;
    }
    // Parallel Hooks share one acquisition, so each earlier owner is
    // released once.
    this.acquiring ??= (async () => {
      try {
        if (!this.lifecycleV2()) await this.releaseEarlierOwners(false);
        if (this.lifecycleV2()) {
          const pins = this.session.authority
            .extensionRecordsInDomain('hook_execution')
            .filter(
              (entry) =>
                parseHookExecution(entry.record).runtimeSessionId ===
                this.broker.runtimeSessionId,
            )
            .flatMap((entry) => (entry.run.runtime ? [entry.run.runtime] : []));
          const runtime = this.broker.runtime;
          const expected =
            pins[0] ??
            (runtime && {
              runtimeBindingId: runtime.bindingId,
              generation: runtime.generation,
            });
          if (
            !expected ||
            pins.some(
              (pin) =>
                pin.runtimeBindingId !== expected.runtimeBindingId ||
                pin.generation !== expected.generation,
            )
          )
            throw new HostedHookRecoveryRequiredError();
          await this.broker.acquire(expected);
        } else {
          // The warm has just confirmed this binding; pinning the acquire to
          // it spares the Broker a second confirmation (#20699).
          await this.broker.warm();
          await this.broker.acquire(this.broker.warmedRuntime);
        }
        if (!this.broker.runtime) throw new HostedHookRecoveryRequiredError();
        this.acquired = true;
      } finally {
        this.acquiring = undefined;
      }
    })();
    await this.acquiring;
  }

  /**
   * `drain` belongs to the close alone: an acquire hands an earlier owner
   * back while the Session lives, so it must never stop a background run
   * that still provably holds that owner's Runtime (#13856).
   */
  private async releaseEarlierOwners(drain: boolean): Promise<void> {
    if (!this.ownsBroker) return;
    const owners = new Map<string, boolean>();
    const { authority } = this.session;
    const restores = new Set<string>();
    // Activation is durable before even the first catalog request acquires.
    for (const event of authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    )) {
      if (event.kind !== 'activation.changed') continue;
      // Only a load constructs a Hook owner. A Hook operation's activation,
      // and the one it restores on finishing, never acquire.
      const activationId = event.payload['activationId'] as string;
      restores.add(managedHookRestoreActivationId(activationId));
      if (
        restores.has(activationId) ||
        (event.payload['subject'] as ManagedSessionSubject).type ===
          'hook_operation'
      )
        continue;
      const id = `${ACTIVATION_HOOK_OWNER_PREFIX}${digest([activationId, event.payload['epoch']])}`;
      if (id !== this.broker.runtimeSessionId && !this.releasedOwners.has(id))
        owners.set(id, true);
    }
    for (const record of this.executions()) {
      const id = record.runtimeSessionId;
      if (id === this.broker.runtimeSessionId || this.releasedOwners.has(id))
        continue;
      const settled =
        record.run.state !== 'recovery_blocked' &&
        (record.resultRef !== null ||
          record.run.execution === 'not_started_proven');
      owners.set(id, (owners.get(id) ?? true) && settled);
    }
    for (const [id, settled] of owners) {
      if (!settled) continue;
      await this.releaseOwner(id, drain);
    }
  }

  /**
   * Releases one earlier owner, absorbing the two refusals that are not
   * failures. A hold-fenced owner is kept in `fencedOwners` so a later turn
   * retries it: booking it released here would strand the Runtime owner for
   * the worker's lifetime, which is what blocks tools in the whole Workspace.
   * `drain` belongs to the close alone, as in `releaseEarlierOwners`.
   */
  private async releaseOwner(id: string, drain: boolean): Promise<void> {
    if (this.releasedOwners.has(id)) return;
    const broker =
      this.recoveredBrokers.get(id) ??
      new HostedWorkspaceBroker(this.options, this.key, id);
    try {
      await broker.release(drain ? { drain: true } : undefined);
    } catch (cause) {
      const absent =
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 404 &&
        cause.code === 'runtime_session_not_found';
      const holdFenced = holdFencedRelease(cause);
      if (!absent && !holdFenced) throw cause;
      const refusal =
        cause instanceof HostedWorkspaceBrokerRejection
          ? `${cause.status} ${cause.code}`
          : String(cause);
      this.recoveredBrokers.delete(id);
      if (holdFenced) {
        // The class defaults are the catch-alls an identity mismatch or any
        // unexpected provider error also answers with, so only the dedicated
        // hold code is absorbed as a fence. It keeps the Runtime owner
        // attached — the one outcome worth a line on the daemon's default
        // channel, where a debug logger is silent without --debug.
        writeStderrLineSafe(
          `qwen serve: earlier Hook owner release refused (left attached, retried on a later turn): ${id} ${refusal}`,
        );
        this.fencedOwners.add(id);
        return;
      }
      // An absent owner is the routine, self-healing outcome — every
      // reconstructed Session re-walks its whole activation history — so it
      // stays off the daemon's default channel.
      debugLogger.debug(
        `qwen serve: earlier Hook owner release refused (owner absent, booked released): ${id} ${refusal}`,
      );
    }
    this.recoveredBrokers.delete(id);
    this.fencedOwners.delete(id);
    this.releasedOwners.add(id);
  }

  private async retryFencedOwners(): Promise<void> {
    if (this.fencedOwners.size === 0) return;
    // Parallel Hooks share one retry pass, and releasedOwners still guards
    // against releasing an owner twice. A refusal here must not escape: this
    // runs on an already-acquired Session, so failing the turn would let a
    // stale earlier owner break a healthy live one. Absorb, report, and leave
    // the owner fenced for the next turn.
    this.retrying ??= (async () => {
      try {
        for (const id of [...this.fencedOwners]) {
          try {
            await this.releaseOwner(id, false);
          } catch (cause) {
            writeStderrLineSafe(
              `qwen serve: earlier Hook owner release retry failed, left attached: ${id} ${String(cause)}`,
            );
          }
        }
      } finally {
        this.retrying = undefined;
      }
    })();
    await this.retrying;
  }

  /**
   * Whether this Session's Hook owner currently holds the Workspace
   * mount — the tool turn must not mistake that hold for its own
   * acquisition-free state when a foreground child would need the mount.
   */
  get mountHeld(): boolean {
    return this.acquired || this.broker.acquired;
  }

  /**
   * The config-scoped owner an active extension bundle names at construction
   * (`extensions-components-<hash(sessionKey, configRevision)>`). Unlike a
   * per-load `hooks-activation-*` owner, the same id is recomputed on every
   * load of the same configRevision, so a terminal release would tombstone
   * the id a later load must re-acquire (R13-1).
   */
  private get deterministicOwner(): boolean {
    return isHostedConfigScopedOwner(this.broker.runtimeSessionId);
  }

  recordBackgroundShell(runtimeSessionId: string): void {
    if (
      this.ownsBroker &&
      this.deterministicOwner &&
      this.broker.runtimeSessionId === runtimeSessionId
    )
      this.detachDrainOwed = true;
  }

  get claimedDetachOwner(): string | undefined {
    return this.ownsBroker &&
      this.deterministicOwner &&
      this.mountHeld &&
      this.broker.mountClaim() !== undefined
      ? this.broker.runtimeSessionId
      : undefined;
  }

  delegateBrokerToMcp(): void {
    if (this.mountWorkUnproven()) throw new HostedHookRecoveryRequiredError();
    this.ownsBroker = false;
  }

  /**
   * The recovery-blocked turn's handback of this Session-scoped mount
   * (#13800), under the claim of the acquire that holds it now. Only Hook
   * work proven settled or never dispatched lets it go — the Broker cannot
   * see a Hook run — and the next acquire claims the mount again. The
   * owner's lease stays booked, so close() still runs the full release.
   */
  mountHandback(): (() => Promise<void>) | undefined {
    const claim = this.broker.mountClaim();
    if (!this.ownsBroker || claim === undefined) return undefined;
    return async () => {
      if (!this.ownsBroker) return;
      if (this.mountWorkUnproven())
        throw new Error('Hook work on the Workspace mount is unproven.');
      await this.broker.releaseMount(claim);
      if (this.broker.mountClaim() === claim) this.acquired = false;
    };
  }

  /** Whether a Hook run on this owner's mount may still be running. */
  mountWorkUnproven(): boolean {
    return (
      this.acquiring !== undefined ||
      this.pending.size > 0 ||
      this.occurrences.size > 0 ||
      this.executions().some(
        (record) =>
          record.runtimeSessionId === this.broker.runtimeSessionId &&
          record.hookId !== '__plan__' &&
          !record.resultRef &&
          record.run.execution !== 'not_started_proven' &&
          record.run.execution !== 'intent',
      )
    );
  }

  /**
   * Whether this Session's Hook catalog holds an eligible non-prompt Hook
   * on a tool-result event. Any such Hook acquires the Session-owned mount
   * when its results complete — possibly after child-agent admission — so a
   * child must not be admitted while one exists. Command, http and function
   * Hooks all dispatch through the broker (`executionBroker`), so all three
   * hold the mount; only prompt Hooks run in-process and never take it.
   *
   * Scans the catalog without the `matcher` predicate dispatch applies, and
   * that breadth is the intent. A foreground child cannot share a batch with
   * a non-agent tool, so the only PostToolUse its parent fires that turn
   * carries `tool_name: 'agent'` and a narrower matcher could never match;
   * but a background child outlives the turn and later tools can match it.
   *
   * The `null` agent id matches this path's `hooks.fire(...)` payloads, which
   * never carry `agent_id`, so an agent-scoped Hook never counts here.
   */
  get hasMountableToolResultHooks(): boolean {
    // Only settled executions are spent: an unsettled once-Hook is what
    // executeHook re-drives on a restored Session, and re-driving it takes
    // the Session-owned mount. dispatch keeps its own broader set.
    const usedOnce = new Set(
      this.executions()
        .filter(
          (entry) =>
            entry.run.state !== 'recovery_blocked' &&
            (entry.resultRef !== null ||
              entry.run.execution === 'not_started_proven'),
        )
        .map((entry) => entry.onceKey),
    );
    return (
      this.catalog?.hooks.some(
        (hook) =>
          hook.config.type !== HookType.Prompt &&
          this.isHookEligible(hook, usedOnce, null) &&
          (hook.eventName === HookEventName.PostToolUse ||
            hook.eventName === HookEventName.PostToolUseFailure ||
            hook.eventName === HookEventName.PostToolBatch),
      ) ?? false
    );
  }

  private isHookEligible(
    hook: ManagedHookDescriptor,
    usedOnce: ReadonlySet<string | null>,
    agentId: string | null,
  ): boolean {
    return (
      hook.enabled !== false &&
      hook.sourceTrusted !== false &&
      (!hook.owner || hook.owner.sessionId === this.key.sessionId) &&
      (!hook.agentScope ||
        (hook.owner !== undefined && hook.owner.agentId === agentId)) &&
      (!hook.onceKey || !usedOnce.has(hook.onceKey))
    );
  }

  get hasPendingOperations(): boolean {
    return this.pendingRecords().length > 0;
  }

  private pendingRecords(): HookExecution[] {
    return this.executions().filter((record) => {
      if (record.run.state === 'recovery_blocked') return true;
      if (record.resultRef || record.run.execution === 'not_started_proven')
        return false;
      return record.hookId === '__plan__' || !this.occurrenceSettled(record);
    });
  }

  private occurrenceSettled(record: HookExecution): boolean {
    const marker = this.session.authority.extensionRecord(
      'hook_execution',
      record.occurrenceId,
    );
    return !!marker && savedExecution(marker.record).resultRef !== null;
  }

  /**
   * One non-cancelling status poll for exactly the records the pending gate
   * counts — never the wider unsettled set, since a failed lookup commits and
   * an acknowledged async Hook whose marker already carries its result must
   * not be tombstoned by an unrelated fence's reconciliation. A child whose
   * own occurrence marker is pending is reached through the marker's fan-out
   * rather than polled again here. Poll only: a fenced occurrence is never
   * re-dispatched. With `cancelDeadline` the same records are cancelled, and
   * observed until then.
   */
  async reconcileUnsettled(
    signal?: AbortSignal,
    cancelDeadline?: number,
  ): Promise<void> {
    const pending = this.pendingRecords();
    const markers = new Set(
      pending
        .filter((record) => record.hookId === '__plan__')
        .map((record) => record.hookExecutionId),
    );
    for (const record of pending) {
      if (record.hookId !== '__plan__' && markers.has(record.occurrenceId))
        continue;
      await waitForTurn(
        this.status(
          record.hookExecutionId,
          cancelDeadline !== undefined,
          cancelDeadline,
        ),
        signal,
      );
    }
  }

  get hasUnsettledExecutions(): boolean {
    return this.executions().some(
      (record) =>
        !record.resultRef && record.run.execution !== 'not_started_proven',
    );
  }

  hasCompletedOccurrence(event: HookEventName, occurrenceId: string): boolean {
    const saved = this.session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(event, occurrenceId),
    );
    if (!saved) return false;
    const record = parseHookExecution(saved.record);
    return (
      record.resultRef !== null || record.run.execution === 'not_started_proven'
    );
  }

  async getStopContinuationOccurrences(
    promptId: string,
    latestGuidanceId?: string,
  ): Promise<Set<string>> {
    const guidanceSequence = latestGuidanceId
      ? this.session.authority.committedEvent(`message:${latestGuidanceId}`)
          ?.sequence
      : undefined;
    const occurrences = new Set<string>();
    for (const record of this.executions()) {
      if (
        record.hookId !== '__plan__' ||
        record.eventName !== HookEventName.Stop ||
        !record.resultRef
      )
        continue;
      // A plan never changes, so each one is read once rather than on
      // every turn of a long Session.
      const planId = record.planRef.resourceId;
      let cached = this.stopPlans.get(planId);
      if (!cached) {
        const plan = await this.read<HookPlan>(record.planRef);
        const planInput = await readHostedHookPlanInput(
          this.session.resources,
          plan,
        );
        cached = {
          promptId: planInput.prompt_id,
          commandOrdinals: synchronousCommandOrdinals(plan),
        };
        this.stopPlans.set(planId, cached);
      }
      if (cached.promptId !== promptId) continue;
      if (guidanceSequence !== undefined) {
        const opening = this.session.authority.committedExtensionOperation(
          HOOK_COMMIT_OPERATION,
          record.occurrenceId,
        );
        if (
          opening?.kind === 'record' &&
          opening.result.receipt.firstSequence < guidanceSequence
        )
          continue;
      }
      const output = await this.readOccurrenceOutput(
        record.occurrenceId,
        record.resultRef,
        cached.commandOrdinals,
      );
      if (
        output &&
        new StopHookOutput(output).getContinuationReason() !== undefined
      )
        occurrences.add(record.occurrenceId);
    }
    return occurrences;
  }

  getStopContinuationBoundary(
    occurrences: ReadonlySet<string>,
    throughSequence: number,
  ): number {
    let latest = 0;
    for (const occurrence of occurrences) {
      const opening = this.session.authority.committedExtensionOperation(
        HOOK_COMMIT_OPERATION,
        occurrence,
      );
      if (opening?.kind !== 'record') continue;
      const { firstSequence } = opening.result.receipt;
      if (firstSequence <= throughSequence)
        latest = Math.max(latest, firstSequence);
    }
    return latest;
  }

  async needsPromptRunner(
    event: HookEventName,
    occurrenceId: string,
  ): Promise<boolean> {
    await this.ensureReady();
    const saved = this.session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(event, occurrenceId),
    );
    if (saved) {
      const record = parseHookExecution(saved.record);
      if (record.resultRef || record.run.execution === 'not_started_proven')
        return false;
    }
    const hooks = saved
      ? (await this.read<HookPlan>(parseHookExecution(saved.record).planRef))
          .hooks
      : this.catalog!.hooks.filter((hook) => hook.eventName === event);
    return hooks.some((hook) => hook.config.type === HookType.Prompt);
  }

  getCatalog(): ManagedHookCatalog | undefined {
    return this.catalog && structuredClone(this.catalog);
  }

  hasHooks(event: HookEventName | string): boolean {
    return (
      this.catalog?.hooks.some((hook) => hook.eventName === event) ?? false
    );
  }

  setMessagesProvider(provider?: () => Array<Record<string, unknown>>): void {
    this.messagesProvider = provider;
  }

  async configure(
    operationId: string,
    pin: ManagedHookCatalogPin,
    expectedRevision: number,
    signal?: AbortSignal,
    preloadedCatalog?: ManagedHookCatalog,
  ): Promise<void> {
    signal?.throwIfAborted();
    const records =
      this.session.authority.extensionRecordsInDomain('hook_registration');
    const previous = this.session.authority.extensionRecord(
      'hook_registration',
      operationId,
    );
    if (previous) {
      const registration = parseHookRegistration(previous.record);
      if (!isDeepStrictEqual(registration.run.definition, this.definition(pin)))
        throw new Error('Hook registration identity conflict.');
      await this.settleRegistration(registration);
      const latest = this.session.authority
        .extensionRecordsInDomain('hook_registration')
        .filter((entry) => entry.run.state === 'settled')
        .at(-1);
      if (!latest) throw new HostedHookRecoveryRequiredError();
      this.registration = parseHookRegistration(latest.record);
      this.catalog = this.admitCatalog(
        await this.read<ManagedHookCatalog>(this.registration.catalogRef),
      );
      return;
    }
    if (records.length !== expectedRevision)
      throw new Error('Hook catalog revision conflict.');
    if (
      records.some((entry) => {
        const registration = parseHookRegistration(entry.record);
        return (
          registration.catalogId === pin.catalogId &&
          registration.catalogRevision >= pin.catalogRevision
        );
      })
    )
      throw new Error('Hook catalog revision must advance within its catalog.');
    let catalog: ManagedHookCatalog | undefined;
    if (preloadedCatalog !== undefined) {
      if (
        !preloadedCatalog ||
        typeof preloadedCatalog !== 'object' ||
        Array.isArray(preloadedCatalog) ||
        !Array.isArray(preloadedCatalog.hooks) ||
        preloadedCatalog.hooks.some(
          (hook) =>
            !hook ||
            typeof hook !== 'object' ||
            Array.isArray(hook) ||
            typeof hook.hookId !== 'string' ||
            typeof hook.eventName !== 'string' ||
            !hook.config ||
            typeof hook.config !== 'object' ||
            Array.isArray(hook.config),
        )
      )
        throw new Error('Hook catalog unavailable.');
      catalog = preloadedCatalog;
    } else {
      await waitForTurn(this.acquire(), signal);
      const response = await waitForTurn(
        this.broker.hookControl({
          kind: 'hook-catalog',
          sessionKey: this.key,
          operationId,
          pin,
        }),
        signal,
      );
      if (response.state !== 'settled')
        throw new Error('Hook catalog unavailable.');
      catalog = response.catalog;
    }
    let catalogPin: ManagedHookCatalogPin;
    try {
      catalogPin = parseHostedHookPin({
        catalogId: catalog?.catalogId,
        catalogRevision: catalog?.catalogRevision,
        definitionDigest: catalog?.definitionDigest,
      });
    } catch {
      throw new Error('Hook catalog unavailable.');
    }
    if (
      !catalog ||
      catalog.hooks.some(
        (hook) => hook.async && hook.config.type === HookType.Prompt,
      ) ||
      !isDeepStrictEqual(catalogPin, pin)
    )
      throw new Error('Hook catalog unavailable.');
    this.admitCatalog(catalog);
    if (
      preloadedCatalog !== undefined &&
      expectedRevision > 0 &&
      !this.lifecycleV2()
    ) {
      await waitForTurn(this.releaseEarlierOwners(false), signal);
    }
    const registration: HookRegistration = {
      registrationId: operationId,
      catalogId: pin.catalogId,
      catalogRevision: pin.catalogRevision,
      catalogRef: await this.publish('managed-hook-catalog', catalog),
      run: { ...this.run(operationId, pin), execution: null },
    };
    signal?.throwIfAborted();
    await this.commit('hook_registration', operationId, registration, {
      batchWithNext: this.canBatchCommits,
    });
    await this.settleRegistration(registration);
    this.registration = registration;
    this.catalog = catalog;
  }

  private async settleRegistration(
    registration: HookRegistration,
  ): Promise<void> {
    if (registration.run.state === 'admitted') {
      registration = {
        ...registration,
        run: { ...registration.run, state: 'running' },
      };
      await this.commit(
        'hook_registration',
        registration.registrationId,
        registration,
        { batchWithNext: this.canBatchCommits },
      );
    }
    if (registration.run.state === 'running')
      await this.commit('hook_registration', registration.registrationId, {
        ...registration,
        run: { ...registration.run, state: 'settled' },
      });
  }

  /**
   * `earlier` holds the fields an earlier release built for the same
   * occurrence. A saved plan made for them is resumed as saved; a new
   * occurrence is always planned for `fields`. `toolInputOrder` is saved
   * on a new plan, and a saved or running occurrence must carry the same.
   */
  async fire(
    event: HookEventName,
    occurrenceId: string,
    fields: Record<string, unknown>,
    signal: AbortSignal,
    prompt?: HostedPromptHookRunner,
    earlier?: HostedHookEarlierFields,
    toolInputOrder?: HostedToolInputOrder,
    options?: { readonly batchSettled?: boolean },
  ): Promise<HookOutput | undefined> {
    const key = hostedHookOccurrenceId(event, occurrenceId);
    const input = semanticInput(fields);
    const running = this.occurrences.get(key);
    if (running) {
      if (
        !isDeepStrictEqual(running.input, input) ||
        running.toolInputOrder !== toolInputOrder
      )
        throw new HostedHookInputConflictError();
      return running.result;
    }
    const promise = this.occurrenceQueue.then(() =>
      this.fireOccurrence(
        event,
        key,
        fields,
        signal,
        prompt,
        earlier,
        toolInputOrder,
        options,
      ),
    );
    this.occurrenceQueue = promise.then(
      () => undefined,
      () => undefined,
    );
    this.occurrences.set(key, { input, toolInputOrder, result: promise });
    try {
      return await promise;
    } finally {
      this.occurrences.delete(key);
    }
  }

  private async fireOccurrence(
    event: HookEventName,
    occurrenceId: string,
    fields: Record<string, unknown>,
    signal: AbortSignal,
    prompt?: HostedPromptHookRunner,
    earlier?: HostedHookEarlierFields,
    toolInputOrder?: HostedToolInputOrder,
    options?: { readonly batchSettled?: boolean },
  ): Promise<HookOutput | undefined> {
    await this.ensureReady(signal);
    // Only the pre-model dispatcher opts in. Tool recovery needs the child
    // intent before dispatch and the child result before the plan settles.
    const batchExecution =
      options?.batchSettled === true && this.canBatchCommits;
    const previous = this.session.authority.extensionRecord(
      'hook_execution',
      occurrenceId,
    );
    let marker: HookExecution;
    let plan: HookPlan;
    let planInput: HookInput;
    if (previous) {
      marker = parseHookExecution(previous.record);
      plan = await this.read<HookPlan>(marker.planRef);
      planInput = await readHostedHookPlanInput(this.session.resources, plan);
      if (
        (!plannedFor(plan, planInput, fields) &&
          !earlierFieldCandidates(earlier).some((candidate) =>
            plannedFor(plan, planInput, candidate),
          )) ||
        plan.toolInputOrder !== toolInputOrder
      )
        throw new HostedHookInputConflictError();
      if (marker.run.execution === 'not_started_proven')
        return cancelledResult().output;
      if (marker.resultRef)
        return this.readOccurrenceOutput(
          occurrenceId,
          marker.resultRef,
          event === HookEventName.Stop ? synchronousCommandOrdinals(plan) : [],
        );
    } else {
      if (this.hasPendingOperations) {
        // A recovery fence is not terminal: once an abandoned module
        // evaluation definitively ends, the Runtime republishes its receipt,
        // so give every pending record one status poll before refusing.
        // Otherwise a live Session would reject every later turn until a
        // DELETE-path drain reconciled it.
        try {
          await this.reconcileUnsettled(signal);
        } catch (cause) {
          if (signal.aborted) throw cause;
          // A failed poll is not a definite turn error: the re-check below
          // is the fence, and only its typed refusal may reach the caller
          // while a record's outcome is still unknown.
          writeStderrLineSafe(
            `qwen serve: Hook reconcile before dispatch failed: ${String(cause)}`,
          );
        }
        if (this.hasPendingOperations)
          throw new HostedHookRecoveryRequiredError();
      }
      const { messages: suppliedMessages, ...eventFields } = fields;
      const input: HookInput = {
        ...eventFields,
        session_id: this.key.sessionId,
        transcript_path: '',
        cwd: '',
        hook_event_name: event,
        timestamp: new Date().toISOString(),
      };
      const target = getHookMatcherTarget(event, {
        toolName: fields['tool_name'] as string | undefined,
        commandName: fields['command_name'] as string | undefined,
        trigger: (fields['source'] ?? fields['reason'] ?? fields['trigger']) as
          | string
          | undefined,
        agentType: fields['agent_type'] as string | undefined,
        notificationType: fields['notification_type'] as string | undefined,
        filePath: fields['file_path'] as string | undefined,
        error: fields['error'] as string | undefined,
      });
      const usedOnce = new Set(
        this.executions()
          .map((entry) => entry.onceKey)
          .filter(Boolean),
      );
      const hooks = this.catalog!.hooks.filter(
        (hook) =>
          hook.eventName === event &&
          this.isHookEligible(
            hook,
            usedOnce,
            (fields['agent_id'] as string | undefined) ?? null,
          ) &&
          (!hook.matcher ||
            !target?.target ||
            matchesHookPattern(
              hook.matcher,
              target.target,
              target.kind === 'toolName'
                ? { aliases: getToolMatcherTargets(target.target) }
                : {},
            )),
      )
        .filter(
          (hook, index, matched) =>
            !hook.plannerKey ||
            matched.findIndex(
              (candidate) => candidate.plannerKey === hook.plannerKey,
            ) === index,
        )
        .filter(
          (hook, index, matched) =>
            !hook.onceKey ||
            matched.findIndex(
              (candidate) => candidate.onceKey === hook.onceKey,
            ) === index,
        );
      const inputBytes = Buffer.from(JSON.stringify(input));
      const basePlan = {
        registrationId: this.registration!.registrationId,
        hooks,
        sequential: hooks.some((hook) => hook.sequential),
        sequentialScope: 'group' as const,
        ...(toolInputOrder ? { toolInputOrder } : {}),
      };
      let limitExceeded =
        inputBytes.length > HOOK_PAYLOAD_MAX_BYTES ||
        exceedsHookResourceLimit(basePlan);
      let messagesRef: ManagedSessionDurableRef | undefined;
      if (
        !limitExceeded &&
        hooks.some((hook) => hook.config.type === HookType.Function)
      ) {
        const messages =
          suppliedMessages ??
          this.messagesProvider?.() ??
          (await this.session.sink.project()).flatMap((record) =>
            (record.type === 'user' ||
              record.type === 'assistant' ||
              record.type === 'tool_result') &&
            record.message
              ? [record.message]
              : [],
          );
        const bytes = Buffer.from(JSON.stringify(messages));
        // Reserve space for the plan, input, chunk manifest and record closure.
        limitExceeded =
          inputBytes.length + bytes.length > HOOK_PAYLOAD_MAX_BYTES;
        if (!limitExceeded) messagesRef = await this.publishMessages(bytes);
      }
      let resolved:
        | {
            plan: HookPlan;
            planInput: HookInput;
            inputRef: ManagedSessionDurableRef;
          }
        | undefined;
      if (!limitExceeded) {
        const inlinePlan: HookPlan = {
          ...basePlan,
          input,
          ...(messagesRef ? { messagesRef } : {}),
        };
        if (!exceedsHookResourceLimit(inlinePlan)) {
          resolved = {
            plan: inlinePlan,
            planInput: input,
            inputRef: await this.session.resources.publish(
              MANAGED_HOOK_INPUT_KIND,
              inputBytes,
            ),
          };
        } else {
          const inputRef = await this.publishHookInput(inputBytes);
          const refPlan: HookPlan = {
            ...basePlan,
            inputRef,
            ...(messagesRef ? { messagesRef } : {}),
          };
          if (!exceedsHookResourceLimit(refPlan)) {
            resolved = { plan: refPlan, planInput: input, inputRef };
          }
        }
      }
      if (!resolved) {
        const minimalInput: HookInput = {
          session_id: input.session_id,
          transcript_path: '',
          cwd: '',
          hook_event_name: event,
          timestamp: input.timestamp,
          ...(typeof input.prompt_id === 'string' &&
          Buffer.byteLength(input.prompt_id) <= 512
            ? { prompt_id: input.prompt_id }
            : {}),
        };
        resolved = {
          plan: {
            registrationId: this.registration!.registrationId,
            refusedInputDigest: semanticInputDigest(input),
            input: minimalInput,
            hooks: [],
            sequential: false,
            ...(toolInputOrder ? { toolInputOrder } : {}),
          },
          planInput: minimalInput,
          inputRef: await this.publish(MANAGED_HOOK_INPUT_KIND, minimalInput),
        };
      }
      plan = resolved.plan;
      planInput = resolved.planInput;
      const planRef = await this.publish('managed-hook-plan', plan);
      marker = {
        hookExecutionId: occurrenceId,
        occurrenceId,
        runtimeSessionId: this.broker.runtimeSessionId,
        registrationId: plan.registrationId,
        eventName: event,
        ordinal: 0,
        hookId: '__plan__',
        planRef,
        inputRef: resolved.inputRef,
        resultRef: null,
        onceKey: null,
        cancelRequested: false,
        run: this.run(occurrenceId, this.catalog!),
      };
      await this.commit('hook_execution', occurrenceId, marker, {
        batchWithNext: batchExecution,
      });
    }
    if (marker.run.execution === 'intent') {
      await this.broker.authorizeLifecycle();
      marker = {
        ...marker,
        run: { ...marker.run, state: 'running', execution: 'dispatch_started' },
      };
      await this.commit('hook_execution', occurrenceId, marker, {
        batchWithNext: batchExecution,
      });
    }
    const results: HookExecutionResult[] = [];
    let effectiveInput: HookInput = {
      ...structuredClone(planInput),
    };
    let inputLimitExceeded = plan.refusedInputDigest !== undefined;
    const execute = async (
      hook: ManagedHookDescriptor,
      index: number,
      hookInput: HookInput,
      reusedInputRef?: ManagedSessionDurableRef,
      batchSettled = false,
    ): Promise<HookExecutionResult> => {
      const result = await this.executeHook(
        marker,
        hook,
        index + 1,
        hookInput,
        signal,
        prompt,
        reusedInputRef,
        batchExecution
          ? { holdResult: !hook.async && batchSettled }
          : undefined,
      );
      return hookExecutionResult(result, hook, event);
    };
    const runPlanHooks = async (): Promise<HookOutput | undefined> => {
      if (plan.sequentialScope === 'group') {
        const { parallel, sequentialGroups } = partitionHostedPlanHooks(
          plan.hooks,
        );
        const serialOnly = parallel.length + sequentialGroups.length === 1;
        const reservedBytes =
          sequentialGroups.length > 0
            ? await this.messagesByteLength(plan.messagesRef)
            : 0;
        const orderedResults: Array<HookExecutionResult | undefined> =
          new Array(plan.hooks.length);
        let firstGroupInput = planInput;
        const groupOutcomes: Array<{
          inputLimitExceeded: boolean;
          malformedInput?: HookInput;
        }> = new Array(sequentialGroups.length);
        const tasks: Array<Promise<void>> = [
          ...parallel.map(async ({ hook, index }) => {
            orderedResults[index] = await execute(
              hook,
              index,
              planInput,
              marker.inputRef,
              serialOnly,
            );
          }),
          ...sequentialGroups.map(async (group, groupIndex) => {
            let groupInput: HookInput = { ...structuredClone(planInput) };
            let groupInputModified = false;
            let groupInputLimitExceeded = false;
            let groupMalformedInput: HookInput | undefined;
            for (const { hook, index } of group) {
              if (
                signal.aborted ||
                this.cancelRequested(marker.hookExecutionId)
              )
                break;
              if (exceedsHookInputBudget(groupInput, reservedBytes)) {
                groupInputLimitExceeded = true;
                break;
              }
              const result = await execute(
                hook,
                index,
                groupInput,
                !groupInputModified ? marker.inputRef : undefined,
                serialOnly,
              );
              orderedResults[index] = result;
              const nextInput = sequentialInput(groupInput, result, event);
              if (
                !groupInputModified &&
                nextInput !== groupInput &&
                !isDeepStrictEqual(nextInput, groupInput)
              )
                groupInputModified = true;
              groupInput = nextInput;
              if (malformedShellInput(groupInput, event)) {
                groupMalformedInput = groupInput;
                break;
              }
            }
            if (groupIndex === 0) firstGroupInput = groupInput;
            groupOutcomes[groupIndex] = {
              inputLimitExceeded: groupInputLimitExceeded,
              malformedInput: groupMalformedInput,
            };
          }),
        ];
        const settled = await Promise.allSettled(tasks);
        for (const outcome of settled) {
          if (outcome.status === 'rejected') throw outcome.reason;
        }
        for (const result of orderedResults) {
          if (result) results.push(result);
        }
        if (groupOutcomes.some((outcome) => outcome.inputLimitExceeded)) {
          inputLimitExceeded = true;
        }
        effectiveInput =
          groupOutcomes.find((outcome) => outcome.malformedInput !== undefined)
            ?.malformedInput ?? firstGroupInput;
      } else if (plan.sequential) {
        let inputModified = false;
        const reservedBytes = await this.messagesByteLength(plan.messagesRef);
        for (const [index, hook] of plan.hooks.entries()) {
          if (exceedsHookInputBudget(effectiveInput, reservedBytes)) {
            inputLimitExceeded = true;
            break;
          }
          const result = await execute(
            hook,
            index,
            effectiveInput,
            !inputModified ? marker.inputRef : undefined,
            true,
          );
          results.push(result);
          const nextInput = sequentialInput(effectiveInput, result, event);
          if (
            !inputModified &&
            nextInput !== effectiveInput &&
            !isDeepStrictEqual(nextInput, effectiveInput)
          )
            inputModified = true;
          effectiveInput = nextInput;
          if (malformedShellInput(effectiveInput, event)) break;
        }
      } else {
        const settled = await Promise.allSettled(
          plan.hooks.map((hook, index) =>
            execute(
              hook,
              index,
              planInput,
              marker.inputRef,
              plan.hooks.length === 1,
            ),
          ),
        );
        for (const result of settled) {
          if (result.status === 'rejected') throw result.reason;
          results.push(result.value);
        }
      }
      const cancelled =
        this.cancelRequested(marker.hookExecutionId) || signal.aborted;
      return cancelled
        ? cancelledResult().output
        : inputLimitExceeded
          ? byteLimitOutput(event)
          : shellRefusalOutput(
              this.aggregateOutput(results, event),
              effectiveInput,
              event,
            );
    };
    let output: HookOutput | undefined;
    if (plan.hooks.length > 0) {
      const hookSpan = startHookSpan({
        hookEvent: event,
        ...(typeof fields['tool_name'] === 'string'
          ? { toolName: fields['tool_name'] }
          : {}),
        ...(typeof fields['tool_use_id'] === 'string'
          ? { toolUseId: fields['tool_use_id'] }
          : {}),
      });
      try {
        output = otelTrace.isSpanContextValid(hookSpan.spanContext())
          ? await otelContext.with(
              otelTrace.setSpan(otelContext.active(), hookSpan),
              runPlanHooks,
            )
          : await runPlanHooks();
        const stopped = output?.continue === false;
        const blocked =
          output?.decision === 'block' || output?.decision === 'deny';
        endHookSpan(hookSpan, {
          success: true,
          shouldProceed: !stopped && !blocked,
          shouldStop: stopped,
        });
      } catch (error) {
        endHookSpan(hookSpan, {
          success: false,
          error: error instanceof Error ? error.name : String(error),
        });
        throw error;
      }
    } else {
      output = await runPlanHooks();
    }
    const cancelled =
      this.cancelRequested(marker.hookExecutionId) || signal.aborted;
    const resultRef = await this.publish('managed-hook-result', {
      ...(output ? { output: createHookOutput(event, output) } : {}),
    });
    const batchSettled =
      batchExecution &&
      !cancelled &&
      output?.continue !== false &&
      output?.decision !== 'block' &&
      output?.decision !== 'deny';
    await this.commit(
      'hook_execution',
      occurrenceId,
      {
        ...marker,
        resultRef,
        run: {
          ...marker.run,
          state: cancelled ? 'cancelled' : 'settled',
          execution: 'settled',
          reason: null,
        },
      },
      batchSettled ? { batchWithNext: true } : undefined,
    );
    return output;
  }

  private async executeHook(
    marker: HookExecution,
    hook: ManagedHookDescriptor,
    ordinal: number,
    input: HookInput,
    signal: AbortSignal,
    prompt?: HostedPromptHookRunner,
    reusedInputRef?: ManagedSessionDurableRef,
    batch?: { readonly holdResult: boolean },
  ): Promise<ManagedHookResult> {
    const id = `hook-${digest([marker.occurrenceId, ordinal])}`;
    const existing = this.session.authority.extensionRecord(
      'hook_execution',
      id,
    );
    if (
      !existing &&
      (signal.aborted || this.cancelRequested(marker.hookExecutionId))
    )
      return cancelledResult();
    if (hook.async && hook.config.type === HookType.Prompt)
      throw new Error('Prompt Hooks cannot run asynchronously.');
    let record: HookExecution = existing
      ? parseHookExecution(existing.record)
      : {
          ...marker,
          hookExecutionId: id,
          ordinal,
          hookId: hook.hookId,
          inputRef:
            reusedInputRef ??
            (await this.publishHookInput(Buffer.from(JSON.stringify(input)))),
          resultRef: null,
          onceKey: hook.onceKey,
          run: {
            ...marker.run,
            state: 'admitted',
            execution: 'intent',
            effectId: id,
            runtime: null,
          },
        };
    if (!existing)
      await this.commit('hook_execution', id, record, {
        batchWithNext: batch !== undefined,
      });
    if (record.resultRef) return this.read<ManagedHookResult>(record.resultRef);
    if (record.run.execution === 'not_started_proven') {
      if (record.run.state === 'recovery_blocked')
        throw new HostedHookRecoveryRequiredError();
      return cancelledResult();
    }
    const pending = this.pending.get(id);
    if (pending) {
      if (!hook.async) return pending.result;
      const completed = await Promise.race([
        pending.admitted.then(() => null),
        pending.result,
      ]);
      return completed ?? asyncAdmission();
    }
    const abort = new AbortController();
    const executionSignal = hook.async
      ? abort.signal
      : AbortSignal.any([signal, abort.signal]);
    let admit: () => void;
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const cancelBeforeDispatch = async () => {
      await this.commit('hook_execution', id, {
        ...record,
        cancelRequested: true,
        run: {
          ...record.run,
          state: 'cancelled',
          execution: 'not_started_proven',
        },
      });
      return cancelledResult();
    };
    const perform = async (): Promise<ManagedHookResult> => {
      let response: HookLookup;
      let cancelled = false;
      // A due cancel cuts the repeats of a refused status read short.
      const observe = () =>
        this.lookup(
          record,
          false,
          HOOK_CLAIM_WAIT_MS,
          cancelled ? undefined : executionSignal,
        );
      if (record.run.execution === 'intent') {
        if (
          executionSignal.aborted ||
          this.cancelRequested(id) ||
          this.cancelRequested(marker.hookExecutionId)
        )
          return cancelBeforeDispatch();
        const broker =
          hook.config.type === HookType.Prompt
            ? undefined
            : await this.executionBroker(record);
        if (
          executionSignal.aborted ||
          this.cancelRequested(id) ||
          this.cancelRequested(marker.hookExecutionId)
        )
          return cancelBeforeDispatch();
        if (hook.config.type === HookType.Prompt && !prompt)
          throw new Error('Hook model activation is unavailable.');
        await this.broker.authorizeLifecycle();
        record = {
          ...record,
          run: {
            ...record.run,
            state: 'running',
            execution: 'dispatch_started',
            runtime:
              hook.config.type === HookType.Prompt
                ? null
                : {
                    runtimeBindingId: broker!.runtime!.bindingId,
                    generation: broker!.runtime!.generation,
                  },
          },
        };
        await this.commit('hook_execution', id, record, {
          batchWithNext:
            batch !== undefined && hook.config.type === HookType.Prompt,
        });
        if (
          executionSignal.aborted ||
          this.cancelRequested(id) ||
          this.cancelRequested(marker.hookExecutionId)
        )
          return cancelBeforeDispatch();
        if (hook.config.type === HookType.Prompt) {
          const originalInput = await readHostedHookInput<HookInput>(
            this.session.resources,
            record.inputRef,
          );
          const result = await prompt!(
            hook.config,
            marker.eventName as HookEventName,
            {
              ...originalInput,
              managed_hook_execution_id: id,
              managed_hook_occurrence_id: marker.occurrenceId,
              managed_hook_origin_turn_id: originalInput.prompt_id ?? null,
            } as HookInput,
            executionSignal,
          );
          response = {
            operationId: id,
            state: 'settled',
            result: {
              success: result.success,
              outcome:
                result.outcome ??
                (result.success ? 'success' : 'non_blocking_error'),
              duration: result.duration,
              ...(result.output ? { output: result.output } : {}),
              ...(result.error ? { error: 'managed_hook_model_failed' } : {}),
            },
          };
        } else {
          const originalInput = await readHostedHookInput<HookInput>(
            this.session.resources,
            record.inputRef,
          );
          const plan = await this.read<HookPlan>(record.planRef);
          const messages =
            hook.config.type === HookType.Function && plan.messagesRef
              ? await this.readMessages(plan.messagesRef)
              : undefined;
          const operation: ManagedHookControl = {
            kind: 'hook-execute',
            sessionKey: this.key,
            operationId: id,
            pin: {
              catalogId: record.run.definition!.definitionId,
              catalogRevision: record.run.definition!.definitionRevision,
              definitionDigest: record.run.definition!.definitionDigest,
            },
            hookId: hook.hookId,
            input: {
              ...originalInput,
              ...(messages ? { messages } : {}),
            },
            grant: this.session.authority.issueOperationGrant({
              domain: 'hook_execution',
              recordId: id,
              ownerId: this.session.authority.currentActivation!.workerId,
              workspaceGeneration: broker!.runtime!.workspaceGeneration,
              phases: ['execute'],
              leaseDurationMs: 300_000,
            }),
          };
          if (
            Buffer.byteLength(
              JSON.stringify({
                protocolVersion: 1,
                requestId: '00000000-0000-0000-0000-000000000000',
                harnessSessionId: this.key.sessionId,
                runtimeSessionId: record.runtimeSessionId,
                operation,
              }),
            ) > MANAGED_HOOK_MAX_REQUEST_BYTES
          ) {
            await this.commit('hook_execution', id, {
              ...record,
              run: {
                ...record.run,
                state: 'failed',
                execution: 'not_started_proven',
                reason: 'byte_limit',
              },
            });
            return {
              success: false,
              outcome: 'non_blocking_error',
              duration: 0,
              error: 'managed_hook_control_too_large',
              output: {
                continue: false,
                decision: 'block',
                reason: 'Hook control exceeds the 8 MiB limit.',
                ...(marker.eventName === HookEventName.PermissionRequest
                  ? { hookSpecificOutput: { decision: { behavior: 'deny' } } }
                  : {}),
              },
            };
          }
          try {
            response = await broker!.hookControl(
              operation,
              HOOK_CLAIM_WAIT_MS,
              executionSignal,
            );
          } catch (cause) {
            const refused = isBrokerContention(cause);
            if (refused && executionSignal.aborted)
              return cancelBeforeDispatch();
            // The Worker cannot know a Hook that was refused to the last.
            response = refused
              ? { operationId: id, state: 'outcome_unknown' }
              : await observe();
          }
        }
      } else response = await observe();
      const deadline = Date.now() + 660_000;
      let answeredAt = Date.now();
      while (
        (response.state === 'running' ||
          (response.unanswered &&
            Date.now() - answeredAt < HOOK_CLAIM_WAIT_MS) ||
          (response.refused && executionSignal.aborted && !cancelled)) &&
        Date.now() < deadline
      ) {
        if (response.state === 'running') {
          admit!();
          answeredAt = Date.now();
        }
        if (executionSignal.aborted && !cancelled) {
          response = await this.lookup(record, true, HOOK_CLAIM_WAIT_MS);
          if (response.state === 'running') {
            cancelled = true;
            continue;
          }
          if (!response.unanswered) break;
          // An unanswered cancel may never have arrived, so it is due again.
        }
        await delay(100);
        response = await observe();
      }
      if (executionUnavailable(response)) {
        await this.commit('hook_execution', id, {
          ...record,
          run: {
            ...record.run,
            state: 'recovery_blocked',
            execution: 'not_started_proven',
            reason: 'handler_unavailable',
          },
        });
        throw new HostedHookRecoveryRequiredError();
      }
      if (response.state !== 'settled' || !response.result) {
        await this.commit('hook_execution', id, {
          ...record,
          run: {
            ...record.run,
            state: 'recovery_blocked',
            execution: 'outcome_unknown',
            reason: 'outcome_unknown',
          },
        });
        throw new HostedHookRecoveryRequiredError();
      }
      return this.settleExecution(record, response.result, batch?.holdResult);
    };
    const result = perform();
    this.pending.set(id, { result, admitted, abort });
    void result.catch(() => undefined).finally(() => this.pending.delete(id));
    if (!hook.async) return result;
    const completed = await Promise.race([admitted.then(() => null), result]);
    return completed ?? asyncAdmission();
  }

  private cancelRequested(id: string): boolean {
    const record = this.session.authority.extensionRecord('hook_execution', id);
    return (
      record !== undefined && parseHookExecution(record.record).cancelRequested
    );
  }

  private async executionBroker(
    record: HookExecution,
    reacquire = false,
  ): Promise<HostedWorkspaceBroker> {
    const current = record.runtimeSessionId === this.broker.runtimeSessionId;
    let broker = current
      ? this.broker
      : this.recoveredBrokers.get(record.runtimeSessionId);
    if (!broker) {
      broker = new HostedWorkspaceBroker(
        this.options,
        this.key,
        record.runtimeSessionId,
      );
      broker.beforeRequest = () => this.session.authority.sendHeldCommits();
      this.recoveredBrokers.set(record.runtimeSessionId, broker);
    }
    if (current && !reacquire) {
      await this.acquire();
      if (this.options.lifecycleAuthority?.() && broker.runtime)
        await broker.acquire({
          runtimeBindingId: broker.runtime.bindingId,
          generation: broker.runtime.generation,
        });
    } else
      await broker.acquire(
        reacquire && record.run.runtime ? record.run.runtime : undefined,
      );
    if (
      !broker.runtime ||
      this.executions().some(
        (execution) =>
          execution.runtimeSessionId === record.runtimeSessionId &&
          execution.run.runtime !== null &&
          (execution.run.runtime.runtimeBindingId !==
            broker!.runtime!.bindingId ||
            execution.run.runtime.generation !== broker!.runtime!.generation),
      )
    )
      throw new HostedHookRecoveryRequiredError();
    if (current) this.acquired = true;
    return broker;
  }

  private async settleExecution(
    record: HookExecution,
    raw: ManagedHookResult,
    batchWithNext = false,
  ): Promise<ManagedHookResult> {
    const saved = parseHookExecution(
      this.session.authority.extensionRecord(
        'hook_execution',
        record.hookExecutionId,
      )!.record,
    );
    if (saved.resultRef) return this.read<ManagedHookResult>(saved.resultRef);
    const plan = await this.read<HookPlan>(record.planRef);
    const hook = plan.hooks[record.ordinal - 1];
    if (hook?.hookId !== record.hookId)
      throw new Error('Hook execution plan conflict.');
    if (exceedsHookResourceLimit(raw))
      raw = {
        success: false,
        outcome: 'non_blocking_error',
        duration: raw.duration,
        error: 'Managed hook output exceeds the size limit.',
      };
    const result =
      hook.failClosed && raw.outcome !== 'success' && raw.outcome !== 'blocking'
        ? {
            ...raw,
            output: {
              ...raw.output,
              continue: false,
              decision: 'block' as const,
              reason: 'Hook evaluation failed.',
              ...(record.eventName === HookEventName.PermissionRequest
                ? {
                    hookSpecificOutput: {
                      ...raw.output?.hookSpecificOutput,
                      decision: {
                        behavior: 'deny',
                        message: 'Hook evaluation failed.',
                        interrupt: true,
                      },
                    },
                  }
                : {}),
            },
          }
        : raw;
    const resultRef = await this.publish('managed-hook-result', result);
    const holdSettled =
      batchWithNext &&
      result.outcome !== 'cancelled' &&
      result.output?.continue !== false &&
      result.output?.decision !== 'block' &&
      result.output?.decision !== 'deny';
    await this.commit(
      'hook_execution',
      record.hookExecutionId,
      (latest) =>
        latest.resultRef
          ? latest
          : {
              ...latest,
              resultRef,
              run: {
                ...latest.run,
                state: result.outcome === 'cancelled' ? 'cancelled' : 'settled',
                execution: 'settled',
                reason: null,
              },
            },
      holdSettled ? { batchWithNext: true } : undefined,
    );
    const committed = parseHookExecution(
      this.session.authority.extensionRecord(
        'hook_execution',
        record.hookExecutionId,
      )!.record,
    );
    return this.read<ManagedHookResult>(committed.resultRef!);
  }

  private async lookup(
    record: HookExecution,
    cancel = false,
    budgetMs?: number,
    retrySignal?: AbortSignal,
  ): Promise<HookLookup> {
    // Only a Prompt Hook has no Runtime. It ran inside the Harness that wrote
    // this record; once another one owns the Session, its result can never be
    // saved, so a cancellation may settle it.
    if (record.run.runtime === null)
      return cancel
        ? {
            operationId: record.hookExecutionId,
            state: 'settled',
            result: cancelledResult(),
          }
        : { operationId: record.hookExecutionId, state: 'outcome_unknown' };
    let broker =
      record.runtimeSessionId === this.broker.runtimeSessionId
        ? this.broker
        : this.recoveredBrokers.get(record.runtimeSessionId);
    if (!broker) {
      broker = new HostedWorkspaceBroker(
        this.options,
        this.key,
        record.runtimeSessionId,
      );
      broker.beforeRequest = () => this.session.authority.sendHeldCommits();
      this.recoveredBrokers.set(record.runtimeSessionId, broker);
    }
    const operation: ManagedHookControl = {
      kind: cancel ? 'hook-cancel' : 'hook-status',
      sessionKey: this.key,
      operationId: record.hookExecutionId,
      targetOperationId: record.hookExecutionId,
    };
    try {
      try {
        return await broker.hookControl(operation, budgetMs, retrySignal);
      } catch (cause) {
        if (
          !(cause instanceof HostedWorkspaceBrokerRejection) ||
          cause.code !== 'runtime_session_not_found'
        )
          throw cause;
        broker = await this.executionBroker(record, true);
        return await broker.hookControl(operation, budgetMs, retrySignal);
      }
    } catch (cause) {
      const operationId = record.hookExecutionId;
      if (isRuntimeTerminated(cause))
        return cancel || this.occurrenceSettled(record)
          ? { operationId, state: 'settled', result: cancelledResult() }
          : { operationId, state: 'outcome_unknown' };
      return {
        operationId,
        state: 'outcome_unknown',
        refused: isBrokerContention(cause),
        unanswered: isBrokerOutage(cause),
      };
    }
  }

  private executions(): HookExecution[] {
    return this.session.authority
      .extensionRecordsInDomain('hook_execution')
      .map((entry) => savedExecution(entry.record));
  }

  /**
   * The child executions of an occurrence. Records change only by commit,
   * so the grouping is rebuilt only after one, not for every occurrence a
   * drain inspects.
   */
  private childrenOf(occurrenceId: string): HookExecution[] {
    const sequence = this.session.authority.committedSequence;
    if (this.children?.sequence !== sequence) {
      const byOccurrence = new Map<string, HookExecution[]>();
      for (const entry of this.executions()) {
        if (entry.hookId === '__plan__') continue;
        const siblings = byOccurrence.get(entry.occurrenceId);
        if (siblings) siblings.push(entry);
        else byOccurrence.set(entry.occurrenceId, [entry]);
      }
      this.children = { sequence, byOccurrence };
    }
    return this.children.byOccurrence.get(occurrenceId) ?? [];
  }

  async settleOccurrence(occurrenceId: string): Promise<void> {
    const marker = await this.status(occurrenceId);
    if (
      !marker.resultRef ||
      this.childrenOf(occurrenceId).some(
        (child) =>
          child.run.state === 'recovery_blocked' ||
          (!child.resultRef && child.run.execution !== 'not_started_proven'),
      )
    )
      throw new HostedHookRecoveryRequiredError();
  }

  async status(
    id: string,
    cancel = false,
    drainDeadline?: number,
  ): Promise<HookExecution> {
    const direct = this.session.authority.extensionRecord('hook_execution', id);
    const matches = direct
      ? [parseHookExecution(direct.record)]
      : this.executions().filter(
          (entry) =>
            entry.hookId === '__plan__' &&
            entry.hookExecutionId ===
              hostedHookOccurrenceId(entry.eventName as HookEventName, id),
        );
    if (matches.length !== 1)
      throw new Error('Hook execution does not exist or is ambiguous.');
    let record = matches[0];
    id = record.hookExecutionId;
    const terminal =
      record.resultRef !== null ||
      (record.run.execution === 'not_started_proven' &&
        record.run.state !== 'recovery_blocked');
    if (terminal && record.hookId !== '__plan__') return record;
    if (cancel && !terminal) {
      this.pending.get(id)?.abort.abort();
      if (!record.cancelRequested) {
        await this.commit('hook_execution', id, (latest) =>
          latest.resultRef || latest.run.state === 'cancelled'
            ? latest
            : { ...latest, cancelRequested: true },
        );
        record = parseHookExecution(
          this.session.authority.extensionRecord('hook_execution', id)!.record,
        );
        if (record.resultRef && record.hookId !== '__plan__') return record;
      }
    }
    if (record.hookId === '__plan__') {
      const children = this.childrenOf(id);
      if (cancel || record.cancelRequested) {
        const settled = await Promise.all(
          children.map((child) =>
            this.status(child.hookExecutionId, true, drainDeadline),
          ),
        );
        if (
          !terminal &&
          !this.occurrences.has(id) &&
          settled.every(
            (child) =>
              child.resultRef || child.run.execution === 'not_started_proven',
          )
        ) {
          record = {
            ...record,
            resultRef:
              record.run.execution === 'intent'
                ? null
                : await this.publish('managed-hook-result', {
                    output: cancelledResult().output,
                  }),
            run: {
              ...record.run,
              state: 'cancelled',
              execution:
                record.run.execution === 'intent'
                  ? 'not_started_proven'
                  : 'settled',
              reason: null,
            },
          };
          await this.commit('hook_execution', id, record);
        }
      }
      if (!record.cancelRequested && !cancel && !this.occurrences.has(id)) {
        await Promise.all(
          children.map((child) => this.status(child.hookExecutionId)),
        );
        if (!terminal) return this.settleSavedMarker(record);
      }
      return record;
    }
    if (record.run.execution === 'not_started_proven') {
      if (cancel) {
        record = {
          ...record,
          run: { ...record.run, state: 'cancelled', reason: null },
        };
        await this.commit('hook_execution', id, record);
      }
      return record;
    }
    if (record.run.execution === 'intent') {
      if (record.cancelRequested && !this.pending.has(id)) {
        record = {
          ...record,
          run: {
            ...record.run,
            state: 'cancelled',
            execution: 'not_started_proven',
          },
        };
        await this.commit('hook_execution', id, record);
      }
      return record;
    }
    let response = await this.lookup(record, cancel || record.cancelRequested);
    // The background poller can be fenced when lifecycle admission closes.
    // Continue observing a cancellation the original Runtime says is running.
    while (
      response.state === 'running' &&
      drainDeadline !== undefined &&
      Date.now() < drainDeadline
    ) {
      await delay(100);
      response = await this.lookup(record);
    }
    if (
      response.state === 'settled' &&
      response.result &&
      !this.pending.has(id)
    )
      await this.settleExecution(record, response.result);
    else if (!this.pending.has(id) && response.state !== 'running') {
      const unavailable = executionUnavailable(response);
      // The cancelled dispatch can settle as never started during the lookup.
      await this.commit('hook_execution', id, (latest) =>
        latest.resultRef || latest.run.execution === 'not_started_proven'
          ? latest
          : {
              ...latest,
              run: {
                ...latest.run,
                state: 'recovery_blocked',
                execution: unavailable
                  ? 'not_started_proven'
                  : 'outcome_unknown',
                reason: unavailable ? 'handler_unavailable' : 'outcome_unknown',
              },
            },
      );
    }
    return parseHookExecution(
      this.session.authority.extensionRecord('hook_execution', id)!.record,
    );
  }

  private async settleSavedMarker(
    record: HookExecution,
  ): Promise<HookExecution> {
    const plan = await this.read<HookPlan>(record.planRef);
    const results: HookExecutionResult[] = [];
    const event = record.eventName as HookEventName;
    const planInput = await readHostedHookPlanInput(
      this.session.resources,
      plan,
    );
    let effectiveInput: HookInput = planInput;
    let inputLimitExceeded = plan.refusedInputDigest !== undefined;
    const readSettledChild = async (
      index: number,
      hook: ManagedHookDescriptor,
    ): Promise<HookExecutionResult | null> => {
      const id = `hook-${digest([record.occurrenceId, index + 1])}`;
      const saved = this.session.authority.extensionRecord(
        'hook_execution',
        id,
      );
      if (!saved) return null;
      const child = parseHookExecution(saved.record);
      if (
        !child.resultRef &&
        !(
          child.run.state === 'cancelled' &&
          child.run.execution === 'not_started_proven'
        )
      )
        return null;
      const result = child.resultRef
        ? await this.read<ManagedHookResult>(child.resultRef)
        : cancelledResult();
      return hookExecutionResult(result, hook, event);
    };
    if (plan.sequentialScope === 'group') {
      const { parallel, sequentialGroups } = partitionHostedPlanHooks(
        plan.hooks,
      );
      const reservedBytes =
        sequentialGroups.length > 0
          ? await this.messagesByteLength(plan.messagesRef)
          : 0;
      const orderedResults: Array<HookExecutionResult | undefined> = new Array(
        plan.hooks.length,
      );
      for (const { hook, index } of parallel) {
        const execution = await readSettledChild(index, hook);
        if (!execution) return record;
        orderedResults[index] = execution;
      }
      let firstGroupInput: HookInput | undefined;
      let refusalInput: HookInput | undefined;
      for (const group of sequentialGroups) {
        let groupInput: HookInput = { ...structuredClone(planInput) };
        for (const { hook, index } of group) {
          if (exceedsHookInputBudget(groupInput, reservedBytes)) {
            inputLimitExceeded = true;
            break;
          }
          const execution = await readSettledChild(index, hook);
          if (!execution) return record;
          orderedResults[index] = execution;
          groupInput = sequentialInput(groupInput, execution, event);
          if (malformedShellInput(groupInput, event)) {
            refusalInput ??= groupInput;
            break;
          }
        }
        firstGroupInput ??= groupInput;
      }
      for (const result of orderedResults) {
        if (result) results.push(result);
      }
      effectiveInput = refusalInput ?? firstGroupInput ?? planInput;
    } else {
      const reservedBytes = plan.sequential
        ? await this.messagesByteLength(plan.messagesRef)
        : 0;
      for (const [index, hook] of plan.hooks.entries()) {
        if (
          plan.sequential &&
          exceedsHookInputBudget(effectiveInput, reservedBytes)
        ) {
          inputLimitExceeded = true;
          break;
        }
        const execution = await readSettledChild(index, hook);
        if (!execution) return record;
        results.push(execution);
        if (plan.sequential) {
          effectiveInput = sequentialInput(effectiveInput, execution, event);
          if (malformedShellInput(effectiveInput, event)) break;
        }
      }
    }
    if (record.run.execution === 'intent') {
      await this.commit('hook_execution', record.hookExecutionId, (latest) =>
        latest.run.execution === 'intent'
          ? {
              ...latest,
              run: {
                ...latest.run,
                state: 'running',
                execution: 'dispatch_started',
              },
            }
          : latest,
      );
    }
    const output = inputLimitExceeded
      ? byteLimitOutput(event)
      : shellRefusalOutput(
          this.aggregateOutput(results, event),
          effectiveInput,
          event,
        );
    const resultRef = await this.publish('managed-hook-result', {
      ...(output ? { output } : {}),
    });
    await this.commit('hook_execution', record.hookExecutionId, (latest) =>
      latest.resultRef || latest.run.execution === 'not_started_proven'
        ? latest
        : {
            ...latest,
            resultRef,
            run: {
              ...latest.run,
              state: 'settled',
              execution: 'settled',
              reason: null,
            },
          },
    );
    return parseHookExecution(
      this.session.authority.extensionRecord(
        'hook_execution',
        record.hookExecutionId,
      )!.record,
    );
  }

  private aggregateOutput(
    results: HookExecutionResult[],
    event: HookEventName,
  ): HookOutput | undefined {
    const output = this.aggregator.aggregateResults(results, event).finalOutput;
    return exceedsHookResourceLimit({ output })
      ? byteLimitOutput(event)
      : output;
  }

  private async readOccurrenceOutput(
    occurrenceId: string,
    resultRef: ManagedSessionDurableRef,
    commandOrdinals: readonly number[],
  ): Promise<HookOutput | undefined> {
    const { output } = await this.read<{ output?: HookOutput }>(resultRef);
    if (
      commandOrdinals.length === 0 ||
      output?.continue !== false ||
      output?.decision === 'block' ||
      output?.decision === 'deny'
    )
      return output;

    // Older aggregate results lack the decision for a command's exit 2.
    // A detached command can settle after the Stop decision was committed.
    for (const child of this.childrenOf(occurrenceId)) {
      if (!child.resultRef || !commandOrdinals.includes(child.ordinal))
        continue;
      const receipt = await this.read<ManagedHookResult>(child.resultRef);
      if (isLegacyCommandStopBlock(receipt))
        return { ...output, decision: 'deny' };
    }
    return output;
  }

  async drain(
    excludedOccurrences: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const prior = () =>
      this.executions().filter(
        (record) =>
          !excludedOccurrences.has(record.hookExecutionId) &&
          !excludedOccurrences.has(record.occurrenceId),
      );
    for (const record of prior()) {
      if (!record.resultRef) await this.status(record.hookExecutionId, true);
    }
    await Promise.allSettled(
      [...this.pending.values()].map((pending) => pending.result),
    );
    await Promise.allSettled(
      [...this.occurrences.values()].map((occurrence) => occurrence.result),
    );
    const drainDeadline = Date.now() + HOOK_DRAIN_POLL_WINDOW_MS;
    for (const record of prior()) {
      const latest = await this.status(
        record.hookExecutionId,
        true,
        drainDeadline,
      );
      if (!latest.resultRef && latest.run.execution !== 'not_started_proven')
        throw new HostedHookRecoveryRequiredError();
    }
  }

  async close(
    opts: { terminal?: boolean; detach?: boolean } = {},
  ): Promise<void> {
    // A detach keeps the deterministic owner re-acquirable (R13-1).
    // Public close/delete opt into terminal release after lifecycle effects;
    // applying it to a detach would fence every later same-revision load.
    const terminal = opts.terminal ?? false;
    await this.drain();
    // The close is the drain arm. A Hook-configured Shell turn shares this
    // broker and its `finish()` skips the release, so a background run that
    // outlives the turn holds this Runtime, and a routine release here
    // would refuse `runtime_session_held` and fail the Session's close
    // before its own drain ever runs (#13856).
    await this.releaseEarlierOwners(true);
    // A recovered earlier owner goes through the same absorbing release as
    // any other: its hold fence is recorded, not thrown, so one refused
    // release neither escapes close() as a raw Broker refusal nor strands
    // every owner behind it in the map.
    for (const id of [...this.recoveredBrokers.keys()])
      await this.releaseOwner(id, true);
    this.recoveredBrokers.clear();
    // The clear above empties the state a DELETE retry would release from,
    // so the recorded fences are retried before they are named: without this
    // pass the next close finds no recovered broker and throws off the
    // still-fenced owner again without attempting any release. The retry
    // absorbs every per-id refusal, so a fence it cannot clear is still
    // named by the check below.
    await this.retryFencedOwners();
    // An earlier owner still fenced keeps its Runtime owner attached, so a
    // DELETE that answered 204 here would drop the only state that could ever
    // retry that release. The check sits below the loop and the retry: a
    // fence recorded by either must still be named. Report recovery required
    // before releasing the Session's own owner: the Session stays attached
    // with it, so a later turn can still run and retry the fenced release.
    if (this.fencedOwners.size > 0) throw new HostedHookRecoveryRequiredError();
    // A DELETE must terminally release the deterministic owner even when this
    // instance never acquired it (R15-4): a reload builds a fresh instance whose
    // mountHeld stays false until a Hook turn acquires, so keying the terminal
    // arm off the transient mount hold alone would orphan the owner on every
    // load -> detach -> reload -> delete cycle. broker.release() resolves stored
    // rows and needs no prior acquisition.
    const drainForDetach = opts.detach === true && this.detachDrainOwed;
    if (
      this.ownsBroker &&
      (this.mountHeld ||
        drainForDetach ||
        (terminal && this.deterministicOwner))
    ) {
      if (!terminal && this.deterministicOwner) {
        // R13-1: a detach hands the mount back but keeps the deterministic
        // config-scoped owner re-acquirable. A terminal release here would
        // persist a RELEASED tombstone under the id the next load recomputes
        // from (sessionKey, configRevision), and acquireNewSession refuses any
        // non-ACQUIRING row, so every Hook after the reload would fail. The
        // mount is the scarce shared resource; releasing it lets other
        // Sessions acquire while this owner's row stays re-acquirable.
        const claim = this.broker.mountClaim();
        if (drainForDetach && claim === undefined)
          throw new HostedHookRecoveryRequiredError();
        if (claim !== undefined) {
          let operation = drainForDetach
            ? 'background drain'
            : 'mount handback';
          try {
            if (drainForDetach) await this.broker.drain(claim);
            operation = 'mount handback';
            await this.broker.releaseMount(claim);
          } catch (cause) {
            // Keep the Session attached and retryable until the Broker confirms
            // the drain and handback, including when a response is lost.
            if (!drainForDetach && !fencedMountHandback(cause)) throw cause;
            writeStderrLineSafe(
              `qwen serve: Hook owner ${operation} could not be confirmed: ${
                this.broker.runtimeSessionId
              } ${
                cause instanceof HostedWorkspaceBrokerRejection
                  ? `${cause.status} ${cause.code}`
                  : String(cause)
              }`,
            );
            throw new HostedHookRecoveryRequiredError();
          }
        }
        if (drainForDetach) this.detachDrainOwed = false;
        this.acquired = false;
        return;
      }
      try {
        await this.broker.release({ drain: true });
      } catch (cause) {
        // A DELETE of a never-acquired deterministic owner can answer 404 (no
        // stored row exists) or, after a Broker restart, 503 reconciliation-
        // required. Both are benign for an un-acquired owner: book it released
        // exactly as releaseOwner does, instead of letting the refusal escape
        // close() and wedge the session undeletable (R17-1). An acquired mount
        // keeps the strict behavior — a missing row there is not routine. The
        // release itself still runs, so a stored ACQUIRING row of a reloaded
        // instance is terminally released as before (R15-4).
        const rejection =
          cause instanceof HostedWorkspaceBrokerRejection ? cause : undefined;
        if (
          !this.mountHeld &&
          rejection !== undefined &&
          ((rejection.status === 404 &&
            rejection.code === 'runtime_session_not_found') ||
            (rejection.status === 503 &&
              rejection.code === 'runtime_reconciliation_required'))
        ) {
          debugLogger.debug(
            `qwen serve: Hook owner terminal release ${rejection.status} ${rejection.code} (owner un-acquired, booked released): ${this.broker.runtimeSessionId}`,
          );
          this.acquired = false;
          return;
        }
        // A Runtime that settled an abandoned module evaluation as cancelled
        // lets drain() pass while the evaluation still runs, so this release
        // can be hold-fenced. Name that condition instead of letting a bare
        // Broker refusal reach the route.
        if (!holdFencedRelease(cause)) throw cause;
        writeStderrLineSafe(
          `qwen serve: Hook owner release held by unfinished work: ${
            this.broker.runtimeSessionId
          } ${
            cause instanceof HostedWorkspaceBrokerRejection
              ? `${cause.status} ${cause.code}`
              : String(cause)
          }`,
        );
        throw new HostedHookRecoveryRequiredError();
      }
      this.acquired = false;
    }
  }

  private definition(pin: ManagedHookCatalogPin) {
    return {
      definitionId: pin.catalogId,
      definitionRevision: pin.catalogRevision,
      definitionDigest: pin.definitionDigest,
    };
  }
  private run(id: string, pin: ManagedHookCatalogPin): ExtensionRun {
    return {
      state: 'admitted',
      execution: 'intent',
      effectId: id,
      executionCallId: null,
      dispatchId: null,
      deliveryId: null,
      delivery: null,
      definition: this.definition(pin),
      reason: null,
      runtime: null,
    };
  }
  private publish(kind: string, value: unknown) {
    return this.session.resources.publish(
      kind,
      Buffer.from(JSON.stringify(value)),
    );
  }
  private async publishChunked(
    bytes: Buffer,
    inlineKind: string,
    partKind: string,
    chunksKind: string,
  ): Promise<ManagedSessionDurableRef> {
    if (bytes.length <= HOOK_RESOURCE_LIMIT_BYTES)
      return this.session.resources.publish(inlineKind, bytes);
    const parts: ManagedSessionDurableRef[] = [];
    for (
      let offset = 0;
      offset < bytes.length;
      offset += HOOK_RESOURCE_LIMIT_BYTES
    )
      parts.push(
        await this.session.resources.publish(
          partKind,
          bytes.subarray(offset, offset + HOOK_RESOURCE_LIMIT_BYTES),
        ),
      );
    return this.publish(chunksKind, { parts });
  }
  private publishHookInput(bytes: Buffer): Promise<ManagedSessionDurableRef> {
    return this.publishChunked(
      bytes,
      MANAGED_HOOK_INPUT_KIND,
      MANAGED_HOOK_INPUT_PART_KIND,
      MANAGED_HOOK_INPUT_CHUNKS_KIND,
    );
  }
  private async messagesByteLength(
    ref: ManagedSessionDurableRef | undefined,
  ): Promise<number> {
    if (!ref) return 0;
    if (ref.kind !== 'managed-hook-message-chunks') return ref.byteLength;
    const { parts } = await this.read<{ parts: ManagedSessionDurableRef[] }>(
      ref,
    );
    return parts.reduce((total, part) => total + part.byteLength, 0);
  }
  private publishMessages(bytes: Buffer): Promise<ManagedSessionDurableRef> {
    return this.publishChunked(
      bytes,
      'managed-hook-messages',
      'managed-hook-message-part',
      'managed-hook-message-chunks',
    );
  }
  private async readMessages(ref: ManagedSessionDurableRef): Promise<unknown> {
    if (ref.kind !== 'managed-hook-message-chunks') return this.read(ref);
    const { parts } = await this.read<{ parts: ManagedSessionDurableRef[] }>(
      ref,
    );
    const buffers = [];
    for (const part of parts)
      buffers.push(await this.session.resources.read(part));
    return JSON.parse(Buffer.concat(buffers).toString('utf8')) as unknown;
  }
  private async read<T>(ref: ManagedSessionDurableRef): Promise<T> {
    return JSON.parse(
      (await this.session.resources.read(ref)).toString('utf8'),
    ) as T;
  }
  private commit(
    domain: 'hook_registration' | 'hook_execution',
    id: string,
    record:
      | HookRegistration
      | HookExecution
      | ((previous: HookExecution) => HookExecution),
    options?: { readonly batchWithNext?: boolean },
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const previous = this.session.authority.extensionRecord(domain, id);
      let next =
        typeof record === 'function'
          ? record(parseHookExecution(previous!.record))
          : record;
      if (
        domain === 'hook_execution' &&
        previous &&
        parseHookExecution(previous.record).cancelRequested &&
        'cancelRequested' in next
      )
        next = { ...next, cancelRequested: true };
      if (previous && isDeepStrictEqual(previous.record, next)) return;
      await this.session.authority.commitExtensionRecord(
        {
          operation: HOOK_COMMIT_OPERATION,
          commandId: previous ? `${id}:${previous.revision + 1}` : id,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        { domain, record: next },
        { class: 'trusted_entry' },
        options?.batchWithNext ? { batchWithNext: true } : undefined,
      );
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
