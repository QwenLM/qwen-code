/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_TOOL_MEASUREMENTS_KIND,
  parseManagedToolMeasurementEvidence,
} from './managed-tool-measurements.js';
import {
  EXECUTION_DIAGNOSTICS_KIND,
  parseManagedExecutionEvidence,
} from './managed-execution-diagnostics.js';
import {
  parseManagedPermissionRules,
  nonEmptyManagedPermissionRules,
  type ManagedPermissionRules,
} from './managed-permission-rules.js';
import {
  parseManagedSessionSkillGrantAuthorization,
  type ManagedSessionSkillGrantAuthorization,
} from './managed-skill-activation.js';
import type { ManagedExtensionPin } from './managed-extension-package.js';
import { getInternalTracePropagationHeaders } from '../telemetry/trace-context.js';

import { randomBytes, randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  ManagedSessionRecordError,
  assertManagedSessionKey,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  createManagedSessionEventInterner,
  managedSessionEventRefs,
  managedSessionEventsDigest,
  managedSessionKeysEqual,
  parseManagedSessionCommitMarker,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  type ManagedSessionCommitMarker,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionHeader,
  type ManagedSessionKey,
} from './managed-session-records.js';
import type { ManagedSessionJsonValue } from './managed-session-inbox.js';
import { tryParseHarnessCheckpointV1 } from './managed-harness-checkpoint.js';
import {
  CHECKPOINT_HISTORY_KIND,
  checkpointHistoryPage,
  checkpointStorageBody,
  isPagedHarnessCheckpoint,
} from './managed-checkpoint-history.js';
import {
  HOSTED_RECOVERY_RESOURCE_KINDS,
  HOSTED_MODEL_REQUEST_BYTES,
  hostedRecoveryReferences,
  parseHostedRecoveryResource,
} from './hosted-recovery-records.js';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import { VerifiedResourceCache } from './http-managed-session-store-resource-cache.js';
import { managedSessionStoreFetch } from './managed-session-store-fetch.js';
import {
  MANAGED_MODEL_STATISTICS_RESOURCE_KINDS,
  validateManagedStatisticsEnvelope,
} from './managed-model-statistics.js';
import type {
  HostedHarnessPlacement,
  HostedHarnessReleaseRequest,
  HostedHarnessReleaseReceipt,
} from './hosted-harness-release.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  parseToolResultManifestBytes,
} from './managed-tool-result.js';
import {
  MANAGED_MESSAGE_CHUNKS_KIND,
  MANAGED_MESSAGE_INLINE_BYTES,
  MANAGED_MESSAGE_KIND,
  MANAGED_MESSAGE_READ_BATCH_SIZE,
  managedMessageChunkParts,
} from './managed-message-chunks.js';
import {
  HOSTED_TOOL_RESULT_RESOURCE_LIMITS,
  type DurableToolResultResourceStore,
} from './resource-tool-result-store.js';
import type { ManagedRecoveryImage } from './managed-recovery-image.js';
import {
  restoreWithRecoveryImage,
  type RecoveryImageDescriptor,
  type RecoveryImageTracker,
} from './http-managed-session-store-recovery-image.js';
import {
  ManagedSessionCommitRejectedError,
  ManagedSessionIdempotencyConflictError,
  scanManagedSessionJournal,
  scanManagedSessionJournalLines,
  type ManagedSessionActivationLease,
  type ManagedSessionAppendOptions,
  type ManagedSessionCommitProof,
  type ManagedSessionCommittedTransaction,
  type ManagedSessionJournalHandle,
  type ManagedSessionJournalLine,
  type ManagedSessionJournalScan,
  type ManagedSessionJournalStore,
  type ManagedSessionParsedTransaction,
  type ManagedSessionResourceStore,
  type ManagedSessionWakeStamp,
} from './managed-session-storage.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  asArray,
  asRecord,
  boolean,
  corrupt,
  decodeBase64,
  decodeLines,
  decodeRecords,
  digest,
  nullableDigest,
  nullableString,
  parseRestoreHead,
  parseWriterGrant,
  readBoundedBody,
  readBoundedStoreJson,
  readHttpError,
  safeCounter,
  sha256,
  string,
  type RestoreHead,
  type WriterGrant,
} from './http-managed-session-store-wire.js';

export const HTTP_MANAGED_SESSION_STORE_CONTRACT = {
  tenantHeader: 'X-Qwen-Tenant-Id',
  writerTokenHeader: 'X-Qwen-Managed-Writer-Token',
  maxInlineResourceBytes: 64 * 1024,
  maxResourcesPerTransaction: 1024,
  minimumWriterTokenLength: 32,
  maximumWriterTokenLength: 512,
  minimumLeaseDurationMs: 1_000,
  maximumLeaseDurationMs: 300_000,
} as const;

const MAX_ATTACHMENT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_NATIVE_SNAPSHOT_PAGE_BYTES = 16 * 1024 * 1024;
// A restore reads its pages one after another; the store also cuts each at 8 MiB.
const RESTORE_PAGE_LIMIT = 1_000;

export function managedSessionInlineResourceBytes(kind: string): number {
  if (
    kind === 'managed-checkpoint' ||
    kind === 'managed-hook-plan' ||
    kind === 'managed-hook-input'
  )
    return MANAGED_SESSION_LIMITS.maxEventBytes;
  if (kind === 'managed-input') return MAX_ATTACHMENT_INPUT_BYTES;
  if (kind === 'managed-agent-skills') return 2 * 1024 * 1024;
  if (kind === 'hosted-model-request') return HOSTED_MODEL_REQUEST_BYTES;
  return HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
}

const WRITER_TOKEN = new RegExp(
  `^[A-Za-z0-9_-]{${HTTP_MANAGED_SESSION_STORE_CONTRACT.minimumWriterTokenLength},${HTTP_MANAGED_SESSION_STORE_CONTRACT.maximumWriterTokenLength}}$`,
);
const DEFAULT_LEASE_DURATION_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const debugLogger = createDebugLogger('MANAGED_SESSION_STORE');

// WHATWG URL normalizes IPv4 literals (127.1 → 127.0.0.1) and keeps IPv6
// brackets; a 127.-prefixed DNS name (127.example.com) is not an IPv4 literal.
function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    (isIPv4(lower) && lower.startsWith('127.')) ||
    lower === '[::1]'
  );
}

export interface HttpManagedSessionStoreOptions {
  readonly baseUrl: string;
  readonly sessionKey: ManagedSessionKey;
  readonly writerId: string;
  readonly leaseDurationMs?: number;
  readonly requestTimeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  /** Test and controlled-recovery hook. Normal callers generate a fresh token. */
  readonly writerToken?: string;
  /**
   * Opt-in for plaintext http:// broker URLs on non-loopback hosts. Writer
   * tokens cross the wire unencrypted on such URLs, so they are refused
   * without this flag.
   */
  readonly allowInsecureHttp?: boolean;
  /** How recovery images are used: publish, shadow or read. Off if absent. */
  readonly recoveryImages?: 'publish' | 'shadow' | 'read';
}

export interface ManagedSessionLifecycleAuthority {
  readonly operationId: string;
  readonly claimGeneration: number;
}

export interface CsiApplicationRetirementStatus {
  readonly format: 'qwen-csi-application-retirement/1';
  readonly retirementId: string;
  readonly stage: 'SETTLING' | 'FROZEN' | 'CUT' | 'DRAINED';
  readonly progressVersion: number;
  readonly frozenRequestSha256: string | null;
  readonly cutSha256: string | null;
  readonly finalizeReceiptSha256: string | null;
}

export interface ManagedQueuedUserMessage {
  readonly id: string;
  readonly revision: number;
  readonly input: readonly unknown[];
}

export interface ManagedMemoryQuery {
  readonly operation:
    | 'binding'
    | 'recall'
    | 'search'
    | 'remember'
    | 'get'
    | 'forget';
  readonly inputId?: string;
  readonly callId?: string;
  readonly query?: string;
  readonly content?: string;
  readonly memoryId?: string;
  readonly expectedContent?: string;
}

/**
 * Committed event envelopes of one Harness-owned Turn, in journal order,
 * covering `(afterSequence, throughSequence]`.
 */
export interface ManagedEventIngestRequest {
  readonly eventEpoch: string;
  readonly turnId: string;
  readonly promptId: string;
  readonly afterSequence: number;
  readonly throughSequence: number;
  readonly events: readonly unknown[];
  readonly end?: 'parked' | 'recovery_blocked';
}

export interface ManagedEventIngestReceipt {
  readonly cursor: number;
  readonly deltaCursor?: number;
  readonly leaseRenewAfterMillis: number;
  /** The request recorded the Turn's terminal event. */
  readonly terminal: boolean;
}

export interface ManagedDeliverableRecordItem {
  readonly title: string;
  readonly kind?: string;
  readonly storage?: string;
  readonly source?: 'tool' | 'hook' | 'client';
  readonly contentStatus?: 'none' | 'available' | 'oversized' | 'unavailable';
  readonly description?: string;
  readonly workspacePath?: string;
  readonly managedId?: string;
  readonly url?: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly metadata?: Record<string, string | number | boolean | null>;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly hookEventName?: string;
  readonly updateOnly?: boolean;
}

export interface ManagedDeliverableRecord {
  readonly id: string;
  readonly revision: number;
  readonly storage: string;
  readonly content_status: string;
  readonly workspace_path?: string;
  readonly sha256?: string;
  readonly size_bytes?: number;
  readonly mime_type?: string;
}

export interface ManagedDeliverableContentProvenance {
  readonly turnId: string;
  readonly source: 'tool' | 'hook';
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly hookEventName?: string;
}

export interface ManagedDeliverableStoreClient {
  recordDeliverables(request: {
    readonly promptId?: string;
    readonly turnId?: string;
    readonly deliverables: readonly ManagedDeliverableRecordItem[];
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly turnId?: string;
    readonly deliverables: readonly ManagedDeliverableRecord[];
  }>;
  uploadDeliverableContent(request: {
    readonly deliverableId: string;
    readonly body: Uint8Array | ReadableStream<Uint8Array>;
    readonly expectedRevision?: number;
    readonly sha256?: string;
    readonly mimeType?: string;
    readonly provenance?: ManagedDeliverableContentProvenance;
    readonly signal?: AbortSignal;
  }): Promise<ManagedDeliverableRecord>;
}

export interface HttpManagedSessionStores {
  supportsModelDiagnostics(): boolean;
  supportsExecutionDiagnostics(): boolean;
  /** Whether the control plane delivers a suspended Session's wake inputs. */
  supportsWakeDispatch(): boolean;
  /** Whether this control plane lets a background Session suspend behind the pull. */
  supportsRuntimeObservation(): boolean;
  supportsActionParking(): boolean;
  /** Optional shorter idle delay (ms) advertised for Action parking. */
  actionParkIdleMs?(): number | undefined;
  /** Whether a park certificate may share its seal with a background hold. */
  supportsBackgroundActionParking(): boolean;
  /** Whether a wake-started Turn's approval wait may park. */
  supportsWakeActionParking(): boolean;
  /** Whether a clean wake-sealed suspension may release its placement. */
  supportsSuspensionPlacementRelease(): boolean;
  /** Whether events:ingest accepts anchored ephemeral text deltas. */
  supportsEphemeralTextDeltas(): boolean;
  readonly journalStore: ManagedSessionJournalStore;
  readonly resourceStore: ManagedSessionResourceStore;
  readonly publication: HttpToolPublicationOwner;
  readonly toolResultResources: DurableToolResultResourceStore;
  readonly deliverables?: ManagedDeliverableStoreClient;
  readonly csiRetirement: {
    joinWriter(): Promise<void>;
    prepare(records: readonly unknown[]): Promise<{
      readonly commitBodyBase64: string;
      readonly preparedCommitSha256: string;
    }>;
    complete(retirementId: string): Promise<CsiApplicationRetirementStatus>;
  };
  assertWritable(): Promise<void>;
  stopLocal(): Promise<void>;
  /**
   * Ends the writer lease's renewal timer without fencing the client. A
   * suspension that cannot confirm its seal needs the lease to lapse so a
   * successor generation fences the old writer, while the same client must
   * still be able to reconcile that seal — `stopLocal()` refuses those
   * requests too. An on-demand renewal for a commit still runs.
   */
  stopWriterRenewal(): void;
  /** Pauses the renewal timer without fencing; `resumeWriterRenewal` re-arms it. */
  pauseWriterRenewal(): void;
  /**
   * Clears a pause and renews at once; a writer whose boot lease lapsed is
   * refused and re-acquires, and a transient failure is retried. False when
   * the writer is fenced or closed.
   */
  resumeWriterRenewal(): Promise<boolean>;
  /** The longest writer lease this client may hold, for gates that must outlast it. */
  longestWriterLeaseMs(): number;
  quiesceOwnership(placement: HostedHarnessPlacement): Promise<void>;
  releaseOwnership(
    request: HostedHarnessReleaseRequest,
  ): Promise<HostedHarnessReleaseReceipt>;
  /**
   * Pushes a Turn's committed envelopes. After a clean seal only the park
   * marker may follow, on the sealed incarnation and before the placement
   * release.
   */
  ingestEvents(
    request: ManagedEventIngestRequest,
  ): Promise<ManagedEventIngestReceipt>;
  close(): Promise<void>;
  setLifecycleAuthority(authority?: ManagedSessionLifecycleAuthority): void;
  authorizeLifecycle(kind?: 'close' | 'delete'): Promise<void>;
  authorizeOrdinary(
    kind?: 'legacy-close' | `configuration:${string}`,
  ): Promise<void>;
  approvalSelection(): Promise<ManagedSessionApprovalSelection | undefined>;
  skillGrants(
    pins?: readonly ManagedExtensionPin[],
  ): Promise<ManagedSessionSkillGrantAuthorization | undefined>;
  modelConfig(expectedDigest: string, kind?: 'legacy-close'): Promise<unknown>;
  memory(query: ManagedMemoryQuery): Promise<unknown>;
  automationsCreate(
    definition: ManagedAutomationDefinitionInput,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult>;
  automationsList(
    cursor?: string,
    limit?: number,
  ): Promise<ManagedAutomationPage>;
  automationsRetire(
    automationId: string,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult>;
  claimUserMessages(
    promptId: string,
    initialOnly?: boolean,
  ): Promise<ManagedQueuedUserMessage[]>;
}

export interface ManagedSessionApprovalSelection {
  readonly mode: 'default' | 'auto-edit' | 'yolo' | 'auto';
  readonly permissionRules?: ManagedPermissionRules;
  readonly revision: number;
}

export interface HttpToolPublicationOwner {
  owner(): Promise<{ writerId: string; writerGeneration: number }>;
  request(
    path: string,
    body: Record<string, unknown>,
    token?: string,
  ): Promise<unknown>;
  rememberAdmission(publicationId: string, ref: ManagedSessionDurableRef): void;
}

export { ManagedSessionStoreHttpError, ManagedSessionStoreTransportError };

/**
 * The fixed-interval /loop definition the internal `automations:create`
 * route admits (the H6 snake_case wire shape). The Session id is forced to
 * the bound Session by the route, so the tool omits it.
 */
export interface ManagedAutomationDefinitionInput {
  readonly cron: string;
  readonly prompt: string;
  readonly goal?: string;
  readonly timezone?: string;
  readonly session_mode: 'persistent';
  readonly overlap?: string;
  readonly catch_up?: string;
  readonly catch_up_limit?: number;
  readonly enabled?: boolean;
  readonly gate?: unknown;
}

/** One H6 definition as the internal routes answer it (PublicAutomation). */
export interface ManagedPublicAutomation {
  readonly id: string;
  readonly sessionId: string;
  readonly cron: string;
  readonly timezone: string;
  readonly goal: string | null;
  readonly state: string;
  readonly enabled: boolean;
}

/** A create/retire answer: the definition plus the Idempotency-Key replay mark. */
export interface ManagedAutomationResult {
  readonly automation: ManagedPublicAutomation;
  readonly replayed: boolean;
}

/** One page of the bound Session's definitions (PublicList). */
export interface ManagedAutomationPage {
  readonly data: readonly ManagedPublicAutomation[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

async function readAutomationJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException)
      throw new ManagedSessionStoreTransportError(
        'Managed automation response failed.',
      );
    if (error instanceof SyntaxError)
      throw corrupt('Managed automation response is invalid JSON.');
    throw error;
  }
}

function asPublicAutomation(value: unknown): ManagedPublicAutomation {
  const record = asRecord(value, 'automation definition');
  if (
    typeof record['id'] !== 'string' ||
    typeof record['session_id'] !== 'string' ||
    typeof record['cron'] !== 'string' ||
    typeof record['timezone'] !== 'string' ||
    typeof record['state'] !== 'string' ||
    typeof record['enabled'] !== 'boolean'
  )
    throw corrupt('invalid automation definition.');
  return {
    id: record['id'],
    sessionId: record['session_id'],
    cron: record['cron'],
    timezone: record['timezone'],
    goal: typeof record['goal'] === 'string' ? record['goal'] : null,
    state: record['state'],
    enabled: record['enabled'],
  };
}

function parseAutomationResult(
  value: unknown,
  route: string,
): ManagedAutomationResult {
  const record = asRecord(value, `automation result from ${route}`);
  if (typeof record['replayed'] !== 'boolean')
    throw corrupt(`invalid automation result from ${route}.`);
  return {
    automation: asPublicAutomation(record['body']),
    replayed: record['replayed'],
  };
}

function parseAutomationPage(
  value: unknown,
  route: string,
): ManagedAutomationPage {
  const record = asRecord(value, `automation list from ${route}`);
  if (!Array.isArray(record['data']) || typeof record['has_more'] !== 'boolean')
    throw corrupt(`invalid automation list from ${route}.`);
  const next = record['next_cursor'];
  if (next !== null && next !== undefined && typeof next !== 'string')
    throw corrupt(`invalid automation list cursor from ${route}.`);
  return {
    data: record['data'].map((entry) => asPublicAutomation(entry)),
    hasMore: record['has_more'],
    nextCursor: typeof next === 'string' ? next : null,
  };
}

/**
 * Failures that leave the commit's outcome unknown: the request may have
 * reached the store. A retry is safe only against a proved head, which the
 * writer re-establishes after its lease lapses.
 */
/** The Store refused this writer only because its boot's lease lapsed. */
function isBootLapsed(error: unknown): boolean {
  return (
    error instanceof ManagedSessionStoreHttpError &&
    error.status === 409 &&
    error.remoteCode === 'managed_session_writer_boot_lapsed'
  );
}

function isUncertainStoreFailure(error: unknown): boolean {
  return (
    (error instanceof ManagedSessionStoreHttpError &&
      (error.status === 429 || error.status >= 500)) ||
    error instanceof ManagedSessionStoreTransportError ||
    error instanceof TypeError ||
    (error instanceof DOMException &&
      ['AbortError', 'TimeoutError'].includes(error.name))
  );
}

/**
 * True when the Store refused this seal, with a 4xx other than 429, so it
 * did not land. Any other failure, including one raised after a 2xx answer,
 * may have left the head sealed.
 */
function sealRefused(error: unknown): boolean {
  return (
    error instanceof ManagedSessionStoreHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  );
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function createHttpManagedSessionStores(
  options: HttpManagedSessionStoreOptions,
): HttpManagedSessionStores {
  const resources = new HttpManagedSessionResourceStore();
  const client = new ManagedSessionStoreHttpClient(options, resources);
  resources.bind(client);
  return {
    supportsModelDiagnostics: () => client.supportsModelDiagnostics(),
    supportsExecutionDiagnostics: () => client.supportsExecutionDiagnostics(),
    supportsWakeDispatch: () => client.supportsWakeDispatch(),
    supportsRuntimeObservation: () => client.supportsRuntimeObservation(),
    supportsActionParking: () => client.supportsActionParking(),
    actionParkIdleMs: () => client.actionParkIdleMs(),
    supportsBackgroundActionParking: () =>
      client.supportsBackgroundActionParking(),
    supportsWakeActionParking: () => client.supportsWakeActionParking(),
    supportsSuspensionPlacementRelease: () =>
      client.supportsSuspensionPlacementRelease(),
    supportsEphemeralTextDeltas: () => client.supportsEphemeralTextDeltas(),
    journalStore: new HttpManagedSessionJournalStore(client),
    resourceStore: resources,
    publication: {
      owner: () => client.publicationOwner(),
      request: (path, body, token) =>
        client.publicationRequest(path, body, token),
      rememberAdmission: (publicationId, ref) =>
        client.rememberAdmission(publicationId, ref),
    },
    toolResultResources: {
      publish: (kind, bytes, resourceId) =>
        client.publishToolResult(kind, bytes, resourceId),
      read: (ref) => client.readResource(ref),
    },
    deliverables: {
      recordDeliverables: (request) => client.recordDeliverables(request),
      uploadDeliverableContent: (request) =>
        client.uploadDeliverableContent(request),
    },
    csiRetirement: {
      joinWriter: () => client.joinOriginalCsiWriter(),
      prepare: (records) => client.prepareOriginalCsiCommit(records),
      complete: (retirementId) =>
        client.completeOriginalCsiRetirement(retirementId),
    },
    assertWritable: () => client.assertWritable(),
    stopLocal: () => client.stopLocal(),
    stopWriterRenewal: () => client.stopWriterRenewal(),
    pauseWriterRenewal: () => client.pauseWriterRenewal(),
    resumeWriterRenewal: () => client.resumeWriterRenewal(),
    longestWriterLeaseMs: () => client.longestWriterLeaseMs(),
    quiesceOwnership: (placement) => client.quiesceOwnership(placement),
    releaseOwnership: (request) => client.releaseOwnership(request),
    ingestEvents: (request) => client.ingestEvents(request),
    close: () => client.seal(),
    setLifecycleAuthority: (authority) =>
      client.setLifecycleAuthority(authority),
    authorizeLifecycle: (kind) => client.authorizeLifecycle(kind),
    authorizeOrdinary: (kind) => client.authorizeOrdinary(kind),
    approvalSelection: () => client.approvalSelection(),
    skillGrants: (pins) => client.skillGrants(pins),
    modelConfig: (expectedDigest, kind) =>
      client.modelConfig(expectedDigest, kind),
    memory: (query) => client.memory(query),
    automationsCreate: (definition, idempotencyKey) =>
      client.automationsCreate(definition, idempotencyKey),
    automationsList: (cursor, limit) => client.automationsList(cursor, limit),
    automationsRetire: (automationId, idempotencyKey) =>
      client.automationsRetire(automationId, idempotencyKey),
    claimUserMessages: (promptId, initialOnly) =>
      client.claimUserMessages(promptId, initialOnly),
  };
}

/** Fixed inline observation; never opens the HTTP store or acquires a writer. */
export function readOnlyManagedSessionSnapshot(value: unknown) {
  const snapshot = asRecord(value, 'snapshot');
  if (snapshot['format'] !== 'qwen-csi-receipt-checkpoint-snapshot/1') {
    throw corrupt('snapshot format is unsupported.');
  }
  const sessionKey = assertManagedSessionKey(
    snapshot['sessionKey'] as ManagedSessionJsonValue,
    'snapshot sessionKey',
  );
  const head = parseRestoreHead(snapshot['head']);
  if (
    !['ACTIVE', 'SEALED'].includes(head.state) ||
    head.recoveryStatus !== 'READY' ||
    head.compactedThroughRevision !== 0
  ) {
    throw corrupt('snapshot recovery or compaction is unsupported.');
  }
  const rows = asArray(snapshot['transactions'], 'snapshot transactions');
  if (rows.length !== head.journalRevision || rows.length > 4096) {
    throw corrupt('snapshot transaction enumeration is incomplete.');
  }
  const transactions = rows.map(parseStoredTransaction);
  const chunks: Buffer[] = [];
  const references = new Map<string, Map<number, ManagedSessionDurableRef>>();
  let activationEpoch = 0;
  let checkpointResourceId: string | null = null;
  let totalBytes = 0;
  for (const [index, transaction] of transactions.entries()) {
    if (transaction.journalRevision !== index + 1) {
      throw corrupt('snapshot revisions are not contiguous.');
    }
    const bytes = decodeBase64(transaction.recordBytesBase64, 'recordBytes');
    totalBytes += bytes.length;
    if (
      bytes.length > MANAGED_SESSION_LIMITS.maxTransactionBytes ||
      totalBytes > 128 * 1024 * 1024 ||
      bytes.length !== transaction.byteLength ||
      sha256(bytes) !== transaction.recordDigest
    ) {
      throw corrupt('snapshot transaction bytes conflict.');
    }
    const descriptor = describeTransaction(
      decodeRecords(bytes),
      bytes,
      activationEpoch,
      sessionKey,
    );
    requireStoredTransactionMatches(transaction, descriptor);
    if ((index === 0) !== (descriptor.operation === 'session.create')) {
      throw corrupt('snapshot genesis is missing or repeated.');
    }
    activationEpoch = descriptor.activationEpoch;
    checkpointResourceId =
      descriptor.latestCheckpointResourceId ?? checkpointResourceId;
    for (const ref of descriptor.refs) {
      const revisions = references.get(ref.resourceId) ?? new Map();
      for (const prior of revisions.values()) requireSameRef(prior, ref);
      revisions.set(transaction.journalRevision, ref);
      references.set(ref.resourceId, revisions);
    }
    chunks.push(bytes);
  }
  const journalBytes = Buffer.concat(chunks);
  const scan = scanManagedSessionJournal(journalBytes, sessionKey);
  if (
    scan.header === undefined ||
    scan.uncommitted !== 0 ||
    scan.uncommittedBytes !== 0 ||
    scan.committed !== head.committedSequence ||
    scan.lastMarkerDigest !== head.lastCommitDigest ||
    (scan.activation?.epoch ?? 0) !== head.activationEpoch ||
    checkpointResourceId !== head.latestCheckpointResourceId
  ) {
    throw corrupt('snapshot bytes do not match its complete head.');
  }
  const resources = new Map<
    string,
    { ref: ManagedSessionDurableRef; bytes: Buffer }
  >();
  const resourceRevisions = new Map<string, number[]>();
  const resourceRows = asArray(snapshot['resources'], 'snapshot resources');
  let referenceRows = 0;
  if (resourceRows.length > 4096) {
    throw corrupt('snapshot resource enumeration is incomplete.');
  }
  for (const value of resourceRows) {
    const row = asRecord(value, 'snapshot resource');
    const ref = assertManagedSessionDurableRef(
      row['ref'] as ManagedSessionJsonValue,
      'snapshot resource ref',
    );
    if (resources.has(ref.resourceId))
      throw corrupt('snapshot resource is repeated.');
    const committedRevisions = asArray(
      row['referencedRevisions'],
      'resource revisions',
    ).map((value) => safeCounter(value, 'resource revision'));
    referenceRows += committedRevisions.length;
    if (
      referenceRows > 4096 ||
      committedRevisions.length === 0 ||
      committedRevisions.some(
        (revision, index) =>
          revision < 1 ||
          revision > head.journalRevision ||
          (index > 0 && revision <= committedRevisions[index - 1]),
      )
    ) {
      throw corrupt('snapshot resource reference revisions conflict.');
    }
    resourceRevisions.set(ref.resourceId, committedRevisions);
    const bytes = decodeBase64(
      string(row['bytesBase64'], 'bytesBase64'),
      'resource bytes',
    );
    totalBytes += bytes.length;
    if (
      totalBytes > 128 * 1024 * 1024 ||
      bytes.length !== ref.byteLength ||
      sha256(bytes) !== ref.digest
    ) {
      throw corrupt('snapshot resource bytes conflict.');
    }
    resources.set(ref.resourceId, { ref, bytes });
  }
  const pending = [...references.values()].flatMap((revisions) =>
    [...revisions.entries()].map(([revision, ref]) => ({ revision, ref })),
  );
  for (const { revision, ref } of pending) {
    if (!resourceRevisions.get(ref.resourceId)?.includes(revision)) {
      throw corrupt('snapshot direct resource reference is missing.');
    }
  }
  const visited = new Set<string>();
  while (pending.length > 0) {
    const { revision, ref } = pending.pop()!;
    const key = `${revision}\u0000${ref.resourceId}`;
    const stored = resources.get(ref.resourceId);
    if (stored === undefined) {
      // A manifest committed before the closure edge shipped names page
      // envelopes the Session never staged. Keep such a snapshot
      // inspectable by dropping the dangling page ref from the walk
      // without registering it — adding it would fire the enumeration
      // check below for exactly the snapshots this keeps readable
      // (#13930 R1-43). The same backward-compatibility applies to the
      // extension closure's legacy kinds: a snapshot committed before that
      // closure edge shipped recorded the bundle but never its contributions
      // child (nor the manifest's parts), so an absent one degrades instead of
      // condemning the whole snapshot (R3-1 / R7-1).
      if (
        ref.kind === MANAGED_TOOL_RESULT_KINDS.page ||
        LEGACY_EXTENSION_CLOSURE_KINDS.has(ref.kind)
      )
        continue;
      throw corrupt('snapshot resource is missing.');
    }
    if (resourceRevisions.get(ref.resourceId)![0] > revision) {
      // A pre-fix config_install edge may name a child that a later
      // transaction committed. Ignore the stale edge; the child's own
      // reference still registers it.
      if (LEGACY_EXTENSION_CLOSURE_KINDS.has(ref.kind)) {
        requireSameRef(stored.ref, ref);
        continue;
      }
      throw corrupt('snapshot dependency was not committed at its use.');
    }
    requireSameRef(stored.ref, ref);
    if (visited.has(key)) continue;
    visited.add(key);
    const revisions = references.get(ref.resourceId) ?? new Map();
    for (const prior of revisions.values()) requireSameRef(prior, ref);
    revisions.set(revision, ref);
    references.set(ref.resourceId, revisions);
    const nested = collectNestedResourceRefs(ref, stored.bytes);
    pending.push(...nested.map((ref) => ({ revision, ref })));
  }
  if (resources.size !== references.size) {
    throw corrupt('snapshot resource enumeration conflicts.');
  }
  for (const [resourceId, revisions] of references) {
    const actual = resourceRevisions.get(resourceId)!;
    if (actual.some((revision) => !revisions.has(revision))) {
      throw corrupt('snapshot resource reference revisions conflict.');
    }
  }
  const rejectWrite = async (): Promise<never> => {
    throw corrupt('snapshot inspection cannot write.');
  };
  const journal: ManagedSessionJournalHandle = {
    sessionKey,
    read: async () =>
      applyActivationLease(
        scanManagedSessionJournal(journalBytes, sessionKey),
        head.activationLease,
      ),
    appendTransaction: rejectWrite,
    blockRecovery: rejectWrite,
    seal: rejectWrite,
    // A snapshot-inspection handle has no open writer; nothing can append.
    writerSealed: true,
    abort: rejectWrite,
  };
  const resourceStore: ManagedSessionResourceStore = {
    publish: rejectWrite,
    read: async (ref) => {
      const stored = resources.get(ref.resourceId);
      if (stored === undefined) throw corrupt('snapshot resource is missing.');
      requireSameRef(stored.ref, ref);
      return Buffer.from(stored.bytes);
    },
  };
  return { sessionKey, head, transactions, journal, resources: resourceStore };
}

class HttpManagedSessionJournalStore implements ManagedSessionJournalStore {
  private handle: ManagedSessionJournalHandle | undefined;
  private opening: Promise<ManagedSessionJournalHandle> | undefined;

  constructor(private readonly client: ManagedSessionStoreHttpClient) {}

  async open(request: {
    readonly sessionKey: ManagedSessionKey;
  }): Promise<ManagedSessionJournalHandle> {
    if (!managedSessionKeysEqual(request.sessionKey, this.client.sessionKey)) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session store belongs to a different session.',
      );
    }
    if (this.handle !== undefined) return this.handle;
    if (this.opening !== undefined) return this.opening;
    const opening = (async () => {
      await this.client.acquireWriter();
      const handle = new HttpManagedSessionJournalHandle(this.client);
      this.handle = handle;
      return handle;
    })();
    this.opening = opening;
    try {
      return await opening;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }
}

class HttpManagedSessionJournalHandle implements ManagedSessionJournalHandle {
  readonly sessionKey: ManagedSessionKey;

  constructor(private readonly client: ManagedSessionStoreHttpClient) {
    this.sessionKey = client.sessionKey;
  }

  read(
    options: {
      readonly maxBytes?: number;
    } = {},
  ): Promise<ManagedSessionJournalScan> {
    return this.client.readJournal(options.maxBytes);
  }

  readCommittedEvents(
    options: {
      readonly afterSequence?: number;
      readonly limit?: number;
    } = {},
  ): Promise<readonly ManagedSessionEvent[]> {
    return this.client.readCommittedEvents(options);
  }

  lookupTransaction(
    operation: string,
    commandId: string,
  ): Promise<ManagedSessionCommittedTransaction | undefined> {
    return this.client.lookupTransaction(operation, commandId);
  }

  sendHeldCommits(): Promise<void> {
    return this.client.sendHeldCommits();
  }

  async appendTransaction(
    records: readonly unknown[],
    parsed?: ManagedSessionParsedTransaction,
    options?: ManagedSessionAppendOptions,
  ): Promise<void> {
    try {
      await this.client.appendTransaction(records, parsed, options);
    } catch (error) {
      if (
        !(error instanceof ManagedSessionCommitRejectedError) &&
        !(error instanceof ManagedSessionAppendUnsettledError)
      )
        this.client.stopWriterRenewal();
      throw error;
    }
  }

  renewActivation(
    request: Parameters<
      NonNullable<ManagedSessionJournalHandle['renewActivation']>
    >[0],
  ): Promise<ManagedSessionActivationLease | undefined> {
    return this.client.renewActivation(request);
  }

  bootLeaseDurationMs(): number | undefined {
    return this.client.bootLeaseMs();
  }

  async settleAppend(): Promise<'landed' | 'absent'> {
    try {
      return await this.client.settleAppend();
    } catch (error) {
      // A permanent settlement failure (another writer owns the position, a
      // malformed head) fences the log exactly like a failed append, so the
      // keepalive must stop instead of extending a lease this writer can no
      // longer use. An unsettled answer stays recoverable.
      if (!(error instanceof ManagedSessionAppendUnsettledError)) {
        this.client.stopWriterRenewal();
        // A settlement may have acquired a fresh lease just before proving
        // the fence. Seal it so the takeover it asks for can start.
        await this.client.seal().catch(() => undefined);
      }
      throw error;
    }
  }

  blockRecovery(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void> {
    return this.client.blockRecovery(request);
  }

  async seal(
    _commit?: ManagedSessionCommitProof,
    wake?: ManagedSessionWakeStamp,
  ): Promise<void> {
    await this.client.publishRecoveryImage();
    return this.client.seal(wake);
  }

  get writerSealed(): boolean {
    return this.client.writerSealed;
  }

  abort(): Promise<void> {
    return this.client.seal();
  }
}

const EXTENSION_RECORD_KINDS = new Set(
  Object.keys(MANAGED_EXTENSION_RECORD_BODIES).map(
    (domain) => `managed-${domain}`,
  ),
);

const KNOWN_RESOURCE_LIMIT = 32;

// Resources a pre-closure-edge snapshot may name without having staged them:
// extension contribution children, plus the children a pre-fix config_install
// record named. The inspection, native-page and commit walks degrade an absent
// or later-committed one instead of condemning the snapshot. One constant so
// the walks cannot drift (R7-1).
const LEGACY_EXTENSION_CLOSURE_KINDS = new Set([
  'managed-extension-contributions',
  'managed-extension-contributions-part',
  'managed-extension-config-bundle',
  'managed-extension-root',
  'managed-extension-stage-ack',
  'managed-extension-enable-ack',
]);

class HttpManagedSessionResourceStore implements ManagedSessionResourceStore {
  private readonly staged = new Map<
    string,
    {
      ref: ManagedSessionDurableRef;
      bytes: Buffer;
      external?: boolean;
      nested?: ManagedSessionDurableRef[];
    }
  >();
  // The references of resources the store already holds, so a commit that
  // closes over one again needs neither its read of up to 32 MiB nor a parse:
  // a Hosted model request is committed again by its attempt's terminal event,
  // and every model round's commits reach the Session's definition. Resources
  // never change, so an entry stays true; the bound keeps the recent ones.
  private readonly known = new Map<
    string,
    { ref: ManagedSessionDurableRef; nested: ManagedSessionDurableRef[] }
  >();
  private readonly cached = new VerifiedResourceCache();
  private client: ManagedSessionStoreHttpClient | undefined;

  bind(client: ManagedSessionStoreHttpClient): void {
    this.client = client;
  }

  async publish(
    kind: string,
    source: Buffer,
    resourceId?: string,
    nestedRefs?: readonly ManagedSessionDurableRef[],
  ): Promise<ManagedSessionDurableRef> {
    const safeKind = assertManagedSessionStableId(kind, 'resource kind');
    const nested = nestedRefs?.map((nestedRef) =>
      assertManagedSessionDurableRef(
        nestedRef as unknown as ManagedSessionJsonValue,
        'nested resource',
      ),
    );
    const maxBytes = managedSessionInlineResourceBytes(safeKind);
    const bytes = Buffer.from(source);
    const ref: ManagedSessionDurableRef = {
      resourceId: resourceId ?? randomUUID(),
      kind: safeKind,
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: sha256(bytes),
    };
    if (source.byteLength > maxBytes) {
      if (this.client === undefined) {
        throw new ManagedSessionRecordError(
          `resource bytes exceed the ${maxBytes}-byte inline limit (kind=${safeKind}, bytes=${source.byteLength}); OSS storage is not enabled.`,
        );
      }
      await this.client.externalizeResource(ref, bytes);
      this.staged.set(ref.resourceId, { ref, bytes, external: true, nested });
      return ref;
    }
    this.staged.set(ref.resourceId, { ref, bytes, nested });
    return ref;
  }

  async read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    const validated = assertManagedSessionDurableRef(
      ref as unknown as ManagedSessionJsonValue,
      'resource',
    );
    const staged = this.staged.get(validated.resourceId);
    if (staged !== undefined) {
      requireSameRef(staged.ref, validated);
      return Buffer.from(staged.bytes);
    }
    const cached = this.cached.get(validated.resourceId);
    if (cached !== undefined) {
      requireSameRef(cached.ref, validated);
      return Buffer.from(cached.bytes);
    }
    if (this.client === undefined) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session resource store is not bound.',
      );
    }
    const bytes = await this.client.readResource(validated);
    this.cached.set(validated, bytes);
    return bytes;
  }

  async readMessageBodies(
    refs: readonly ManagedSessionDurableRef[],
  ): Promise<Buffer[]> {
    const validated = refs.map((ref) =>
      assertManagedSessionDurableRef(
        ref as unknown as ManagedSessionJsonValue,
        'resource',
      ),
    );
    const results = new Array<Buffer | undefined>(validated.length);
    const missingById = new Map<
      string,
      { ref: ManagedSessionDurableRef; indices: number[] }
    >();
    let allMissingBatchable = Boolean(this.client);
    for (let i = 0; i < validated.length; i++) {
      const ref = validated[i]!;
      const staged = this.staged.get(ref.resourceId);
      if (staged !== undefined) {
        requireSameRef(staged.ref, ref);
        results[i] = Buffer.from(staged.bytes);
        continue;
      }
      const cached = this.cached.get(ref.resourceId);
      if (cached !== undefined) {
        requireSameRef(cached.ref, ref);
        results[i] = Buffer.from(cached.bytes);
        continue;
      }
      const existing = missingById.get(ref.resourceId);
      if (existing !== undefined) {
        requireSameRef(existing.ref, ref);
        existing.indices.push(i);
      } else {
        missingById.set(ref.resourceId, { ref, indices: [i] });
        if (
          ref.kind !== MANAGED_MESSAGE_KIND ||
          ref.byteLength > MANAGED_MESSAGE_INLINE_BYTES
        ) {
          allMissingBatchable = false;
        }
      }
    }
    if (missingById.size === 0) {
      return results as Buffer[];
    }
    if (
      allMissingBatchable &&
      this.client &&
      missingById.size > 1 &&
      missingById.size <= MANAGED_MESSAGE_READ_BATCH_SIZE
    ) {
      const entries = [...missingById.values()];
      const bodies = await this.client.readMessageBatch(
        entries.map((entry) => entry.ref),
      );
      if (bodies) {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]!;
          const body = bodies[i]!;
          this.cached.set(entry.ref, body);
          results[entry.indices[0]!] = body;
          for (let j = 1; j < entry.indices.length; j++) {
            results[entry.indices[j]!] = Buffer.from(body);
          }
        }
        return results as Buffer[];
      }
    }
    for (const entry of missingById.values()) {
      const body = await this.read(entry.ref);
      results[entry.indices[0]!] = body;
      for (let j = 1; j < entry.indices.length; j++) {
        results[entry.indices[j]!] = Buffer.from(body);
      }
    }
    return results as Buffer[];
  }

  // Existence probe for the commit-side closure walk: a staged or cached
  // resource is present; a persisted one is present unless the store answers
  // 404. Any other failure stays fatal (R6-1).
  private async has(ref: ManagedSessionDurableRef): Promise<boolean> {
    if (this.staged.has(ref.resourceId)) return true;
    const cached = this.cached.peek(ref.resourceId);
    if (cached !== undefined) {
      requireSameRef(cached.ref, ref);
      return true;
    }
    try {
      await this.read(ref);
      return true;
    } catch (error) {
      if (error instanceof ManagedSessionStoreHttpError && error.status === 404)
        return false;
      throw error;
    }
  }

  async commitResources(
    refs: readonly ManagedSessionDurableRef[],
  ): Promise<CommitResource[]> {
    const closure = new Map<string, ManagedSessionDurableRef>();
    const pending = [...refs];
    while (pending.length > 0) {
      const ref = pending.pop()!;
      const existing = closure.get(ref.resourceId);
      if (existing !== undefined) {
        requireSameRef(existing, ref);
        continue;
      }
      closure.set(ref.resourceId, ref);
      if (
        closure.size >
        HTTP_MANAGED_SESSION_STORE_CONTRACT.maxResourcesPerTransaction
      ) {
        throw new ManagedSessionRecordError(
          `a Managed Session transaction references more than ${HTTP_MANAGED_SESSION_STORE_CONTRACT.maxResourcesPerTransaction} resources.`,
        );
      }
      const staged = this.staged.get(ref.resourceId);
      if (staged !== undefined) {
        requireSameRef(staged.ref, ref);
        // Declared references come from the publisher's own bytes, so they are
        // not parsed here; the store still validates the resource at commit.
        const nested =
          staged.nested ?? collectNestedResourceRefs(ref, staged.bytes);
        const children =
          ref.kind === CHECKPOINT_HISTORY_KIND
            ? nested.filter((child) => this.staged.has(child.resourceId))
            : nested;
        const present = await Promise.all(
          children.map(async (child) =>
            LEGACY_EXTENSION_CLOSURE_KINDS.has(child.kind)
              ? await this.has(child)
              : true,
          ),
        );
        for (let i = 0; i < children.length; i++) {
          // A re-staged legacy bundle may name a contributions child (or part)
          // that was never uploaded; degrade it like the persisted arm (R7-1).
          if (!present[i]) continue;
          pending.push(children[i]!);
        }
      } else if (
        ref.kind !== CHECKPOINT_HISTORY_KIND &&
        isReferenceContainer(ref.kind)
      ) {
        const known = this.known.get(ref.resourceId);
        if (known !== undefined) requireSameRef(known.ref, ref);
        const children =
          known?.nested ?? collectNestedResourceRefs(ref, await this.read(ref));
        this.remember(ref, children);
        const present = await Promise.all(
          children.map(async (nested) =>
            LEGACY_EXTENSION_CLOSURE_KINDS.has(nested.kind)
              ? await this.has(nested)
              : true,
          ),
        );
        for (let i = 0; i < children.length; i++) {
          // A legacy bundle may name a contributions child (or part) that was
          // never staged — the commit-side counterpart of the read-side
          // tolerance (R6-1 / R7-1). Drop only an absent one from the closure;
          // a present or conflicting one stays fatal.
          if (!present[i]) continue;
          pending.push(children[i]!);
        }
      }
    }
    return [...closure.values()].map((ref) => {
      const staged = this.staged.get(ref.resourceId);
      if (staged !== undefined) requireSameRef(staged.ref, ref);
      return {
        resourceId: ref.resourceId,
        kind: ref.kind,
        schemaVersion: ref.schemaVersion,
        byteLength: ref.byteLength,
        digest: ref.digest,
        ...(staged === undefined || staged.external
          ? {}
          : { bytesBase64: staged.bytes.toString('base64') }),
      };
    });
  }

  releaseCommitted(refs: readonly ManagedSessionDurableRef[]): void {
    for (const ref of refs) {
      const staged = this.staged.get(ref.resourceId);
      if (staged !== undefined) {
        this.cached.set(staged.ref, staged.bytes);
        if (staged.nested !== undefined)
          this.remember(staged.ref, staged.nested);
      }
      this.staged.delete(ref.resourceId);
    }
  }

  clear(): void {
    this.staged.clear();
    this.known.clear();
    this.cached.clear();
  }

  private remember(
    ref: ManagedSessionDurableRef,
    nested: ManagedSessionDurableRef[],
  ): void {
    this.known.delete(ref.resourceId);
    this.known.set(ref.resourceId, { ref, nested });
    if (this.known.size > KNOWN_RESOURCE_LIMIT)
      this.known.delete(this.known.keys().next().value!);
  }
}

interface NativeSnapshotManifest {
  readonly snapshotId: string;
  readonly coveredJournalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly resourceCount: number;
  readonly lastPageDigest: string;
}

interface CommitResource {
  readonly resourceId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly byteLength: number;
  readonly digest: string;
  readonly bytesBase64?: string;
}

interface TransactionDescriptor {
  readonly transactionId: string;
  readonly operation: string;
  readonly commandId: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string | null;
  readonly previousCommitDigest: string | null;
  readonly commitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly refs: ManagedSessionDurableRef[];
}

/**
 * Commits the Store accepts in `transactions:commit-batch`: they take no lock
 * beyond the Session root (design 2026-12-21-hosted-journal-commit-batching).
 */
const BATCHABLE_OPERATIONS: ReadonlySet<string> = new Set([
  'commitMessage',
  'hostedModelAttempt',
  'hostedBatchPlan',
]);
const MAX_BATCH_TRANSACTIONS = 8;

/** A commit the client holds until it can send it with the next one. */
interface HeldCommit {
  readonly body: {
    readonly recordBytes: Buffer;
    readonly descriptor: TransactionDescriptor;
    readonly commitResources: readonly CommitResource[];
    readonly commitBody: Readonly<Record<string, unknown>>;
  };
  readonly records: readonly unknown[];
  readonly parsed?: ManagedSessionParsedTransaction;
}

function heldBytes(entry: HeldCommit): number {
  return entry.body.commitResources.reduce(
    (sum, resource) => sum + (resource.bytesBase64?.length ?? 0),
    entry.body.recordBytes.length,
  );
}

class ManagedSessionStoreHttpClient {
  supportsExecutionDiagnostics(): boolean {
    return true;
  }
  supportsModelDiagnostics(): boolean {
    return true;
  }
  supportsWakeDispatch(): boolean {
    return this.grant?.wakeDispatch === true;
  }

  supportsRuntimeObservation(): boolean {
    return this.grant?.runtimeObservation === true;
  }

  supportsActionParking(): boolean {
    return this.grant?.actionParking === true;
  }

  actionParkIdleMs(): number | undefined {
    return this.grant?.actionParkIdleMs;
  }

  supportsBackgroundActionParking(): boolean {
    return this.grant?.backgroundActionParking === true;
  }

  supportsWakeActionParking(): boolean {
    return this.grant?.wakeActionParking === true;
  }

  supportsSuspensionPlacementRelease(): boolean {
    return this.grant?.suspensionPlacementRelease === true;
  }

  supportsEphemeralTextDeltas(): boolean {
    return this.grant?.ephemeralTextDeltas === true;
  }

  readonly sessionKey: ManagedSessionKey;
  private readonly baseUrl: string;
  readonly writerId: string;
  private readonly writerToken: string;
  private readonly leaseDurationMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private grant: WriterGrant | undefined;
  private renewPromise: Promise<void> | undefined;
  private ownershipRelease?: {
    request: HostedHarnessReleaseRequest;
    body: Readonly<Record<string, unknown>>;
    receipt?: HostedHarnessReleaseReceipt;
  };
  /**
   * The re-acquisition a lapsed lease started. Seal and local stop await it
   * so they never read the grant-less window as "never held a writer", and a
   * late grant is sealed instead of adopted by a closed client.
   */
  private acquirePromise: Promise<void> | undefined;
  private renewingAuthority?: ManagedSessionLifecycleAuthority;
  private renewTimer: NodeJS.Timeout | undefined;
  private renewalStopped = false;
  /** The work poll stalled; unlike renewalStopped this is no fence. */
  private renewalPaused = false;
  private longestLeaseMs: number;
  /**
   * The lease the current grant was issued for, which paces its renewals: a
   * grant may advertise the boot lease while it still carries a shorter one.
   */
  private grantedLeaseMs: number;
  private retirementJoin?: Promise<void>;
  private readonly writerRenewalFailures: unknown[] = [];
  private messageBatchUnavailable = false;
  private preparedRetirement?: {
    recordDigest: string;
    commitBodyBase64: string;
    preparedCommitSha256: string;
  };
  private sealed = false;
  /** Settles once every seal started so far has answered. */
  private sealsAnswered?: Promise<void>;
  /**
   * The last failure of a seal that may have landed; acquireWriter refuses
   * while it is set. A writer-conflict refusal clears it, and once a seal
   * succeeds `sealed` refuses first.
   */
  private uncertainSeal?: Error;
  private locallyStopped = false;
  private lifecycleAuthority?: ManagedSessionLifecycleAuthority;
  /** Commits already applied by the authority and not yet sent. */
  private heldCommits: HeldCommit[] = [];
  /** The batch on its way to the Store; nothing else may overtake it. */
  private heldFlush: Promise<void> | undefined;
  /** A refused batch: the authority is ahead of the log, so appends stop. */
  private batchFailure: Error | undefined;
  /**
   * The commit whose outcome the store could not observe. Its record digest
   * and the revision it was submitted against are kept so the next attempt
   * can ask the durable head whether it landed instead of assuming the log is
   * dead; a lapsed writer lease is re-acquirable, so the answer is knowable.
   */
  private pendingAppend:
    | {
        readonly recordDigest: string;
        readonly baseRevision: number;
        readonly commitResources?: readonly CommitResource[];
        readonly descriptor?: TransactionDescriptor;
        /** Every commit of an unacknowledged batch, last one included. */
        readonly batch?: readonly HeldCommit[];
        /** The batch's last commit is the authority's own, resubmitted by it. */
        readonly batchCarriesAppend?: boolean;
      }
    | undefined;

  get writerSealed(): boolean {
    return this.sealed;
  }

  setLifecycleAuthority(authority?: ManagedSessionLifecycleAuthority): void {
    this.lifecycleAuthority = authority;
  }

  async authorizeOrdinary(
    kind?: 'legacy-close' | `configuration:${string}`,
  ): Promise<void> {
    await this.assertWritable();
    await this.json('/execution:authorize', 'POST', {
      ...(kind ? { kind } : {}),
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: this.grant!.writerGeneration,
    });
  }

  async claimUserMessages(
    promptId: string,
    initialOnly?: boolean,
  ): Promise<ManagedQueuedUserMessage[]> {
    // The claim itself checks the writer and its lease under the head lock.
    await this.ensureWriter();
    let value: unknown;
    try {
      value = await this.json('/user-messages:claim', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: this.requireGrant().writerGeneration,
        promptId,
        initialOnly: initialOnly ?? false,
      });
    } catch (error) {
      if (
        error instanceof ManagedSessionStoreHttpError &&
        error.status === 404 &&
        error.remoteCode === 'not_found'
      )
        return [];
      throw error;
    }
    if (!Array.isArray(value) || value.length > 32)
      throw corrupt('invalid user message queue.');
    return value.map((entry) => {
      const message = asRecord(entry, 'queued user message');
      if (
        typeof message['id'] !== 'string' ||
        !message['id'].startsWith('umsg_') ||
        !Number.isSafeInteger(message['revision']) ||
        Number(message['revision']) < 1 ||
        !Array.isArray(message['input'])
      )
        throw corrupt('invalid queued user message.');
      return {
        id: message['id'],
        revision: Number(message['revision']),
        input: message['input'],
      };
    });
  }

  async memory(query: ManagedMemoryQuery): Promise<unknown> {
    // Admission checks the writer and its lease under the head lock.
    await this.ensureWriter();
    return this.withRetry(false, 'POST', '/memory:query', async (timeoutMs) => {
      const response = await this.request(
        '/memory:query',
        'POST',
        {
          ...query,
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: this.grant!.writerGeneration,
        },
        Math.min(timeoutMs, 6_000),
      );
      const reader = response.body?.getReader();
      if (!reader) throw corrupt('Memory response has no body.');
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          length += item.value.byteLength;
          if (length > 64 * 1024) {
            await reader.cancel();
            throw corrupt('Memory response exceeds its byte limit.');
          }
          chunks.push(item.value);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch (error) {
        if (error instanceof TypeError || error instanceof DOMException)
          throw new ManagedSessionStoreTransportError(
            'Managed memory response failed.',
          );
        if (error instanceof SyntaxError)
          throw corrupt('Memory response is invalid JSON.');
        throw error;
      } finally {
        reader.releaseLock();
      }
    });
  }

  /**
   * Fixed-interval /loop: create an H6 definition bound to this Session.
   * The Idempotency-Key derives from the tool execution's identity, so a
   * re-drive meets the claim or the replay rather than minting a second
   * definition. A transport fault is not retried here — the tool execution
   * stays pending and its re-drive reuses the key (design decision 9).
   */
  async automationsCreate(
    definition: ManagedAutomationDefinitionInput,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult> {
    await this.assertWritable();
    return this.withRetry(
      false,
      'POST',
      '/automations:create',
      async (timeoutMs) => {
        const response = await this.request(
          '/automations:create',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            definition,
          },
          timeoutMs,
          'application/json',
          { 'Idempotency-Key': idempotencyKey },
        );
        return parseAutomationResult(
          await readAutomationJson(response),
          'POST /automations:create',
        );
      },
    );
  }

  /** One page of the bound Session's definitions (ungated, Session-scoped). */
  async automationsList(
    cursor?: string,
    limit?: number,
  ): Promise<ManagedAutomationPage> {
    await this.assertWritable();
    return this.withRetry(
      false,
      'POST',
      '/automations:list',
      async (timeoutMs) => {
        const response = await this.request(
          '/automations:list',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            ...(cursor === undefined ? {} : { cursor }),
            ...(limit === undefined ? {} : { limit }),
          },
          timeoutMs,
        );
        return parseAutomationPage(
          await readAutomationJson(response),
          'POST /automations:list',
        );
      },
    );
  }

  /** Retire a definition of the bound Session; a retired id answers the replay. */
  async automationsRetire(
    automationId: string,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult> {
    await this.assertWritable();
    return this.withRetry(
      false,
      'POST',
      '/automations:retire',
      async (timeoutMs) => {
        const response = await this.request(
          '/automations:retire',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            automationId,
          },
          timeoutMs,
          'application/json',
          { 'Idempotency-Key': idempotencyKey },
        );
        return parseAutomationResult(
          await readAutomationJson(response),
          'POST /automations:retire',
        );
      },
    );
  }

  async modelConfig(
    expectedDigest: string,
    kind?: 'legacy-close',
  ): Promise<unknown> {
    if (!/^sha256:[0-9a-f]{64}$/u.test(expectedDigest)) {
      throw corrupt('model configuration digest is invalid.');
    }
    await this.assertWritable();
    return this.withRetry(
      true,
      'POST',
      '/model-config:query',
      async (timeoutMs) => {
        const response = await this.request(
          '/model-config:query',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            expectedDigest,
            ...(kind ? { kind } : {}),
          },
          timeoutMs,
        );
        const reader = response.body?.getReader();
        if (!reader) throw corrupt('Model configuration response has no body.');
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            let item: ReadableStreamReadResult<Uint8Array>;
            try {
              item = await reader.read();
            } catch (error) {
              if (error instanceof TypeError || error instanceof DOMException) {
                throw new ManagedSessionStoreTransportError(
                  'Managed Session Store model configuration response failed.',
                );
              }
              throw error;
            }
            if (item.done) break;
            length += item.value.byteLength;
            if (length > 16 * 1024) {
              await reader.cancel();
              throw corrupt(
                'Model configuration response exceeds its byte limit.',
              );
            }
            chunks.push(item.value);
          }
          try {
            return JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            ) as unknown;
          } catch {
            throw corrupt('Model configuration response is invalid JSON.');
          }
        } finally {
          reader.releaseLock();
        }
      },
    );
  }

  async approvalSelection(): Promise<
    ManagedSessionApprovalSelection | undefined
  > {
    await this.assertWritable();
    const value = await this.json('/approval:query', 'POST', {
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: this.grant!.writerGeneration,
    });
    if (value === null) return undefined;
    const selection = asRecord(value, 'approval selection');
    if (
      Object.keys(selection).length !==
        (selection['permissionRules'] === undefined ? 2 : 3) ||
      !['default', 'auto-edit', 'yolo', 'auto'].includes(
        String(selection['mode']),
      ) ||
      typeof selection['mode'] !== 'string' ||
      typeof selection['revision'] !== 'number' ||
      !Number.isSafeInteger(selection['revision']) ||
      selection['revision'] < 0
    )
      throw corrupt('approval selection is invalid.');
    let permissionRules: ManagedPermissionRules | undefined;
    try {
      permissionRules =
        selection['permissionRules'] === undefined
          ? undefined
          : nonEmptyManagedPermissionRules(
              parseManagedPermissionRules(selection['permissionRules']),
            );
    } catch {
      throw corrupt('approval selection rules are invalid.');
    }
    if (
      selection['revision'] === 0 &&
      (selection['mode'] === 'auto' || permissionRules)
    )
      throw corrupt('approval selection revision is invalid.');
    return {
      mode: selection['mode'] as ManagedSessionApprovalSelection['mode'],
      revision: selection['revision'],
      ...(permissionRules ? { permissionRules } : {}),
    };
  }

  async skillGrants(
    pins?: readonly ManagedExtensionPin[],
  ): Promise<ManagedSessionSkillGrantAuthorization | undefined> {
    await this.assertWritable();
    let value: unknown;
    try {
      value = await this.json('/skill-grants:query', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: this.grant!.writerGeneration,
        ...(pins ? { pins } : {}),
        includeMcpTrust: true,
        includeSubagents: true,
      });
    } catch (error) {
      if (
        error instanceof ManagedSessionStoreHttpError &&
        error.status === 404 &&
        error.remoteCode === 'not_found'
      ) {
        return undefined;
      }
      throw error;
    }
    if (value === null) return undefined;
    try {
      return parseManagedSessionSkillGrantAuthorization(value);
    } catch {
      throw corrupt('skill grant authorization is invalid.');
    }
  }

  async authorizeLifecycle(kind?: 'close' | 'delete'): Promise<void> {
    if (kind) await this.assertWritable();
    const grant = this.grant;
    if (!grant)
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is not active.',
      );
    await this.json('/lifecycle:authorize', 'POST', {
      ...(kind ? { kind } : {}),
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: grant.writerGeneration,
    });
  }
  private readonly publicationAdmissions = new Map<string, string>();
  private readonly recoveryImages: HttpManagedSessionStoreOptions['recoveryImages'];
  private images: RecoveryImageTracker | undefined;
  private readonly revisionAnchors: Array<{
    readonly firstSequence: number;
    readonly journalRevision: number;
  }> = [];

  private recordRevisionAnchor(
    firstSequence: number,
    journalRevision: number,
  ): void {
    if (firstSequence < 1 || journalRevision < 1) return;
    const last = this.revisionAnchors.at(-1);
    if (
      last !== undefined &&
      (journalRevision <= last.journalRevision ||
        firstSequence <= last.firstSequence ||
        journalRevision - last.journalRevision < 64)
    ) {
      return;
    }
    this.revisionAnchors.push({ firstSequence, journalRevision });
  }

  private anchorAfterRevisionForSequence(targetSequence: number): number {
    let lo = 0;
    let hi = this.revisionAnchors.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const anchor = this.revisionAnchors[mid]!;
      if (anchor.firstSequence <= targetSequence) {
        best = anchor.journalRevision - 1;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  constructor(
    options: HttpManagedSessionStoreOptions,
    private readonly resources: HttpManagedSessionResourceStore,
  ) {
    this.sessionKey = options.sessionKey;
    this.writerId = assertManagedSessionStableId(options.writerId, 'writerId');
    this.writerToken =
      options.writerToken ?? randomBytes(32).toString('base64url');
    if (!WRITER_TOKEN.test(this.writerToken)) {
      throw new ManagedSessionRecordError(
        'writerToken must be a 32-512 character Base64URL secret.',
      );
    }
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.longestLeaseMs = this.leaseDurationMs;
    this.grantedLeaseMs = this.leaseDurationMs;
    if (
      !Number.isInteger(this.leaseDurationMs) ||
      this.leaseDurationMs <
        HTTP_MANAGED_SESSION_STORE_CONTRACT.minimumLeaseDurationMs ||
      this.leaseDurationMs >
        HTTP_MANAGED_SESSION_STORE_CONTRACT.maximumLeaseDurationMs
    ) {
      throw new ManagedSessionRecordError(
        'leaseDurationMs must be an integer from 1000 through 300000.',
      );
    }
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1) {
      throw new ManagedSessionRecordError(
        'requestTimeoutMs must be a positive integer.',
      );
    }
    const parsed = new URL(options.baseUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new ManagedSessionRecordError(
        'baseUrl must be an HTTP(S) URL without credentials, query, or fragment.',
      );
    }
    if (
      parsed.protocol === 'http:' &&
      !isLoopbackHostname(parsed.hostname) &&
      options.allowInsecureHttp !== true
    ) {
      throw new ManagedSessionRecordError(
        'baseUrl uses plaintext HTTP on a non-loopback host; writer tokens would cross the wire unencrypted. Pass allowInsecureHttp: true to opt in.',
      );
    }
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? managedSessionStoreFetch;
    this.recoveryImages = options.recoveryImages;
  }

  async acquireWriter(): Promise<void> {
    if (this.ownershipRelease)
      throw corrupt('ownership release has fenced this writer.');
    if (this.grant !== undefined || this.sealed || this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
    }
    // A seal that failed without the Store refusing it may have landed, and
    // the Store gives a sealed head a new writer generation on acquire. Stay
    // unsettled until a later seal succeeds or meets a writer conflict.
    if (this.uncertainSeal !== undefined)
      throw new ManagedSessionAppendUnsettledError(this.uncertainSeal);
    const grant = parseWriterGrant(
      await this.json('/writers:acquire', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        leaseMillis: this.leaseDurationMs,
      }),
    );
    this.grant = grant;
    this.grantedLeaseMs = this.leaseDurationMs;
    // Sanitized writer-grant observation (review #14522): the boot id and
    // generation, never the lease token.
    debugLogger.debug(
      `Managed Session Store writer acquired: session=${this.sessionKey.sessionId} writerId=${this.writerId} acquiredWriterGeneration=${grant.writerGeneration} journalRevision=${grant.journalRevision} committedSequence=${grant.committedSequence} leaseUntil=${new Date(grant.leaseUntil).toISOString()}`,
    );
    this.scheduleRenewal();
  }

  async readJournal(maxBytes?: number): Promise<ManagedSessionJournalScan> {
    await this.ensureWriter();
    const mode = maxBytes === undefined ? this.recoveryImages : undefined;
    const response = asRecord(
      await this.json(
        `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&includeNativeSnapshot=true${mode ? '&includeRecoveryImage=true' : ''}`,
        'GET',
      ),
      'restore head',
    );
    const head = parseRestoreHead(response);
    this.requireHeadMatchesGrant(head);
    // Sanitized grant/head pair (review #14522): a restored head that
    // matches the acquired writer generation proves the previous boot's
    // writer stayed fenced; the lease-active verdict is implied by the
    // acquire itself succeeding.
    debugLogger.debug(
      `Managed Session Store restore head matches grant: session=${this.sessionKey.sessionId} writerId=${this.writerId} acquiredWriterGeneration=${this.requireGrant().writerGeneration} headGeneration=${head.writerGeneration} journalRevision=${head.journalRevision} committedSequence=${head.committedSequence} state=${head.state}`,
    );
    this.images = undefined;
    if (mode === undefined) return this.replayJournal(head, response, maxBytes);
    const restored = await restoreWithRecoveryImage(this, mode, head, response);
    this.images = restored.tracker;
    return restored.scan;
  }

  async replayJournal(
    head: RestoreHead,
    response: Record<string, unknown>,
    maxBytes: number | undefined,
    image?: ManagedRecoveryImage,
  ): Promise<ManagedSessionJournalScan> {
    const usesSnapshot = response['nativeSnapshot'] != null;
    const chained = usesSnapshot || image !== undefined;
    const chunks: Buffer[] = [];
    const lines: ManagedSessionJournalLine[] = [];
    this.revisionAnchors.splice(0, Infinity, ...(image?.anchors ?? []));
    const start = image?.binding;
    let afterRevision = start?.coveredJournalRevision ?? 0;
    let activationEpoch = start?.activationEpoch ?? 0;
    let committedSequence = start?.committedSequence ?? 0;
    let lastCommitDigest = start?.lastCommitDigest ?? null;
    let latestCheckpointResourceId = start?.latestCheckpointResourceId ?? null;
    const intern = createManagedSessionEventInterner(this.sessionKey);
    const append = (value: unknown): TransactionDescriptor => {
      const transaction = parseStoredTransaction(value);
      if (
        transaction.journalRevision !== afterRevision + 1 ||
        (usesSnapshot && transaction.journalRevision > head.journalRevision)
      ) {
        throw corrupt('transaction revisions are not contiguous.');
      }
      const bytes = decodeBase64(
        transaction.recordBytesBase64,
        'recordBytesBase64',
      );
      if (
        bytes.byteLength !== transaction.byteLength ||
        sha256(bytes) !== transaction.recordDigest
      ) {
        throw corrupt('transaction bytes do not match their metadata.');
      }
      const decoded = decodeLines(bytes, intern);
      const descriptor = describeDecodedTransaction(
        decoded,
        bytes,
        activationEpoch,
        this.sessionKey,
      );
      requireStoredTransactionMatches(transaction, descriptor);
      if (
        chained &&
        (transaction.previousCommitDigest !== lastCommitDigest ||
          (afterRevision === 0
            ? transaction.operation !== 'session.create' ||
              transaction.eventCount !== 0
            : transaction.operation === 'session.create' ||
              transaction.firstSequence !== committedSequence + 1))
      ) {
        throw corrupt(
          `${image ? 'recovery image' : 'snapshot'} transaction chain is discontinuous.`,
        );
      }
      activationEpoch = descriptor.activationEpoch;
      committedSequence = transaction.lastSequence;
      lastCommitDigest = transaction.commitDigest;
      latestCheckpointResourceId =
        descriptor.latestCheckpointResourceId ?? latestCheckpointResourceId;
      chunks.push(bytes);
      for (const line of decoded) lines.push(line);
      afterRevision = transaction.journalRevision;
      this.recordRevisionAnchor(
        transaction.firstSequence,
        transaction.journalRevision,
      );
      return descriptor;
    };
    if (usesSnapshot) {
      const snapshot = await this.readNativeSnapshot(
        response['nativeSnapshot'],
        head,
        append,
      );
      if (
        afterRevision !== snapshot.coveredJournalRevision ||
        committedSequence !== snapshot.committedSequence ||
        lastCommitDigest !== snapshot.lastCommitDigest ||
        activationEpoch !== snapshot.activationEpoch ||
        latestCheckpointResourceId !== snapshot.latestCheckpointResourceId
      ) {
        throw corrupt('snapshot prefix does not match its manifest.');
      }
    }
    while (afterRevision < head.journalRevision) {
      await this.ensureWriter();
      const limit = usesSnapshot
        ? Math.min(RESTORE_PAGE_LIMIT, head.journalRevision - afterRevision)
        : RESTORE_PAGE_LIMIT;
      const page = asRecord(
        await this.json(
          `/transactions?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${afterRevision}&limit=${limit}`,
          'GET',
        ),
        'transaction page',
      );
      const transactions = asArray(page['transactions'], 'transactions');
      if (transactions.length === 0) {
        throw corrupt('transaction page did not advance the journal.');
      }
      for (const value of transactions) {
        append(value);
      }
      const nextRevision = safeCounter(page['nextRevision'], 'nextRevision');
      const hasMore = boolean(page['hasMore'], 'hasMore');
      if (nextRevision !== afterRevision) {
        throw corrupt('transaction page nextRevision is inconsistent.');
      }
      if (!hasMore && afterRevision !== head.journalRevision) {
        throw corrupt('transaction page ended before the journal head.');
      }
    }
    const scan =
      usesSnapshot || maxBytes === undefined
        ? scanManagedSessionJournalLines(lines, this.sessionKey, image?.scan)
        : scanManagedSessionJournal(
            Buffer.concat(chunks),
            this.sessionKey,
            maxBytes,
          );
    if (
      (usesSnapshot || maxBytes === undefined) &&
      (scan.committed !== head.committedSequence ||
        scan.lastMarkerDigest !== head.lastCommitDigest ||
        (scan.activation?.epoch ?? 0) !== head.activationEpoch ||
        (chained &&
          latestCheckpointResourceId !== head.latestCheckpointResourceId))
    ) {
      throw corrupt('journal bytes do not match the durable head.');
    }
    if (usesSnapshot) {
      await this.ensureWriter();
      const current = parseRestoreHead(
        await this.json(
          `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`,
          'GET',
        ),
      );
      this.requireHeadMatchesGrant(current);
      this.requireHeadMatchesGrant(head);
      if (
        current.journalRevision < head.journalRevision ||
        current.committedSequence < head.committedSequence
      )
        throw corrupt('restore head regressed while reading the snapshot.');
    }
    this.grant = {
      ...this.requireGrant(),
      writerGeneration: head.writerGeneration,
      leaseUntil: this.requireGrant().leaseUntil,
      journalRevision: head.journalRevision,
      committedSequence: head.committedSequence,
      lastCommitDigest: head.lastCommitDigest,
      activationEpoch: head.activationEpoch,
    };
    const result =
      usesSnapshot && maxBytes !== undefined
        ? scanManagedSessionJournal(
            Buffer.concat(chunks),
            this.sessionKey,
            maxBytes,
          )
        : scan;
    return maxBytes === undefined
      ? applyActivationLease(result, head.activationLease)
      : result;
  }

  async readCommittedEvents(
    options: {
      readonly afterSequence?: number;
      readonly limit?: number;
    } = {},
  ): Promise<readonly ManagedSessionEvent[]> {
    const after = Math.max(0, Math.floor(options.afterSequence ?? 0) || 0);
    const limit = Math.min(
      options.limit ?? MANAGED_SESSION_LIMITS.defaultReadEvents,
      MANAGED_SESSION_LIMITS.maxReadEvents,
    );
    if (limit < 1) {
      throw new ManagedSessionRecordError('readEvents limit must be positive.');
    }
    await this.ensureWriter();
    const maxRevision = this.grant?.journalRevision;
    let afterRevision = this.anchorAfterRevisionForSequence(after + 1);
    const intern = createManagedSessionEventInterner(this.sessionKey);
    const out: ManagedSessionEvent[] = [];
    let expectedNextSequence = after + 1;
    while (out.length < limit) {
      if (maxRevision !== undefined && afterRevision >= maxRevision) break;
      await this.ensureWriter();
      const pageLimit =
        maxRevision !== undefined
          ? Math.min(100, maxRevision - afterRevision)
          : 100;
      const page = asRecord(
        await this.json(
          `/transactions?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${afterRevision}&limit=${pageLimit}`,
          'GET',
        ),
        'transaction page',
      );
      const transactions = asArray(page['transactions'], 'transactions');
      if (transactions.length === 0) break;
      for (const value of transactions) {
        const transaction = parseStoredTransaction(value);
        if (transaction.journalRevision !== afterRevision + 1) {
          throw corrupt('transaction revisions are not contiguous.');
        }
        afterRevision = transaction.journalRevision;
        this.recordRevisionAnchor(
          transaction.firstSequence,
          transaction.journalRevision,
        );
        if (transaction.eventCount === 0 || transaction.lastSequence <= after) {
          continue;
        }
        const bytes = decodeBase64(
          transaction.recordBytesBase64,
          'recordBytesBase64',
        );
        if (
          bytes.byteLength !== transaction.byteLength ||
          sha256(bytes) !== transaction.recordDigest
        ) {
          throw corrupt('transaction bytes do not match their metadata.');
        }
        const decoded = decodeRecords(bytes);
        const txEvents: ManagedSessionEvent[] = [];
        for (const item of decoded) {
          const record = asRecord(item, 'journal record');
          if (record['subtype'] !== MANAGED_SESSION_EVENT_SUBTYPE) continue;
          const event = parseManagedSessionEvent(
            record['managedSession'],
            intern,
          );
          if (!managedSessionKeysEqual(event.sessionKey, this.sessionKey)) {
            throw corrupt('transaction event belongs to a different session.');
          }
          txEvents.push(event);
        }
        if (
          txEvents.length !== transaction.eventCount ||
          txEvents[0]?.sequence !== transaction.firstSequence ||
          txEvents.at(-1)?.sequence !== transaction.lastSequence ||
          managedSessionEventsDigest(txEvents) !== transaction.eventsDigest
        ) {
          throw corrupt('transaction events do not match their metadata.');
        }
        for (const event of txEvents) {
          if (event.sequence <= after) continue;
          if (event.sequence !== expectedNextSequence) {
            throw corrupt('transaction event sequences are not contiguous.');
          }
          out.push(event);
          expectedNextSequence++;
          if (out.length === limit) break;
        }
        if (out.length === limit) break;
      }
      if (out.length === limit) break;
      const nextRevision = safeCounter(page['nextRevision'], 'nextRevision');
      const hasMore = boolean(page['hasMore'], 'hasMore');
      if (nextRevision !== afterRevision) {
        throw corrupt('transaction page nextRevision is inconsistent.');
      }
      if (
        !hasMore ||
        (maxRevision !== undefined && afterRevision >= maxRevision)
      ) {
        break;
      }
    }
    return out;
  }

  async lookupTransaction(
    operation: string,
    commandId: string,
  ): Promise<ManagedSessionCommittedTransaction | undefined> {
    await this.ensureWriter();
    const throughQuery =
      this.grant !== undefined
        ? `&throughRevision=${this.grant.journalRevision}`
        : '';
    const response = asRecord(
      await this.json(
        `/transactions:lookup?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&operation=${encodeURIComponent(operation)}&commandId=${encodeURIComponent(commandId)}${throughQuery}`,
        'GET',
      ),
      'transaction lookup',
    );
    if (response['transaction'] == null) return undefined;
    const transaction = parseStoredTransaction(response['transaction']);
    if (
      transaction.operation !== operation ||
      transaction.commandId !== commandId
    ) {
      throw corrupt('transaction lookup identity does not match request.');
    }
    const bytes = decodeBase64(
      transaction.recordBytesBase64,
      'recordBytesBase64',
    );
    if (
      bytes.byteLength !== transaction.byteLength ||
      sha256(bytes) !== transaction.recordDigest
    ) {
      throw corrupt('transaction lookup bytes do not match their metadata.');
    }
    const decoded = decodeRecords(bytes);
    if (decoded.length === 0) {
      throw corrupt('transaction lookup record body is empty.');
    }
    const lastRecord = asRecord(decoded.at(-1), 'commit record');
    if (lastRecord['sessionId'] !== this.sessionKey.sessionId) {
      throw corrupt(
        'transaction lookup record belongs to a different session.',
      );
    }
    if (lastRecord['subtype'] === MANAGED_SESSION_COMMIT_SUBTYPE) {
      const marker = parseManagedSessionCommitMarker(
        lastRecord['managedSession'],
      );
      if (
        marker.transactionId !== transaction.transactionId ||
        marker.operation !== transaction.operation ||
        marker.commandId !== transaction.commandId ||
        marker.contentDigest !== transaction.contentDigest ||
        marker.firstSequence !== transaction.firstSequence ||
        marker.lastSequence !== transaction.lastSequence ||
        marker.eventCount !== transaction.eventCount
      ) {
        throw corrupt(
          'transaction lookup commit marker does not match its metadata.',
        );
      }
      if (transaction.eventCount > 0) {
        if (decoded.length !== transaction.eventCount + 1) {
          throw corrupt(
            'transaction lookup record count does not match its metadata.',
          );
        }
        const firstRecord = asRecord(decoded[0], 'event record');
        if (firstRecord['subtype'] !== MANAGED_SESSION_EVENT_SUBTYPE) {
          throw corrupt(
            'transaction lookup event record has an unexpected subtype.',
          );
        }
        const firstEvent = parseManagedSessionEvent(
          firstRecord['managedSession'],
        );
        if (!managedSessionKeysEqual(firstEvent.sessionKey, this.sessionKey)) {
          throw corrupt(
            'transaction lookup event belongs to a different session.',
          );
        }
      }
    } else if (
      transaction.operation === 'session.create' &&
      lastRecord['subtype'] === MANAGED_SESSION_HEADER_SUBTYPE
    ) {
      const header = parseManagedSessionHeader(lastRecord['managedSession']);
      if (!managedSessionKeysEqual(header.sessionKey, this.sessionKey)) {
        throw corrupt(
          'transaction lookup header belongs to a different session.',
        );
      }
    } else {
      throw corrupt(
        'transaction lookup record body does not end with a commit marker.',
      );
    }
    return {
      contentDigest: transaction.contentDigest,
      receipt: {
        transactionId: transaction.transactionId,
        commandId: transaction.commandId,
        operation: transaction.operation,
        firstSequence: transaction.firstSequence,
        lastSequence: transaction.lastSequence,
        committedSequence:
          this.grant?.committedSequence ?? transaction.lastSequence,
        replayed: false,
      },
    };
  }

  async renewActivation(
    activation: Parameters<
      NonNullable<ManagedSessionJournalHandle['renewActivation']>
    >[0],
  ): Promise<ManagedSessionActivationLease | undefined> {
    if (!this.requireGrant().activationLeaseRenewal) return undefined;
    let reacquiring = false;
    try {
      if (this.requireGrant().leaseUntil <= Date.now()) {
        reacquiring = true;
        await this.reacquireWriter();
        reacquiring = false;
      }
      await this.ensureWriter();
      const grant = this.requireGrant();
      const leaseMillis = this.leaseMs();
      const renewed = parseWriterGrant(
        await this.json('/writers:renew', 'POST', {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          leaseMillis,
          activation,
        }),
      );
      if (
        renewed.writerGeneration !== grant.writerGeneration ||
        renewed.journalRevision !== grant.journalRevision ||
        renewed.committedSequence !== grant.committedSequence ||
        renewed.lastCommitDigest !== grant.lastCommitDigest ||
        renewed.activationEpoch !== grant.activationEpoch ||
        !renewed.activationLease
      )
        throw corrupt('activation renewal changed the journal head.');
      this.grant = renewed;
      this.grantedLeaseMs = leaseMillis;
      this.scheduleRenewal();
      return renewed.activationLease;
    } catch (error) {
      if (
        error instanceof ManagedSessionStoreHttpError &&
        ((error.status === 409 &&
          [
            'workspace_lifecycle_admission_closed',
            'workspace_lifecycle_claim_fenced',
          ].includes(error.remoteCode)) ||
          (this.lifecycleAuthority &&
            (error.status === 403 ||
              (error.status === 409 &&
                (error.remoteCode.startsWith('workspace_lifecycle_') ||
                  error.remoteCode === 'workspace_unavailable')))))
      )
        throw new ManagedSessionCommitRejectedError(error);
      if (
        isUncertainStoreFailure(error) ||
        isBootLapsed(error) ||
        (!reacquiring &&
          this.requireGrant().leaseUntil <= Date.now() &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409 &&
          error.remoteCode === 'managed_session_writer_conflict')
      )
        throw new ManagedSessionAppendUnsettledError(asError(error));
      this.stopWriterRenewal();
      throw error;
    }
  }

  private async readNativeSnapshot(
    value: unknown,
    head: RestoreHead,
    append: (transaction: unknown) => TransactionDescriptor,
  ): Promise<NativeSnapshotManifest> {
    const descriptor = asRecord(value, 'native snapshot descriptor');
    const raw = asRecord(descriptor['snapshot'], 'native snapshot manifest');
    const manifestRef = assertManagedSessionDurableRef(
      descriptor['manifest'] as ManagedSessionJsonValue,
      'native manifest',
    );
    const snapshot: NativeSnapshotManifest = {
      snapshotId: string(raw['snapshotId'], 'snapshotId'),
      coveredJournalRevision: safeCounter(
        raw['coveredJournalRevision'],
        'coveredJournalRevision',
      ),
      committedSequence: safeCounter(
        raw['committedSequence'],
        'committedSequence',
      ),
      lastCommitDigest: nullableDigest(
        raw['lastCommitDigest'],
        'lastCommitDigest',
      ),
      activationEpoch: safeCounter(raw['activationEpoch'], 'activationEpoch'),
      latestCheckpointResourceId: nullableString(
        raw['latestCheckpointResourceId'],
        'latestCheckpointResourceId',
      ),
      resourceCount: safeCounter(raw['resourceCount'], 'resourceCount'),
      lastPageDigest: digest(raw['lastPageDigest'], 'lastPageDigest'),
    };
    if (
      raw['format'] !== 'qwen-managed-native-session-snapshot/1' ||
      raw['payloadFormat'] !== 'committed-prefix-v1' ||
      raw['tenantId'] !== this.sessionKey.tenantId ||
      raw['workspaceId'] !== this.sessionKey.workspaceId ||
      raw['sessionId'] !== this.sessionKey.sessionId ||
      snapshot.snapshotId.length === 0 ||
      Buffer.byteLength(snapshot.snapshotId, 'utf8') > 512 ||
      snapshot.coveredJournalRevision < 1 ||
      snapshot.coveredJournalRevision > head.journalRevision ||
      snapshot.committedSequence > head.committedSequence ||
      snapshot.activationEpoch > head.activationEpoch ||
      raw['pageCount'] !== snapshot.coveredJournalRevision ||
      manifestRef.kind !== 'managed-native-journal-snapshot' ||
      manifestRef.schemaVersion !== 1 ||
      manifestRef.byteLength > MAX_NATIVE_SNAPSHOT_PAGE_BYTES
    ) {
      throw corrupt('native snapshot scope, format or coverage is invalid.');
    }
    const resources = new Map<string, ManagedSessionDurableRef>();
    let after = 0;
    let previousDigest: string | null = null;
    while (after < snapshot.coveredJournalRevision) {
      await this.ensureWriter();
      const result = asRecord(
        await this.json(
          `/journal-snapshots/${encodeURIComponent(snapshot.snapshotId)}/pages?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${after}&limit=100`,
          'GET',
        ),
        'native snapshot pages',
      );
      const pages = asArray(result['pages'], 'native snapshot pages');
      if (pages.length === 0 || pages.length > 100)
        throw corrupt('native snapshot pages did not advance.');
      let responseBytes = 0;
      for (const item of pages) {
        const stored = asRecord(item, 'native snapshot page');
        const ref = assertManagedSessionDurableRef(
          stored['resource'] as ManagedSessionJsonValue,
          'native page resource',
        );
        if (
          ref.kind !== 'managed-native-journal-snapshot-page' ||
          ref.schemaVersion !== 1 ||
          ref.byteLength > MAX_NATIVE_SNAPSHOT_PAGE_BYTES ||
          string(stored['bytesBase64'], 'native page bytes').length >
            Math.ceil(ref.byteLength / 3) * 4
        ) {
          throw corrupt('native snapshot page resource is invalid.');
        }
        const bytes = decodeBase64(
          string(stored['bytesBase64'], 'native page bytes'),
          'native page bytes',
        );
        responseBytes += bytes.byteLength;
        if (
          bytes.byteLength !== ref.byteLength ||
          sha256(bytes) !== ref.digest ||
          responseBytes > MAX_NATIVE_SNAPSHOT_PAGE_BYTES
        )
          throw corrupt('native snapshot page digest or size is invalid.');
        const page = asRecord(
          parseManagedSessionRecordJson(
            bytes.toString('utf8'),
            MAX_NATIVE_SNAPSHOT_PAGE_BYTES,
          ),
          'native snapshot page body',
        );
        if (
          stored['journalRevision'] !== after + 1 ||
          page['journalRevision'] !== after + 1 ||
          page['previousPageDigest'] !== previousDigest ||
          after >= snapshot.coveredJournalRevision
        ) {
          throw corrupt('native snapshot page chain is discontinuous.');
        }
        const census = asArray(page['resources'], 'native resource census');
        if (
          census.length >
          HTTP_MANAGED_SESSION_STORE_CONTRACT.maxResourcesPerTransaction
        )
          throw corrupt('native resource census is too large.');
        const seen = new Set<string>();
        const added: ManagedSessionDurableRef[] = [];
        for (const item of census) {
          const { bytesBase64, ...metadata } = asRecord(
            item,
            'native resource',
          );
          const resource = assertManagedSessionDurableRef(
            metadata as ManagedSessionJsonValue,
            'native resource',
          );
          if (
            bytesBase64 != null ||
            seen.has(resource.resourceId) ||
            [
              'managed-native-journal-snapshot',
              'managed-native-journal-snapshot-page',
            ].includes(resource.kind) ||
            (resources.has(resource.resourceId) &&
              !isDeepStrictEqual(resources.get(resource.resourceId), resource))
          ) {
            throw corrupt('native resource census conflicts.');
          }
          seen.add(resource.resourceId);
          if (!resources.has(resource.resourceId)) added.push(resource);
          resources.set(resource.resourceId, resource);
        }
        const transaction = asRecord(
          page['transaction'],
          'native snapshot transaction',
        );
        if (transaction['journalRevision'] !== after + 1)
          throw corrupt('native snapshot transaction revision conflicts.');
        const declared = append(transaction).refs;
        const nested: typeof declared = [];
        for (const resource of added) {
          const body = await this.readResource(resource);
          nested.push(...collectNestedResourceRefs(resource, body));
        }
        // Direct references are the transaction's own census: a missing one is
        // corrupt, exactly like the inspection walk's direct-reference guard.
        for (const resource of declared) {
          if (!isDeepStrictEqual(resources.get(resource.resourceId), resource))
            throw corrupt(
              'native resource dependency is missing or conflicting.',
            );
        }
        // Transitive refs collected from resource bodies: a bundle committed
        // before the contributions closure edge shipped names a contributions
        // child (and manifest parts) the snapshot never staged. Degrade only
        // those absent legacy kinds, mirroring the inspection walk's tolerance
        // (R3-1 / R4-6 / R7-1); a directly declared ref stays on the strict
        // path above.
        for (const resource of nested) {
          if (
            LEGACY_EXTENSION_CLOSURE_KINDS.has(resource.kind) &&
            !resources.has(resource.resourceId)
          )
            continue;
          if (!isDeepStrictEqual(resources.get(resource.resourceId), resource))
            throw corrupt(
              'native resource dependency is missing or conflicting.',
            );
        }
        previousDigest = ref.digest;
        after++;
      }
      if (
        safeCounter(result['nextRevision'], 'nextRevision') !== after ||
        boolean(result['hasMore'], 'hasMore') !==
          after < snapshot.coveredJournalRevision
      ) {
        throw corrupt('native snapshot cursor is inconsistent.');
      }
    }
    if (
      previousDigest !== snapshot.lastPageDigest ||
      resources.size !== snapshot.resourceCount
    ) {
      throw corrupt('native snapshot digest or resource count conflicts.');
    }
    return snapshot;
  }

  async appendTransaction(
    records: readonly unknown[],
    parsed?: ManagedSessionParsedTransaction,
    options?: ManagedSessionAppendOptions,
  ): Promise<void> {
    if (this.batchFailure !== undefined) throw this.batchFailure;
    if (this.pendingAppend !== undefined) await this.settleAppend();
    try {
      await this.ensureWriter();
    } catch (error) {
      const grant = this.grant;
      if (
        isUncertainStoreFailure(error) ||
        (grant !== undefined &&
          grant.leaseUntil <= Date.now() &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409)
      ) {
        this.pendingAppend = {
          recordDigest: sha256(encodeRecords(records)),
          baseRevision: grant?.journalRevision ?? 0,
        };
        throw new ManagedSessionAppendUnsettledError(asError(error));
      }
      throw error;
    }
    while (this.heldFlush !== undefined) await this.heldFlush;
    const grant = this.projectedGrant();
    const body = await this.commitBody(records, grant, parsed);
    const {
      recordBytes,
      descriptor,
      commitResources,
      publicationId,
      commitBody,
      needsVersionTwo,
    } = body;
    // commitResources() awaited: a Store request may have sent the held
    // commits meanwhile, and this commit must not overtake that batch.
    while (this.heldFlush !== undefined) await this.heldFlush;
    const entry: HeldCommit = { body, records, parsed };
    const batchable =
      this.grant?.commitBatches === true &&
      publicationId === undefined &&
      this.lifecycleAuthority === undefined &&
      BATCHABLE_OPERATIONS.has(descriptor.operation) &&
      this.heldCommits.reduce((sum, held) => sum + heldBytes(held), 0) +
        heldBytes(entry) <=
        MANAGED_SESSION_LIMITS.maxTransactionBytes;
    if (
      options?.batchWithNext === true &&
      batchable &&
      this.heldCommits.length < MAX_BATCH_TRANSACTIONS - 1
    ) {
      this.heldCommits.push(entry);
      return;
    }
    if (this.heldCommits.length > 0) {
      if (batchable && this.heldCommits.length < MAX_BATCH_TRANSACTIONS) {
        await this.sendHeld(entry);
        return;
      }
      await this.sendHeldCommits();
    }
    let committed: unknown;
    // One contention budget shared by the whole commit: the guard retries
    // inside json() and publicationRequest() stop at this deadline and each
    // guard retry's own timeout shrinks to it, and once guard retries have
    // spent it the outer loop starts no restart either — so three attempts
    // cannot each spend a fresh requestTimeoutMs behind one held tenant
    // guard (#13800).
    const contentionDeadline = Date.now() + this.requestTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        committed =
          publicationId === undefined
            ? await this.json(
                needsVersionTwo
                  ? '/transactions:commit-v2'
                  : '/transactions:commit',
                'POST',
                commitBody,
                contentionDeadline,
              )
            : await this.publicationRequest(
                `/publications/${encodeURIComponent(publicationId)}/receipts/commit`,
                commitBody,
                undefined,
                contentionDeadline,
              );
        break;
      } catch (error) {
        if (
          publicationId === undefined &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409 &&
          error.remoteCode === 'managed_session_idempotency_conflict'
        ) {
          throw new ManagedSessionIdempotencyConflictError(error);
        }
        await this.annotateWriterRefusal(error);
        // The store replays committed commands before evaluating these atomic guards.
        if (
          descriptor.operation === 'manageMcp' &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409 &&
          [
            'unsupported_feature',
            'turn_active',
            'session_context_busy',
          ].includes(error.remoteCode)
        )
          throw new ManagedSessionCommitRejectedError(error);
        if (
          attempt === 0 &&
          error instanceof ManagedSessionStoreHttpError &&
          ((error.status === 409 &&
            (error.remoteCode === 'workspace_lifecycle_admission_closed' ||
              // An ordinary write that reaches the store after a lifecycle
              // claim was admitted is refused before anything is written.
              // The same refusal is rollbackable under the claim below, so
              // whether the claim was set yet must not decide the outcome.
              error.remoteCode === 'workspace_lifecycle_claim_fenced' ||
              // The verdict/mint gate's refusal is a rollbackable
              // non-commit: the corrected retry must reach the backend
              // without the authority latching a write failure behind it.
              error.remoteCode === 'child_run_lineage_minted' ||
              // So is a session message the lineage refuses: only the
              // store holds a child's lineage, so the authority could not
              // refuse it first, and the Session's log stays writable.
              error.remoteCode === 'session_message_lineage_refused' ||
              error.remoteCode ===
                'context_compression_authorization_revoked' ||
              (descriptor.operation === 'contextCompression' &&
                error.remoteCode === 'workspace_unavailable'))) ||
            (this.lifecycleAuthority &&
              (error.status === 403 ||
                (error.status === 409 &&
                  (error.remoteCode.startsWith('workspace_lifecycle_') ||
                    error.remoteCode === 'workspace_unavailable')))))
        )
          throw new ManagedSessionCommitRejectedError(error);
        const uncertain = isUncertainStoreFailure(error);
        // Activation can retry beyond the usual attempt cap. A guard refusal
        // must still stop that lane once the shared budget cannot fit another
        // guard retry, even when the inner call never retried the guard.
        // A contended refusal is a definite non-commit the store rolled back.
        // Once the shared budget cannot fit another guard retry it is
        // terminal for every operation, not only for activation renewal:
        // treating it as an unknown outcome would keep a phantom append
        // pending and name a bounded contention as a store outage.
        const contentionSpent =
          error instanceof ManagedSessionStoreHttpError &&
          (error.contentionExhausted === true ||
            (publicationId === undefined &&
              error.status === 503 &&
              error.remoteCode === 'tenant_guard_contended' &&
              contentionDeadline - Date.now() <= 250));
        const exhausted = attempt >= 2;
        // A spent guard budget is a definite non-commit the store rolled back,
        // so it stays the terminal failure it already was. Everything else
        // that left the outcome unknown keeps the attempt: the next append
        // proves from the durable head whether it landed, instead of fencing
        // a journal whose writer lease only lapsed.
        const unsettled =
          !contentionSpent &&
          (isUncertainStoreFailure(error) ||
            ((grant.leaseUntil <= Date.now() || isBootLapsed(error)) &&
              error instanceof ManagedSessionStoreHttpError &&
              error.status === 409));
        if (
          !uncertain ||
          contentionSpent ||
          (exhausted &&
            (descriptor.operation !== 'renewActivation' ||
              this.renewalStopped ||
              grant.leaseUntil <= Date.now()))
        ) {
          if (unsettled) {
            this.pendingAppend = {
              recordDigest: sha256(recordBytes),
              baseRevision: grant.journalRevision,
              commitResources,
              descriptor,
            };
            throw new ManagedSessionAppendUnsettledError(asError(error));
          }
          throw error;
        }
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            exhausted ? Math.min(1000, grant.leaseUntil - Date.now()) : 250,
          ),
        );
        if (
          exhausted &&
          (this.renewalStopped || grant.leaseUntil <= Date.now())
        ) {
          if (unsettled) {
            this.pendingAppend = {
              recordDigest: sha256(recordBytes),
              baseRevision: grant.journalRevision,
              commitResources,
              descriptor,
            };
            throw new ManagedSessionAppendUnsettledError(asError(error));
          }
          throw error;
        }
      }
    }
    const receipt = asRecord(committed, 'commit receipt');
    const revision = safeCounter(receipt['journalRevision'], 'journalRevision');
    if (
      revision !== grant.journalRevision + 1 ||
      (publicationId === undefined
        ? string(receipt['transactionId'], 'transactionId') !==
            descriptor.transactionId ||
          string(receipt['commandId'], 'commandId') !== descriptor.commandId ||
          string(receipt['operation'], 'operation') !== descriptor.operation ||
          safeCounter(receipt['firstSequence'], 'firstSequence') !==
            descriptor.firstSequence ||
          safeCounter(receipt['lastSequence'], 'lastSequence') !==
            descriptor.lastSequence ||
          safeCounter(receipt['committedSequence'], 'committedSequence') !==
            descriptor.lastSequence ||
          nullableDigest(receipt['commitDigest'], 'commitDigest') !==
            descriptor.commitDigest
        : safeCounter(receipt['historyRevision'], 'historyRevision') !==
            descriptor.lastSequence ||
          !descriptor.refs.some(
            (ref) =>
              ref.resourceId ===
              asRecord(receipt['toolOutcomeRef'], 'toolOutcomeRef')[
                'resourceId'
              ],
          ))
    ) {
      throw corrupt('commit receipt does not match the submitted transaction.');
    }
    this.grant = {
      ...this.requireGrant(),
      journalRevision: revision,
      committedSequence: descriptor.lastSequence,
      lastCommitDigest: descriptor.commitDigest,
      activationEpoch: descriptor.activationEpoch,
    };
    this.recordRevisionAnchor(descriptor.firstSequence, revision);
    this.images?.append(records, recordBytes, descriptor, revision, parsed);
    this.resources.releaseCommitted(commitResources);
    for (const ref of descriptor.refs)
      this.publicationAdmissions.delete(ref.resourceId);
  }

  /** The head the held commits will leave; the next commit extends it. */
  private projectedGrant(): WriterGrant {
    const grant = this.requireGrant();
    const last = this.heldCommits.at(-1);
    if (last === undefined) return grant;
    return {
      ...grant,
      journalRevision: grant.journalRevision + this.heldCommits.length,
      committedSequence: last.body.descriptor.lastSequence,
      lastCommitDigest: last.body.descriptor.commitDigest,
      activationEpoch: last.body.descriptor.activationEpoch,
    };
  }

  /** The commit of a queued user message is what marks it consumed. */
  private holdsQueuedInput(): boolean {
    return this.heldCommits.some((entry) =>
      entry.parsed?.events.some(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload['role'] === 'user' &&
          String(event.payload['messageId']).startsWith('umsg_'),
      ),
    );
  }

  /** Sends the held commits, if any, and waits for a batch already on its way. */
  async sendHeldCommits(): Promise<void> {
    while (this.heldFlush !== undefined) await this.heldFlush;
    if (this.heldCommits.length > 0) await this.sendHeld();
  }

  private async sendHeld(last?: HeldCommit): Promise<void> {
    while (this.heldFlush !== undefined) await this.heldFlush;
    if (this.pendingAppend !== undefined) await this.settleAppend();
    const entries =
      last === undefined ? this.heldCommits : [...this.heldCommits, last];
    this.heldCommits = [];
    const sent = this.sendBatch(entries, last !== undefined);
    const tracked = sent.then(
      () => undefined,
      () => undefined,
    );
    this.heldFlush = tracked;
    try {
      await sent;
    } finally {
      if (this.heldFlush === tracked) this.heldFlush = undefined;
    }
  }

  /**
   * Sends commits the Store applies in order in one transaction. The
   * authority has already applied every held one, so a definite refusal
   * stops this writer's appends and the Session recovers from the durable
   * log; an unknown outcome is settled from the head like a single commit.
   */
  private async sendBatch(
    entries: readonly HeldCommit[],
    carriesAppend: boolean,
  ): Promise<void> {
    const grant = this.requireGrant();
    const body = {
      transactions: entries.map((entry) => entry.body.commitBody),
    };
    const contentionDeadline = Date.now() + this.requestTimeoutMs;
    let committed: unknown;
    for (let attempt = 0; ; attempt++) {
      try {
        committed = await this.json(
          '/transactions:commit-batch',
          'POST',
          body,
          contentionDeadline,
        );
        break;
      } catch (error) {
        // No head probe here (annotateWriterRefusal): it is a Store request,
        // and Store requests wait for this very batch.
        if (isUncertainStoreFailure(error) && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        if (
          isUncertainStoreFailure(error) ||
          ((grant.leaseUntil <= Date.now() || isBootLapsed(error)) &&
            error instanceof ManagedSessionStoreHttpError &&
            error.status === 409)
        ) {
          const last = entries.at(-1)!.body;
          this.pendingAppend = {
            recordDigest: sha256(last.recordBytes),
            baseRevision: grant.journalRevision,
            commitResources: last.commitResources,
            descriptor: last.descriptor,
            batch: entries,
            batchCarriesAppend: carriesAppend,
          };
          throw new ManagedSessionAppendUnsettledError(asError(error));
        }
        this.batchFailure = new ManagedSessionRecordError(
          `the Store refused a commit batch: ${asError(error).message}${
            error instanceof ManagedSessionStoreHttpError
              ? ` (${error.remoteCode})`
              : ''
          }`,
        );
        throw this.batchFailure;
      }
    }
    const receipts = asArray(committed, 'commit batch receipts');
    if (receipts.length !== entries.length)
      throw corrupt('commit batch receipts do not match the batch.');
    for (const [index, entry] of entries.entries()) {
      const { descriptor } = entry.body;
      const receipt = asRecord(receipts[index], 'commit receipt');
      const revision = safeCounter(
        receipt['journalRevision'],
        'journalRevision',
      );
      if (
        revision !== this.requireGrant().journalRevision + 1 ||
        string(receipt['transactionId'], 'transactionId') !==
          descriptor.transactionId ||
        string(receipt['commandId'], 'commandId') !== descriptor.commandId ||
        string(receipt['operation'], 'operation') !== descriptor.operation ||
        safeCounter(receipt['firstSequence'], 'firstSequence') !==
          descriptor.firstSequence ||
        safeCounter(receipt['lastSequence'], 'lastSequence') !==
          descriptor.lastSequence ||
        safeCounter(receipt['committedSequence'], 'committedSequence') !==
          descriptor.lastSequence ||
        nullableDigest(receipt['commitDigest'], 'commitDigest') !==
          descriptor.commitDigest
      )
        throw corrupt('commit receipt does not match the submitted batch.');
      this.acceptBatchCommit(entry, revision);
    }
  }

  private acceptBatchCommit(entry: HeldCommit, revision: number): void {
    const { descriptor, recordBytes, commitResources } = entry.body;
    this.grant = {
      ...this.requireGrant(),
      journalRevision: revision,
      committedSequence: descriptor.lastSequence,
      lastCommitDigest: descriptor.commitDigest,
      activationEpoch: descriptor.activationEpoch,
    };
    this.recordRevisionAnchor(descriptor.firstSequence, revision);
    this.images?.append(
      entry.records,
      recordBytes,
      descriptor,
      revision,
      entry.parsed,
    );
    this.resources.releaseCommitted(commitResources);
  }

  /** Publishes a recovery image of the head just before the writer seals. */
  async publishRecoveryImage(): Promise<void> {
    if (
      !this.sealed &&
      !this.locallyStopped &&
      !this.ownershipRelease &&
      !this.retirementJoin &&
      this.pendingAppend === undefined
    )
      await this.images?.publish(this, this.grant, this.revisionAnchors);
  }

  async readRecoveryImage(
    descriptor: RecoveryImageDescriptor,
  ): Promise<Buffer> {
    await this.ensureWriter();
    const path = `/recovery-images/${encodeURIComponent(descriptor.imageId)}?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`;
    return this.withRetry(true, 'GET', path, async (timeoutMs) =>
      readBoundedBody(
        await this.request(
          path,
          'GET',
          undefined,
          timeoutMs,
          'application/octet-stream, application/json',
        ),
        descriptor.byteLength,
        'recovery image',
      ),
    );
  }

  /** A batch lands whole or not at all; each of its commits must be stored. */
  private async settleLandedBatch(
    batch: readonly HeldCommit[],
    baseRevision: number,
    head: RestoreHead,
  ): Promise<'landed'> {
    if (head.journalRevision !== baseRevision + batch.length) {
      throw new ManagedSessionJournalFencedError(
        `the journal advanced to revision ${head.journalRevision} past this writer's ${baseRevision} while its batch outcome was unknown; the Session needs a takeover.`,
      );
    }
    const page = asRecord(
      await this.json(
        `/transactions?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${baseRevision}&limit=${batch.length}`,
        'GET',
      ),
      'transaction page',
    );
    const rows = asArray(page['transactions'], 'transactions');
    if (
      rows.length !== batch.length ||
      batch.some((entry, index) => {
        const stored = parseStoredTransaction(rows[index]);
        return (
          stored.journalRevision !== baseRevision + index + 1 ||
          stored.recordDigest !== sha256(entry.body.recordBytes)
        );
      })
    ) {
      throw new ManagedSessionJournalFencedError(
        'the journal holds different transactions at this batch position; the Session needs a takeover.',
      );
    }
    for (const [index, entry] of batch.entries()) {
      this.resources.releaseCommitted(entry.body.commitResources);
      this.recordRevisionAnchor(
        entry.body.descriptor.firstSequence,
        baseRevision + index + 1,
      );
    }
    this.images = undefined;
    this.pendingAppend = undefined;
    this.adoptHead(head);
    return 'landed';
  }

  /**
   * Asks the durable head whether the commit whose acknowledgement was lost
   * landed. A lapsed writer lease is re-acquired first, which is what lets a
   * Session outlive an outage longer than its lease: the head, not the dead
   * grant, decides. A head that advanced by someone else is fatal, because
   * this writer's in-memory position can no longer extend it.
   */
  async settleAppend(): Promise<'landed' | 'absent'> {
    const pending = this.pendingAppend;
    if (pending === undefined) return 'absent';
    let reacquired = false;
    for (;;) {
      try {
        if (this.grant === undefined) {
          throw new ManagedSessionRecordError(
            'the HTTP Managed Session writer is not active.',
          );
        }
        if (this.grant.leaseUntil <= Date.now()) await this.reacquireWriter();
        const head = parseRestoreHead(
          await this.json(
            `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`,
            'GET',
          ),
        );
        this.requireHeadMatchesGrant(head);
        if (head.journalRevision === pending.baseRevision) {
          this.pendingAppend = undefined;
          this.adoptHead(head);
          // The batch did not land: hold its commits again, ahead of any
          // held since. The authority resubmits its own last one.
          if (pending.batch !== undefined)
            this.heldCommits = [
              ...(pending.batchCarriesAppend
                ? pending.batch.slice(0, -1)
                : pending.batch),
              ...this.heldCommits,
            ];
          return 'absent';
        }
        if (pending.batch !== undefined)
          return this.settleLandedBatch(
            pending.batch,
            pending.baseRevision,
            head,
          );
        if (
          pending.descriptor === undefined ||
          head.journalRevision !== pending.baseRevision + 1
        ) {
          throw new ManagedSessionJournalFencedError(
            `the journal advanced to revision ${head.journalRevision} past this writer's ${pending.baseRevision} while its append outcome was unknown; the Session needs a takeover.`,
          );
        }
        const page = asRecord(
          await this.json(
            `/transactions?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${pending.baseRevision}&limit=1`,
            'GET',
          ),
          'transaction page',
        );
        const rows = asArray(page['transactions'], 'transactions');
        const stored = parseStoredTransaction(rows[0]);
        if (
          stored.journalRevision !== head.journalRevision ||
          stored.recordDigest !== pending.recordDigest
        ) {
          throw new ManagedSessionJournalFencedError(
            'the journal holds a different transaction at this append position; the Session needs a takeover.',
          );
        }
        this.resources.releaseCommitted(pending.commitResources ?? []);
        for (const ref of pending.descriptor.refs)
          this.publicationAdmissions.delete(ref.resourceId);
        this.recordRevisionAnchor(
          pending.descriptor.firstSequence,
          head.journalRevision,
        );
        this.images = undefined;
        this.pendingAppend = undefined;
        this.adoptHead(head);
        return 'landed';
      } catch (error) {
        if (error instanceof ManagedSessionAppendUnsettledError) throw error;
        // The read grant can lapse after the check above but before the Store
        // answers, and a real backend then refuses with a writer conflict.
        // That is recoverable once by re-acquiring and re-reading; a conflict
        // with a lease that is still live, or a second one, means another
        // writer holds the log and stays permanent.
        const lapsed =
          this.grant !== undefined && this.grant.leaseUntil <= Date.now();
        if (
          !reacquired &&
          lapsed &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409
        ) {
          reacquired = true;
          continue;
        }
        // A boot that has not polled again refuses the re-acquisition too;
        // the settlement waits for it instead of fencing the log.
        if (isUncertainStoreFailure(error) || isBootLapsed(error))
          throw new ManagedSessionAppendUnsettledError(asError(error));
        throw error;
      }
    }
  }

  /**
   * Adopts the committed head from a store read. The writer generation must
   * already match (the caller checked), so only the log position and the
   * activation epoch move.
   */
  private adoptHead(head: RestoreHead): void {
    this.grant = {
      ...this.requireGrant(),
      journalRevision: head.journalRevision,
      committedSequence: head.committedSequence,
      lastCommitDigest: head.lastCommitDigest,
      activationEpoch: head.activationEpoch,
    };
    this.scheduleRenewal();
  }

  private async commitBody(
    records: readonly unknown[],
    grant: WriterGrant,
    parsed?: ManagedSessionParsedTransaction,
  ) {
    const recordBytes = encodeRecords(records);
    const descriptor =
      parsed === undefined
        ? describeTransaction(
            records,
            recordBytes,
            grant.activationEpoch,
            this.sessionKey,
          )
        : describeParsedTransaction(
            records,
            parsed,
            recordBytes,
            grant.activationEpoch,
            this.sessionKey,
          );
    if (descriptor.previousCommitDigest !== grant.lastCommitDigest) {
      throw new ManagedSessionRecordError(
        'the transaction does not extend the HTTP journal head.',
      );
    }
    const commitResources = await this.resources.commitResources(
      descriptor.refs,
    );
    const needsVersionTwo =
      commitResources.some(
        (resource) =>
          HOSTED_RECOVERY_RESOURCE_KINDS.has(resource.kind) ||
          (resource.kind === 'managed-action-options' &&
            resource.bytesBase64 &&
            JSON.parse(
              Buffer.from(resource.bytesBase64, 'base64').toString('utf8'),
            ).v === 3),
      ) ||
      records.some((record) => {
        const event = (
          record as {
            managedSession?: {
              kind?: string;
              payload?: Record<string, unknown>;
            };
          }
        ).managedSession;
        return (
          event?.kind === 'message.retracted' &&
          event.payload?.['sourceBootId'] !== undefined
        );
      });
    const publicationIds = new Set(
      descriptor.refs.flatMap((ref) => {
        const id = this.publicationAdmissions.get(ref.resourceId);
        return id === undefined ? [] : [id];
      }),
    );
    if (publicationIds.size > 1) {
      throw new ManagedSessionRecordError(
        'Transaction mixes publication admissions.',
      );
    }
    const publicationId = [...publicationIds][0];
    const commitBody = {
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: grant.writerGeneration,
      expectedJournalRevision: grant.journalRevision,
      expectedCommittedSequence: grant.committedSequence,
      transactionId: descriptor.transactionId,
      operation: descriptor.operation,
      commandId: descriptor.commandId,
      contentDigest: descriptor.contentDigest,
      firstSequence: descriptor.firstSequence,
      lastSequence: descriptor.lastSequence,
      eventCount: descriptor.eventCount,
      eventsDigest: descriptor.eventsDigest,
      previousCommitDigest: descriptor.previousCommitDigest,
      commitDigest: descriptor.commitDigest,
      activationEpoch: descriptor.activationEpoch,
      latestCheckpointResourceId: descriptor.latestCheckpointResourceId,
      recordCount: records.length,
      recordBytesBase64: recordBytes.toString('base64'),
      recordDigest: sha256(recordBytes),
      resources: commitResources,
    };
    return {
      recordBytes,
      descriptor,
      commitResources,
      publicationId,
      commitBody,
      needsVersionTwo,
    };
  }

  joinOriginalCsiWriter(): Promise<void> {
    if (this.retirementJoin) return this.retirementJoin;
    this.stopRenewal();
    const renewal = this.renewPromise;
    if (this.acquirePromise || this.pendingAppend)
      return Promise.reject(
        corrupt('original CSI writer has unresolved authority.'),
      );
    this.retirementJoin = (async () => {
      await renewal;
      if (this.writerRenewalFailures.length)
        throw this.writerRenewalFailures[0];
      const grant = this.requireGrant();
      if (
        grant.writerGeneration !== 1 ||
        grant.activationEpoch !== 1 ||
        grant.leaseUntil <= Date.now()
      ) {
        throw corrupt('original CSI writer cannot prepare retirement.');
      }
    })();
    return this.retirementJoin;
  }

  async prepareOriginalCsiCommit(records: readonly unknown[]) {
    if (!this.retirementJoin)
      throw corrupt('original CSI writer has not joined.');
    await this.retirementJoin;
    const recordDigest = sha256(encodeRecords(records));
    if (this.preparedRetirement) {
      if (recordDigest !== this.preparedRetirement.recordDigest)
        throw corrupt('original CSI preparation conflicts.');
      const { commitBodyBase64, preparedCommitSha256 } =
        this.preparedRetirement;
      return { commitBodyBase64, preparedCommitSha256 };
    }
    const { descriptor, commitResources, publicationId, commitBody } =
      await this.commitBody(records, this.requireGrant());
    if (
      descriptor.operation !== 'releaseActivation' ||
      descriptor.eventCount !== 1 ||
      records.length !== 2 ||
      descriptor.latestCheckpointResourceId !== null ||
      publicationId !== undefined ||
      commitResources.length !== 1 ||
      commitResources[0]!.kind !== 'managed-activation-boundary' ||
      commitResources[0]!.bytesBase64 === undefined
    ) {
      throw corrupt('original CSI release preparation is invalid.');
    }
    const bytes = Buffer.from(JSON.stringify(commitBody), 'utf8');
    this.preparedRetirement = {
      recordDigest,
      commitBodyBase64: bytes.toString('base64'),
      preparedCommitSha256: sha256(bytes),
    };
    const { commitBodyBase64, preparedCommitSha256 } = this.preparedRetirement;
    return { commitBodyBase64, preparedCommitSha256 };
  }

  async completeOriginalCsiRetirement(
    retirementId: string,
  ): Promise<CsiApplicationRetirementStatus> {
    assertManagedSessionStableId(retirementId, 'retirementId');
    const readStatus = (
      value: unknown,
      previous?: CsiApplicationRetirementStatus,
    ): CsiApplicationRetirementStatus => {
      const status = asRecord(value, 'CSI retirement status');
      const stage = status['stage'];
      if (
        Object.keys(status).sort().join(',') !==
          'cutSha256,finalizeReceiptSha256,format,frozenRequestSha256,progressVersion,retirementId,stage' ||
        status['format'] !== 'qwen-csi-application-retirement/1' ||
        status['retirementId'] !== retirementId ||
        !['SETTLING', 'FROZEN', 'CUT', 'DRAINED'].includes(String(stage))
      ) {
        throw corrupt('original CSI retirement status conflicts.');
      }
      const progressVersion = safeCounter(
        status['progressVersion'],
        'progressVersion',
      );
      const frozenRequestSha256 = nullableDigest(
        status['frozenRequestSha256'],
        'frozenRequestSha256',
      );
      const cutSha256 = nullableDigest(status['cutSha256'], 'cutSha256');
      const finalizeReceiptSha256 = nullableDigest(
        status['finalizeReceiptSha256'],
        'finalizeReceiptSha256',
      );
      if (
        progressVersion !==
          ['SETTLING', 'FROZEN', 'CUT', 'DRAINED'].indexOf(String(stage)) + 1 ||
        (stage === 'SETTLING') !== (frozenRequestSha256 === null) ||
        ['SETTLING', 'FROZEN'].includes(String(stage)) !==
          (cutSha256 === null) ||
        (stage === 'DRAINED') !== (finalizeReceiptSha256 !== null)
      ) {
        throw corrupt('original CSI retirement progress is incomplete.');
      }
      if (
        previous &&
        (progressVersion < previous.progressVersion ||
          (previous.frozenRequestSha256 !== null &&
            frozenRequestSha256 !== previous.frozenRequestSha256) ||
          (previous.cutSha256 !== null && cutSha256 !== previous.cutSha256))
      ) {
        throw corrupt(
          'original CSI retirement status changed its saved progress.',
        );
      }
      return {
        format: 'qwen-csi-application-retirement/1',
        retirementId,
        stage: stage as CsiApplicationRetirementStatus['stage'],
        progressVersion,
        frozenRequestSha256,
        cutSha256,
        finalizeReceiptSha256,
      };
    };
    let status = readStatus(
      await this.json(
        `/csi-retirement?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&retirementId=${encodeURIComponent(retirementId)}`,
        'GET',
      ),
    );
    const identity = {
      format: 'qwen-csi-application-retirement/1',
      workspaceId: this.sessionKey.workspaceId,
      retirementId,
    };
    if (status.stage === 'SETTLING') {
      if (!this.preparedRetirement)
        throw corrupt('original CSI retirement has no prepared body.');
      status = readStatus(
        await this.json('/csi-retirement:freeze', 'POST', {
          ...identity,
          commitBodyBase64: this.preparedRetirement.commitBodyBase64,
        }),
        status,
      );
      if (status.stage === 'SETTLING')
        throw corrupt('original CSI retirement did not freeze.');
    }
    if (status.stage === 'FROZEN') {
      status = readStatus(
        await this.json('/csi-retirement:cut', 'POST', {
          ...identity,
          frozenRequestSha256: status.frozenRequestSha256,
        }),
        status,
      );
      if (status.stage !== 'CUT' && status.stage !== 'DRAINED')
        throw corrupt('original CSI retirement did not commit its cut.');
    }
    if (status.stage === 'CUT') {
      status = readStatus(
        await this.json('/csi-retirement:finalize', 'POST', {
          ...identity,
          cutSha256: status.cutSha256,
        }),
        status,
      );
    }
    if (status.stage !== 'DRAINED')
      throw corrupt('original CSI retirement has not drained.');
    return status;
  }

  async publicationOwner(): Promise<{
    writerId: string;
    writerGeneration: number;
  }> {
    await this.ensureWriter();
    return {
      writerId: this.writerId,
      writerGeneration: this.requireGrant().writerGeneration,
    };
  }

  rememberAdmission(
    publicationId: string,
    ref: ManagedSessionDurableRef,
  ): void {
    assertManagedSessionStableId(publicationId, 'publicationId');
    const checked = assertManagedSessionDurableRef(
      ref as unknown as ManagedSessionJsonValue,
      'admission ref',
    );
    if (checked.kind !== 'managed-tool-outcome')
      throw new ManagedSessionRecordError(
        'Publication admission kind is invalid.',
      );
    const previous = this.publicationAdmissions.get(checked.resourceId);
    if (previous !== undefined && previous !== publicationId)
      throw new ManagedSessionRecordError('Publication admission conflicts.');
    this.publicationAdmissions.set(checked.resourceId, publicationId);
  }

  async publicationRequest(
    path: string,
    body: Record<string, unknown>,
    token?: string,
    contentionDeadline?: number,
  ): Promise<unknown> {
    await this.ensureWriter();
    if (
      !/^\/(?:grants|receipts\/verify|publications\/[a-z0-9_-]{1,128}\/(?:finished|admissions\/prepare|receipts\/commit))$/u.test(
        path,
      )
    )
      throw new ManagedSessionRecordError('Publication owner path is invalid.');
    const readOnly = path.endsWith('/finished');
    const method = readOnly ? 'GET' : 'POST';
    // Same engine as the commit lane: the caller's shared contention
    // deadline caps each attempt, and a contended 503 earns the guard
    // retry instead of returning uncapped (#13800 R2-2).
    return this.withRetry(
      readOnly,
      method,
      path,
      async (timeoutMs) => {
        const url = `${this.baseUrl}/internal/managed-tool-publications/v1/sessions/${encodeURIComponent(
          this.sessionKey.sessionId,
        )}${path}?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`;
        const response = await this.fetchFn(url, {
          method,
          headers: {
            Accept: 'application/json',
            ...(readOnly ? {} : { 'Content-Type': 'application/json' }),
            [HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader]:
              this.sessionKey.tenantId,
            [HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader]:
              this.writerToken,
            'X-Qwen-Managed-Writer-Id': this.writerId,
            'X-Qwen-Managed-Writer-Generation': String(
              this.requireGrant().writerGeneration,
            ),
            ...getInternalTracePropagationHeaders(),
            ...(token ? { 'X-Qwen-Tool-Publication-Token': token } : {}),
          },
          ...(readOnly ? {} : { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const error = await readHttpError(response);
          if (error.code === 'managed_session_writer_boot_lapsed')
            this.expireGrant();
          // Record the refusing route alongside the code (review #14522):
          // the public message is shared across server predicates, so the
          // route must travel in its own field, not the printable text.
          throw new ManagedSessionStoreHttpError(
            response.status,
            error.code,
            error.message,
            undefined,
            error.details,
            `${method} ${path}`,
          );
        }
        if (response.headers.get('Cache-Control') !== 'no-store')
          throw corrupt(
            'Publication response is missing Cache-Control: no-store.',
          );
        return readBoundedStoreJson(response, 'Publication');
      },
      contentionDeadline,
    );
  }

  async externalizeResource(
    ref: ManagedSessionDurableRef,
    bytes: Buffer,
  ): Promise<void> {
    await this.ensureWriter();
    const grant = this.requireGrant();
    const query =
      `workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}` +
      `&writerId=${encodeURIComponent(this.writerId)}` +
      `&writerGeneration=${grant.writerGeneration}`;
    const allocatePath = '/resources:allocate';
    await this.withRetry(true, 'POST', allocatePath, async (timeoutMs) => {
      await this.request(
        allocatePath,
        'POST',
        {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          resourceId: ref.resourceId,
          kind: ref.kind,
          schemaVersion: ref.schemaVersion,
          byteLength: ref.byteLength,
          digest: ref.digest,
        },
        timeoutMs,
      );
    });
    const uploadPath = `/resources/${encodeURIComponent(ref.resourceId)}:upload?${query}`;
    await this.withRetry(true, 'POST', uploadPath, async (timeoutMs) => {
      await this.request(
        uploadPath,
        'POST',
        { bytesBase64: bytes.toString('base64') },
        timeoutMs,
      );
    });
    const finalizePath = `/resources/${encodeURIComponent(ref.resourceId)}:finalize?${query}`;
    await this.withRetry(true, 'POST', finalizePath, async (timeoutMs) => {
      await this.request(finalizePath, 'POST', undefined, timeoutMs);
    });
  }

  async readResource(ref: ManagedSessionDurableRef): Promise<Buffer> {
    await this.ensureWriter();
    const path = `/resources/${encodeURIComponent(ref.resourceId)}?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`;
    return this.withRetry(true, 'GET', path, async (timeoutMs) => {
      const response = await this.request(
        path,
        'GET',
        undefined,
        timeoutMs,
        'application/octet-stream, application/json',
      );
      const bytes = await readBoundedBody(response, ref.byteLength, 'resource');
      if (
        response.headers.get('X-Qwen-Resource-Kind') !== ref.kind ||
        response.headers.get('X-Qwen-Resource-Schema-Version') !==
          String(ref.schemaVersion) ||
        response.headers.get('X-Qwen-Resource-Digest') !== ref.digest ||
        bytes.byteLength !== ref.byteLength ||
        sha256(bytes) !== ref.digest
      ) {
        throw corrupt(
          `resource ${ref.resourceId} failed integrity verification.`,
        );
      }
      return bytes;
    });
  }

  async readMessageBatch(
    refs: readonly ManagedSessionDurableRef[],
  ): Promise<Buffer[] | undefined> {
    if (this.messageBatchUnavailable) return undefined;
    await this.ensureWriter();
    const path = '/resources:read-batch';
    try {
      return await this.withRetry(true, 'POST', path, async (timeoutMs) => {
        const response = await this.request(
          path,
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            resourceIds: refs.map((ref) => ref.resourceId),
          },
          timeoutMs,
        );
        const value = await readBoundedStoreJson(
          response,
          'Message batch',
        ).catch((error: unknown) => {
          if (error instanceof TypeError || error instanceof DOMException) {
            throw new ManagedSessionStoreTransportError(
              `Managed Session Store response failed: ${error.message}.`,
            );
          }
          if (error instanceof SyntaxError)
            throw corrupt('Invalid message batch response.');
          throw error;
        });
        if (!Array.isArray(value) || value.length !== refs.length)
          throw corrupt('Invalid message batch response.');
        return refs.map((ref, index) => {
          const row = asRecord(value[index], 'message batch resource');
          const bytes = decodeBase64(string(row['bytes'], 'bytes'), 'bytes');
          if (
            row['resourceId'] !== ref.resourceId ||
            row['kind'] !== ref.kind ||
            row['schemaVersion'] !== ref.schemaVersion ||
            row['byteLength'] !== ref.byteLength ||
            row['digest'] !== ref.digest ||
            bytes.byteLength !== ref.byteLength ||
            sha256(bytes) !== ref.digest
          ) {
            throw corrupt(
              `resource ${ref.resourceId} failed batch integrity verification.`,
            );
          }
          return bytes;
        });
      });
    } catch (error) {
      if (error instanceof ManagedSessionStoreHttpError) {
        if (
          (error.status === 404 && error.remoteCode === 'not_found') ||
          (error.status === 405 && error.remoteCode === 'method_not_allowed') ||
          ((error.status === 404 || error.status === 405) &&
            error.remoteCode === 'managed_session_store_http_error')
        ) {
          this.messageBatchUnavailable = true;
          return undefined;
        }
        if (
          error.status === 409 &&
          error.remoteCode === 'managed_session_message_read_batch_unsupported'
        )
          return undefined;
      }
      throw error;
    }
  }

  async assertWritable(): Promise<void> {
    await this.renewWriter();
  }

  async publishToolResult(
    kind: string,
    source: Buffer,
    resourceId: string = randomUUID(),
  ): Promise<ManagedSessionDurableRef> {
    const limit = HOSTED_TOOL_RESULT_RESOURCE_LIMITS[kind];
    if (
      !Object.hasOwn(HOSTED_TOOL_RESULT_RESOURCE_LIMITS, kind) ||
      source.byteLength < 1 ||
      source.byteLength > limit
    ) {
      throw new ManagedSessionRecordError(
        'Unsupported tool result resource or size.',
      );
    }
    assertManagedSessionStableId(resourceId, 'tool result resourceId');
    const bytes = Buffer.from(source);
    const ref: ManagedSessionDurableRef = {
      resourceId,
      kind,
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: sha256(bytes),
    };
    await this.ensureWriter();
    const grant = this.requireGrant();
    const receipt = assertManagedSessionDurableRef(
      (await this.json('/tool-results:publish', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        ...ref,
        bytesBase64: bytes.toString('base64'),
      })) as ManagedSessionJsonValue,
      'tool result publication',
    );
    requireSameRef(receipt, ref);
    return ref;
  }

  async recordDeliverables(request: {
    readonly promptId?: string;
    readonly turnId?: string;
    readonly deliverables: readonly ManagedDeliverableRecordItem[];
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly turnId?: string;
    readonly deliverables: readonly ManagedDeliverableRecord[];
  }> {
    if (request.deliverables.length === 0) {
      return { deliverables: [] };
    }
    request.signal?.throwIfAborted();
    await this.ensureWriter();
    const grant = this.requireGrant();
    const payload = asRecord(
      await this.json(
        '/deliverables:record',
        'POST',
        {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          ...(request.promptId ? { promptId: request.promptId } : {}),
          ...(request.turnId ? { turnId: request.turnId } : {}),
          deliverables: request.deliverables,
        },
        undefined,
        undefined,
        request.signal,
      ),
      'deliverable record response',
    );
    const items = asArray(payload['deliverables'], 'deliverables');
    const deliverables = items.map((entry) => parseDeliverableRecord(entry));
    const turnId =
      typeof payload['turnId'] === 'string' && payload['turnId'].length > 0
        ? payload['turnId']
        : undefined;
    return { ...(turnId ? { turnId } : {}), deliverables };
  }

  async uploadDeliverableContent(request: {
    readonly deliverableId: string;
    readonly body: Uint8Array | ReadableStream<Uint8Array>;
    readonly expectedRevision?: number;
    readonly sha256?: string;
    readonly mimeType?: string;
    readonly provenance?: ManagedDeliverableContentProvenance;
    readonly signal?: AbortSignal;
  }): Promise<ManagedDeliverableRecord> {
    request.signal?.throwIfAborted();
    if (this.ownershipRelease) {
      throw corrupt('ownership release has fenced this writer.');
    }
    if (this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is locally stopped.',
      );
    }
    await this.ensureWriter();
    request.signal?.throwIfAborted();
    const grant = this.requireGrant();
    const query = new URLSearchParams({
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: String(grant.writerGeneration),
    });
    if (request.expectedRevision !== undefined) {
      query.set('expectedRevision', String(request.expectedRevision));
    }
    if (request.sha256) {
      query.set('sha256', request.sha256);
    }
    if (request.mimeType) {
      query.set('mimeType', request.mimeType);
    }
    if (request.provenance) {
      const { turnId, source, toolName, toolCallId, hookEventName } =
        request.provenance;
      query.set('turnId', turnId);
      query.set('source', source);
      if (toolName !== undefined) query.set('toolName', toolName);
      if (toolCallId !== undefined) query.set('toolCallId', toolCallId);
      if (hookEventName !== undefined)
        query.set('hookEventName', hookEventName);
    }
    const routePath = `/deliverables/${encodeURIComponent(request.deliverableId)}/content:upload`;
    const isStream = !(request.body instanceof Uint8Array);
    const budgetMs = Math.max(this.requestTimeoutMs, 120_000);
    const deadline = Date.now() + budgetMs;
    const uploadOnce = async (
      attemptTimeoutMs: number,
    ): Promise<ManagedDeliverableRecord> => {
      request.signal?.throwIfAborted();
      const timeoutSignal = AbortSignal.timeout(Math.max(1, attemptTimeoutMs));
      const signal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal;
      let response: Response;
      try {
        const init: RequestInit & { duplex?: 'half' } = {
          method: 'POST',
          redirect: 'error',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/octet-stream',
            [HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader]:
              this.sessionKey.tenantId,
            [HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader]:
              this.writerToken,
            ...(this.lifecycleAuthority
              ? {
                  'X-Qwen-Lifecycle-Operation-Id':
                    this.lifecycleAuthority.operationId,
                  'X-Qwen-Lifecycle-Claim-Generation': String(
                    this.lifecycleAuthority.claimGeneration,
                  ),
                }
              : {}),
            ...getInternalTracePropagationHeaders(),
          },
          body: request.body as BodyInit,
          signal,
          ...(isStream ? { duplex: 'half' } : {}),
        };
        response = await this.fetchFn(
          `${this.sessionUrl()}${routePath}?${query.toString()}`,
          init,
        );
      } catch (error) {
        throw new ManagedSessionStoreTransportError(
          `Managed Session Store request failed: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      if (!response.ok) {
        const error = await readHttpError(response);
        if (error.code === 'managed_session_writer_boot_lapsed')
          this.expireGrant();
        throw new ManagedSessionStoreHttpError(
          response.status,
          error.code,
          error.message,
          undefined,
          error.details,
          `POST ${routePath}`,
        );
      }
      if (response.headers.get('Cache-Control') !== 'no-store') {
        throw corrupt(
          'Managed Session Store response is missing Cache-Control: no-store.',
        );
      }
      let json: unknown;
      try {
        json = await response.json();
      } catch (error) {
        throw corrupt(
          `Managed Session Store returned invalid JSON: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      const envelope = asRecord(json, 'deliverable upload response');
      return parseDeliverableRecord(envelope['deliverable']);
    };
    if (isStream) {
      return await uploadOnce(budgetMs);
    }
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        return await uploadOnce(Math.max(1, deadline - Date.now()));
      } catch (error) {
        if (request.signal?.aborted) throw error;
        const contended =
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 503 &&
          (error.remoteCode === 'tenant_guard_contended' ||
            error.remoteCode === 'deliverable_upload_busy');
        if (contended && deadline - Date.now() > 250) {
          const delayMs = Math.min(250 * Math.min(attempt, 4), 1000);
          debugLogger.debug(
            `Managed Session Store POST ${routePath} attempt ${attempt} returned 503 ${error.remoteCode}; retrying in ${delayMs}ms.`,
          );
          await sleepAbortable(delayMs, request.signal);
          if (request.signal?.aborted) throw error;
          continue;
        }
        throw error;
      }
    }
  }

  async blockRecovery(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void> {
    await this.ensureWriter();
    const grant = this.requireGrant();
    const receipt = asRecord(
      await this.json('/recovery:block', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        recoveryStatus: request.status,
        recoveryDetailCode: request.detailCode,
      }),
      'recovery state receipt',
    );
    if (
      safeCounter(receipt['writerGeneration'], 'writerGeneration') !==
        grant.writerGeneration ||
      string(receipt['recoveryStatus'], 'recoveryStatus') !== request.status ||
      string(receipt['recoveryDetailCode'], 'recoveryDetailCode') !==
        request.detailCode
    ) {
      throw corrupt(
        'recovery state receipt does not match the active writer request.',
      );
    }
  }

  async seal(wake?: ManagedSessionWakeStamp): Promise<void> {
    if (this.retirementJoin)
      throw corrupt('original CSI retirement owns the final boundary.');
    // The seal joins sealsAnswered before it waits on acquirePromise, so a
    // reacquire that starts meanwhile still waits for it.
    const sealing = (async () => {
      await this.acquirePromise?.catch(() => undefined);
      await this.sealGrant(wake);
    })();
    const answered = sealing.then(
      () => undefined,
      (error: unknown) => {
        if (!sealRefused(error)) this.uncertainSeal = asError(error);
        // Most refusals come before the Store replays a seal that landed, so
        // they say nothing about an earlier one. A writer conflict comes
        // after that replay: the head has left this writer generation, so no
        // seal of it can still decide the Session.
        else if (
          error instanceof ManagedSessionStoreHttpError &&
          error.remoteCode === 'managed_session_writer_conflict'
        )
          this.uncertainSeal = undefined;
      },
    );
    this.sealsAnswered = Promise.all([this.sealsAnswered, answered]).then(
      () => undefined,
    );
    return sealing;
  }

  private async sealGrant(wake?: ManagedSessionWakeStamp): Promise<void> {
    if (this.sealed) return;
    const grant = this.grant;
    this.stopWriterRenewal();
    if (grant === undefined) {
      this.sealed = true;
      this.resources.clear();
      return;
    }
    const receipt = asRecord(
      await this.json('/writers:seal', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        // The Store refuses a stamp whose revision is not the head's.
        ...(wake === undefined
          ? {}
          : { wake: { revision: grant.journalRevision, ...wake } }),
      }),
      'seal receipt',
    );
    if (
      safeCounter(receipt['writerGeneration'], 'writerGeneration') !==
        grant.writerGeneration ||
      string(receipt['state'], 'state') !== 'SEALED'
    ) {
      throw corrupt('seal receipt does not match the active writer.');
    }
    this.sealed = true;
    this.stopRenewal();
    this.resources.clear();
  }

  async stopLocal(): Promise<void> {
    this.locallyStopped = true;
    this.stopRenewal();
    await this.renewPromise?.catch(() => undefined);
    await this.acquirePromise?.catch(() => undefined);
  }

  async ingestEvents(
    request: ManagedEventIngestRequest,
  ): Promise<ManagedEventIngestReceipt> {
    let grant: WriterGrant;
    if (this.sealed) {
      if (
        request.end !== 'parked' ||
        this.grant === undefined ||
        this.locallyStopped ||
        this.ownershipRelease
      )
        throw new ManagedSessionRecordError(
          'the HTTP Managed Session writer is not active.',
        );
      grant = this.grant;
    } else {
      await this.ensureWriter();
      grant = this.requireGrant();
    }
    const receipt = asRecord(
      await this.json('/events:ingest', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        ...request,
      }),
      'event ingest receipt',
    );
    return {
      cursor: safeCounter(receipt['cursor'], 'cursor'),
      ...(receipt['deltaCursor'] == null
        ? {}
        : {
            deltaCursor: safeCounter(receipt['deltaCursor'], 'deltaCursor'),
          }),
      leaseRenewAfterMillis: safeCounter(
        receipt['leaseRenewAfterMillis'],
        'leaseRenewAfterMillis',
      ),
      terminal: boolean(receipt['terminal'], 'terminal'),
    };
  }

  async releaseOwnership(
    request: HostedHarnessReleaseRequest,
  ): Promise<HostedHarnessReleaseReceipt> {
    assertManagedSessionStableId(request.operationId, 'release operationId');
    assertManagedSessionStableId(request.instanceId, 'release instanceId');
    if (
      request.bootId !== this.writerId ||
      !Number.isSafeInteger(request.placementEpoch) ||
      request.placementEpoch < 1
    )
      throw corrupt('ownership release does not match the writer.');
    if (!this.ownershipRelease) {
      const grant = this.grant;
      if (grant === undefined || this.locallyStopped) {
        throw new ManagedSessionRecordError(
          'the HTTP Managed Session writer is not active.',
        );
      }
      if (
        request.commitProof.lastCommitSequence !== grant.committedSequence ||
        request.commitProof.committedPrefixHash !== grant.lastCommitDigest
      )
        throw corrupt('ownership release does not match the committed head.');
      this.stopWriterRenewal();
      this.ownershipRelease = {
        request: { ...request, commitProof: { ...request.commitProof } },
        body: {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          journalRevision: grant.journalRevision,
          ...request,
          commitProof: { ...request.commitProof },
        },
      };
    }
    const release = this.ownershipRelease;
    if (
      request.operationId !== release.request.operationId ||
      request.instanceId !== release.request.instanceId ||
      request.bootId !== release.request.bootId ||
      request.placementEpoch !== release.request.placementEpoch ||
      request.commitProof.lastCommitSequence !==
        release.request.commitProof.lastCommitSequence ||
      request.commitProof.committedPrefixHash !==
        release.request.commitProof.committedPrefixHash
    )
      throw corrupt('ownership release identity changed.');
    if (release.receipt) return release.receipt;
    await this.renewPromise?.catch(() => undefined);
    const value = asRecord(
      await this.json('/writers:release-ownership', 'POST', release.body),
      'ownership release receipt',
    );
    const proof = asRecord(value['commitProof'], 'release commit proof');
    const receipt: HostedHarnessReleaseReceipt = {
      format: 'qwen-hosted-harness-release/1',
      state: 'RELEASED',
      tenantId: string(value['tenantId'], 'tenantId'),
      workspaceId: string(value['workspaceId'], 'workspaceId'),
      sessionId: string(value['sessionId'], 'sessionId'),
      operationId: string(value['operationId'], 'operationId'),
      instanceId: string(value['instanceId'], 'instanceId'),
      bootId: string(value['bootId'], 'bootId'),
      placementEpoch: safeCounter(value['placementEpoch'], 'placementEpoch'),
      writerGeneration: safeCounter(
        value['writerGeneration'],
        'writerGeneration',
      ),
      journalRevision: safeCounter(value['journalRevision'], 'journalRevision'),
      committedSequence: safeCounter(
        value['committedSequence'],
        'committedSequence',
      ),
      commitProof: {
        lastCommitSequence: safeCounter(
          proof['lastCommitSequence'],
          'lastCommitSequence',
        ),
        committedPrefixHash: digest(
          proof['committedPrefixHash'],
          'committedPrefixHash',
        ),
      },
    };
    if (
      value['format'] !== receipt.format ||
      value['state'] !== receipt.state ||
      !managedSessionKeysEqual(receipt, this.sessionKey) ||
      receipt.operationId !== request.operationId ||
      receipt.instanceId !== request.instanceId ||
      receipt.bootId !== request.bootId ||
      receipt.placementEpoch !== request.placementEpoch ||
      receipt.writerGeneration !== release.body['writerGeneration'] ||
      receipt.journalRevision !== release.body['journalRevision'] ||
      receipt.committedSequence !== request.commitProof.lastCommitSequence ||
      receipt.commitProof.lastCommitSequence !==
        request.commitProof.lastCommitSequence ||
      receipt.commitProof.committedPrefixHash !==
        request.commitProof.committedPrefixHash
    )
      throw corrupt('ownership release receipt does not match the request.');
    release.receipt = receipt;
    this.sealed = true;
    this.resources.clear();
    return receipt;
  }

  async quiesceOwnership(placement: HostedHarnessPlacement): Promise<void> {
    const grant = this.requireGrant();
    const response = asRecord(
      await this.json('/writers:quiesce-ownership', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        ...placement,
      }),
      'ownership quiesce receipt',
    );
    if (response['state'] !== 'QUIESCING')
      throw corrupt('ownership quiesce was not acknowledged.');
  }

  stopWriterRenewal(): void {
    this.renewalStopped = true;
    this.stopRenewal();
  }

  pauseWriterRenewal(): void {
    this.renewalPaused = true;
    this.stopRenewal();
  }

  async resumeWriterRenewal(): Promise<boolean> {
    this.renewalPaused = false;
    const grant = this.grant;
    if (
      grant === undefined ||
      this.renewalStopped ||
      this.sealed ||
      this.locallyStopped ||
      this.ownershipRelease ||
      this.retirementJoin
    )
      return false;
    try {
      if (grant.leaseUntil > Date.now()) {
        try {
          await this.renewWriter();
          return true;
        } catch (error) {
          if (!isBootLapsed(error)) throw error;
        }
      }
      await this.reacquireWriter();
    } catch (error) {
      // A transient failure leaves the retry to the renewal timer and to the
      // activation renewal, which re-acquires a lapsed writer itself.
      if (!isUncertainStoreFailure(error)) throw error;
      this.scheduleRenewal(true);
    }
    return true;
  }

  longestWriterLeaseMs(): number {
    return this.longestLeaseMs;
  }

  /**
   * The lease an activation claims while the grant carries a boot lease.
   * Only lengthens leases configured at or above the 60 s default; a shorter
   * configured `leaseDurationMs` asks for a tighter expiry bound than the 60 s
   * boot lease provides.
   */
  bootLeaseMs(): number | undefined {
    return this.grant?.bootLease === true &&
      this.leaseDurationMs >= DEFAULT_LEASE_DURATION_MS
      ? HTTP_MANAGED_SESSION_STORE_CONTRACT.maximumLeaseDurationMs
      : undefined;
  }

  /**
   * The lease this writer asks for: the longest one while its grant carries a
   * boot lease, otherwise the configured one.
   */
  private leaseMs(): number {
    const lease = this.bootLeaseMs() ?? this.leaseDurationMs;
    this.longestLeaseMs = Math.max(this.longestLeaseMs, lease);
    return lease;
  }

  /**
   * A boot-lapse refusal spends the grant as a lapsed lease would, so every
   * lapsed-lease path re-acquires once the boot polls again.
   */
  private expireGrant(): void {
    if (this.grant === undefined) return;
    this.grant = { ...this.grant, leaseUntil: 0 };
    this.stopRenewal();
  }

  private async ensureWriter(): Promise<void> {
    if (this.ownershipRelease)
      throw corrupt('ownership release has fenced this writer.');
    if (this.retirementJoin)
      throw corrupt('original CSI writer admission is closed.');
    // A concurrent re-acquisition owns the grant-less window; wait for it
    // instead of reading it as a writer that was never acquired.
    if (this.acquirePromise !== undefined)
      await this.acquirePromise.catch(() => undefined);
    const grant = this.requireGrant();
    if (grant.leaseUntil - Date.now() <= this.grantedLeaseMs / 3) {
      await this.renewWriter();
    }
  }

  /**
   * Replaces a writer lease that lapsed. The expired grant is put back when
   * the acquisition itself fails, so a later settlement asks the Store again
   * instead of finding a writer-less client and fencing the log.
   */
  private async reacquireWriter(): Promise<void> {
    const expired = this.grant;
    this.stopRenewal();
    await this.renewPromise?.catch(() => undefined);
    // A seal on its way to the Store decides this writer's end first. The
    // Store gives a sealed head a new writer generation on acquire, so an
    // acquire that lands after the seal would reopen the Session behind it,
    // and one that lands first would make the seal meet a newer writer. A
    // seal that starts during this wait replaces sealsAnswered, so wait
    // again until none has. Then acquireWriter refuses a sealed client, and
    // one whose seal may have landed.
    let answered = this.sealsAnswered;
    while (answered !== undefined) {
      await answered;
      answered =
        answered === this.sealsAnswered ? undefined : this.sealsAnswered;
    }
    // A renewal in flight may have answered after the caller saw the lease
    // lapse; it moved the lease forward and re-armed the timer, so keep that
    // grant. Dropping it for an acquire, which a Store holding the Session's
    // lifecycle can delay, leaves authorizeLifecycle, and any caller that
    // reads the grant without first waiting in ensureWriter, refusing
    // locally until the acquire answers. Only a lease that moved past the
    // lapsed one counts: a refused renewal leaves the lapsed lease in place,
    // and a commit, a head adoption or a journal read copies it into a new
    // grant; in either case a wall-clock step back could make the lapsed
    // lease look live.
    if (
      expired !== undefined &&
      this.grant !== undefined &&
      this.grant.leaseUntil > expired.leaseUntil &&
      this.grant.leaseUntil > Date.now()
    )
      return;
    // No renewal may fire while there is no grant: renewWriter() would
    // throw out of the timer callback. The wait may have re-armed the
    // timer (for example, a renewal that answered schedules the next one,
    // and a renewal the timer started or joined that met a transient error
    // schedules a retry); reaching this line after that takes a wall-clock
    // step back, or a renewed lease that ran out between that re-arm and
    // the check above. A successful acquire arms its own timer; a failed
    // one restores the lapsed grant without one.
    this.stopRenewal();
    this.grant = undefined;
    const acquire = (async () => {
      await this.acquireWriter();
      // A seal or local stop that started while the POST was in flight must
      // not leave the newly acquired lease live on a closed client.
      if (this.sealed || this.locallyStopped) await this.sealGrant();
    })();
    this.acquirePromise = acquire;
    try {
      await acquire;
    } catch (error) {
      this.grant = expired;
      throw error;
    } finally {
      if (this.acquirePromise === acquire) this.acquirePromise = undefined;
    }
  }

  private renewWriter(): Promise<void> {
    if (this.ownershipRelease)
      return Promise.reject(
        corrupt('ownership release has fenced this writer.'),
      );
    if (this.retirementJoin)
      return Promise.reject(corrupt('original CSI writer renewal is closed.'));
    if (this.locallyStopped) {
      return Promise.reject(
        new ManagedSessionRecordError(
          'the HTTP Managed Session writer is locally stopped.',
        ),
      );
    }
    if (this.renewPromise !== undefined) {
      if (
        this.lifecycleAuthority?.operationId ===
          this.renewingAuthority?.operationId &&
        this.lifecycleAuthority?.claimGeneration ===
          this.renewingAuthority?.claimGeneration
      )
        return this.renewPromise;
      // That renewal answers for the authority it was sent under. An
      // ordinary renewal that reaches the store after a lifecycle claim was
      // admitted is fenced, and the fence says nothing about the claim now
      // asking, so renew again under it either way.
      const renewAgain = () => this.renewWriter();
      return this.renewPromise.then(renewAgain, renewAgain);
    }
    const grant = this.requireGrant();
    this.renewingAuthority = this.lifecycleAuthority
      ? { ...this.lifecycleAuthority }
      : undefined;
    const renewal = (async () => {
      const leaseMillis = this.leaseMs();
      const renewed = parseWriterGrant(
        await this.json('/writers:renew', 'POST', {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          leaseMillis,
        }),
      );
      if (renewed.writerGeneration !== grant.writerGeneration) {
        throw corrupt('writer generation changed during renewal.');
      }
      this.grant = {
        ...this.requireGrant(),
        leaseUntil: renewed.leaseUntil,
        wakeDispatch: renewed.wakeDispatch,
        runtimeObservation: renewed.runtimeObservation,
        actionParking: renewed.actionParking,
        backgroundActionParking: renewed.backgroundActionParking,
        wakeActionParking: renewed.wakeActionParking,
        suspensionPlacementRelease: renewed.suspensionPlacementRelease,
        ephemeralTextDeltas: renewed.ephemeralTextDeltas,
        recoveryImages: renewed.recoveryImages,
        bootLease: renewed.bootLease,
        commitBatches: renewed.commitBatches,
        actionParkIdleMs: renewed.actionParkIdleMs,
      };
      this.grantedLeaseMs = leaseMillis;
      this.scheduleRenewal();
    })();
    const noted = renewal.catch(async (error: unknown) => {
      this.writerRenewalFailures.push(error);
      // A refused renewal currently stops the timer silently; the lease
      // then expires and every later write meets the same shared 409 text.
      // Record the pairing before it is swallowed (review #14522).
      await this.annotateWriterRefusal(error);
      throw error;
    });
    this.renewPromise = noted.finally(() => {
      this.renewPromise = undefined;
    });
    return this.renewPromise;
  }

  // Review #14522 discriminator: when the store refuses a writer operation
  // with the shared writer-conflict text, record which grant this writer
  // presented and the store-head generation/revision/state verdict at the
  // same instant, sanitized (writer id is the boot id; never a token). The
  // pair separates a grant the wake never re-acquired from a grant the
  // store already judges superseded or unleased.
  private async annotateWriterRefusal(error: unknown): Promise<void> {
    if (
      !(error instanceof ManagedSessionStoreHttpError) ||
      error.status !== 409
    )
      return;
    const grant = this.grant;
    const grantView =
      grant === undefined
        ? 'grant=absent'
        : `grantGeneration=${grant.writerGeneration} grantRevision=${grant.journalRevision} grantCommitted=${grant.committedSequence}`;
    let headView: string;
    try {
      const head = parseRestoreHead(
        await this.json(
          `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`,
          'GET',
        ),
      );
      headView = `headGeneration=${head.writerGeneration} headRevision=${head.journalRevision} headCommitted=${head.committedSequence} state=${head.state}`;
    } catch (probe) {
      headView = `headProbeFailed(${
        probe instanceof Error ? probe.message : String(probe)
      })`;
    }
    const detail = `writerId=${this.writerId} ${grantView} ${headView}`;
    error.writerRefusalContext = detail;
    debugLogger.debug(
      `Managed Session Store writer refused: session=${this.sessionKey.sessionId} ${detail}`,
    );
  }

  private scheduleRenewal(retrying = false): void {
    this.stopRenewal();
    if (
      this.renewalStopped ||
      this.renewalPaused ||
      this.sealed ||
      this.locallyStopped ||
      this.retirementJoin ||
      this.grant === undefined ||
      this.grant.leaseUntil <= Date.now()
    )
      return;
    const delay = Math.max(
      250,
      Math.min(
        retrying ? 1000 : Math.floor(this.grantedLeaseMs / 2),
        this.grant.leaseUntil - Date.now() - 500,
      ),
    );
    this.renewTimer = setTimeout(() => {
      void this.renewWriter().catch((error: unknown) => {
        if (
          error instanceof ManagedSessionStoreTransportError ||
          (error instanceof ManagedSessionStoreHttpError &&
            [500, 502, 503, 504].includes(error.status))
        ) {
          this.scheduleRenewal(true);
        }
      });
    }, delay);
    this.renewTimer.unref();
  }

  private stopRenewal(): void {
    if (this.renewTimer !== undefined) clearTimeout(this.renewTimer);
    this.renewTimer = undefined;
  }

  private requireHeadMatchesGrant(head: RestoreHead): void {
    const grant = this.requireGrant();
    if (
      head.state !== 'ACTIVE' ||
      head.writerGeneration !== grant.writerGeneration ||
      head.recoveryStatus !== 'READY' ||
      head.compactedThroughRevision !== 0
    ) {
      throw corrupt('restore head is not readable by this writer.');
    }
    // A head below this writer's committed position is a server-side
    // regression; re-baselining onto it would silently forget our own
    // commits, so only an equal-or-ahead head may replace the grant.
    if (
      head.journalRevision < grant.journalRevision ||
      head.committedSequence < grant.committedSequence
    ) {
      throw corrupt(
        `restore head regressed below this writer's committed position (head ${head.journalRevision}/${head.committedSequence} < grant ${grant.journalRevision}/${grant.committedSequence}).`,
      );
    }
  }

  private requireGrant(): WriterGrant {
    if (this.grant === undefined || this.sealed || this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is not active.',
      );
    }
    return this.grant;
  }

  async json(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    contentionDeadline?: number,
    budgetMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.withRetry(
      method === 'GET' ||
        path === '/writers:renew' ||
        path === '/user-messages:claim',
      method,
      path,
      async (timeoutMs) => {
        const response = await this.request(
          path,
          method,
          body,
          timeoutMs,
          undefined,
          undefined,
          signal,
        );
        try {
          return (await response.json()) as unknown;
        } catch (error) {
          if (
            error instanceof TypeError ||
            (error instanceof DOMException &&
              ['AbortError', 'TimeoutError'].includes(error.name))
          ) {
            throw new ManagedSessionStoreTransportError(
              `Managed Session Store response failed: ${error.message}.`,
            );
          }
          throw corrupt(
            `Managed Session Store returned invalid JSON: ${error instanceof Error ? error.message : String(error)}.`,
          );
        }
      },
      contentionDeadline,
      budgetMs,
      signal,
    );
  }

  /**
   * Reads are idempotent and the lease renewal is fenced by generation, so
   * a dropped connection or a transient 5xx there — at any point of the
   * exchange, body streaming included — must not masquerade as missing
   * history on a cold restore. Those calls retry the whole exchange twice
   * with a short jittered backoff, all inside one `requestTimeoutMs`
   * budget, so a wedged endpoint blocks no longer than before. Commits are
   * not retried here for transport failures; their callers handle that
   * outcome themselves. A bounded `tenant_guard_contended` refusal is the
   * exception: the store rolled the transaction back before writing
   * anything, so it is a definite non-commit and is retried on any route,
   * commits included, until the call's budget (or the caller's shared
   * contention deadline) is spent. A terminal failure names the endpoint
   * and, once a retry actually ran, the attempt count.
   *
   * A user-message claim retries too: the store answers every message the
   * prompt claimed and has not consumed, so asking again after a lost reply
   * neither drops nor repeats one (#21255).
   */
  private async withRetry<T>(
    retryable: boolean,
    method: 'GET' | 'POST',
    path: string,
    run: (timeoutMs: number) => Promise<T>,
    contentionDeadline?: number,
    budgetMs = this.requestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    const deadline = Date.now() + Math.min(budgetMs, this.requestTimeoutMs);
    // A caller that retries this helper itself passes one contention
    // deadline for all of its calls, so their guard retries share a single
    // budget instead of each restarting a fresh requestTimeoutMs (#13800).
    const guardDeadline = Math.min(deadline, contentionDeadline ?? deadline);
    let attempt = 0;
    // Guard retries are counted apart so they never spend the transient
    // path's three-attempt allowance.
    let guardRetries = 0;
    // The latest contention refusal seen: when the shared deadline
    // aborts a later attempt instead of the store answering again, the
    // terminal throw keeps the guard's own name instead of renaming it
    // a transport failure (#13800 R1-7).
    let contendedRefusal: ManagedSessionStoreHttpError | undefined;
    for (;;) {
      attempt++;
      try {
        // Guard retries run inside the caller's shared contention deadline:
        // a slower guard answer aborts there rather than each retry
        // restarting the full requestTimeoutMs (#13800 P2). A call's first
        // attempt keeps its own budget, so a restart the caller earned after
        // a non-contention failure is not issued already expired (#13800
        // R2-2).
        const attemptDeadline = guardRetries > 0 ? guardDeadline : deadline;
        return await run(Math.max(1, attemptDeadline - Date.now()));
      } catch (error) {
        if (signal?.aborted) throw error;
        // A tenant_guard_contended 503 means the store rolled the transaction
        // back before writing anything. Keep retrying it — on any route — for
        // the rest of this request budget instead of spending the three-attempt
        // cap in ~15 s and latching the Session's writes behind a contention
        // window it could have outlasted (#13800).
        const contended =
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 503 &&
          error.remoteCode === 'tenant_guard_contended';
        if (contended) contendedRefusal = error;
        if (contended && guardDeadline - Date.now() > 250) {
          debugLogger.debug(
            `Managed Session Store ${method} ${path} attempt ${attempt} found the tenant guard contended; retrying.`,
          );
          guardRetries++;
          await sleepAbortable(250, signal);
          if (signal?.aborted) throw error;
          continue;
        }
        const transient =
          error instanceof ManagedSessionStoreTransportError ||
          (error instanceof ManagedSessionStoreHttpError &&
            [500, 502, 503, 504].includes(error.status));
        // Past its window a contended guard is terminal: a transient retry
        // there would only time out and rename it a transport failure.
        if (
          !retryable ||
          !transient ||
          contended ||
          attempt - guardRetries >= 3 ||
          Date.now() >= deadline
        ) {
          if (
            contendedRefusal !== undefined &&
            guardDeadline - Date.now() <= 250
          ) {
            throw new ManagedSessionStoreHttpError(
              contendedRefusal.status,
              contendedRefusal.remoteCode,
              attempt > 1
                ? `Managed Session Store ${method} ${path} failed after ${attempt} attempts: ${contendedRefusal.message}`
                : `Managed Session Store ${method} ${path} failed: ${contendedRefusal.message}`,
              // Report upward whether guard retries actually consumed
              // the shared budget (#13800 R2-2): a first attempt that
              // only collided with the near-deadline instant did not
              // spend it, and the caller's restart stays allowed.
              guardRetries > 0 || undefined,
              contendedRefusal.details,
              contendedRefusal.route,
            );
          }
          if (transient) {
            const detail =
              attempt > 1
                ? `Managed Session Store ${method} ${path} failed after ${attempt} attempts: ${error instanceof Error ? error.message : String(error)}`
                : `Managed Session Store ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`;
            if (error instanceof ManagedSessionStoreHttpError)
              throw new ManagedSessionStoreHttpError(
                error.status,
                error.remoteCode,
                detail,
                undefined,
                error.details,
                error.route,
              );
            if (error instanceof ManagedSessionStoreTransportError)
              throw new ManagedSessionStoreTransportError(detail);
          }
          throw error;
        }
        debugLogger.debug(
          `Managed Session Store ${method} ${path} attempt ${attempt} failed (${error instanceof Error ? error.message : String(error)}); retrying.`,
        );
        await sleepAbortable(
          200 * (attempt - guardRetries) + Math.floor(Math.random() * 100),
          signal,
        );
        if (signal?.aborted) throw error;
      }
    }
  }

  private async request(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    timeoutMs = this.requestTimeoutMs,
    accept = 'application/json',
    extraHeaders?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (this.ownershipRelease && path !== '/writers:release-ownership')
      throw corrupt('ownership release has fenced this writer.');
    // Held commits reach the Store before any request that could read what
    // they write. Memory queries, claims and renewals read no journal state;
    // a claim still waits for a held queued message, whose commit consumes it.
    if (
      (this.heldCommits.length > 0 || this.heldFlush !== undefined) &&
      this.pendingAppend === undefined &&
      !path.startsWith('/transactions:commit') &&
      path !== '/memory:query' &&
      path !== '/writers:renew' &&
      !(path === '/user-messages:claim' && !this.holdsQueuedInput())
    )
      await this.sendHeldCommits();
    if (this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is locally stopped.',
      );
    }
    let response: Response;
    try {
      response = await this.fetchFn(`${this.sessionUrl()}${path}`, {
        method,
        redirect: 'error',
        headers: {
          Accept: accept,
          [HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader]:
            this.sessionKey.tenantId,
          [HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader]:
            this.writerToken,
          ...(this.lifecycleAuthority
            ? {
                'X-Qwen-Lifecycle-Operation-Id':
                  this.lifecycleAuthority.operationId,
                'X-Qwen-Lifecycle-Claim-Generation': String(
                  this.lifecycleAuthority.claimGeneration,
                ),
              }
            : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...getInternalTracePropagationHeaders(),
          ...(extraHeaders ?? {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
          : AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } } | undefined)?.cause
        ?.code;
      throw new ManagedSessionStoreTransportError(
        `Managed Session Store request failed: ${error instanceof Error ? error.message : String(error)}${typeof code === 'string' ? ` (${code})` : ''}.`,
      );
    }
    if (!response.ok) {
      const error = await readHttpError(response);
      if (error.code === 'managed_session_writer_boot_lapsed')
        this.expireGrant();
      // Record the refusing route alongside the code (review #14522): the
      // public message is shared across server predicates, so the route
      // must travel in its own field, not the printable text.
      throw new ManagedSessionStoreHttpError(
        response.status,
        error.code,
        error.message,
        undefined,
        error.details,
        `${method} ${path}`,
      );
    }
    if (response.headers.get('Cache-Control') !== 'no-store') {
      throw corrupt(
        'Managed Session Store response is missing Cache-Control: no-store.',
      );
    }
    return response;
  }

  private sessionUrl(): string {
    return `${this.baseUrl}/internal/managed-session-store/v1/sessions/${encodeURIComponent(this.sessionKey.sessionId)}`;
  }
}

/** How the transaction check reads its records' envelopes and bodies. */
interface TransactionRecords<T> {
  envelope(record: T, label: string): Record<string, unknown>;
  header(record: T, envelope: Record<string, unknown>): ManagedSessionHeader;
  event(record: T, envelope: Record<string, unknown>): ManagedSessionEvent;
  marker(
    record: T,
    envelope: Record<string, unknown>,
  ): ManagedSessionCommitMarker;
  commitDigest(record: T, marker: ManagedSessionCommitMarker): string;
}

// Caller objects, which may not be plain JSON: each is copied through JSON
// and its body parsed here.
const RAW_TRANSACTION_RECORDS: TransactionRecords<unknown> = {
  envelope,
  header: (_, record) => parseManagedSessionHeader(record['managedSession']),
  event: (_, record) => parseManagedSessionEvent(record['managedSession']),
  marker: (_, record) =>
    parseManagedSessionCommitMarker(record['managedSession']),
  commitDigest: (_, marker) =>
    managedToolDigest(marker, MANAGED_SESSION_LIMITS.maxCommitMarkerBytes),
};

// Lines the journal reader decoded once: their bodies are already parsed.
const DECODED_TRANSACTION_RECORDS: TransactionRecords<ManagedSessionJournalLine> =
  {
    envelope: (line, label) => asRecord(line.record, label),
    header: (line) => line.header!,
    event: (line) => line.event!,
    marker: (line) => line.marker!,
    commitDigest: (line) => line.commitDigest!,
  };

export function describeTransaction(
  records: readonly unknown[],
  bytes: Buffer,
  currentActivationEpoch: number,
  expectedSessionKey: ManagedSessionKey,
): TransactionDescriptor {
  return describeRecords(
    records,
    RAW_TRANSACTION_RECORDS,
    bytes,
    currentActivationEpoch,
    expectedSessionKey,
  );
}

/**
 * `describeTransaction` over records the authority built around bodies it had
 * already parsed. The records are plain JSON, so only their size and depth
 * are checked, and each body must be the very object the authority parsed.
 */
export function describeParsedTransaction(
  records: readonly unknown[],
  parsed: ManagedSessionParsedTransaction,
  bytes: Buffer,
  currentActivationEpoch: number,
  expectedSessionKey: ManagedSessionKey,
): TransactionDescriptor {
  for (
    let start = 0, end = bytes.indexOf(0x0a);
    end !== -1;
    start = end + 1, end = bytes.indexOf(0x0a, start)
  ) {
    if (end - start > MANAGED_SESSION_LIMITS.maxEventBytes) {
      throw new ManagedSessionRecordError(
        `record exceeds ${MANAGED_SESSION_LIMITS.maxEventBytes} UTF-8 bytes.`,
      );
    }
  }
  const events = new Set<unknown>(parsed.events);
  const unparsed = () =>
    new ManagedSessionRecordError(
      'a transaction record does not carry the body the authority parsed.',
    );
  return describeRecords(
    records,
    {
      envelope: (record, label) => {
        assertRecordDepth(record);
        return asRecord(record, label);
      },
      header: RAW_TRANSACTION_RECORDS.header,
      event: (_, record) => {
        if (!events.has(record['managedSession'])) throw unparsed();
        return record['managedSession'] as ManagedSessionEvent;
      },
      marker: (_, record) => {
        if (record['managedSession'] !== parsed.marker) throw unparsed();
        return parsed.marker;
      },
      commitDigest: () => parsed.commitDigest,
    },
    bytes,
    currentActivationEpoch,
    expectedSessionKey,
  );
}

/** `describeTransaction` over lines the journal reader decoded. */
export function describeDecodedTransaction(
  lines: readonly ManagedSessionJournalLine[],
  bytes: Buffer,
  currentActivationEpoch: number,
  expectedSessionKey: ManagedSessionKey,
): TransactionDescriptor {
  return describeRecords(
    lines,
    DECODED_TRANSACTION_RECORDS,
    bytes,
    currentActivationEpoch,
    expectedSessionKey,
  );
}

function describeRecords<T>(
  records: readonly T[],
  read: TransactionRecords<T>,
  bytes: Buffer,
  currentActivationEpoch: number,
  expectedSessionKey: ManagedSessionKey,
): TransactionDescriptor {
  const possibleHeader =
    records.length === 2
      ? read.envelope(records[1], 'possible genesis header record')
      : undefined;
  if (possibleHeader?.['subtype'] === MANAGED_SESSION_HEADER_SUBTYPE) {
    const first = read.envelope(records[0], 'genesis engine record');
    if (first['subtype'] !== 'session_execution_engine') {
      throw new ManagedSessionRecordError(
        'the genesis transaction must contain the engine and Managed header.',
      );
    }
    const header = read.header(records[1], possibleHeader);
    if (
      !managedSessionKeysEqual(header.sessionKey, expectedSessionKey) ||
      first['sessionId'] !== expectedSessionKey.sessionId ||
      possibleHeader['sessionId'] !== expectedSessionKey.sessionId
    ) {
      throw new ManagedSessionRecordError(
        'the genesis transaction belongs to a different session.',
      );
    }
    const digest = sha256(bytes);
    return {
      transactionId: `session.create:${header.sessionKey.sessionId}`,
      operation: 'session.create',
      commandId: `session.create:${header.sessionKey.sessionId}`,
      contentDigest: digest,
      firstSequence: 0,
      lastSequence: 0,
      eventCount: 0,
      eventsDigest: null,
      previousCommitDigest: null,
      commitDigest: null,
      activationEpoch: currentActivationEpoch,
      latestCheckpointResourceId: null,
      refs: dedupeRefs([
        header.definitionRef,
        header.rootSnapshotRef,
        ...(header.baseTranscriptProof === undefined
          ? []
          : [header.baseTranscriptProof]),
      ]),
    };
  }
  if (records.length < 2) {
    throw new ManagedSessionRecordError(
      'a Managed Session transaction must include events and a commit marker.',
    );
  }
  const eventRecords = records.slice(0, -1).map((record, index) => {
    const parsed = read.envelope(record, `event record ${index + 1}`);
    if (parsed['subtype'] !== MANAGED_SESSION_EVENT_SUBTYPE) {
      throw new ManagedSessionRecordError(
        'a Managed Session transaction contains a non-event record.',
      );
    }
    const event = read.event(record, parsed);
    if (
      !managedSessionKeysEqual(event.sessionKey, expectedSessionKey) ||
      parsed['sessionId'] !== expectedSessionKey.sessionId
    ) {
      throw new ManagedSessionRecordError(
        'the event transaction belongs to a different session.',
      );
    }
    return event;
  });
  const last = records[records.length - 1];
  const markerRecord = read.envelope(last, 'commit record');
  if (markerRecord['subtype'] !== MANAGED_SESSION_COMMIT_SUBTYPE) {
    throw new ManagedSessionRecordError(
      'a Managed Session transaction must end with a commit marker.',
    );
  }
  if (markerRecord['sessionId'] !== expectedSessionKey.sessionId) {
    throw new ManagedSessionRecordError(
      'the commit marker belongs to a different session.',
    );
  }
  const marker = read.marker(last, markerRecord);
  let activationEpoch = currentActivationEpoch;
  let latestCheckpointResourceId: string | null = null;
  for (const event of eventRecords) {
    if (event.kind === 'activation.changed') {
      activationEpoch = event.payload['epoch'] as number;
    }
    if (event.kind === 'checkpoint.committed') {
      const ref = assertManagedSessionDurableRef(
        event.payload['stateRef'],
        'checkpoint state',
      );
      if (ref.kind === 'managed-checkpoint') {
        latestCheckpointResourceId = ref.resourceId;
      }
    }
  }
  return {
    transactionId: marker.transactionId,
    operation: marker.operation,
    commandId: marker.commandId,
    contentDigest: marker.contentDigest,
    firstSequence: marker.firstSequence,
    lastSequence: marker.lastSequence,
    eventCount: marker.eventCount,
    eventsDigest: marker.eventsDigest,
    previousCommitDigest: marker.previousCommitDigest,
    commitDigest: read.commitDigest(last, marker),
    activationEpoch,
    latestCheckpointResourceId,
    refs: dedupeRefs(
      eventRecords.flatMap((event) => managedSessionEventRefs(event)),
    ),
  };
}

function dedupeRefs(
  found: Iterable<ManagedSessionDurableRef>,
): ManagedSessionDurableRef[] {
  const refs = new Map<string, ManagedSessionDurableRef>();
  for (const ref of found) {
    const existing = refs.get(ref.resourceId);
    if (existing !== undefined) requireSameRef(existing, ref);
    else refs.set(ref.resourceId, ref);
  }
  return [...refs.values()];
}

function collectRefs(records: readonly unknown[]): ManagedSessionDurableRef[] {
  const refs = new Map<string, ManagedSessionDurableRef>();
  const pending: unknown[] = [...records];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    if (
      Object.hasOwn(record, 'resourceId') &&
      Object.hasOwn(record, 'kind') &&
      Object.hasOwn(record, 'schemaVersion') &&
      Object.hasOwn(record, 'byteLength') &&
      Object.hasOwn(record, 'digest')
    ) {
      const ref = assertManagedSessionDurableRef(
        record as ManagedSessionJsonValue,
        'resource ref',
      );
      const existing = refs.get(ref.resourceId);
      if (existing !== undefined) requireSameRef(existing, ref);
      else refs.set(ref.resourceId, ref);
      continue;
    }
    pending.push(...Object.values(record));
  }
  return [...refs.values()];
}

function encodeRecords(records: readonly unknown[]): Buffer {
  if (records.length < 1) {
    throw new ManagedSessionRecordError(
      'a Managed Session transaction must contain records.',
    );
  }
  const bytes = Buffer.from(
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  if (bytes.byteLength > MANAGED_SESSION_LIMITS.maxTransactionBytes) {
    throw new ManagedSessionRecordError(
      `transaction exceeds ${MANAGED_SESSION_LIMITS.maxTransactionBytes} bytes.`,
    );
  }
  return bytes;
}

function envelope(value: unknown, label: string): Record<string, unknown> {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') > MANAGED_SESSION_LIMITS.maxEventBytes) {
    throw new ManagedSessionRecordError(
      `record exceeds ${MANAGED_SESSION_LIMITS.maxEventBytes} UTF-8 bytes.`,
    );
  }
  const parsed: unknown = JSON.parse(text);
  // JSON.stringify writes no duplicate keys and JSON.parse returns only plain
  // JSON values, so depth is the one record rule this copy can still break.
  assertRecordDepth(parsed);
  return asRecord(parsed, label);
}

function assertRecordDepth(value: unknown, depth = 1): void {
  if (value === null || typeof value !== 'object') return;
  if (depth > MANAGED_SESSION_LIMITS.maxJsonDepth) {
    throw new ManagedSessionRecordError(
      `record exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
    );
  }
  for (const child of Object.values(value)) assertRecordDepth(child, depth + 1);
}

export interface StoredTransaction {
  readonly journalRevision: number;
  readonly transactionId: string;
  readonly operation: string;
  readonly commandId: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string | null;
  readonly previousCommitDigest: string | null;
  readonly commitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly recordBytesBase64: string;
  readonly byteLength: number;
  readonly recordDigest: string;
}

export function parseStoredTransaction(value: unknown): StoredTransaction {
  const record = asRecord(value, 'stored transaction');
  if (string(record['recordEncoding'], 'recordEncoding') !== 'identity') {
    throw corrupt('stored transaction encoding is not supported.');
  }
  return {
    journalRevision: safeCounter(record['journalRevision'], 'journalRevision'),
    transactionId: string(record['transactionId'], 'transactionId'),
    operation: string(record['operation'], 'operation'),
    commandId: string(record['commandId'], 'commandId'),
    contentDigest: digest(record['contentDigest'], 'contentDigest'),
    firstSequence: safeCounter(record['firstSequence'], 'firstSequence'),
    lastSequence: safeCounter(record['lastSequence'], 'lastSequence'),
    eventCount: safeCounter(record['eventCount'], 'eventCount'),
    eventsDigest: nullableDigest(record['eventsDigest'], 'eventsDigest'),
    previousCommitDigest: nullableDigest(
      record['previousCommitDigest'],
      'previousCommitDigest',
    ),
    commitDigest: nullableDigest(record['commitDigest'], 'commitDigest'),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
    latestCheckpointResourceId: nullableString(
      record['latestCheckpointResourceId'],
      'latestCheckpointResourceId',
    ),
    recordBytesBase64: string(record['recordBytesBase64'], 'recordBytesBase64'),
    byteLength: safeCounter(record['byteLength'], 'byteLength'),
    recordDigest: digest(record['recordDigest'], 'recordDigest'),
  };
}

export function requireStoredTransactionMatches(
  stored: StoredTransaction,
  descriptor: TransactionDescriptor,
): void {
  if (
    stored.transactionId !== descriptor.transactionId ||
    stored.operation !== descriptor.operation ||
    stored.commandId !== descriptor.commandId ||
    stored.contentDigest !== descriptor.contentDigest ||
    stored.firstSequence !== descriptor.firstSequence ||
    stored.lastSequence !== descriptor.lastSequence ||
    stored.eventCount !== descriptor.eventCount ||
    stored.eventsDigest !== descriptor.eventsDigest ||
    stored.previousCommitDigest !== descriptor.previousCommitDigest ||
    stored.commitDigest !== descriptor.commitDigest ||
    stored.activationEpoch !== descriptor.activationEpoch ||
    stored.latestCheckpointResourceId !== descriptor.latestCheckpointResourceId
  ) {
    throw corrupt('stored transaction metadata does not match its records.');
  }
}

function applyActivationLease(
  scan: ManagedSessionJournalScan,
  lease?: ManagedSessionActivationLease,
): ManagedSessionJournalScan {
  if (!lease) return scan;
  const activation = scan.activation;
  if (
    !activation ||
    activation.phase !== 'active' ||
    activation.activationId !== lease.activationId ||
    activation.epoch !== lease.epoch ||
    lease.renewalSeq < activation.renewalSeq ||
    lease.expiresAt < activation.expiresAt
  )
    throw corrupt('activation lease conflicts with the journal.');
  return { ...scan, activation: { ...activation, ...lease } };
}

/**
 * Every ref a committed resource closes over transitively. Exported so the
 * envelope-closure invariant (a `managed-input` carrying attachment refs)
 * has a directly testable seam.
 */
export function collectNestedResourceRefs(
  ref: ManagedSessionDurableRef,
  bytes: Buffer,
): ManagedSessionDurableRef[] {
  if (ref.kind === MANAGED_MESSAGE_CHUNKS_KIND) {
    return managedMessageChunkParts(ref.kind, bytes);
  }
  if (ref.kind === 'managed-tool-outcome-chunks') {
    const manifest = asRecord(
      JSON.parse(bytes.toString('utf8')),
      'outcome chunks',
    );
    if (Object.keys(manifest).length !== 1 || !('parts' in manifest)) {
      throw corrupt('outcome chunk manifest fields conflict.');
    }
    const parts = asArray(manifest['parts'], 'outcome parts');
    if (parts.length < 2 || parts.length > 69) {
      throw corrupt('outcome chunk count exceeds its bounds.');
    }
    return parts.map((part) => {
      const checked = assertManagedSessionDurableRef(
        part as ManagedSessionJsonValue,
        'outcome chunk part',
      );
      if (checked.kind !== 'managed-tool-outcome-part') {
        throw corrupt('outcome chunks must reference outcome parts.');
      }
      return checked;
    });
  }
  if (ref.kind === CHECKPOINT_HISTORY_KIND)
    return collectRefs([checkpointHistoryPage(bytes)]);
  if (ref.kind === 'managed-checkpoint') {
    if (isPagedHarnessCheckpoint(bytes))
      return collectRefs([checkpointStorageBody(bytes)]);
    const parsed = tryParseHarnessCheckpointV1(bytes);
    return parsed.ok ? collectRefs([parsed.checkpoint]) : [];
  }
  if (ref.kind === 'managed-file_history') {
    const record = asRecord(
      parseManagedSessionRecordJson(
        bytes.toString('utf8'),
        MANAGED_SESSION_LIMITS.maxEventBytes,
      ),
      'file history',
    );
    // Only `preparation` is walked: a bind/result record's previousRecordRef
    // belongs to its original journal transaction, while a prepared record
    // re-admits its predecessor through preparation.intentRef, which SQL's
    // activation proof reads from this transaction.
    return record['schemaVersion'] === 2 &&
      [
        'csi-files-retirement/1',
        'csi-files-retirement/2',
        'csi-files-retirement/3',
      ].includes(String(record['profile']))
      ? collectRefs([record['preparation']])
      : [];
  }
  if (HOSTED_RECOVERY_RESOURCE_KINDS.has(ref.kind)) {
    return hostedRecoveryReferences(
      parseHostedRecoveryResource(bytes, undefined, ref.kind),
    );
  }
  if (ref.kind === MANAGED_TOOL_MEASUREMENTS_KIND) {
    if (ref.schemaVersion !== 1)
      throw corrupt('Unsupported tool measurements version.');
    parseManagedToolMeasurementEvidence(bytes);
    return [];
  }
  if (ref.kind === EXECUTION_DIAGNOSTICS_KIND) {
    if (ref.schemaVersion !== 1)
      throw corrupt('Unsupported execution diagnostics version.');
    parseManagedExecutionEvidence(bytes);
    return [];
  }
  if (MANAGED_MODEL_STATISTICS_RESOURCE_KINDS.has(ref.kind)) {
    if (ref.schemaVersion !== 1)
      throw corrupt('diagnostics resource schema is unsupported.');
    validateManagedStatisticsEnvelope(
      ref.kind,
      parseManagedSessionRecordJson(bytes.toString('utf8'), 64 * 1024),
    );
    return [];
  }
  if (
    EXTENSION_RECORD_KINDS.has(ref.kind) ||
    ref.kind === 'managed-config_install' ||
    ref.kind === 'managed-extension-config-bundle' ||
    ref.kind === 'managed-extension-contributions' ||
    ref.kind === 'managed-definition' ||
    ref.kind === 'managed-action-options' ||
    ref.kind === 'managed-hook-plan' ||
    ref.kind === 'managed-hook-message-chunks' ||
    ref.kind === 'managed-hook-input-chunks'
  ) {
    // A config_install record names its own bundle, root snapshot and the
    // stage/enable acknowledgements (managed-session-resource-references.ts),
    // and its predecessor through previousRecordRef. The commit closes over
    // the record's own edges but not the predecessor chain — re-closing it
    // would grow linearly with the session's config history (R1-2), and a
    // pre-fix predecessor's children were never persisted (R1-1).
    const record = parseManagedSessionRecordJson(
      bytes.toString('utf8'),
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
    if (ref.kind === 'managed-hook-plan')
      return collectRefs([
        (record as { messagesRef?: unknown }).messagesRef,
        (record as { inputRef?: unknown }).inputRef,
      ]);
    if (
      ref.kind === 'managed-hook-message-chunks' ||
      ref.kind === 'managed-hook-input-chunks'
    )
      return collectRefs((record as { parts: unknown[] }).parts);
    if (ref.kind === 'managed-config_install') {
      // Exclude previousRecordRef: it belongs to the predecessor's own
      // transaction. Re-closing the chain would grow linearly (R1-2); pre-fix
      // records can also name children that were never uploaded (R1-1).
      const { previousRecordRef: _, ...ownEdges } = asRecord(
        record,
        'config install record',
      );
      return collectRefs([ownEdges]);
    }
    return collectRefs([record]);
  }
  // A result manifest names its page envelopes: they are Session resources
  // too, staged exactly like the manifest, and a commit that closes over
  // the manifest but not its pages would leave the Artifact's read chain
  // 404ing on the page hop (#13856). A body this parse cannot represent
  // has no pages to close over, exactly like the input branch below.
  if (ref.kind === MANAGED_TOOL_RESULT_KINDS.manifest) {
    try {
      return collectRefs([parseToolResultManifestBytes(bytes)]);
    } catch {
      return [];
    }
  }
  // An input's envelope embeds what it admits — a channel attachment's ref
  // among them. The commit closes over those bytes exactly like an
  // explicit ref, or a reopened reader finds the envelope but 404s on its
  // attachments (R8 P1). A body this parse cannot represent has no refs
  // to close over by definition.
  if (ref.kind === 'managed-input') {
    try {
      return collectRefs([
        parseManagedSessionRecordJson(
          bytes.toString('utf8'),
          MANAGED_SESSION_LIMITS.maxEventBytes,
        ),
      ]);
    } catch {
      return [];
    }
  }
  return [];
}

function isReferenceContainer(kind: string): boolean {
  return (
    EXTENSION_RECORD_KINDS.has(kind) ||
    HOSTED_RECOVERY_RESOURCE_KINDS.has(kind) ||
    [
      'managed-config_install',
      'managed-extension-config-bundle',
      'managed-extension-contributions',
      'managed-definition',
      'managed-checkpoint',
      CHECKPOINT_HISTORY_KIND,
      'managed-file_history',
      'managed-action-options',
      'managed-hook-plan',
      'managed-hook-message-chunks',
      'managed-hook-input-chunks',
      MANAGED_MESSAGE_CHUNKS_KIND,
      'managed-tool-outcome-chunks',
      // Phase 3b: a draining Harness commits a manifest it never staged in
      // memory, so the closure must walk its pages server-side exactly like
      // the resident staged arm does, or the pages stay unreferenced.
      MANAGED_TOOL_RESULT_KINDS.manifest,
    ].includes(kind)
  );
}

function requireSameRef(
  left: ManagedSessionDurableRef,
  right: ManagedSessionDurableRef,
): void {
  if (
    left.resourceId !== right.resourceId ||
    left.kind !== right.kind ||
    left.schemaVersion !== right.schemaVersion ||
    left.byteLength !== right.byteLength ||
    left.digest !== right.digest
  ) {
    throw new ManagedSessionRecordError(
      `resource ${right.resourceId} was reused with different metadata.`,
    );
  }
}

function parseDeliverableRecord(value: unknown): ManagedDeliverableRecord {
  const record = asRecord(value, 'deliverable');
  const id = string(record['id'], 'deliverable.id');
  const revision = safeCounter(record['revision'], 'deliverable.revision');
  const storage = string(record['storage'], 'deliverable.storage');
  const contentStatus = string(
    record['content_status'],
    'deliverable.content_status',
  );
  const workspacePath = nullableString(
    record['workspace_path'],
    'deliverable.workspace_path',
  );
  const sha = nullableDigest(record['sha256'], 'deliverable.sha256');
  const sizeBytes =
    record['size_bytes'] === null || record['size_bytes'] === undefined
      ? null
      : safeCounter(record['size_bytes'], 'deliverable.size_bytes');
  const mimeType = nullableString(record['mime_type'], 'deliverable.mime_type');
  return {
    id,
    revision,
    storage,
    content_status: contentStatus,
    ...(workspacePath !== null ? { workspace_path: workspacePath } : {}),
    ...(sha !== null ? { sha256: sha } : {}),
    ...(sizeBytes !== null ? { size_bytes: sizeBytes } : {}),
    ...(mimeType !== null ? { mime_type: mimeType } : {}),
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
