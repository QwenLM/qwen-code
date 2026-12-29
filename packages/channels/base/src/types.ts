import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { ChannelBase, ChannelBaseOptions } from './ChannelBase.js';
import type { ChannelWebhookConfig } from './ChannelWebhookTask.js';
import type {
  ChannelAttendance,
  ChannelInputSource,
} from './channel-message-attendance.js';
import type { ManagedChannelControlPlane } from './managed-channel.js';

/** @deprecated Use PrivatePolicy. */
export type SenderPolicy = 'allowlist' | 'pairing' | 'open';
export type SessionScope = 'user' | 'thread' | 'chat_thread' | 'single';
export type ChannelType = string;
export type GroupPolicy = 'disabled' | 'allowlist' | 'pairing' | 'open';
export type PrivatePolicy = 'disabled' | 'allowlist' | 'pairing' | 'open';
/** Members who may speak inside an admitted group. */
export type GroupSenderPolicy = 'open' | 'allowlist';
/** @deprecated Use PrivatePolicy. */
export type DmPolicy = 'disabled' | 'open';
export type DispatchMode = 'collect' | 'steer' | 'followup' | 'inject';
export type ChannelOutputMode = 'per_task' | 'per_response' | 'per_turn';

export interface ChannelIdentityConfig {
  id?: string;
  displayName?: string;
  description?: string;
}

export interface ChannelRuntimeIdentity {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
}

export type ChannelMemoryScopeMode = 'metadata-only';

export interface ChannelMemoryScopeConfig {
  namespace?: string;
  mode?: ChannelMemoryScopeMode;
}

export interface ChannelRuntimeMemoryScope {
  readonly namespace: string;
  readonly mode: ChannelMemoryScopeMode;
}

export interface GroupConfig {
  requireMention?: boolean; // default: true
  dispatchMode?: DispatchMode;
  groupHistoryLimit?: number;
  /** Who may speak in the group. Default: `open`. */
  senders?: GroupSenderPolicy;
  /** Members allowed to speak when `senders` is `allowlist`. */
  allowedUsers?: string[];
}

export interface SessionRotationConfig {
  maxTurns?: number;
  maxAgeHours?: number;
}

export interface ChannelConfig {
  type: ChannelType;
  token: string;
  clientId?: string;
  clientSecret?: string;
  privatePolicy?: PrivatePolicy;
  /** @deprecated Use privatePolicy. Read only as a private-access fallback. */
  senderPolicy?: SenderPolicy;
  allowedUsers: string[];
  /** Channel routing scope. `thread` is retained for existing configurations only. */
  sessionScope: SessionScope;
  sessionRotation?: SessionRotationConfig;
  /** Retain an owner-scoped catalog of named sessions in daemon-managed mode. */
  multiSession?: boolean;
  cwd: string;
  approvalMode?: string;
  instructions?: string;
  /** Exact message prefixes mapped to first-turn session instructions. */
  messageRoutes?: Record<string, string>;
  /** Configured route used for messages without a matching prefix. */
  defaultMessageRoute?: string;
  identity?: ChannelIdentityConfig;
  memoryScope?: ChannelMemoryScopeConfig;
  webhooks?: ChannelWebhookConfig;
  model?: string;
  /** Output grouping for opted-in adapters. Defaults to `per_turn`. */
  outputMode?: ChannelOutputMode;
  groupPolicy: GroupPolicy; // default: "disabled"
  /** @deprecated Use privatePolicy. Read only as a private-access fallback. */
  dmPolicy?: DmPolicy;
  /**
   * Who may operate a shared session (/approve, /cancel, /clear, /loop, ...).
   * Unset or empty grants no shared-session operator permissions.
   * An attended request owner may still approve once or deny their own request.
   */
  operators?: string[];
  groupHistoryLimit?: number;
  groups: Record<string, GroupConfig>; // "*" for defaults, group IDs for overrides

  /** Dispatch mode for concurrent messages. Default: 'steer' (resolved in ChannelBase.handleInbound). */
  dispatchMode?: DispatchMode;

  /** Poll interval in ms for polling adapters. Default: 60000. */
  pollInterval?: number;
}

export interface Attachment {
  /** Content category. */
  type: 'image' | 'file' | 'audio' | 'video';
  /** Base64-encoded data (for images or small files). */
  data?: string;
  /** Absolute path to a local file (for large files saved to disk). */
  filePath?: string;
  /** MIME type (e.g. "image/jpeg", "application/pdf"). */
  mimeType: string;
  /** Original file name from the platform. */
  fileName?: string;
}

export interface Envelope {
  channelName: string;
  senderId: string;
  senderName: string;
  inputSource?: ChannelInputSource;
  /**
   * Adapter-supplied marker identifying an automated sender (e.g. a peer bot
   * in a bot-to-bot conversation), rendered as `[tag] ` in front of the
   * sender attribution.
   *
   * Carried on the envelope instead of inside `text` because ChannelBase owns
   * the sender prefix only after message routing and prompt sanitization run:
   * a leading `[tag]` in `text` would either stop `matchMessageRoute` from
   * matching (the route prefix must lead the text) or lose its brackets to
   * `unwrapStartOfLineTags`. ChannelBase renders it only where it composes
   * that prefix; self-prefixing adapters (`alreadyPrefixed`) render it
   * themselves.
   *
   * A tagged envelope's text is prose, never a command: slash-command
   * dispatch, `!` shell execution and channel-memory intents are skipped for
   * it, because an automated peer is not an operator and its command-shaped
   * text is model input.
   */
  senderTag?: string;
  chatId: string;
  chatName?: string;
  text: string;
  /** Selected by the channel's route matcher, never by the remote sender. */
  messageRoute?: string;
  /** Internal provider events that are not user-authored messages. */
  bypassMessageRoutes?: true;
  /**
   * `text` is an adapter-synthesized placeholder (`(image)`, `(voice
   * message)`, `(file: …)`) rather than something the user typed.
   *
   * It is never recorded as quoted group history, where it would reach
   * the next prompt as if a member had typed it.
   */
  syntheticText?: true;
  threadId?: string;
  /** Platform-specific message ID for response correlation. */
  messageId?: string;
  /** Stable source event ID when the platform message ID identifies a delivery. */
  attendanceEventId?: string;
  isGroup: boolean;
  isMentioned: boolean;
  /**
   * The message text names the bot itself (an explicit mention), as opposed
   * to `isMentioned`, which an adapter also sets for an implicitly directed
   * event (a thread the account owns, an aggregate digest). Only an explicit
   * mention proves a sender is waiting for an answer, so adapters gate a
   * public failure receipt on this flag.
   */
  isExplicitMention?: boolean;
  isReplyToBot: boolean;
  /** Text of the message being replied to (quoted/referenced message). */
  referencedText?: string;
  /**
   * Stable identifiers (staffId preferred, platform ID fallback) of non-bot
   * members mentioned alongside the bot in a group message, deduplicated and
   * excluding the bot itself. Kept separate from `text` (like `metadata`) so
   * slash-command parsing sees the message body alone; ChannelBase renders it
   * as a `[Mentioned …]` wrapper AFTER prompt sanitization so the delivered
   * format stays uniform regardless of the identifier list length.
   * Rendered only when sender attribution is rendered (group/single-scope,
   * not `alreadyPrefixed`, not a recognized slash command) — self-prefixing
   * adapters must render it themselves. Group history backfill records the
   * message body only; mention IDs are intentionally not persisted.
   */
  mentionedMemberIds?: string[];
  /** Base64-encoded image data (e.g. from WeChat CDN download). */
  imageBase64?: string;
  /** MIME type for the image (e.g. "image/jpeg", "image/png"). */
  imageMimeType?: string;
  /** Structured attachments (images, files, audio, video). */
  attachments?: Attachment[];
  /**
   * Contextual metadata (e.g. issue type, title, URL) kept separate from `text`
   * so slash-command parsing operates on the comment body alone. Appended to
   * the prompt after command parsing, sanitized via sanitizePromptText.
   */
  metadata?: string;
  /**
   * Marks an envelope whose `text` ALREADY carries its `[sender]` attribution, so
   * handleInbound must NOT re-prefix it. Set in two places: on a synthetic
   * collect-mode re-entry (coalesced text already carries each message's prefix), AND
   * by the QQ adapter on a REAL inbound it self-prefixes as `[name]: …`. QQ
   * neutralizes that embedded name with sanitizeSenderName at the source (QQChannel),
   * so the self-prefixed name reaching the prompt is already sanitized — setting this
   * flag does not bypass sanitization.
   */
  alreadyPrefixed?: true;
  /**
   * Marks the synthetic envelope a collect-buffer drain replays. The replay
   * MUST become its own turn: `inject` must not hand it back to a running turn
   * (that would fold parked messages into somebody else's turn, or destroy
   * them if the re-offer is rejected against the now-empty buffer).
   */
  collectReplay?: true;
}

export interface SessionTarget {
  channelName: string;
  messageRoute?: string;
  senderId: string;
  chatId: string;
  threadId?: string;
  isGroup?: boolean;
}

/**
 * The closed role vocabulary of role-aware bound delivery. Core owns the
 * sidecar copy (`PR_BINDING_ROLES` in session-pr-service); the channel
 * packages cannot depend on core, so this mirror is the channel-side
 * source. A cross-package pin test (cli's session-pr-bindings.test.ts,
 * which imports the real core) keeps the two lists identical.
 */
export const PR_BINDING_ROLES = ['review', 'verify', 'fix'] as const;

export type PrBindingRole = (typeof PR_BINDING_ROLES)[number];

/** One PR binding mirrored from a daemon session's PR sidecar. */
export interface PrBindingEntry {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
  /**
   * The job the bound session does for the PR (role-aware delivery).
   * Absent means untyped; the adapter groups untyped followers separately.
   */
  role?: PrBindingRole;
  /**
   * Whether the session holds an active watch on THIS PR (an `/autofix-pr`
   * watch or a `/verify-pr --watch` standing trigger), derived by the daemon
   * at scan time. Absent means unknown — watch detection failed or the
   * daemon predates the field — and consumers must treat unknown as
   * eligible: the watch gate is a noise filter, not a security boundary.
   */
  watching?: boolean;
}

/**
 * A daemon session with PR bindings, as returned by the daemon's
 * `GET /sessions/pr-bindings` reverse-lookup route.
 */
export interface PrBindingSummary {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  updatedAt?: string;
  prs: PrBindingEntry[];
}

/**
 * Result of a PR-binding reverse lookup. `partial` means the daemon could
 * not read part of the catalog — a registry entry with no runtime, a chats
 * directory it could not list, a sidecar or transcript it could not read,
 * or a live session list it could not fetch — or that the channel worker
 * dropped a malformed binding row from the daemon's answer. A
 * directory-listing snapshot is complete regardless of session count;
 * consumers must not treat a
 * missing entry in a partial answer as an authoritative absence — in
 * particular they must not destroy state keyed by bindings.
 */
export interface PrBindingsSnapshot {
  bindings: PrBindingSummary[];
  partial: boolean;
}

/**
 * Daemon-backed delivery into sessions the channel does not own. Provided by
 * the daemon channel worker; absent in standalone ACP mode, where adapters
 * must keep their normal channel-session behavior.
 */
export interface ChannelBoundSessions {
  listPrBindings(): Promise<PrBindingsSnapshot>;
  /**
   * Inject a prompt into an existing session. Resolves once the daemon
   * accepts the prompt into the session's queue; does not wait for the turn.
   * Throws `BoundSessionGoneError` when the session no longer exists,
   * `BoundSessionQueueFullError` when the session's prompt queue is full,
   * and `BoundSessionUnavailableError` when the session or its workspace is
   * temporarily unavailable (draining, session limit, restore in progress,
   * rate limited). The latter two are backpressure: defer without consuming
   * the failure budget.
   *
   * `idempotencyKey` identifies the delivery attempt's EVENT (the adapter
   * derives it from the source chat and message id, so it survives task
   * re-creation after a crash): the daemon deduplicates repeated admissions
   * of the same key, and a retry after a lost acceptance mark or a lost
   * response re-injects nothing within the daemon's lifetime. Dedupe is
   * best-effort under two FIFO caps — 128 keys per session and 1024
   * sessions — and a key can be evicted while its queue is still live (the
   * per-session cap bites in a single long-lived session, the ordinary
   * case), so a retry after such an eviction re-injects. The ring also dies
   * with the in-memory queue: a daemon restart loses both, making
   * re-injection the correct recovery there.
   */
  deliverPrompt(
    sessionId: string,
    prompt: string,
    idempotencyKey?: string,
    attendance?: ChannelAttendance,
  ): Promise<void>;
  /**
   * The set of GitHub comment identifiers the session has itself posted,
   * canonical as `ic:<id>` (conversation comment) or `rc:<id>` (inline review
   * comment). The bound PR comment watch uses it to withhold a comment from
   * the session that wrote it while delivering every other author's comment,
   * including the same GitHub account used by a different session/agent.
   * Fail-open: an unavailable lookup resolves to an empty set so delivery is
   * never suppressed on missing evidence. Optional: absent in standalone
   * mode, where no suppression is applied.
   */
  postedCommentIds?(sessionId: string): Promise<ReadonlySet<string>>;
}

export interface ObservedChannelIdentity {
  id: string;
  label: string;
}

export interface ObservedChannelContactObservation {
  user: ObservedChannelIdentity;
  group?: ObservedChannelIdentity;
  topic?: ObservedChannelIdentity;
}

export interface ObservedChannelContact extends ObservedChannelIdentity {
  channelName: string;
  lastObservedAt: string;
}

export interface ObservedChannelRelatedContact extends ObservedChannelIdentity {
  lastObservedAt: string;
}

export interface ObservedChannelTopic extends ObservedChannelRelatedContact {
  users: ObservedChannelRelatedContact[];
}

export interface ObservedChannelGroup extends ObservedChannelContact {
  users: ObservedChannelRelatedContact[];
  topics: ObservedChannelTopic[];
}

export interface ObservedChannelContactGraph {
  users: ObservedChannelContact[];
  groups: ObservedChannelGroup[];
}

export interface ChannelPromptOwner {
  kind: 'channel_user';
  id: string;
}

export type UserInputPresentationResult =
  | { kind: 'presented' }
  | { kind: 'handled' }
  | { kind: 'unsupported' };

export type UserInputSettlementReason =
  | 'resolved_outside_presenter'
  | 'cancelled'
  | 'run_cancelled';

export type ChannelUserInputResponse = RequestPermissionResponse & {
  answers?: Record<string, string>;
};

export interface ChannelUserQuestion {
  answerKey: string;
  header: string;
  question: string;
  options: Array<{
    label: string;
    description: string;
    recommended?: boolean;
  }>;
  multiSelect: boolean;
}

export interface ChannelUserInputRequestContext {
  requestId: string;
  sessionId: string;
  runId: string;
  owner: ChannelPromptOwner;
  target: SessionTarget;
  sourceLabel?: string;
  precedingSegmentId?: string;
  questions: ChannelUserQuestion[];
  submitOptionId: string;
  onSettled(listener: (reason: UserInputSettlementReason) => void): () => void;
  respond(response: ChannelUserInputResponse): Promise<boolean>;
}

export type ChannelPermissionDecision = 'allow_once' | 'allow_always' | 'deny';

export interface ChannelPermissionRequestContext {
  requestId: string;
  sessionId: string;
  runId: string;
  owner: ChannelPromptOwner;
  target: SessionTarget;
  precedingSegmentId?: string;
  title: string;
  decisions: Array<{
    kind: ChannelPermissionDecision;
    label: string;
  }>;
  onSettled(listener: (reason: UserInputSettlementReason) => void): () => void;
  respond(decision: ChannelPermissionDecision): Promise<boolean>;
}

export interface ChannelOutputSegmentContext {
  channelName: string;
  sessionId: string;
  runId: string;
  segmentId: string;
  owner: ChannelPromptOwner;
  target: SessionTarget;
  sourceLabel?: string;
  messageId?: string;
  partial?: boolean;
}

export type ChannelResponseOutcome =
  | { type: 'completed' }
  | { type: 'failed'; error: Error };

export type ChannelOutputSegmentEndReason =
  | 'response_boundary'
  | 'input_requested'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ChannelProactiveTarget {
  channelName: string;
  type: 'user' | 'chat';
  id: string;
}

export interface ChannelTaskLifecycleBase {
  channelName: string;
  chatId: string;
  sessionId: string;
  messageId?: string;
  runId?: string;
  owner?: ChannelPromptOwner;
  identity: ChannelRuntimeIdentity;
  memoryScope: ChannelRuntimeMemoryScope;
}

/**
 * Whitelist of tool-call fields exposed to lifecycle consumers. Kept explicit
 * (not derived from ToolCallEvent) so a new bridge field can't leak through.
 */
export interface SanitizedToolCallEvent {
  sessionId: string;
  toolCallId: string;
  kind: string;
  title: string;
  status: string;
}

/** 'dropped' = loop was disabled/deleted mid-run (not user-cancelled). */
export type ChannelTaskCancellationReason =
  | 'cancel_command'
  | 'runtime_cancelled'
  | 'clear'
  | 'steer'
  | 'timeout'
  | 'dropped';

export type ChannelTaskLifecycleEvent =
  | (ChannelTaskLifecycleBase & { type: 'started' })
  /** `chunk` is raw model output — content, not metadata; deliberately unsanitized. */
  | (ChannelTaskLifecycleBase & { type: 'text_chunk'; chunk: string })
  | (ChannelTaskLifecycleBase & {
      type: 'tool_call';
      toolCall: SanitizedToolCallEvent;
    })
  | (ChannelTaskLifecycleBase & {
      type: 'cancelled';
      reason: ChannelTaskCancellationReason;
    })
  | (ChannelTaskLifecycleBase & { type: 'completed' })
  | (ChannelTaskLifecycleBase & {
      type: 'failed';
      error: string;
      /** Where the turn failed: agent generation vs delivery to the platform. */
      phase: 'agent' | 'delivery';
    });

/** Terminal lifecycle event types — exactly one is expected per task. */
export function isTerminalTaskLifecycleType(
  type: ChannelTaskLifecycleEvent['type'],
): type is 'completed' | 'cancelled' | 'failed' {
  return type === 'completed' || type === 'cancelled' || type === 'failed';
}

export interface ChannelMemoryTarget {
  channelName: string;
  chatId: string;
  threadId?: string;
}

export interface ChannelMemoryEntry {
  id: string;
  text: string;
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
}

export interface ChannelMemoryCallbacks {
  readChannelMemory(target: ChannelMemoryTarget): Promise<string>;
  getChannelMemoryRevision?(target: ChannelMemoryTarget): Promise<string>;
  listChannelMemoryEntries(
    target: ChannelMemoryTarget,
  ): Promise<ChannelMemoryEntry[]>;
  addChannelMemoryEntries(
    target: ChannelMemoryTarget,
    texts: readonly string[],
    createdBy?: string,
  ): Promise<{
    changed: boolean;
    added: ChannelMemoryEntry[];
    duplicateIds: string[];
  }>;
  updateChannelMemoryEntry(
    target: ChannelMemoryTarget,
    mutation: { id: string; text: string; expectedText?: string },
  ): Promise<{ changed: boolean; entry?: ChannelMemoryEntry }>;
  removeChannelMemoryEntries(
    target: ChannelMemoryTarget,
    mutation: {
      ids: readonly string[];
      expectedTextById?: Readonly<Record<string, string>>;
    },
  ): Promise<{ changed: boolean; removed: ChannelMemoryEntry[] }>;
  clearChannelMemory(target: ChannelMemoryTarget): Promise<{
    changed: boolean;
  }>;
}

export type ChannelMemoryIntentClassifierResult =
  | {
      intent: 'remember';
      memory: string;
      memories?: never;
      confidence: number;
    }
  | {
      intent: 'remember';
      memory?: never;
      memories: string[];
      confidence: number;
    }
  | { intent: 'list'; targetIds?: string[]; confidence: number }
  | { intent: 'inspect' | 'remove'; targetIds: string[]; confidence: number }
  | {
      intent: 'update';
      targetIds: string[];
      memory: string;
      confidence: number;
    }
  | { intent: 'clear_all' | 'none'; confidence: number };

export interface ChannelMemoryIntentClassifier {
  classifyChannelMemoryIntent(
    text: string,
    entries?: readonly ChannelMemoryEntry[],
  ): Promise<ChannelMemoryIntentClassifierResult>;
}

export type ChannelConfigFieldKind =
  | 'string'
  | 'secret'
  | 'boolean'
  | 'number'
  | 'enum'
  | 'string-list'
  | 'record'
  | 'object';

/**
 * One selectable value of a config field. `description` explains the value
 * in management UIs; `group` buckets related values under one picker
 * section. Both are optional display metadata — validators only ever read
 * `value`.
 */
export interface ChannelConfigFieldOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
}

interface ChannelConfigFieldDescriptorBase {
  key: string;
  label: string;
  options?: readonly ChannelConfigFieldOption[];
  default?: string;
  description?: string;
}

export interface ChannelConfigValueFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'string' | 'secret';
  required?: boolean;
  envResolvable?: boolean;
  /** Render the field as a multi-line text area in management UIs. */
  multiline?: boolean;
  properties?: never;
}

export interface ChannelConfigPlainValueFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'boolean' | 'string-list' | 'record';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  properties?: never;
}

export interface ChannelConfigEnumFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'enum';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  options: readonly ChannelConfigFieldOption[];
  properties?: never;
}

export interface ChannelConfigNumberFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'number';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  /** Exclusive lower bound: the value must be strictly greater than this. */
  exclusiveMinimum?: number;
  /**
   * Inclusive lower bound: the value may equal this. Needed because a field
   * whose real floor is 0 cannot express it with `exclusiveMinimum` — writing
   * -1 to admit 0 also admits (-1, 0), which the editor then accepts and the
   * adapter rejects at save. When both are declared the stricter one wins.
   */
  minimum?: number;
  /** Inclusive upper bound. A poll interval above Node's 32-bit timer range is
   * clamped to 1ms, so an unbounded interval field can persist a hot loop. */
  maximum?: number;
  properties?: never;
}

export interface ChannelConfigObjectFieldDescriptor
  extends ChannelConfigFieldDescriptorBase {
  kind: 'object';
  required?: false;
  envResolvable?: never;
  multiline?: never;
  properties: readonly ChannelConfigNestedFieldDescriptor[];
}

export type ChannelConfigNestedFieldDescriptor =
  | (Omit<
      ChannelConfigValueFieldDescriptor,
      'kind' | 'envResolvable' | 'multiline'
    > & {
      kind: Exclude<
        ChannelConfigFieldKind,
        'secret' | 'enum' | 'number' | 'object'
      >;
      envResolvable?: never;
      multiline?: never;
    })
  | (Omit<ChannelConfigEnumFieldDescriptor, 'kind' | 'envResolvable'> & {
      kind: 'enum';
      envResolvable?: never;
    })
  | (Omit<ChannelConfigNumberFieldDescriptor, 'kind' | 'envResolvable'> & {
      kind: 'number';
      envResolvable?: never;
    })
  | ChannelConfigObjectFieldDescriptor;

export type ChannelConfigFieldDescriptor =
  | ChannelConfigValueFieldDescriptor
  | ChannelConfigPlainValueFieldDescriptor
  | ChannelConfigEnumFieldDescriptor
  | ChannelConfigNumberFieldDescriptor
  | ChannelConfigObjectFieldDescriptor;

/**
 * Handlers an adapter drives during an interactive QR login. The daemon owns
 * the session lifecycle and the transport; the adapter owns the protocol.
 */
export interface ChannelQrLoginHandlers {
  /** A fresh QR payload URL is ready to render. Never carries a secret. */
  onQrCode(url: string): void;
  /** The current QR expired; a replacement is being requested. */
  onExpired(): void;
  /**
   * Login succeeded. Values are keyed by management field key so the daemon can
   * persist them through the shared config/secret path without knowing which
   * platform produced them.
   */
  onSuccess(values: Readonly<Record<string, string>>): void;
  onFailure(error: Error): void;
}

export interface ChannelQrLoginDescriptor {
  /**
   * Begin the login handshake. Returns a dispose function that must stop all
   * upstream polling. Aborting `signal` has the same effect.
   */
  start(handlers: ChannelQrLoginHandlers, signal: AbortSignal): () => void;
}

export interface ChannelManagementDescriptor {
  fields: readonly ChannelConfigFieldDescriptor[];

  /**
   * Opt in to browser-rendered QR login. Adapters without it can only be
   * configured by supplying credentials directly.
   */
  qrLogin?: ChannelQrLoginDescriptor;

  /**
   * Cross-field validation applied to the resolved config during managed
   * upserts, after secret updates. Return an error message to reject the
   * update, or undefined to accept it.
   */
  validateConfig?: (
    config: Readonly<Record<string, unknown>>,
  ) => string | undefined;
}

/** The lifecycle surface every managed channel adapter exposes to the CLI. */
export interface ManagedChannelRuntime {
  readonly generation: number | undefined;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

/** Inputs the CLI supplies when an extension plugin builds a managed adapter. */
export interface ManagedChannelAdapterContext {
  readonly name: string;
  /** Resolved workspace directory (`channel.config.cwd`). */
  readonly cwd: string;
  /** Parsed channel configuration, including injected policy defaults. */
  readonly config: ChannelConfig & Record<string, unknown>;
  /** The pre-parse channel entry, when available. */
  readonly rawConfig?: Record<string, unknown>;
  readonly controlPlane: ManagedChannelControlPlane;
  /** Resolved egress proxy URL, when configured. */
  readonly proxy?: string;
}

/**
 * A channel plugin registers a channel type and provides a factory
 * to create adapter instances. Both built-in adapters and external
 * plugins conform to this interface.
 */
export interface ChannelPlugin {
  /** Unique channel type ID (e.g., "telegram", "tmcp-dingtalk"). */
  channelType: string;

  /** Human-readable name for CLI output. */
  displayName: string;

  /**
   * Config fields required by this channel type, beyond the shared
   * ChannelConfig fields. Validated at startup.
   */
  requiredConfigFields?: string[];

  /** Optional config fields whose string values may reference environment vars. */
  envResolvableConfigFields?: string[];

  /** Opt in to shared task, response, and turn output grouping. */
  supportsOutputMode?: boolean;

  /** Sends notifications without receiving messages or creating conversations. */
  outboundOnly?: boolean;

  /** Adapter-owned logical destination; endpoint credentials stay in config. */
  defaultDeliveryTarget?: {
    type: 'user' | 'chat';
    id: string;
    label?: string;
  };

  /** Serializable metadata for safe configuration management. */
  management?: ChannelManagementDescriptor;

  /**
   * Default Channel routing scope (applied when config omits sessionScope).
   * `thread` is retained for existing configurations only.
   */
  defaultSessionScope?: SessionScope;

  /** Create a channel adapter instance. */
  createChannel(
    name: string,
    config: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ): ChannelBase;

  /**
   * Optional managed-path adapter factory. When a plugin loaded from an
   * extension declares this, `qwen channel managed <name>` can serve its
   * channelType without a built-in CLI command entry.
   */
  createManagedAdapter?(
    context: ManagedChannelAdapterContext,
  ): ManagedChannelRuntime | Promise<ManagedChannelRuntime>;
}
