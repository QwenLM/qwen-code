import type {
  Envelope,
  GroupPolicy,
  PrBindingRole,
} from '@qwen-code/channel-base';
import { PR_BINDING_ROLES } from '@qwen-code/channel-base';
import process from 'node:process';

export type StaticGroupDenialReason =
  | 'group_disabled'
  | 'group_not_allowlisted';

export type InboundTaskState =
  | 'accepted'
  | 'running'
  | 'reply_pending'
  | 'failed'
  | 'cancelled';

export interface InboundTaskDedupe {
  dispatchedBodies?: string[];
  dispatchedComments?: string[];
  dispatchedEvents?: string[];
}

export interface InboundTaskRecord {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  state: InboundTaskState;
  issueNumber: number;
  source: {
    chatId: string;
    threadId?: string;
    messageId?: string;
  };
  envelope?: Envelope;
  dedupe: InboundTaskDedupe;
  attempts?: number;
  errorCommentPosted?: boolean;
  error?: string;
  /**
   * Set when the event is delivered into a PR-bound session the channel does
   * not own, instead of the normal channel path. Persisted so recovery after
   * a restart takes the same delivery.
   */
  delivery?: {
    kind: 'bound-session';
    sessionId: string;
    /**
     * The routing role this task serves (role-aware fan-out). Absent in
     * legacy single-winner mode and for untyped winners; persisted so
     * recovery and the gone-fallback stay inside the same role.
     */
    role?: PrBindingRole;
  };
  /**
   * Producer-composed body for bound delivery. The original envelope stays
   * English for the public lane, including a bound-session-gone fallback.
   */
  boundText?: string;
  /**
   * Durable fan-out intent, carried by the FIRST task of a multi-target
   * comment dispatch: every intended (sessionId, role) target. A crash
   * between target claims leaves only this task on disk; recovery
   * reconstructs the missing siblings from it BEFORE the survivor's
   * event-wide dedupe key can skip the re-listed comment, so no role
   * permanently loses the event. Absent on single-target and watch tasks
   * (the watch path reconstructs from its pending queue instead).
   */
  fanout?: Array<{
    sessionId: string;
    role?: PrBindingRole;
    /**
     * Durable per-slot completion mark. The slot is the ROLE (one winner
     * per role), set when the role's delivery is accepted under ANY
     * session it retargeted to. Lives on the carrier task, so it survives
     * ring eviction and retargeting for exactly as long as a surviving
     * sibling can reconstruct the slot.
     */
    completed?: boolean;
  }>;
  /**
   * Set once the daemon accepted the bound prompt (202). Recovery retires a
   * task carrying this mark without re-injecting: a crash between acceptance
   * and task removal must not replay the same event into the session.
   */
  deliveredAt?: number;
  /** Consecutive backpressure deferrals (queue-full / unavailable). */
  deferCount?: number;
  /**
   * True when the last failure was pure backpressure. Such tasks keep their
   * durable retry but do NOT block the shared notification cursor: one stuck
   * bound session must not freeze mark-as-read for the whole channel.
   */
  backpressure?: boolean;
  /**
   * The comment reached the task only because the bound path waives the
   * mention requirement. It never takes the public path: on an unbound
   * thread the comment lane would have dropped it.
   */
  privateOnly?: boolean;
  /**
   * Sessions that authored this same-account comment and must never receive
   * it (comment-watch authorship exclusion). Persisted so the delivery-time
   * Gone fallback skips them too: the fallback re-resolves over the followers
   * and would otherwise hand the comment back to its author when the primary
   * target is Gone. Absent outside the comment watch.
   */
  authorExclude?: string[];
  /**
   * The bound session this event was routed to and lost, kept after the
   * delivery is cleared so every later row — the re-entered deferrals and the
   * dead-letter at the horizon — can still name it. Attribution only: the
   * delivery is deliberately NOT restored, since that would re-enter bound
   * delivery and change routing.
   */
  lostSessionId?: string;
}

export interface CursorDedupeState {
  lastProcessedAt: string;
  dispatchedBodies?: string[];
  dispatchedComments?: string[];
  dispatchedEvents?: string[];
  dispatchedCommentTimes?: Record<string, string>;
}

export interface BatchDedupeApplier {
  apply(dedupe: InboundTaskDedupe): void;
  flush(): void;
}

function isOptionalStringArray(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  );
}

/**
 * Runtime shape of a persisted bound delivery (task records and pending
 * watch events share it). The role is optional — legacy tasks and untyped
 * winners carry none — but a present role outside the closed vocabulary
 * fails the record closed like any other corruption.
 */
function isBoundDeliveryShape(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const delivery = value as {
    kind?: unknown;
    sessionId?: unknown;
    role?: unknown;
  };
  return (
    delivery.kind === 'bound-session' &&
    typeof delivery.sessionId === 'string' &&
    (delivery.role === undefined ||
      (typeof delivery.role === 'string' &&
        (PR_BINDING_ROLES as readonly string[]).includes(delivery.role)))
  );
}

function isInboundEnvelope(value: unknown): value is Envelope | undefined {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object') return false;
  const envelope = value as Envelope;
  return (
    typeof envelope.channelName === 'string' &&
    typeof envelope.senderId === 'string' &&
    typeof envelope.senderName === 'string' &&
    typeof envelope.chatId === 'string' &&
    typeof envelope.text === 'string' &&
    typeof envelope.isGroup === 'boolean' &&
    typeof envelope.isMentioned === 'boolean' &&
    typeof envelope.isReplyToBot === 'boolean' &&
    (envelope.chatName === undefined ||
      typeof envelope.chatName === 'string') &&
    (envelope.threadId === undefined ||
      typeof envelope.threadId === 'string') &&
    (envelope.messageId === undefined ||
      typeof envelope.messageId === 'string') &&
    (envelope.referencedText === undefined ||
      typeof envelope.referencedText === 'string') &&
    isOptionalStringArray(envelope.mentionedMemberIds) &&
    (envelope.imageBase64 === undefined ||
      typeof envelope.imageBase64 === 'string') &&
    (envelope.imageMimeType === undefined ||
      typeof envelope.imageMimeType === 'string') &&
    (envelope.attachments === undefined ||
      Array.isArray(envelope.attachments)) &&
    (envelope.metadata === undefined ||
      typeof envelope.metadata === 'string') &&
    (envelope.alreadyPrefixed === undefined ||
      envelope.alreadyPrefixed === true)
  );
}

export function isInboundTaskRecord(
  value: unknown,
): value is InboundTaskRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as InboundTaskRecord;
  return (
    record.version === 1 &&
    typeof record.id === 'string' &&
    typeof record.createdAt === 'string' &&
    typeof record.updatedAt === 'string' &&
    ['accepted', 'running', 'reply_pending', 'failed', 'cancelled'].includes(
      record.state,
    ) &&
    Number.isSafeInteger(record.issueNumber) &&
    record.source !== null &&
    typeof record.source === 'object' &&
    typeof record.source.chatId === 'string' &&
    (record.source.threadId === undefined ||
      typeof record.source.threadId === 'string') &&
    (record.source.messageId === undefined ||
      typeof record.source.messageId === 'string') &&
    isInboundEnvelope(record.envelope) &&
    (record.boundText === undefined || typeof record.boundText === 'string') &&
    record.dedupe !== null &&
    typeof record.dedupe === 'object' &&
    isOptionalStringArray(record.dedupe.dispatchedBodies) &&
    isOptionalStringArray(record.dedupe.dispatchedComments) &&
    isOptionalStringArray(record.dedupe.dispatchedEvents) &&
    (record.attempts === undefined ||
      (Number.isSafeInteger(record.attempts) && record.attempts >= 0)) &&
    (record.errorCommentPosted === undefined ||
      typeof record.errorCommentPosted === 'boolean') &&
    (record.error === undefined || typeof record.error === 'string') &&
    (record.delivery === undefined || isBoundDeliveryShape(record.delivery)) &&
    (record.fanout === undefined ||
      (Array.isArray(record.fanout) &&
        record.fanout.every(
          (target) =>
            target !== null &&
            typeof target === 'object' &&
            typeof (target as { sessionId?: unknown }).sessionId === 'string' &&
            ((target as { role?: unknown }).role === undefined ||
              (typeof (target as { role?: unknown }).role === 'string' &&
                (PR_BINDING_ROLES as readonly string[]).includes(
                  (target as { role: string }).role,
                ))) &&
            ((target as { completed?: unknown }).completed === undefined ||
              typeof (target as { completed?: unknown }).completed ===
                'boolean'),
        ))) &&
    (record.deliveredAt === undefined ||
      typeof record.deliveredAt === 'number') &&
    (record.deferCount === undefined ||
      (Number.isSafeInteger(record.deferCount) && record.deferCount >= 0)) &&
    (record.backpressure === undefined ||
      typeof record.backpressure === 'boolean') &&
    (record.privateOnly === undefined ||
      typeof record.privateOnly === 'boolean') &&
    isOptionalStringArray(record.authorExclude) &&
    (record.lostSessionId === undefined ||
      typeof record.lostSessionId === 'string')
  );
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export function staticGroupDenialReason(
  policy: GroupPolicy | undefined,
  admits: (groupId: string) => boolean,
  chatId: string,
): StaticGroupDenialReason | undefined {
  const effectivePolicy = policy ?? 'disabled';
  if (effectivePolicy === 'disabled') return 'group_disabled';
  if (effectivePolicy === 'allowlist' && !admits(chatId)) {
    return 'group_not_allowlisted';
  }
  return undefined;
}

export function evictDispatchedComments(
  cursor: CursorDedupeState,
  list: string[],
  maxDispatched: number,
): string[] {
  if (list.length <= maxDispatched) return list;
  const times = cursor.dispatchedCommentTimes ?? {};
  const floor = cursor.lastProcessedAt;
  return list.filter((key) => {
    const time = times[key];
    return time === undefined || time >= floor;
  });
}

/**
 * Bound the time map: drop entries that are neither in the ring nor still
 * re-listable. Times for fetched-but-not-yet-dispatched comments survive
 * while their created_at is not before the cursor (they may be dispatched
 * later this poll), so eviction never loses a key's protection mid-poll.
 */
export function pruneCommentTimes(
  cursor: CursorDedupeState,
  maxCommentTimes: number,
): void {
  const times = cursor.dispatchedCommentTimes;
  if (!times) return;
  const live = new Set(cursor.dispatchedComments ?? []);
  const floor = cursor.lastProcessedAt;
  for (const [key, time] of Object.entries(times)) {
    if (!live.has(key) && time < floor) delete times[key];
  }
  // Bound the map even under a permanently frozen cursor (nothing expires):
  // fetch captures a time for every re-listable comment, including ones the
  // sender gate never dispatches, so without a ceiling the map would grow
  // with traffic during a long outage. Ring keys are always kept (their
  // protection is load-bearing); excess NON-ring entries are dropped oldest
  // first — a dropped key is re-captured on its next fetch, and a recovery
  // re-record without a time stays protected (the conservative direction).
  const keys = Object.keys(times);
  if (keys.length > maxCommentTimes) {
    const droppable = keys
      .filter((key) => !live.has(key))
      .sort((a, b) => (times[a]! < times[b]! ? -1 : 1));
    let excess = keys.length - maxCommentTimes;
    for (const key of droppable) {
      if (excess <= 0) break;
      delete times[key];
      excess -= 1;
    }
  }
}

export function createBatchDedupeApplier(
  cursor: CursorDedupeState,
  maxDispatched: number,
  evictComments: (list: string[]) => string[],
  pruneTimes: () => void,
): BatchDedupeApplier {
  type Field = keyof InboundTaskDedupe;
  const fields: readonly Field[] = [
    'dispatchedBodies',
    'dispatchedComments',
    'dispatchedEvents',
  ];
  const seen = new Map<Field, { ref: string[]; set: Set<string> }>();
  const touched = new Set<Field>();

  function ensureField(field: Field): { list: string[]; set: Set<string> } {
    const list = (cursor[field] ??= []);
    const cached = seen.get(field);
    if (cached && cached.ref === list) {
      return { list, set: cached.set };
    }
    const set = new Set(list);
    seen.set(field, { ref: list, set });
    return { list, set };
  }

  return {
    apply(dedupe) {
      for (const field of fields) {
        const keys = dedupe[field];
        if (!keys || keys.length === 0) continue;
        touched.add(field);
        const { list, set } = ensureField(field);
        for (const key of keys) {
          if (!set.has(key)) {
            set.add(key);
            list.push(key);
          }
        }
      }
    },
    flush() {
      for (const field of touched) {
        const list = cursor[field] ?? [];
        if (field === 'dispatchedComments') {
          cursor[field] = evictComments(list);
          pruneTimes();
        } else {
          cursor[field] = list.slice(-maxDispatched);
        }
      }
      touched.clear();
      seen.clear();
    },
  };
}

export interface PrunedGroupPolicyEntry {
  task: InboundTaskRecord;
  reason: StaticGroupDenialReason;
}

export interface PrunedGroupPolicyEvent {
  type: 'inbound';
  outcome: 'skipped';
  reason: StaticGroupDenialReason;
  triggerKind?: string;
  repository?: string;
  thread?: string;
  number?: number;
  messageId?: string;
  actor?: string;
  detail?: { filtered: number };
}

export function reportPrunedGroupPolicyTasks(
  channelName: string,
  pruned: readonly PrunedGroupPolicyEntry[],
  maxIndividualEvents: number,
  parseTrigger: (metadata: string | undefined) => string | undefined,
  recordEvent: (event: PrunedGroupPolicyEvent) => void,
): void {
  if (pruned.length === 0) return;
  const summaryReason = pruned[0]!.reason;
  process.stderr.write(
    `[Channel:${channelName}] pruned ${pruned.length} persisted inbound task(s) excluded by groupPolicy (${summaryReason})\n`,
  );
  const limit = Math.min(pruned.length, maxIndividualEvents);
  for (let i = 0; i < limit; i++) {
    const { task: prunedTask, reason } = pruned[i]!;
    recordEvent({
      type: 'inbound',
      outcome: 'skipped',
      reason,
      triggerKind: parseTrigger(prunedTask.envelope?.metadata),
      repository: prunedTask.source.chatId,
      thread: prunedTask.source.threadId,
      number: prunedTask.issueNumber,
      messageId: prunedTask.source.messageId,
      actor: prunedTask.envelope?.senderId,
    });
  }
  if (pruned.length > limit) {
    recordEvent({
      type: 'inbound',
      outcome: 'skipped',
      reason: summaryReason,
      detail: { filtered: pruned.length - limit },
    });
  }
}
