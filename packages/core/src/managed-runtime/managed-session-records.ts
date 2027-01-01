/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
} from '../utils/managed-session-format.js';
export {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
} from '../utils/managed-session-format.js';

import { createHash } from 'node:crypto';
import { parseBranchCheckpointPayload } from '../services/branch-points.js';
import type { ChatRecord } from '../services/chatRecordingService.js';

import {
  containsControlCharacters,
  stripAnsiAndControl,
} from '../utils/textUtils.js';
import { validateTranscriptRecord } from '../utils/transcript-records.js';

export type ManagedSessionJsonValue =
  | null
  | boolean
  | number
  | string
  | ManagedSessionJsonValue[]
  | { [key: string]: ManagedSessionJsonValue };

export const MANAGED_SESSION_FORMAT_VERSION = 1;
export const MANAGED_SESSION_READER_CAPABILITY = 'managed-session/3';

const MANAGED_SESSION_DOMAIN_RECORD_VERSION = 1;
const MAX_ERROR_VALUE_LENGTH = 4096;

export const MANAGED_SESSION_HEADER_SUBTYPE = 'managed_session_header_v1';
export const MANAGED_SESSION_EVENT_SUBTYPE = 'managed_session_event_v1';
export const MANAGED_SESSION_COMMIT_SUBTYPE = 'managed_session_commit_v1';

export const MANAGED_SESSION_EVENT_KINDS = [
  'input.accepted',
  'wake.requested',
  'activation.changed',
  'model.attempt',
  'message.committed',
  'tool.intent',
  'action.changed',
  'tool.receipt',
  'tool.measured',
  'checkpoint.committed',
  'context.compacted',
  'cancel.requested',
  'turn.settled',
  'config.bound',
  'lifecycle.changed',
  'domain.committed',
  'message.delta',
  'message.retracted',
  'operation.replayed',
  'hosted.batch.planned',
  'hosted.cleanup',
] as const;

export type ManagedSessionEventKind =
  (typeof MANAGED_SESSION_EVENT_KINDS)[number];

/**
 * Closed v1 domain index. A name being parseable never means the capability is
 * implemented or admitted; enablement is decided per capability.
 */
export const MANAGED_SESSION_DOMAINS = [
  'config_install',
  'workspace_initialization',
  'skill_activation',
  'mcp_configuration',
  'mcp_operation',
  'hook_registration',
  'hook_execution',
  'tool_stage',
  'resource',
  'publication',
  'workspace_operation',
  'history_rewind',
  'history_copy',
  'history_maintenance',
  'channel_route',
  'channel_delivery',
  'schedule',
  'automation_run',
  'child_run',
  'child_acceptance',
  'memory_job',
  'monitor_run',
  'goal_state',
  'todo_state',
  'rules_state',
  'plan_mode',
  'team_state',
  'team_task',
  'team_message',
  'team_plan',
  'session_message',
  'session_command',
  'session_metadata',
  'file_history',
  'session_source',
  'hosted_harness_release',
] as const;

export type ManagedSessionDomain = (typeof MANAGED_SESSION_DOMAINS)[number];

/**
 * The domains a caller may actually submit today. The registry above is the
 * closed v1 name space; recognising a name never means the capability is
 * implemented or admitted, so submission is gated separately.
 */
export const MANAGED_SESSION_ENABLED_DOMAINS: readonly ManagedSessionDomain[] =
  [
    'tool_stage',
    'config_install',
    'skill_activation',
    'goal_state',
    'todo_state',
    'rules_state',
    'session_metadata',
    'file_history',
    'session_source',
    'mcp_configuration',
    'mcp_operation',
    'hook_registration',
    'hook_execution',
    'history_maintenance',
    'schedule',
    'automation_run',
    'child_acceptance',
    'channel_route',
    'channel_delivery',
    // H4d-b: produced by send_message and the control plane's relay.
    'session_message',
    // H4e-b1: a lead's team and its task board.
    'team_state',
    'team_task',
    // H4e-b3: produced by member board tools and the control plane's relay.
    'session_command',
    // H3 (#13856): the Monitor runtime, enabled after its physical
    // acceptance pass; the hold semantics land with the gate.
    'monitor_run',
  ];

/**
 * The Schedule target modes a Session may actually commit today (H6b).
 * `schedule` and `automation_run` are enabled as domains, but a definition
 * names the mode its runs execute in, and the authority admits a definition
 * revision only for a mode listed here — every revision, not only the
 * first, because the mode is not a fixed key of the chain; runs bind to a
 * committed definition, so they are gated with it. `per_run` joins when
 * the H4 child Session pipeline carries it. The Java store validates both
 * bodies since H6a and deploys before any writer, keeping the server-first
 * order.
 */
export const MANAGED_SESSION_ENABLED_SCHEDULE_SESSION_MODES = Object.freeze([
  'persistent',
] as const);

/**
 * The Schedule mode gate. This stands beside {@link
 * assertManagedSessionDomainEnabled} for the two automation domains:
 * enablement is decided per target mode, and the definition names the mode.
 */
export function assertManagedSessionScheduleSessionModeEnabled(
  sessionMode: string,
): void {
  if (
    !(
      MANAGED_SESSION_ENABLED_SCHEDULE_SESSION_MODES as readonly string[]
    ).includes(sessionMode)
  ) {
    throw new ManagedSessionModeGateError(sessionMode);
  }
}

/**
 * The `child_run` body kinds a caller may actually submit today.
 * `child_run` carries four capabilities with independent enablement gates
 * — H3's background Shell, H4's child agent, H4's workflow and #22906's
 * delegation — so it never joins the plain enabled list as a whole. H4b
 * admitted `child_agent`; the shell kind joined once H3's hold semantics and
 * physical acceptance landed (#13856); the workflow and delegation kinds
 * joined with their runtime slices (#13803, #22906). The
 * kind gate fires on every `child_run` revision commitment, so a kind joins
 * this list only together with the runtime whose verbs commit its later
 * revisions (relay, cascade, funnel). The Java store validates every kind
 * ahead of any writer, keeping the server-first order H1/H2 used.
 */
export const MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS = Object.freeze([
  'child_agent',
  'shell',
  'workflow',
  'session_delegation',
] as const);

/**
 * The input sources a child run's completion notification carries: every
 * kind of the gate above that returns a result. A background `shell` run
 * never posts an acceptance notification, so it stays off this list.
 * Consumers spread this constant instead of re-listing the kinds by hand.
 */
export const CHILD_NOTIFICATION_SOURCES = Object.freeze([
  'child_agent',
  'workflow',
  'session_delegation',
] as const);

/** True when an input's source names a run that returns an accepted result. */
export function isChildNotificationSource(source: unknown): boolean {
  return (
    typeof source === 'string' &&
    (CHILD_NOTIFICATION_SOURCES as readonly string[]).includes(source)
  );
}
export function assertManagedSessionChildRunKindEnabled(kind: string): void {
  if (
    !(MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS as readonly string[]).includes(
      kind,
    )
  ) {
    throw new ManagedSessionRecordError(
      `domain child_run kind ${kind} is registered but not enabled for submission.`,
    );
  }
}

/**
 * Whether a child Session run may continue a completed one (H4d). Both
 * languages validate continuations and the rules they obey; H4d-b's relay
 * revives a continuation with its chain's history, so submission is open.
 */
export const MANAGED_SESSION_CHILD_CONTINUATIONS_ENABLED = true;

/**
 * The continuation gate. This stands beside {@link
 * assertManagedSessionChildRunKindEnabled}: a continuation is a `child_run`
 * of an enabled kind, so the kind gate alone would admit it.
 */
export function assertManagedSessionChildContinuationEnabled(): void {
  if (!MANAGED_SESSION_CHILD_CONTINUATIONS_ENABLED) {
    throw new ManagedSessionRecordError(
      'child_run continuations are registered but not enabled for submission.',
    );
  }
}

/**
 * The channel adapters whose routes a Session may actually commit today
 * (H5b/H5c). `channel_route` and `channel_delivery` are enabled as domains,
 * but a route's committed policy names the adapter that produced it, and
 * the authority admits a first route revision only for an adapter listed
 * here; deliveries bind to a committed route, so they are gated with it.
 * The Java store validates both bodies since H5a and deploys before any
 * writer, keeping the server-first order H1/H2 used.
 */
export const MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS = Object.freeze([
  'email',
  'dingtalk',
  'github',
  'wecom',
  'feishu',
  'weixin',
  'qq',
  'aone',
  'msteams',
  'gitlab',
  'dws',
  'telegram',
] as const);

/**
 * The channel adapter gate. This stands beside {@link
 * assertManagedSessionDomainEnabled} for the two channel domains: enablement
 * is decided per adapter, and the route policy names the adapter.
 */
export function assertManagedSessionChannelAdapterEnabled(
  adapter: string,
): void {
  if (
    !(MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS as readonly string[]).includes(
      adapter,
    )
  ) {
    throw new ManagedSessionRecordError(
      `channel adapter ${adapter} is not enabled for submission.`,
    );
  }
}

/**
 * The enabled domains whose records commit through the envelope path
 * (`commitDomainRecord`), so they have no Stage H body. A slice that
 * defines a body for one of them must move that domain's commits to
 * `commitExtensionRecord` in the same change and remove its name from this
 * list; the bodies module refuses to load over a name left here.
 */
export const MANAGED_SESSION_ENVELOPE_DOMAINS: readonly ManagedSessionDomain[] =
  [
    'config_install',
    'skill_activation',
    'goal_state',
    'todo_state',
    'rules_state',
    'session_metadata',
    'file_history',
    'session_source',
  ];

export function assertManagedSessionDomainEnabled(
  domain: ManagedSessionDomain,
): void {
  if (!MANAGED_SESSION_ENABLED_DOMAINS.includes(domain)) {
    throw new ManagedSessionRecordError(
      `domain ${domain} is registered but not enabled for submission.`,
    );
  }
}

export const MANAGED_SESSION_ACTOR_CLASSES = [
  'harness',
  'coordinator',
  'trusted_entry',
  'authority',
] as const;

export type ManagedSessionActorClass =
  (typeof MANAGED_SESSION_ACTOR_CLASSES)[number];

export const MANAGED_SESSION_LIFECYCLE_STATES = [
  'idle',
  'active',
  'closing',
  'closed',
  'archived',
  'deleting',
  'deleted',
  'recovery_blocked',
] as const;

export type ManagedSessionLifecycleState =
  (typeof MANAGED_SESSION_LIFECYCLE_STATES)[number];

export const MANAGED_SESSION_ACTION_SOURCES = [
  'tool_call',
  'automation_run',
  'team_plan',
  'user_operation',
] as const;

export type ManagedSessionActionSource =
  (typeof MANAGED_SESSION_ACTION_SOURCES)[number];

const MANAGED_SESSION_ACTION_STATES = [
  'requested',
  'decided',
  'cancelled',
  'expired',
] as const;

type ManagedSessionActionState = (typeof MANAGED_SESSION_ACTION_STATES)[number];

export interface ManagedSessionKey {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
}

export interface ManagedSessionDurableRef {
  readonly resourceId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly byteLength: number;
  readonly digest: string;
}

export type ManagedSessionSubject =
  | {
      readonly type: 'activation';
      readonly scopeId: string;
      readonly activationId: string;
      readonly epoch: number;
    }
  | { readonly type: 'turn'; readonly turnId: string }
  | {
      readonly type: 'hook_operation';
      readonly operationId: string;
      readonly occurrenceId: string;
    };

export interface ManagedSessionEvent {
  readonly v: 1;
  readonly sequence: number;
  readonly eventId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly kind: ManagedSessionEventKind;
  readonly occurredAt: number;
  readonly subject?: ManagedSessionSubject;
  readonly payload: Readonly<Partial<Record<string, ManagedSessionJsonValue>>>;
}

export interface ManagedSessionHeader {
  readonly formatVersion: number;
  readonly minimumReader?: string;
  readonly sessionKey: ManagedSessionKey;
  readonly engine: 'managed';
  readonly definitionRef: ManagedSessionDurableRef;
  readonly rootSnapshotRef: ManagedSessionDurableRef;
  readonly createdBy: string;
  readonly baseTranscriptProof?: ManagedSessionDurableRef;
}

export interface ManagedSessionCommitMarker {
  readonly transactionId: string;
  readonly commandId: string;
  readonly operation: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string;
  readonly previousCommitDigest: string | null;
}

/**
 * The writer died on an earlier append: nothing new will ever commit, so
 * callers must not read this as a retriable or a shape conflict.
 */
export class ManagedSessionWritesStoppedError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_writes_stopped';

  constructor(cause: Error) {
    super(
      `session log writes stopped after an earlier failure: ${cause.message}`,
    );
    this.name = 'ManagedSessionWritesStoppedError';
  }
}

/**
 * An append the journal could not observe: the transaction may or may not have
 * committed. A journal that can prove the answer from its durable head keeps
 * the attempt and answers `settleAppend`; until then the authority must not
 * latch the log dead, because a lapsed writer lease is re-acquirable.
 */
export class ManagedSessionAppendUnsettledError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_append_unsettled';

  constructor(readonly failure: Error) {
    super(`session log append outcome is unknown: ${failure.message}`);
    this.name = 'ManagedSessionAppendUnsettledError';
  }
}

/**
 * Settlement proved another writer owns this append position. Unlike an
 * unknown outcome, this fence is permanent: the Session needs a takeover.
 * It is typed so the Hosted routes classify it as a store-side fence rather
 * than as a request-shape refusal.
 */
export class ManagedSessionJournalFencedError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_journal_fenced';

  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionJournalFencedError';
  }
}

/** A target mode the mode gate has not enabled for submission. */
export class ManagedSessionModeGateError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_mode_disabled';

  constructor(sessionMode: string) {
    super(
      `schedule session mode ${sessionMode} is not enabled for submission.`,
    );
    this.name = 'ManagedSessionModeGateError';
  }
}

/**
 * A durable resource the Store cannot serve intact: absent or failing its
 * recorded kind, schema version, length or digest check.
 */
export class ManagedSessionResourceUnreadableError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_resource_unreadable';

  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionResourceUnreadableError';
  }
}

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

export function safeErrorValue(value: string): string {
  return stripAnsiAndControl(value).slice(0, MAX_ERROR_VALUE_LENGTH);
}

function object(
  value: unknown,
  label: string,
): Record<string, ManagedSessionJsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be a JSON object.`);
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    fail(`${label} must be a plain JSON object.`);
  }
  return value as Record<string, ManagedSessionJsonValue>;
}

interface JsonShape {
  /** Object levels from this object down; a primitive leaf adds none. */
  readonly height: number;
  /** A lower bound on the serialized size of the expanded subtree. */
  readonly bytes: number;
  /** Whether some object below is reached through more than one path. */
  readonly shared: boolean;
}

// A child's label is built only when a check fails. Sanitizing one for every
// key was a large share of the CPU a Hosted restore spends on validation.
type JsonLabel = string | (() => string);

function labelText(label: JsonLabel): string {
  return typeof label === 'string' ? label : label();
}

function assertJsonValue(
  value: unknown,
  label: JsonLabel,
  ancestors = new Set<object>(),
  depth = 1,
  shapes = new Map<object, JsonShape>(),
): asserts value is ManagedSessionJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      fail(`${labelText(label)} numbers must be finite.`);
    return;
  }
  if (typeof value !== 'object') {
    fail(`${labelText(label)} must contain only JSON values.`);
  }
  if (depth > MANAGED_SESSION_LIMITS.maxJsonDepth) {
    fail(
      `${labelText(label)} exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
    );
  }
  if (ancestors.has(value))
    fail(`${labelText(label)} must not contain cycles.`);
  // Sharing references is legal, but the ancestors set is path-scoped, so a
  // shared DAG would be walked once per path — exponentially. Memo the
  // subtree height so each distinct object is walked once per call while
  // the depth bound still accounts for the visiting path.
  const seen = shapes.get(value);
  if (seen !== undefined) {
    if (depth + seen.height - 1 > MANAGED_SESSION_LIMITS.maxJsonDepth) {
      fail(
        `${labelText(label)} exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
      );
    }
    return;
  }

  ancestors.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    const prototype = Object.getPrototypeOf(value) as object | null;
    // The CLI bundle keeps function names, so each named closure created here
    // would cost a defineProperty per object or key. Labels stay anonymous and
    // the child visit lives at module level.
    const shape = { height: 1, bytes: 2, shared: false };
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) {
        fail(`${labelText(label)} must be a plain JSON array.`);
      }
      if (
        keys.length !== value.length + 1 ||
        keys.some(
          (key) =>
            key !== 'length' &&
            (typeof key !== 'string' ||
              !/^(0|[1-9][0-9]*)$/.test(key) ||
              Number(key) >= value.length ||
              !descriptors[key].enumerable ||
              !('value' in descriptors[key])),
        )
      ) {
        fail(`${labelText(label)} must be a dense JSON array.`);
      }
      for (let index = 0; index < value.length; index++) {
        visitJsonChild(
          descriptors[String(index)].value,
          () => `${labelText(label)}[${index}]`,
          0,
          label,
          shape,
          ancestors,
          depth,
          shapes,
        );
      }
      shapes.set(value, shape);
      return;
    }

    if (prototype !== Object.prototype && prototype !== null) {
      fail(`${labelText(label)} objects must be plain JSON objects.`);
    }
    for (const key of keys) {
      if (typeof key !== 'string') {
        fail(`${labelText(label)} objects must not contain symbol keys.`);
      }
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !('value' in descriptor)) {
        fail(
          `${safeErrorValue(`${labelText(label)}.${key}`)} must be an enumerable data property.`,
        );
      }
      visitJsonChild(
        descriptor.value,
        () => safeErrorValue(`${labelText(label)}.${key}`),
        key.length + 3,
        label,
        shape,
        ancestors,
        depth,
        shapes,
      );
    }
    shapes.set(value, shape);
  } finally {
    ancestors.delete(value);
  }
}

// JSON.stringify expands every path of a shared graph, so the expanded size is
// what serialization will cost. A tree never reaches this bound through sharing
// (its size is its own), so only shared subgraphs are held to the largest
// budget any caller serializes into.
function visitJsonChild(
  child: unknown,
  childLabel: JsonLabel,
  keyBytes: number,
  label: JsonLabel,
  shape: { height: number; bytes: number; shared: boolean },
  ancestors: Set<object>,
  depth: number,
  shapes: Map<object, JsonShape>,
): void {
  const isObject = typeof child === 'object' && child !== null;
  const reached = isObject && shapes.has(child);
  assertJsonValue(child, childLabel, ancestors, depth + 1, shapes);
  const childShape = isObject ? shapes.get(child) : undefined;
  shape.height = Math.max(shape.height, (childShape?.height ?? 0) + 1);
  shape.bytes +=
    keyBytes +
    (childShape?.bytes ?? (typeof child === 'string' ? child.length + 2 : 1));
  shape.shared = shape.shared || reached || childShape?.shared === true;
  if (
    shape.shared &&
    shape.bytes > MANAGED_SESSION_LIMITS.maxTransactionBytes
  ) {
    fail(
      `${labelText(label)} expands past ${MANAGED_SESSION_LIMITS.maxTransactionBytes} bytes through shared references.`,
    );
  }
}

function assertNoUnknownKeys(
  input: Record<string, ManagedSessionJsonValue>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      fail(`${label} has the unknown field "${safeErrorValue(key)}".`);
    }
  }
}

export function boundedString(
  value: ManagedSessionJsonValue | undefined,
  label: string,
  maxBytes: number,
): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${label} must be a non-empty string.`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    fail(`${label} exceeds ${maxBytes} UTF-8 bytes.`);
  }
  if (containsControlCharacters(value)) {
    fail(`${label} must not contain control characters.`);
  }
  return value;
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

export function assertManagedSessionStableId(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string {
  const id = boundedString(value, label, MANAGED_SESSION_LIMITS.maxIdBytes);
  // ASCII left after the control-character check is printable, and such text
  // is valid UTF-8 already in NFC.
  if (PRINTABLE_ASCII.test(id)) return id;
  if (Buffer.from(id, 'utf8').toString('utf8') !== id) {
    fail(`${label} must be valid UTF-8 text.`);
  }
  if (id.normalize('NFC') !== id) {
    fail(`${label} must use NFC normalization.`);
  }
  return id;
}

export function assertManagedSessionSequence(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be a non-negative safe integer.`);
  }
  if (value === Number.MAX_SAFE_INTEGER) {
    fail(`${label} reached the maximum safe integer and cannot advance.`);
  }
  return value;
}

export function assertManagedSessionTime(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be UTC Unix milliseconds as a safe integer.`);
  }
  if (value > MANAGED_SESSION_LIMITS.maxTimeMs) {
    fail(`${label} exceeds the maximum UTC Unix millisecond value.`);
  }
  return value;
}

export function assertManagedSessionDigest(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    fail(`${label} must be a lowercase SHA-256 hex digest.`);
  }
  return value;
}

export function assertManagedSessionKey(
  value: ManagedSessionJsonValue | undefined,
  label = 'sessionKey',
): ManagedSessionKey {
  const record = object(value, label);
  assertNoUnknownKeys(record, ['tenantId', 'workspaceId', 'sessionId'], label);
  return {
    tenantId: assertManagedSessionStableId(
      record['tenantId'],
      `${label}.tenantId`,
    ),
    workspaceId: assertManagedSessionStableId(
      record['workspaceId'],
      `${label}.workspaceId`,
    ),
    sessionId: assertManagedSessionStableId(
      record['sessionId'],
      `${label}.sessionId`,
    ),
  };
}

export function managedSessionKeysEqual(
  left: ManagedSessionKey,
  right: ManagedSessionKey,
): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.workspaceId === right.workspaceId &&
    left.sessionId === right.sessionId
  );
}

/** Whether two references name the same resource with the same identity. */
export function managedSessionDurableRefsEqual(
  left: ManagedSessionDurableRef,
  right: ManagedSessionDurableRef,
): boolean {
  return (
    left.resourceId === right.resourceId &&
    left.kind === right.kind &&
    left.schemaVersion === right.schemaVersion &&
    left.byteLength === right.byteLength &&
    left.digest === right.digest
  );
}

export function assertManagedSessionDurableRef(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): ManagedSessionDurableRef {
  const record = object(value, label);
  assertNoUnknownKeys(
    record,
    ['resourceId', 'kind', 'schemaVersion', 'byteLength', 'digest'],
    label,
  );
  return {
    resourceId: assertManagedSessionStableId(
      record['resourceId'],
      `${label}.resourceId`,
    ),
    kind: assertManagedSessionStableId(record['kind'], `${label}.kind`),
    schemaVersion: assertManagedSessionSequence(
      record['schemaVersion'],
      `${label}.schemaVersion`,
    ),
    byteLength: assertManagedSessionSequence(
      record['byteLength'],
      `${label}.byteLength`,
    ),
    digest: assertManagedSessionDigest(record['digest'], `${label}.digest`),
  };
}

export function assertManagedBranchRecord(
  value: unknown,
  sessionKey: ManagedSessionKey,
  recordId: string,
): ChatRecord {
  const record = object(value, 'branch record');
  if (
    record['type'] !== 'system' ||
    record['subtype'] !== 'branch_checkpoint' ||
    record['uuid'] !== recordId ||
    record['sessionId'] !== sessionKey.sessionId ||
    typeof record['timestamp'] !== 'string' ||
    !Number.isFinite(Date.parse(record['timestamp'])) ||
    typeof record['cwd'] !== 'string' ||
    typeof record['version'] !== 'string' ||
    (record['parentUuid'] !== null &&
      (typeof record['parentUuid'] !== 'string' ||
        record['parentUuid'].length === 0)) ||
    parseBranchCheckpointPayload(
      record['systemPayload'] as unknown as ChatRecord['systemPayload'],
    ) === undefined
  ) {
    fail('branch record does not match its committed identity or v1 payload.');
  }
  return record as unknown as ChatRecord;
}

function assertSubject(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): ManagedSessionSubject {
  const record = object(value, label);
  const type = record['type'];
  if (type === 'activation') {
    assertNoUnknownKeys(
      record,
      ['type', 'scopeId', 'activationId', 'epoch'],
      label,
    );
    return {
      type: 'activation',
      scopeId: assertManagedSessionStableId(
        record['scopeId'],
        `${label}.scopeId`,
      ),
      activationId: assertManagedSessionStableId(
        record['activationId'],
        `${label}.activationId`,
      ),
      epoch: assertManagedSessionSequence(record['epoch'], `${label}.epoch`),
    };
  }
  if (type === 'turn') {
    assertNoUnknownKeys(record, ['type', 'turnId'], label);
    return {
      type: 'turn',
      turnId: assertManagedSessionStableId(record['turnId'], `${label}.turnId`),
    };
  }
  if (type === 'hook_operation') {
    assertNoUnknownKeys(record, ['type', 'operationId', 'occurrenceId'], label);
    return {
      type: 'hook_operation',
      operationId: assertManagedSessionStableId(
        record['operationId'],
        `${label}.operationId`,
      ),
      occurrenceId: assertManagedSessionStableId(
        record['occurrenceId'],
        `${label}.occurrenceId`,
      ),
    };
  }
  return fail(`${label}.type must be activation, turn or hook_operation.`);
}

function subjectsEqual(
  left: ManagedSessionSubject,
  right: ManagedSessionSubject,
): boolean {
  if (left.type !== right.type) return false;
  switch (left.type) {
    case 'activation': {
      const other = right as Extract<
        ManagedSessionSubject,
        { type: 'activation' }
      >;
      return (
        left.scopeId === other.scopeId &&
        left.activationId === other.activationId &&
        left.epoch === other.epoch
      );
    }
    case 'turn': {
      const other = right as Extract<ManagedSessionSubject, { type: 'turn' }>;
      return left.turnId === other.turnId;
    }
    case 'hook_operation': {
      const other = right as Extract<
        ManagedSessionSubject,
        { type: 'hook_operation' }
      >;
      return (
        left.operationId === other.operationId &&
        left.occurrenceId === other.occurrenceId
      );
    }
    default: {
      const exhaustive: never = left;
      return exhaustive;
    }
  }
}

type FieldKind =
  | 'id'
  | 'idOrNull'
  | 'ids'
  | 'sequence'
  | 'sequenceOrNull'
  | 'timeOrNull'
  | 'ref'
  | 'refOrNull'
  | 'refs'
  | 'text'
  | 'textOrNull'
  | 'rawText'
  | 'subject'
  | 'json';

interface PayloadSchema {
  readonly fields: Readonly<Record<string, FieldKind>>;
  readonly optional?: readonly string[];
}

const EVENT_SCHEMAS: Readonly<Record<ManagedSessionEventKind, PayloadSchema>> =
  {
    'input.accepted': {
      fields: {
        inputId: 'id',
        turnId: 'id',
        source: 'text',
        contentRef: 'ref',
        deadline: 'timeOrNull',
        admissionRef: 'ref',
        notBefore: 'timeOrNull',
      },
      optional: ['notBefore'],
    },
    'wake.requested': {
      fields: {
        wakeId: 'id',
        reason: 'text',
        subject: 'subject',
        sourceEventId: 'id',
        requiredSequence: 'sequence',
      },
    },
    'activation.changed': {
      fields: {
        activationId: 'id',
        epoch: 'sequence',
        workerId: 'id',
        subject: 'subject',
        phase: 'text',
        leaseDurationMs: 'sequenceOrNull',
        expiresAt: 'timeOrNull',
        installRef: 'refOrNull',
        boundaryRef: 'refOrNull',
        renewalSeq: 'sequence',
      },
      optional: ['renewalSeq'],
    },
    'model.attempt': {
      fields: {
        attemptId: 'id',
        routeRef: 'ref',
        inputCheckpointRef: 'refOrNull',
        state: 'text',
        usageRef: 'refOrNull',
        recoveryRef: 'ref',
      },
      optional: ['recoveryRef'],
    },
    'message.committed': {
      fields: {
        messageId: 'id',
        role: 'text',
        contentRef: 'ref',
        modelAttemptId: 'idOrNull',
        parentMessageId: 'idOrNull',
        diagnosticsRef: 'ref',
      },
      optional: ['modelAttemptId', 'diagnosticsRef'],
    },
    'tool.intent': {
      fields: {
        executionCallId: 'id',
        batchId: 'id',
        ordinal: 'sequence',
        toolDefinitionRef: 'ref',
        argsRef: 'ref',
        outcomeSource: 'text',
        diagnosticsRef: 'ref',
      },
      optional: ['diagnosticsRef'],
    },
    'message.delta': {
      fields: {
        messageId: 'id',
        turnId: 'id',
        role: 'text',
        text: 'rawText',
      },
    },
    // A published message whose deltas a restarted model attempt replaces
    // (#13319). `fromSequence` is the journal sequence of the message's first
    // delta; every delta of the message carries a sequence >= it.
    'message.retracted': {
      fields: {
        messageId: 'id',
        turnId: 'id',
        fromSequence: 'sequence',
        sourceBootId: 'id',
        sourceEventEpoch: 'id',
        throughSequence: 'sequence',
      },
      optional: ['sourceBootId', 'sourceEventEpoch', 'throughSequence'],
    },
    'hosted.batch.planned': {
      fields: { batchId: 'id', planRevision: 'sequence', planRef: 'ref' },
    },
    'hosted.cleanup': {
      fields: { cleanupId: 'id', descriptorRef: 'ref', state: 'text' },
    },
    'action.changed': {
      fields: {
        requestId: 'id',
        kind: 'text',
        source: 'text',
        inputRevision: 'sequence',
        optionsRef: 'refOrNull',
        state: 'text',
        decisionRef: 'refOrNull',
      },
    },
    'tool.measured': {
      fields: {
        executionCallId: 'id',
        toolOutcomeRef: 'ref',
        measurementsRef: 'ref',
      },
    },
    'tool.receipt': {
      fields: {
        executionCallId: 'id',
        toolOutcomeRef: 'ref',
        resultRef: 'refOrNull',
        resources: 'refs',
        historyRevision: 'sequence',
      },
    },
    'checkpoint.committed': {
      fields: {
        checkpointId: 'id',
        coveredSequence: 'sequence',
        previousCheckpointId: 'idOrNull',
        stateRef: 'ref',
        boundary: 'textOrNull',
      },
    },
    'context.compacted': {
      fields: {
        compactionId: 'id',
        fromSequence: 'sequence',
        toSequence: 'sequence',
        summaryRef: 'ref',
        replacedMessageIds: 'ids',
        tokenCountsRef: 'refOrNull',
      },
    },
    'cancel.requested': {
      fields: {
        requestId: 'id',
        target: 'json',
        reason: 'text',
        requestedBy: 'text',
      },
    },
    'turn.settled': {
      fields: {
        turnId: 'id',
        outcome: 'text',
        stopReason: 'textOrNull',
        resultRef: 'refOrNull',
        usageRef: 'refOrNull',
        pendingOwnersRef: 'refOrNull',
      },
    },
    'config.bound': {
      fields: {
        revision: 'sequence',
        previousRevision: 'sequenceOrNull',
        bundleRef: 'ref',
        rootSnapshotRef: 'ref',
      },
    },
    'lifecycle.changed': {
      fields: {
        operationId: 'id',
        from: 'textOrNull',
        to: 'text',
        reason: 'text',
        pendingOwnersRef: 'refOrNull',
      },
    },
    'domain.committed': {
      fields: {
        domain: 'text',
        version: 'sequence',
        operationId: 'id',
        recordRef: 'ref',
      },
    },
    'operation.replayed': {
      fields: {
        domain: 'text',
        recordId: 'id',
        revision: 'sequence',
        recordRef: 'ref',
      },
    },
  };

/**
 * Which actor class may request each kind. The authority still performs every
 * append; these entries constrain who is allowed to ask for it.
 */
const EVENT_ACTORS: Readonly<
  Record<ManagedSessionEventKind, readonly ManagedSessionActorClass[]>
> = {
  'input.accepted': ['trusted_entry'],
  'wake.requested': ['authority'],
  'activation.changed': ['coordinator'],
  'model.attempt': ['harness'],
  'message.committed': ['harness', 'trusted_entry'],
  'tool.intent': ['harness'],
  'message.delta': ['harness'],
  'message.retracted': ['harness'],
  'hosted.batch.planned': ['harness'],
  'hosted.cleanup': ['harness'],
  'action.changed': ['harness', 'trusted_entry'],
  'tool.receipt': ['trusted_entry'],
  'tool.measured': ['harness'],
  'checkpoint.committed': ['harness'],
  'context.compacted': ['harness'],
  'cancel.requested': ['trusted_entry'],
  'turn.settled': ['harness', 'authority'],
  'config.bound': ['trusted_entry'],
  'lifecycle.changed': ['trusted_entry'],
  'domain.committed': ['trusted_entry'],
  'operation.replayed': ['trusted_entry'],
};

const ACTIVATION_SUBJECT_KINDS: Readonly<
  Record<ManagedSessionEventKind, boolean>
> = {
  'input.accepted': false,
  'wake.requested': false,
  'activation.changed': false,
  'model.attempt': true,
  'message.committed': false,
  'tool.intent': true,
  'message.delta': true,
  'message.retracted': true,
  'hosted.batch.planned': true,
  'hosted.cleanup': true,
  'action.changed': false,
  'tool.receipt': false,
  'tool.measured': true,
  'checkpoint.committed': true,
  'context.compacted': true,
  'cancel.requested': false,
  'turn.settled': false,
  'config.bound': false,
  'lifecycle.changed': false,
  'domain.committed': false,
  'operation.replayed': false,
};

function assertField(
  payload: Record<string, ManagedSessionJsonValue>,
  name: string,
  kind: FieldKind,
  label: string,
): ManagedSessionSubject | undefined {
  const value = payload[name];
  const at = `${label}.${name}`;
  switch (kind) {
    case 'id':
      assertManagedSessionStableId(value, at);
      return;
    case 'idOrNull':
      if (value !== null) assertManagedSessionStableId(value, at);
      return;
    case 'ids':
      if (!Array.isArray(value)) fail(`${at} must be an array.`);
      value.forEach((item, index) =>
        assertManagedSessionStableId(item, `${at}[${index}]`),
      );
      return;
    case 'sequence':
      assertManagedSessionSequence(value, at);
      return;
    case 'sequenceOrNull':
      if (value !== null) assertManagedSessionSequence(value, at);
      return;
    case 'timeOrNull':
      if (value !== null) assertManagedSessionTime(value, at);
      return;
    case 'ref':
      assertManagedSessionDurableRef(value, at);
      return;
    case 'refOrNull':
      if (value !== null) assertManagedSessionDurableRef(value, at);
      return;
    case 'refs':
      if (!Array.isArray(value)) fail(`${at} must be an array.`);
      value.forEach((item, index) =>
        assertManagedSessionDurableRef(item, `${at}[${index}]`),
      );
      return;
    case 'text':
      boundedString(value, at, MANAGED_SESSION_LIMITS.maxTextBytes);
      return;
    case 'textOrNull':
      if (value !== null) {
        boundedString(value, at, MANAGED_SESSION_LIMITS.maxTextBytes);
      }
      return;
    case 'rawText':
      // Free-form model output (e.g. streamed deltas) carries newlines and
      // tabs legitimately; only shape and size are bounded here.
      if (typeof value !== 'string' || value.length === 0) {
        fail(`${at} must be a non-empty string.`);
      }
      if (
        Buffer.byteLength(value, 'utf8') > MANAGED_SESSION_LIMITS.maxTextBytes
      ) {
        fail(
          `${at} exceeds ${MANAGED_SESSION_LIMITS.maxTextBytes} UTF-8 bytes.`,
        );
      }
      return;
    case 'subject':
      return assertSubject(value, at);
    case 'json':
      assertJsonValue(value, at);
      return;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

function assertEnum<T extends string>(
  value: ManagedSessionJsonValue,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function assertPayloadRules(
  kind: ManagedSessionEventKind,
  payload: Record<string, ManagedSessionJsonValue>,
): void {
  const at = `payload`;
  switch (kind) {
    case 'wake.requested': {
      if ((payload['requiredSequence'] as number) < 1) {
        fail(`${at}.requiredSequence must start at 1.`);
      }
      return;
    }
    case 'activation.changed': {
      const subject = payload['subject'] as Record<
        string,
        ManagedSessionJsonValue
      >;
      // hook_operation is the hosted Hook caller's legal subject; a turn
      // identifies nothing here, and a mismatched activation contradicts
      // the record it rides on.
      if (subject['type'] === 'turn') {
        fail(`${at}.subject must identify the activation it changes.`);
      }
      if (
        subject['type'] === 'activation' &&
        (subject['activationId'] !== payload['activationId'] ||
          subject['epoch'] !== payload['epoch'])
      ) {
        fail(`${at}.subject must identify the activation it changes.`);
      }
      const phase = assertEnum(
        payload['phase'],
        ['installing', 'active', 'released', 'revoked'] as const,
        `${at}.phase`,
      );
      const open = phase === 'installing' || phase === 'active';
      if (payload['expiresAt'] === null) {
        fail(`${at}.expiresAt must be present when phase is ${phase}.`);
      }
      if (open) {
        for (const name of ['leaseDurationMs', 'installRef']) {
          if (payload[name] === null) {
            fail(`${at}.${name} must be present when phase is ${phase}.`);
          }
        }
        if (payload['boundaryRef'] !== null) {
          fail(`${at}.boundaryRef must be null when phase is ${phase}.`);
        }
        return;
      }
      if (payload['boundaryRef'] === null) {
        fail(`${at}.boundaryRef must be present when phase is ${phase}.`);
      }
      return;
    }
    case 'model.attempt': {
      const state = assertEnum(
        payload['state'],
        ['started', 'output_committed', 'abandoned'] as const,
        `${at}.state`,
      );
      if (state === 'started' && payload['usageRef'] !== null) {
        fail(`${at}.usageRef must be null while the attempt is started.`);
      }
      if (Object.hasOwn(payload, 'recoveryRef')) {
        const ref = payload[
          'recoveryRef'
        ] as unknown as ManagedSessionDurableRef;
        if (ref.kind !== 'hosted-model-request' || ref.schemaVersion !== 1) {
          fail(`${at}.recoveryRef must be a hosted-model-request/1.`);
        }
      }
      return;
    }
    case 'hosted.batch.planned': {
      if ((payload['planRevision'] as number) < 1) {
        fail(`${at}.planRevision must start at 1.`);
      }
      const ref = payload['planRef'] as unknown as ManagedSessionDurableRef;
      if (
        ref.kind !== 'hosted-approval-continuation' ||
        ref.schemaVersion !== 1
      ) {
        fail(`${at}.planRef must be a hosted-approval-continuation/1.`);
      }
      return;
    }
    case 'hosted.cleanup': {
      assertEnum(
        payload['state'],
        ['owed', 'confirmed'] as const,
        `${at}.state`,
      );
      const ref = payload[
        'descriptorRef'
      ] as unknown as ManagedSessionDurableRef;
      if (ref.kind !== 'hosted-turn-cleanup' || ref.schemaVersion !== 1) {
        fail(`${at}.descriptorRef must be a hosted-turn-cleanup/1.`);
      }
      return;
    }
    case 'message.retracted': {
      const fields = ['sourceBootId', 'sourceEventEpoch', 'throughSequence'];
      const count = fields.filter((name) =>
        Object.hasOwn(payload, name),
      ).length;
      if (count !== 0 && count !== fields.length) {
        fail(`${at} bounded source fields must be present together.`);
      }
      if (
        (payload['fromSequence'] as number) < 1 ||
        (count > 0 &&
          (payload['throughSequence'] as number) <
            (payload['fromSequence'] as number))
      ) {
        fail(`${at} retraction range is invalid.`);
      }
      return;
    }
    case 'action.changed': {
      assertEnum(
        payload['source'],
        MANAGED_SESSION_ACTION_SOURCES,
        `${at}.source`,
      );
      const state = assertEnum(
        payload['state'],
        MANAGED_SESSION_ACTION_STATES,
        `${at}.state`,
      );
      if ((state === 'decided') === (payload['decisionRef'] === null)) {
        fail(
          `${at}.decisionRef must be ${
            state === 'decided' ? 'present' : 'null'
          } when state is ${state}.`,
        );
      }
      return;
    }
    case 'lifecycle.changed': {
      const to = assertEnum(
        payload['to'],
        MANAGED_SESSION_LIFECYCLE_STATES,
        `${at}.to`,
      );
      const from =
        payload['from'] === null
          ? null
          : assertEnum(
              payload['from'],
              MANAGED_SESSION_LIFECYCLE_STATES,
              `${at}.from`,
            );
      if (!isManagedSessionLifecycleTransitionAllowed(from, to)) {
        fail(`${at} cannot transition from ${from ?? 'null'} to ${to}.`);
      }
      return;
    }
    case 'context.compacted': {
      const from = payload['fromSequence'] as number;
      const to = payload['toSequence'] as number;
      if (from < 1 || to < 1) {
        fail(`${at} sequence references must start at 1.`);
      }
      if (to < from) {
        fail(`${at}.toSequence must not precede ${at}.fromSequence.`);
      }
      return;
    }
    case 'checkpoint.committed': {
      if ((payload['coveredSequence'] as number) < 1) {
        fail(`${at}.coveredSequence must start at 1.`);
      }
      if (
        payload['previousCheckpointId'] !== null &&
        payload['previousCheckpointId'] === payload['checkpointId']
      ) {
        fail(`${at}.previousCheckpointId must not name itself.`);
      }
      return;
    }
    case 'message.committed': {
      if (
        payload['parentMessageId'] !== null &&
        payload['parentMessageId'] === payload['messageId']
      ) {
        fail(`${at}.parentMessageId must not name itself.`);
      }
      return;
    }
    case 'config.bound': {
      if (
        payload['previousRevision'] !== null &&
        (payload['previousRevision'] as number) >=
          (payload['revision'] as number)
      ) {
        fail(`${at}.previousRevision must precede ${at}.revision.`);
      }
      return;
    }
    case 'domain.committed': {
      const domain = assertEnum(
        payload['domain'],
        MANAGED_SESSION_DOMAINS,
        `${at}.domain`,
      );
      if (payload['version'] !== MANAGED_SESSION_DOMAIN_RECORD_VERSION) {
        fail(`${at}.version must be ${MANAGED_SESSION_DOMAIN_RECORD_VERSION}.`);
      }
      const recordRef = payload[
        'recordRef'
      ] as unknown as ManagedSessionDurableRef;
      if (recordRef.kind !== `managed-${domain}`) {
        fail(`${at}.recordRef.kind must be managed-${domain}.`);
      }
      if (recordRef.schemaVersion !== MANAGED_SESSION_DOMAIN_RECORD_VERSION) {
        fail(
          `${at}.recordRef.schemaVersion must be ${MANAGED_SESSION_DOMAIN_RECORD_VERSION}.`,
        );
      }
      return;
    }
    case 'operation.replayed': {
      const domain = assertEnum(
        payload['domain'],
        MANAGED_SESSION_DOMAINS,
        `${at}.domain`,
      );
      const recordRef = payload[
        'recordRef'
      ] as unknown as ManagedSessionDurableRef;
      if (recordRef.kind !== `managed-${domain}`) {
        fail(`${at}.recordRef.kind must be managed-${domain}.`);
      }
      if (recordRef.schemaVersion !== MANAGED_SESSION_DOMAIN_RECORD_VERSION) {
        fail(
          `${at}.recordRef.schemaVersion must be ${MANAGED_SESSION_DOMAIN_RECORD_VERSION}.`,
        );
      }
      return;
    }
    case 'input.accepted':
    case 'tool.intent':
    case 'message.delta':
    case 'tool.receipt':
    case 'tool.measured':
    case 'cancel.requested':
    case 'turn.settled':
      return;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

export interface ManagedSessionEventInterner {
  sessionKey(key: ManagedSessionKey): ManagedSessionKey;
  subject(subject: ManagedSessionSubject): ManagedSessionSubject;
}

export function createManagedSessionEventInterner(
  canonicalSessionKey: ManagedSessionKey,
): ManagedSessionEventInterner {
  const subjects = new Map<string, ManagedSessionSubject>();
  return {
    sessionKey(key) {
      return managedSessionKeysEqual(key, canonicalSessionKey)
        ? canonicalSessionKey
        : key;
    },
    subject(subject) {
      // Only activation subjects repeat across events; turn and hook_operation
      // subjects are per-turn/per-occurrence and must not accumulate in a map.
      if (subject.type !== 'activation') return subject;
      const cacheKey = `${subject.scopeId}\u0000${subject.activationId}\u0000${subject.epoch}`;
      const existing = subjects.get(cacheKey);
      if (existing !== undefined) return existing;
      subjects.set(cacheKey, subject);
      return subject;
    },
  };
}

export function parseManagedSessionEvent(
  value: unknown,
  intern?: ManagedSessionEventInterner,
): ManagedSessionEvent {
  assertJsonValue(value, 'event');
  return parseEventFields(value, intern);
}

/**
 * Parses an event taken unchanged from what parseManagedSessionRecordJson
 * returned. That parse has already held the whole record to the JSON rules,
 * so the structural check would only walk the event again.
 */
export function parseManagedSessionEventFromRecordJson(
  value: unknown,
  intern?: ManagedSessionEventInterner,
): ManagedSessionEvent {
  // Only an absent body, read as undefined, can still fail the check.
  if (value === undefined) assertJsonValue(value, 'event');
  return parseEventFields(value, intern);
}

function parseEventFields(
  value: unknown,
  intern: ManagedSessionEventInterner | undefined,
): ManagedSessionEvent {
  const record = object(value, 'event');
  assertNoUnknownKeys(
    record,
    [
      'v',
      'sequence',
      'eventId',
      'sessionKey',
      'kind',
      'occurredAt',
      'subject',
      'payload',
    ],
    'event',
  );
  if (record['v'] !== MANAGED_SESSION_FORMAT_VERSION) {
    fail(`event.v must be ${MANAGED_SESSION_FORMAT_VERSION}.`);
  }
  const sequence = assertManagedSessionSequence(
    record['sequence'],
    'event.sequence',
  );
  if (sequence < 1) fail('event.sequence must start at 1.');
  const kind = assertEnum(
    record['kind'],
    MANAGED_SESSION_EVENT_KINDS,
    'event.kind',
  );
  const schema = EVENT_SCHEMAS[kind];
  const payload = object(record['payload'], 'payload');
  const names = Object.keys(schema.fields);
  assertNoUnknownKeys(payload, names, 'payload');
  const optional = schema.optional ?? [];
  // Only a field declared with the 'subject' kind yields a value; kinds
  // carrying another field named subject skip the cross-check entirely.
  let payloadSubject: ManagedSessionSubject | undefined;
  for (const name of names) {
    if (!(name in payload)) {
      if (optional.includes(name)) continue;
      fail(`payload.${name} is required for ${kind}.`);
    }
    const parsed = assertField(payload, name, schema.fields[name], 'payload');
    if (parsed !== undefined) payloadSubject = parsed;
  }
  assertPayloadRules(kind, payload);
  if (
    kind === 'wake.requested' &&
    payload['sourceEventId'] === record['eventId']
  ) {
    fail('payload.sourceEventId must not name itself.');
  }

  const subject =
    record['subject'] === undefined
      ? undefined
      : assertSubject(record['subject'], 'event.subject');
  if (ACTIVATION_SUBJECT_KINDS[kind] && subject?.type !== 'activation') {
    fail(`${kind} requires an activation subject.`);
  }
  if (
    subject !== undefined &&
    payloadSubject !== undefined &&
    !subjectsEqual(subject, payloadSubject)
  ) {
    fail(`${kind} requires event.subject to match payload.subject.`);
  }

  const parsedSessionKey = assertManagedSessionKey(
    record['sessionKey'],
    'event.sessionKey',
  );
  const internedSubject =
    subject === undefined
      ? undefined
      : intern
        ? intern.subject(subject)
        : subject;
  return {
    v: MANAGED_SESSION_FORMAT_VERSION,
    sequence,
    eventId: assertManagedSessionStableId(record['eventId'], 'event.eventId'),
    sessionKey: intern ? intern.sessionKey(parsedSessionKey) : parsedSessionKey,
    kind,
    occurredAt: assertManagedSessionTime(
      record['occurredAt'],
      'event.occurredAt',
    ),
    ...(internedSubject === undefined ? {} : { subject: internedSubject }),
    payload,
  };
}

/**
 * The refs an event carries at its schema-declared positions. Anything that
 * merely has the ref field names without being a declared ref position — a
 * free-form `json` payload field, for example — is not a dependency.
 */
export function managedSessionEventRefs(
  event: ManagedSessionEvent,
): ManagedSessionDurableRef[] {
  const schema = EVENT_SCHEMAS[event.kind];
  const refs: ManagedSessionDurableRef[] = [];
  for (const [name, kind] of Object.entries(schema.fields)) {
    if (kind !== 'ref' && kind !== 'refOrNull' && kind !== 'refs') continue;
    const value = event.payload[name];
    if (value === null || value === undefined) continue;
    if (kind === 'refs') {
      (value as ManagedSessionJsonValue[]).forEach((item, index) =>
        refs.push(
          assertManagedSessionDurableRef(
            item,
            `${event.kind}.${name}[${index}]`,
          ),
        ),
      );
    } else {
      refs.push(assertManagedSessionDurableRef(value, `${event.kind}.${name}`));
    }
  }
  return refs;
}

/**
 * Domains whose body is a whole reader-facing record. The rest carry their own
 * shape and are not something a reader replays.
 */
const RECORD_CARRYING_DOMAINS: ReadonlySet<unknown> = new Set([
  'goal_state',
  'file_history',
  'session_source',
]);

/** Whether a domain's envelope carries a whole reader-facing record. */
export function managedSessionDomainCarriesRecord(domain: unknown): boolean {
  return RECORD_CARRYING_DOMAINS.has(domain);
}

/**
 * Where a whole reader-facing record lives, for the channels that carry one.
 *
 * A domain body is the authority's envelope wrapping the content, so the record
 * sits under its own key there, unlike the event channels whose body is the
 * record itself.
 *
 * This list is deliberately wider than the hot `project()`: a reader
 * rebuilding the whole history needs turn results, compaction summaries and
 * record-carrying domains materialized, while a live message projection
 * presents them as events. The writer fences this same list at commit time, so
 * a channel added here is validated on both sides at once.
 */
export function managedSessionReaderFacingBody(event: ManagedSessionEvent):
  | {
      readonly ref: ManagedSessionEvent['payload'][string];
      readonly inDomainEnvelope: boolean;
    }
  | undefined {
  switch (event.kind) {
    case 'message.committed':
      return { ref: event.payload['contentRef'], inDomainEnvelope: false };
    case 'turn.settled':
      return { ref: event.payload['resultRef'], inDomainEnvelope: false };
    case 'context.compacted':
      return { ref: event.payload['summaryRef'], inDomainEnvelope: false };
    case 'domain.committed':
      return managedSessionDomainCarriesRecord(event.payload['domain'])
        ? { ref: event.payload['recordRef'], inDomainEnvelope: true }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The acceptance predicate the writer fence and the cold reader share, so the
 * two cannot drift: a body the writer commits is a body the reader replays.
 * Returns the validated record, or the refusal reason for the caller to wrap
 * in its own error context.
 */
export function validateManagedReaderFacingRecord(
  value: unknown,
  sessionId: string,
): { readonly record: ChatRecord } | { readonly error: string } {
  const { record, diagnostics } = validateTranscriptRecord(value);
  const candidate = record as Partial<ChatRecord> | undefined;
  if (record !== undefined && record.sessionId !== sessionId) {
    return {
      error: `it belongs to session ${safeErrorValue(record.sessionId)}, not ${safeErrorValue(sessionId)}.`,
    };
  }
  if (
    record === undefined ||
    typeof candidate?.cwd !== 'string' ||
    typeof candidate?.version !== 'string' ||
    typeof candidate?.timestamp !== 'string' ||
    diagnostics.length > 0
  ) {
    return {
      error:
        diagnostics.map((entry) => entry.message).join('; ') ||
        'missing sessionId/cwd/version/timestamp',
    };
  }
  return { record: candidate as ChatRecord };
}

/**
 * Rejects an actor class that may not request the kind. `action.changed` is
 * split by source and state because only the current Harness may raise a
 * tool_call request, while every final decision goes through the arbiter.
 */
export function assertManagedSessionEventActor(
  event: ManagedSessionEvent,
  actor: ManagedSessionActorClass,
): void {
  if (!EVENT_ACTORS[event.kind].includes(actor)) {
    fail(`${event.kind} must not be requested by ${actor}.`);
  }
  if (event.kind === 'action.changed') {
    const source = event.payload['source'] as ManagedSessionActionSource;
    const state = event.payload['state'] as ManagedSessionActionState;
    const expected: ManagedSessionActorClass =
      state === 'requested' && source === 'tool_call'
        ? 'harness'
        : 'trusted_entry';
    if (actor !== expected) {
      fail(
        `action.changed ${state}/${source} must be requested by ${expected}, not ${actor}.`,
      );
    }
  }
  if (actor === 'harness' && event.subject?.type !== 'activation') {
    fail(`${event.kind} from the harness requires an activation subject.`);
  }
}

const LIFECYCLE_TRANSITIONS: Readonly<
  Record<ManagedSessionLifecycleState, readonly ManagedSessionLifecycleState[]>
> = {
  idle: ['active', 'closing'],
  active: ['idle', 'closing'],
  closing: ['closed'],
  closed: ['archived', 'deleting'],
  archived: ['closed', 'deleting'],
  deleting: ['deleted'],
  deleted: [],
  // Recovery returns the session to the intended stage it saved when it
  // blocked, so the caller must still match `to` against that saved stage.
  recovery_blocked: [
    'idle',
    'active',
    'closing',
    'closed',
    'archived',
    'deleting',
  ],
};

export function isManagedSessionLifecycleTransitionAllowed(
  from: ManagedSessionLifecycleState | null,
  to: ManagedSessionLifecycleState,
): boolean {
  if (
    (from !== null && !MANAGED_SESSION_LIFECYCLE_STATES.includes(from)) ||
    !MANAGED_SESSION_LIFECYCLE_STATES.includes(to)
  ) {
    return false;
  }
  if (from === null) return to === 'idle';
  if (to === 'recovery_blocked') {
    return from !== 'deleted' && from !== 'recovery_blocked';
  }
  return LIFECYCLE_TRANSITIONS[from].includes(to);
}

export function managedSessionReaderVersion(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^managed-session\/(0|[1-9][0-9]*)$/.exec(value);
  if (match === null) return null;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) ? version : null;
}

export function parseManagedSessionHeader(
  value: unknown,
): ManagedSessionHeader {
  assertJsonValue(value, 'header');
  const record = object(value, 'header');
  assertNoUnknownKeys(
    record,
    [
      'formatVersion',
      'minimumReader',
      'sessionKey',
      'engine',
      'definitionRef',
      'rootSnapshotRef',
      'createdBy',
      'baseTranscriptProof',
    ],
    'header',
  );
  if (record['formatVersion'] !== MANAGED_SESSION_FORMAT_VERSION) {
    fail('header.formatVersion is not supported by this reader.');
  }
  const minimumReader = record['minimumReader'];
  if (minimumReader !== undefined) {
    const requiredReaderVersion = managedSessionReaderVersion(minimumReader);
    const currentReaderVersion = managedSessionReaderVersion(
      MANAGED_SESSION_READER_CAPABILITY,
    );
    if (
      requiredReaderVersion === null ||
      currentReaderVersion === null ||
      requiredReaderVersion > currentReaderVersion
    ) {
      fail('header.minimumReader is not supported by this reader.');
    }
  }
  if (record['engine'] !== 'managed') {
    fail('header.engine must be managed.');
  }
  const proof = record['baseTranscriptProof'];
  return {
    formatVersion: MANAGED_SESSION_FORMAT_VERSION,
    ...(minimumReader === undefined
      ? {}
      : { minimumReader: minimumReader as string }),
    sessionKey: assertManagedSessionKey(
      record['sessionKey'],
      'header.sessionKey',
    ),
    engine: 'managed',
    definitionRef: assertManagedSessionDurableRef(
      record['definitionRef'],
      'header.definitionRef',
    ),
    rootSnapshotRef: assertManagedSessionDurableRef(
      record['rootSnapshotRef'],
      'header.rootSnapshotRef',
    ),
    createdBy: assertManagedSessionStableId(
      record['createdBy'],
      'header.createdBy',
    ),
    ...(proof === undefined
      ? {}
      : {
          baseTranscriptProof: assertManagedSessionDurableRef(
            proof,
            'header.baseTranscriptProof',
          ),
        }),
  };
}

export function parseManagedSessionCommitMarker(
  value: unknown,
): ManagedSessionCommitMarker {
  assertJsonValue(value, 'commit');
  return parseCommitMarkerFields(value);
}

/** The commit marker counterpart of parseManagedSessionEventFromRecordJson. */
export function parseManagedSessionCommitMarkerFromRecordJson(
  value: unknown,
): ManagedSessionCommitMarker {
  if (value === undefined) assertJsonValue(value, 'commit');
  return parseCommitMarkerFields(value);
}

function parseCommitMarkerFields(value: unknown): ManagedSessionCommitMarker {
  const record = object(value, 'commit');
  assertNoUnknownKeys(
    record,
    [
      'transactionId',
      'commandId',
      'operation',
      'contentDigest',
      'firstSequence',
      'lastSequence',
      'eventCount',
      'eventsDigest',
      'previousCommitDigest',
    ],
    'commit',
  );
  const firstSequence = assertManagedSessionSequence(
    record['firstSequence'],
    'commit.firstSequence',
  );
  const lastSequence = assertManagedSessionSequence(
    record['lastSequence'],
    'commit.lastSequence',
  );
  const eventCount = assertManagedSessionSequence(
    record['eventCount'],
    'commit.eventCount',
  );
  if (firstSequence < 1) fail('commit.firstSequence must start at 1.');
  if (eventCount < 1) fail('commit.eventCount must cover at least one event.');
  if (eventCount > MANAGED_SESSION_LIMITS.maxTransactionEvents) {
    fail(
      `commit.eventCount exceeds ${MANAGED_SESSION_LIMITS.maxTransactionEvents} events.`,
    );
  }
  if (lastSequence - firstSequence + 1 !== eventCount) {
    fail('commit sequence range must match commit.eventCount.');
  }
  const previous = record['previousCommitDigest'];
  return {
    transactionId: assertManagedSessionStableId(
      record['transactionId'],
      'commit.transactionId',
    ),
    commandId: assertManagedSessionStableId(
      record['commandId'],
      'commit.commandId',
    ),
    operation: boundedString(
      record['operation'],
      'commit.operation',
      MANAGED_SESSION_LIMITS.maxTextBytes,
    ),
    contentDigest: assertManagedSessionDigest(
      record['contentDigest'],
      'commit.contentDigest',
    ),
    firstSequence,
    lastSequence,
    eventCount,
    eventsDigest: assertManagedSessionDigest(
      record['eventsDigest'],
      'commit.eventsDigest',
    ),
    previousCommitDigest:
      previous === null
        ? null
        : assertManagedSessionDigest(previous, 'commit.previousCommitDigest'),
  };
}

/**
 * Digest over the full committed events, including payloads and session scope.
 */
export function managedSessionEventsDigest(
  events: readonly ManagedSessionEvent[],
): string {
  return eventsDigest(events, true);
}

/**
 * `managedSessionEventsDigest` for events the record parser built, so the walk
 * that bounds non-JSON values and shared expansion is skipped. Events a
 * journal reader decoded hold only values `JSON.parse` built and share only
 * interned session keys and subjects with nothing shared inside. The
 * authority's own events were walked when it parsed them, and a commit checks
 * their exact encoded size before digesting them.
 */
export function parsedManagedSessionEventsDigest(
  events: readonly ManagedSessionEvent[],
): string {
  return eventsDigest(events, false);
}

/**
 * `managedToolDigest` of a commit marker the record parser built. Both
 * canonical forms sort its keys the same way and write its strings, safe
 * integers and null alike. Its bounded fields keep it far below the commit
 * marker size cap, so the tool form's checks have nothing to find.
 */
export function parsedManagedSessionCommitDigest(
  marker: ManagedSessionCommitMarker,
): string {
  return createHash('sha256')
    .update(
      canonicalManagedSessionJson(marker as unknown as ManagedSessionJsonValue),
    )
    .digest('hex');
}

function eventsDigest(
  events: readonly ManagedSessionEvent[],
  walk: boolean,
): string {
  if (events.length === 0) {
    return fail('transaction identity must contain at least one event.');
  }
  if (events.length > MANAGED_SESSION_LIMITS.maxTransactionEvents) {
    return fail(
      `transaction identity must not exceed ${MANAGED_SESSION_LIMITS.maxTransactionEvents} events.`,
    );
  }
  if (walk) assertJsonValue(events, 'events', new Set<object>(), 0);
  const encoded = canonicalManagedSessionJson(
    events as unknown as ManagedSessionJsonValue,
  );
  if (
    Buffer.byteLength(encoded, 'utf8') >
    MANAGED_SESSION_LIMITS.maxTransactionBytes
  ) {
    return fail('transaction identity exceeds the maximum encoded size.');
  }
  return createHash('sha256').update(encoded).digest('hex');
}

/**
 * SHA-256 over the canonical JSON of one JSON value: the canonical form
 * `managedSessionEventsDigest` applies to an event list, for a committed
 * body that is not a journal event (the public event row a `public_event`
 * envelope binds).
 */
export function managedSessionJsonDigest(value: unknown): string {
  assertJsonValue(value, 'value', new Set<object>(), 0);
  return createHash('sha256')
    .update(canonicalManagedSessionJson(value))
    .digest('hex');
}

function canonicalManagedSessionJson(value: ManagedSessionJsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalManagedSessionJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalManagedSessionJson(value[key])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function assertManagedSessionTransaction(
  events: readonly ManagedSessionEvent[],
  encodedBytes: number,
): void {
  if (events.length === 0) {
    fail('a transaction must contain at least one event.');
  }
  if (events.length > MANAGED_SESSION_LIMITS.maxTransactionEvents) {
    fail(
      `a transaction must not exceed ${MANAGED_SESSION_LIMITS.maxTransactionEvents} events.`,
    );
  }
  assertJsonValue(events, 'transaction.events', new Set<object>(), 0);
  if (!Number.isSafeInteger(encodedBytes) || encodedBytes < 1) {
    fail('transaction encoded size must be a positive safe integer.');
  }
  if (encodedBytes > MANAGED_SESSION_LIMITS.maxTransactionBytes) {
    fail(
      `a transaction must not exceed ${MANAGED_SESSION_LIMITS.maxTransactionBytes} bytes.`,
    );
  }
  const key = events[0].sessionKey;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (!managedSessionKeysEqual(event.sessionKey, key)) {
      fail('a transaction must not span sessions.');
    }
    if (index > 0 && event.sequence !== events[index - 1].sequence + 1) {
      fail('a transaction must append a contiguous sequence range.');
    }
  }
}

/**
 * Parses one raw record line. Duplicate keys survive in the wire bytes but are
 * silently collapsed by `JSON.parse`, so they are rejected too.
 */
export function parseManagedSessionRecordJson(
  text: string,
  maxBytes: number,
): ManagedSessionJsonValue {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    fail('record byte limit must be a positive safe integer.');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    fail(`record exceeds ${maxBytes} UTF-8 bytes.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The full scan reports a duplicate key, a bad escape or excess depth
    // ahead of the parse error, as it did when it ran first.
    assertNoDuplicateJsonKeys(text);
    return fail('record is not valid JSON.');
  }
  // JSON.parse keeps one property per distinct key, so the text spells more
  // keys than the value holds exactly when a key repeats. The full scan then
  // names it, or the excess depth.
  const summary = { keys: 0, finite: true };
  if (
    !summarizeParsedJson(parsed, 1, summary) ||
    countJsonKeys(text) !== summary.keys
  ) {
    assertNoDuplicateJsonKeys(text);
  }
  // JSON.parse builds only plain objects and dense arrays, and their depth is
  // bounded above, so the full check can fail only on an exponent overflow
  // such as 1e400. It still runs then, to name the offending path.
  if (!summary.finite) assertJsonValue(parsed, 'record');
  return parsed as ManagedSessionJsonValue;
}

function summarizeParsedJson(
  value: unknown,
  depth: number,
  summary: { keys: number; finite: boolean },
): boolean {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) summary.finite = false;
    return true;
  }
  if (typeof value !== 'object' || value === null) return true;
  if (depth > MANAGED_SESSION_LIMITS.maxJsonDepth) return false;
  const isArray = Array.isArray(value);
  const children = isArray ? value : Object.values(value);
  if (!isArray) summary.keys += children.length;
  for (const child of children) {
    if (!summarizeParsedJson(child, depth + 1, summary)) return false;
  }
  return true;
}

// Only for text JSON.parse accepted: every quote outside a string opens one,
// and only JSON whitespace can separate a key from its colon.
function countJsonKeys(text: string): number {
  let keys = 0;
  let quote = text.indexOf('"');
  while (quote !== -1) {
    let end = text.indexOf('"', quote + 1);
    while (isEscapedQuote(text, end)) end = text.indexOf('"', end + 1);
    let next = end + 1;
    while (isJsonWhitespace(text.charCodeAt(next))) next++;
    if (text.charCodeAt(next) === 0x3a) keys++;
    quote = text.indexOf('"', next);
  }
  return keys;
}

function isEscapedQuote(text: string, quote: number): boolean {
  let slashes = 0;
  while (text.charCodeAt(quote - slashes - 1) === 0x5c) slashes++;
  return slashes % 2 === 1;
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

function assertNoDuplicateJsonKeys(text: string): void {
  let index = 0;
  const stack: Array<Set<string>> = [];
  const enter = (): void => {
    if (stack.length + 1 > MANAGED_SESSION_LIMITS.maxJsonDepth) {
      fail(
        `record exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
      );
    }
    stack.push(new Set<string>());
  };
  // Copies each run between escapes in one slice rather than per character.
  const readString = (): string => {
    let out = '';
    let run = ++index;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        out += text.slice(run, index);
        index++;
        return out;
      }
      if (char === '\\') {
        out += text.slice(run, index);
        const escape = text[index + 1];
        index += 2;
        if (escape === 'u') {
          const code = text.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(code)) {
            fail('record has an invalid JSON unicode escape.');
          }
          index += 4;
          out += String.fromCharCode(Number.parseInt(code, 16));
          run = index;
          continue;
        }
        const decoded = JSON_ESCAPES[escape];
        if (decoded === undefined) {
          fail('record has an invalid JSON string escape.');
        }
        out += decoded;
        run = index;
        continue;
      }
      index++;
    }
    return fail('record has an unterminated JSON string.');
  };
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      const value = readString();
      // A string directly followed by ':' is a key in the enclosing object.
      let probe = index;
      while (probe < text.length && /\s/.test(text[probe])) probe++;
      if (text[probe] === ':' && stack.length > 0) {
        const keys = stack[stack.length - 1];
        if (keys.has(value)) {
          fail(`record has the duplicate JSON key "${safeErrorValue(value)}".`);
        }
        keys.add(value);
      }
      continue;
    }
    if (char === '{') {
      enter();
    } else if (char === '}') {
      stack.pop();
    } else if (char === '[') {
      // Array members are not keys of the enclosing object.
      enter();
    } else if (char === ']') {
      stack.pop();
    }
    index++;
  }
}
