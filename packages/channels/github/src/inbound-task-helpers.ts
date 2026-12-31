import type {
  ChannelInputSource,
  Envelope,
  GroupPolicy,
  PrBindingRole,
} from '@qwen-code/channel-base';
import { PR_BINDING_ROLES } from '@qwen-code/channel-base';
import process from 'node:process';
import { isConfiguredCiBotAuthor } from './github-input-source.js';
import { isPrCiFailure } from './pr-ci-failure.js';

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
     * Role carried by the binding entry that named this PR, including in
     * legacy single-winner routing (where it selects the `Role:` prompt
     * guidance without enabling fan-out); absent for untyped winners.
     * Persisted so recovery re-validates it and the role-aware gone-fallback
     * stays inside the role group (legacy fallbacks can land on another role).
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
   * permanently loses the event. Absent on single-target tasks (and retired
   * `watch:` tasks, which recovery retires without replay).
   */
  fanout?: Array<{
    sessionId: string;
    role?: PrBindingRole;
    /**
     * Durable per-slot completion mark. The slot is the ROLE (one winner
     * per role), set at the role's terminal bound verdict (accepted delivery
     * or local pre-POST retirement such as `preflight_rejected`) under ANY
     * session it retargeted to. Lives on the carrier task, so it survives
     * ring eviction and retargeting for exactly as long as a surviving
     * sibling can reconstruct the slot.
     */
    completed?: boolean;
  }>;
  /**
   * Set at the terminal bound verdict — both accepted deliveries (202) and
   * local pre-POST retirements such as `preflight_rejected`. Recovery
   * retires any task carrying this mark without re-running it after a crash
   * between the verdict and task removal; the mark itself is not evidence
   * that a prompt was injected into the daemon.
   */
  deliveredAt?: number;
  /**
   * Consecutive backpressure deferrals (queue-full, unavailable, or an
   * incomplete/failing binding snapshot).
   */
  deferCount?: number;
  /**
   * True when the last failure was pure backpressure. Such tasks keep their
   * durable retry but do NOT block the shared notification cursor: one stuck
   * bound session must not freeze mark-as-read for the whole channel.
   */
  backpressure?: boolean;
  /**
   * Private-only bound task: never takes the public reply path. Set both for
   * notification comments whose mention requirement was waived by a bound
   * target and for comment-watch same-account comments/digests.
   */
  privateOnly?: boolean;
  /**
   * Sessions that authored this same-account comment and must never receive
   * it (comment-watch authorship exclusion). Persisted and enforced across
   * claim-time selection, fan-out reconstruction, backpressure retargeting,
   * delivery-time revalidation, and the Gone fallback so retries cannot
   * hand a watched comment back to its author. Absent outside the comment
   * watch.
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
 * Runtime shape of a persisted bound delivery on an inbound task record. The
 * role is optional — untyped winners carry none — but a present role outside
 * the closed vocabulary fails the record closed like any other corruption.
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

type StoredEnvelope = Omit<Envelope, 'inputSource'> & {
  automated?: unknown;
  inputSource?: unknown;
  ciFailure?: unknown;
};

function isChannelInputSource(value: unknown): value is ChannelInputSource {
  return (
    value === 'human' || value === 'human-mention' || value === 'automated'
  );
}

export function normalizeInboundTaskSource(
  task: InboundTaskRecord,
  trustedCiBotLogin?: string,
): InboundTaskRecord {
  const stored: StoredEnvelope | undefined = task.envelope;
  if (!stored) return task;
  const storedSource = isChannelInputSource(stored.inputSource)
    ? stored.inputSource
    : undefined;
  // In a mixed aggregate, senderId names only the first member.
  const misclassifiedCiAuthor =
    (storedSource === 'human' || storedSource === 'human-mention') &&
    (!stored.messageId?.startsWith('agg:') ||
      task.dedupe.dispatchedComments?.length === 1) &&
    isConfiguredCiBotAuthor(stored.senderId, trustedCiBotLogin);
  const source = misclassifiedCiAuthor ? 'automated' : storedSource;
  const legacyNotice = !source && isPrCiFailure(stored.ciFailure);
  if (
    !('automated' in stored) &&
    stored.inputSource === source &&
    !legacyNotice
  ) {
    return task;
  }

  const { automated, inputSource, ...envelope } = stored;
  const malformedSource =
    !source &&
    (inputSource !== undefined ||
      (automated !== undefined && typeof automated !== 'boolean'));
  const normalizedSource =
    automated === true || legacyNotice || malformedSource
      ? 'automated'
      : source;
  return {
    ...task,
    envelope: {
      ...envelope,
      ...(normalizedSource ? { inputSource: normalizedSource } : {}),
    },
  };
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

export const RECOVERY_YIELD_BUDGET = 256;

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export interface BoundFollowerCandidate {
  sessionId: string;
  updatedAt?: string;
  role?: PrBindingRole;
  watching?: boolean;
}

export interface BoundTargetResolution {
  targets: Array<{ sessionId: string; role?: PrBindingRole }>;
  followed: boolean;
  excludedByAuthor?: boolean;
}

/**
 * Rewrite a carrier's durable fan-out list against freshly resolved targets.
 * The slot is the ROLE, so a finished mark is stamped onto the new target for
 * that role, and a finished slot whose role did not re-resolve this pass is
 * carried forward: the mark is the evidence that outlives the bounded ring,
 * and dropping it lets a later pass re-claim a slot that already accepted.
 */
export function mergeFanoutSlots(
  prev: NonNullable<InboundTaskRecord['fanout']>,
  targets: BoundTargetResolution['targets'],
): NonNullable<InboundTaskRecord['fanout']> {
  const done = new Set(prev.flatMap((s) => (s.completed ? [s.role] : [])));
  const roles = new Set(targets.map((t) => t.role));
  return [
    ...targets.map((t) => (done.has(t.role) ? { ...t, completed: true } : t)),
    ...prev.filter((s) => s.completed && !roles.has(s.role)),
  ];
}

export function selectLegacyBoundTargets(
  followers: readonly BoundFollowerCandidate[],
  watchGateExcludes: (
    role: PrBindingRole | undefined,
    watching: boolean | undefined,
  ) => boolean,
  requireBoundWatch: boolean,
  excluded: ReadonlySet<string> | undefined,
): BoundTargetResolution {
  let best: BoundFollowerCandidate | undefined;
  let excludedByAuthor = false;
  for (const follower of followers) {
    if (watchGateExcludes(follower.role, follower.watching)) continue;
    if (excluded?.has(follower.sessionId)) {
      excludedByAuthor = true;
      continue;
    }
    if (!best || (follower.updatedAt ?? '') > (best.updatedAt ?? '')) {
      best = follower;
    }
  }
  if (best) {
    return {
      targets: [
        {
          sessionId: best.sessionId,
          ...(best.role ? { role: best.role } : {}),
        },
      ],
      followed: true,
    };
  }
  return {
    targets: [],
    followed: followers.length > 0 && (excludedByAuthor || requireBoundWatch),
    ...(excludedByAuthor ? { excludedByAuthor: true } : {}),
  };
}

export function selectRoleAwareBoundTargets(
  followers: readonly BoundFollowerCandidate[],
  watchGateExcludes: (
    role: PrBindingRole | undefined,
    watching: boolean | undefined,
  ) => boolean,
  matchesTemplate: (role: PrBindingRole | undefined) => boolean,
  excluded: ReadonlySet<string> | undefined,
): BoundTargetResolution {
  const byRole = new Map<string, BoundFollowerCandidate>();
  let excludedByAuthor = false;
  for (const follower of followers) {
    if (watchGateExcludes(follower.role, follower.watching)) continue;
    if (excluded?.has(follower.sessionId)) {
      if (matchesTemplate(follower.role)) excludedByAuthor = true;
      continue;
    }
    const groupKey = follower.role ?? '';
    const existing = byRole.get(groupKey);
    if (!existing || (follower.updatedAt ?? '') > (existing.updatedAt ?? '')) {
      byRole.set(groupKey, follower);
    }
  }
  const targets: Array<{ sessionId: string; role?: PrBindingRole }> = [];
  for (const winner of byRole.values()) {
    if (!matchesTemplate(winner.role)) continue;
    targets.push({
      sessionId: winner.sessionId,
      ...(winner.role ? { role: winner.role } : {}),
    });
  }
  return {
    targets,
    followed: followers.length > 0,
    ...(targets.length === 0 && excludedByAuthor
      ? { excludedByAuthor: true }
      : {}),
  };
}

export function toAuthorExcludeSet(
  authorExclude: readonly string[] | undefined,
): Set<string> | undefined {
  return authorExclude && authorExclude.length > 0
    ? new Set(authorExclude)
    : undefined;
}

export function isRecoverableInboundTask(
  task: InboundTaskRecord,
  maxAttempts: number,
): boolean {
  return (
    task.state === 'accepted' ||
    task.state === 'running' ||
    (task.state === 'failed' && (task.attempts ?? 0) < maxAttempts)
  );
}

export function inboundTaskSourceKey(task: InboundTaskRecord): string {
  return `${task.source.chatId}|${task.source.threadId ?? ''}|${task.source.messageId ?? ''}`;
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
 * Bound the time map in two passes: first drop non-ring entries whose
 * timestamp is before the cursor (entries at or after the cursor survive
 * this floor pass), then trim any excess non-ring entries oldest-first down
 * to `maxCommentTimes` (see `MAX_COMMENT_TIMES`). Ring keys are always kept.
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
  const seen = new Map<
    Field,
    { ref: string[]; len: number; set: Set<string> }
  >();
  const touched = new Set<Field>();

  function ensureField(field: Field): {
    ref: string[];
    len: number;
    set: Set<string>;
  } {
    const list = (cursor[field] ??= []);
    const cached = seen.get(field);
    if (cached && cached.ref === list && cached.len === list.length) {
      return cached;
    }
    const entry = { ref: list, len: list.length, set: new Set(list) };
    seen.set(field, entry);
    return entry;
  }

  return {
    apply(dedupe) {
      for (const field of fields) {
        const keys = dedupe[field];
        if (!keys || keys.length === 0) continue;
        touched.add(field);
        const entry = ensureField(field);
        for (const key of keys) {
          if (!entry.set.has(key)) {
            entry.set.add(key);
            entry.ref.push(key);
          }
        }
        entry.len = entry.ref.length;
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
