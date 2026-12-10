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
  delivery?: {
    kind: 'bound-session';
    sessionId: string;
    role?: PrBindingRole;
  };
  boundText?: string;
  fanout?: Array<{
    sessionId: string;
    role?: PrBindingRole;
    completed?: boolean;
  }>;
  deliveredAt?: number;
  deferCount?: number;
  backpressure?: boolean;
  privateOnly?: boolean;
  authorExclude?: string[];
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
