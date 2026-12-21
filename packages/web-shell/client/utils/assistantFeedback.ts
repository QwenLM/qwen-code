/**
 * Persisted satisfied / not-satisfied marks for assistant answers.
 *
 * The mark is Web Shell's own UI state: the host is notified through
 * `customization.assistantFeedback.onRate`, but never feeds state back. Storage
 * is therefore best-effort and local to this browser — a failure to read or
 * write must never affect the click that just happened.
 */

import type {
  WebShellAssistantFeedbackInfo,
  WebShellAssistantFeedbackOptions,
  WebShellAssistantFeedbackUserMessage,
} from '../customization';
import { setBoundedMapEntry } from './bounded-map.js';
import type { TranscriptRenderMode } from '../transcriptRenderMode';

/**
 * Whether an assistant answer may carry satisfied / not-satisfied marks.
 *
 * Two conditions, both required: a session to store the mark under, and an
 * interactive rendering — read-only and document transcripts stay untouched
 * however much session context they carry.
 */
export function shouldOfferAssistantFeedback({
  renderMode,
  sessionId,
  options,
}: {
  renderMode: TranscriptRenderMode;
  sessionId?: string;
  options?: WebShellAssistantFeedbackOptions;
}): boolean {
  return (
    renderMode === 'interactive' &&
    sessionId !== undefined &&
    options !== undefined &&
    options.enabled !== false
  );
}

/**
 * Tells the host about a mark the user just made. The host is a listener, not
 * an authority: it cannot veto the mark, and a throw here must not reach the
 * click handler.
 */
export function notifyAssistantFeedback(
  handler: ((info: WebShellAssistantFeedbackInfo) => void) | undefined,
  info: WebShellAssistantFeedbackInfo,
): void {
  if (!handler) return;
  try {
    handler(info);
  } catch (error) {
    console.warn('[web-shell] assistant feedback handler threw:', error);
  }
}

export type AssistantFeedbackRating = 'up' | 'down';

/** Session id -> turn prompt id -> mark. */
export type AssistantFeedbackStore = Record<
  string,
  Record<string, AssistantFeedbackRating>
>;

export const ASSISTANT_FEEDBACK_STORAGE_KEY =
  'qwen-web-shell-assistant-feedback';

/** Sessions kept in storage; the rest age out oldest-first. */
export const MAX_ASSISTANT_FEEDBACK_SESSIONS = 10;

type Ratings = AssistantFeedbackStore[string];
interface SessionSnapshot {
  intended: Ratings;
  // A failed write has a disk baseline. Eviction alone has none.
  base?: Ratings;
  // A retry can carry untouched marks from a prior eviction. A replacement
  // session supersedes these marks even when it omits their turns.
  inherited?: Ratings;
}
const prunedSessions = new Map<string, SessionSnapshot>();

let mountedPanes = 0;

// A sibling tab can evict a visible session before our first local write.
export function watchAssistantFeedbackStorage(): () => void {
  mountedPanes++;
  updateStorageListener();
  return () => {
    mountedPanes--;
    updateStorageListener();
  };
}

function updateStorageListener(): void {
  if (mountedPanes || prunedSessions.size)
    window.addEventListener('storage', onFeedbackStorage);
  else window.removeEventListener('storage', onFeedbackStorage);
}

export function resetAssistantFeedbackCacheForTests(): void {
  prunedSessions.clear();
  updateStorageListener();
}

/** Replay only local changes whose baseline another tab has not replaced. */
export function readPrunedAssistantFeedbackSession(
  sessionId: string,
  latest?: Ratings,
): Readonly<Ratings> | undefined {
  const snapshot = prunedSessions.get(sessionId);
  if (!snapshot) return undefined;
  const { intended, base } = snapshot;
  // A refilled session supersedes eviction history. For a failed write,
  // missing storage can mean that a different tab cleared the last mark.
  if (!base) return latest ?? intended;
  const current = latest ?? snapshot.inherited;
  let merged: Ratings | undefined;
  for (const turn of new Set([
    ...Object.keys(base),
    ...Object.keys(intended),
  ])) {
    const rating = intended[turn];
    if (rating === base[turn] || latest?.[turn] !== base[turn]) continue;
    merged ??= { ...current };
    if (rating === undefined) delete merged[turn];
    else merged[turn] = rating;
  }
  return merged ?? current;
}

/** Characters of the turn's prompt forwarded to the host. */
export const FEEDBACK_USER_MESSAGE_MAX_CHARS = 100;

/**
 * Summarises the turn's prompt for the host. Only the tail is kept: the end of
 * a prompt is what distinguishes it from its neighbours in a list of marks.
 */
export function describeFeedbackUserMessage(message: {
  content: string;
  images?: readonly unknown[];
  files?: readonly unknown[];
  timestamp?: number;
}): WebShellAssistantFeedbackUserMessage {
  const trimmed = message.content.trim();
  const text =
    trimmed.length > 0
      ? trimmed.slice(-FEEDBACK_USER_MESSAGE_MAX_CHARS)
      : [
          (message.images?.length ?? 0) > 0 ? '[图片]' : undefined,
          (message.files?.length ?? 0) > 0 ? '[附件]' : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join(' ');
  return {
    text,
    ...(message.timestamp !== undefined
      ? { timestamp: message.timestamp }
      : {}),
  };
}

/**
 * The prompt that started the turn whose head message is `turnId`. A shell
 * turn's prompt is its command; anything else is reported as unknown rather
 * than guessed.
 */
export function feedbackUserMessageOf(
  messages: readonly {
    id: string;
    role: string;
    content?: string;
    command?: string;
    images?: readonly unknown[];
    files?: readonly unknown[];
    timestamp?: number;
  }[],
  turnId: string,
): WebShellAssistantFeedbackUserMessage {
  const head = messages.find((message) => message.id === turnId);
  if (!head || head.role === 'user' || head.role === 'user_shell') {
    return describeFeedbackUserMessage({
      content: head?.command ?? head?.content ?? '',
      images: head?.images,
      files: head?.files,
      timestamp: head?.timestamp,
    });
  }
  return describeFeedbackUserMessage({ content: '' });
}

const STORAGE_VERSION = 1;
// An empty session ID is invalid and already ignored by version 1 readers.
const EVICTED_IDS_KEY = '';

const VALID_RATINGS: ReadonlySet<string> = new Set(['up', 'down']);

function isRating(value: unknown): value is AssistantFeedbackRating {
  return typeof value === 'string' && VALID_RATINGS.has(value);
}

function keepMostRecentSessions(
  store: AssistantFeedbackStore,
): AssistantFeedbackStore {
  const sessionIds = Object.keys(store);
  if (sessionIds.length <= MAX_ASSISTANT_FEEDBACK_SESSIONS) return store;
  const kept: AssistantFeedbackStore = {};
  for (const sessionId of sessionIds.slice(-MAX_ASSISTANT_FEEDBACK_SESSIONS)) {
    kept[sessionId] = store[sessionId]!;
  }
  return kept;
}

// Comparing just the final value misses a clear followed by a new rating
// with the same value. Retire only the affected turns of a failed write.
// A queued event can also describe a write that already landed before the
// click read storage: when the snapshot baseline still equals the event's
// new value, the retry is not superseded.
function onFeedbackStorage(event: StorageEvent): void {
  if (event.key !== ASSISTANT_FEEDBACK_STORAGE_KEY && event.key !== null)
    return;
  if (event.storageArea && event.storageArea !== window.localStorage) return;
  if (event.key === null || event.newValue === null) {
    prunedSessions.clear();
    updateStorageListener();
    return;
  }
  const before = parseFeedbackStore(event.oldValue)?.store ?? {};
  const parsed = parseFeedbackStore(event.newValue);
  if (!parsed) {
    discardEvictionSnapshots();
    return;
  }
  const { store: after, evicted } = parsed;
  // A replay can refill a cleared slot or move an older session past the
  // eviction boundary. Only older writers lack explicit eviction data.
  const ids = Object.keys(before);
  const removed =
    Object.keys(after).length === MAX_ASSISTANT_FEEDBACK_SESSIONS &&
    (evicted || ids.length === MAX_ASSISTANT_FEEDBACK_SESSIONS)
      ? ids.filter((id) => !after[id] && (!evicted || evicted.includes(id)))
      : [];
  for (const id of removed) {
    const stored = before[id]!;
    const intended = readPrunedAssistantFeedbackSession(id, stored) ?? stored;
    // Eviction moves the retry to an empty baseline. Only turns that differ
    // from the evicted copy should survive a later refill.
    const retry = failedWriteSnapshot(intended, undefined, stored);
    if (
      Object.keys(retry.intended).length === 0 &&
      Object.keys(intended).length === 0
    ) {
      // A failed clear retired by eviction leaves nothing to replay. Drop the
      // stale failed-write entry too; an empty one would pin the listener.
      prunedSessions.delete(id);
      continue;
    }
    setBoundedMapEntry(
      prunedSessions,
      id,
      Object.keys(retry.intended).length ? retry : { intended },
      MAX_ASSISTANT_FEEDBACK_SESSIONS,
    );
  }
  for (const [id, snapshot] of prunedSessions) {
    if (removed.includes(id)) continue;
    if (!snapshot.base) {
      if (after[id]) prunedSessions.delete(id);
      continue;
    }
    if (after[id]) delete snapshot.inherited;
    for (const turn of Object.keys({
      ...snapshot.base,
      ...snapshot.intended,
    })) {
      if (
        before[id]?.[turn] === after[id]?.[turn] ||
        snapshot.base[turn] === after[id]?.[turn]
      )
        continue;
      delete snapshot.base[turn];
      delete snapshot.intended[turn];
    }
    // An inherited-only snapshot still replays eviction marks, so keep it.
    if (
      Object.keys(snapshot.base).length === 0 &&
      Object.keys(snapshot.intended).length === 0 &&
      !snapshot.inherited
    )
      prunedSessions.delete(id);
  }
  updateStorageListener();
}

function discardEvictionSnapshots(): AssistantFeedbackStore {
  // A reset invalidates disk eviction history, but gives no evidence that
  // a pending write ever landed.
  for (const [id, snapshot] of prunedSessions) {
    if (!snapshot.base) prunedSessions.delete(id);
    else delete snapshot.inherited;
  }
  updateStorageListener();
  return {};
}

/**
 * Reads the persisted marks, dropping anything unrecognizable rather than
 * guessing: a hand-edited or future payload must degrade to "nothing marked".
 */
export function readAssistantFeedbackStore(): AssistantFeedbackStore {
  if (typeof window === 'undefined') return {};
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY);
  } catch {
    return discardEvictionSnapshots();
  }
  const store = parseFeedbackStore(raw)?.store;
  // Clearing the last stored mark writes { v: 1 }, not a storage reset.
  return store ? keepMostRecentSessions(store) : discardEvictionSnapshots();
}

function parseFeedbackStore(
  raw: string | null,
): { store: AssistantFeedbackStore; evicted?: readonly unknown[] } | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return undefined;
  const { v, ...sessions } = parsed as Record<string, unknown>;
  if (v !== undefined && v !== STORAGE_VERSION) return undefined;

  const store: AssistantFeedbackStore = {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (
      !sessionId ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      continue;
    }
    const ratings: Record<string, AssistantFeedbackRating> = {};
    for (const [turnId, rating] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (turnId && isRating(rating)) ratings[turnId] = rating;
    }
    if (Object.keys(ratings).length > 0) store[sessionId] = ratings;
  }
  const evicted = sessions[EVICTED_IDS_KEY];
  return { store, evicted: Array.isArray(evicted) ? evicted : undefined };
}

// All panes share one retry state. Start with fresh storage, replay failed
// edits once, and apply the new click last. Only reopen an evicted session
// when it is itself being edited. The merged store is returned even when the
// write fails so every pane renders the module's view, not a stale local copy.
export function saveAssistantFeedbackRating(
  sessionId: string,
  turnId: string,
  rating: AssistantFeedbackRating | null,
): { store: AssistantFeedbackStore; persisted: boolean } {
  const previous = readAssistantFeedbackStore();
  const merged = { ...previous };
  const touched = new Set<string>();
  for (const [id, snapshot] of prunedSessions) {
    if (id !== sessionId && !snapshot.base) continue;
    const ratings = readPrunedAssistantFeedbackSession(id, previous[id]);
    if (id !== sessionId) touched.add(id);
    if (ratings === previous[id]) continue;
    // A replayed edit is newer than untouched sessions already on disk.
    delete merged[id];
    if (ratings && Object.keys(ratings).length) merged[id] = ratings;
  }
  touched.add(sessionId);
  const next = setAssistantFeedbackRating(merged, sessionId, turnId, rating);
  return {
    store: next,
    persisted: writeAssistantFeedbackStore(next, touched, previous),
  };
}

function failedWriteSnapshot(
  intended: Ratings,
  landed: Ratings | undefined,
  inherited: Ratings | undefined,
): SessionSnapshot {
  const snapshot: SessionSnapshot = {
    intended: { ...intended },
    base: { ...landed },
  };
  if (landed || !inherited) return snapshot;

  for (const [turn, mark] of Object.entries(inherited)) {
    if (intended[turn] !== mark) continue;
    snapshot.inherited ??= {};
    snapshot.inherited[turn] = mark;
    delete snapshot.intended[turn];
  }
  return snapshot;
}

export function writeAssistantFeedbackStore(
  store: AssistantFeedbackStore,
  touched: ReadonlySet<string> = new Set(),
  previous = readAssistantFeedbackStore(),
): boolean {
  if (typeof window === 'undefined') return false;
  const kept = keepMostRecentSessions(store);
  let persisted = false;
  try {
    const evicted = Object.keys(previous).filter(
      (id) => store[id] && !kept[id],
    );
    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({
        v: STORAGE_VERSION,
        ...kept,
        ...(Object.keys(kept).length === MAX_ASSISTANT_FEEDBACK_SESSIONS && {
          [EVICTED_IDS_KEY]: evicted,
        }),
      }),
    );
    persisted = true;
  } catch (error) {
    // A full or disabled localStorage must not break the click that just
    // happened; the mark still shows for this page.
    console.warn('[web-shell] failed to persist assistant feedback:', error);
  }
  // Snapshots must track the intended state of every session whose content is
  // not on disk after this attempt — a session evicted at the cap, or one a
  // failed write left on disk with stale content (a cleared rating a sibling
  // pane would otherwise re-insert).
  const onDisk = persisted ? kept : previous;
  for (const sessionId of new Set([
    ...touched,
    ...Object.keys(previous),
    ...Object.keys(store),
  ])) {
    const prior = prunedSessions.get(sessionId);
    if (touched.has(sessionId)) prunedSessions.delete(sessionId);
    const intended = store[sessionId] ?? {};
    const landed = onDisk[sessionId];
    if (JSON.stringify(landed ?? {}) !== JSON.stringify(intended)) {
      // Evicting a stale disk copy must not undo a sibling's failed clear.
      const pending = prunedSessions.get(sessionId);
      if (pending && !persisted) continue;
      const ratings = pending
        ? readPrunedAssistantFeedbackSession(sessionId, previous[sessionId])
        : intended;
      setBoundedMapEntry(
        prunedSessions,
        sessionId,
        persisted
          ? { intended: { ...ratings } }
          : failedWriteSnapshot(
              intended,
              landed,
              prior?.base ? prior.inherited : prior?.intended,
            ),
        MAX_ASSISTANT_FEEDBACK_SESSIONS,
      );
    }
  }
  updateStorageListener();
  return persisted;
}

/**
 * Returns a new store with `promptId` marked (or cleared when `rating` is
 * null). Pure so React can run it inside a state updater.
 */
export function setAssistantFeedbackRating(
  store: AssistantFeedbackStore,
  sessionId: string,
  promptId: string,
  rating: AssistantFeedbackRating | null,
): AssistantFeedbackStore {
  if (!sessionId || !promptId) return store;
  const session = { ...(store[sessionId] ?? {}) };
  if (rating === null) delete session[promptId];
  else session[promptId] = rating;

  const next: AssistantFeedbackStore = { ...store };
  // Re-insert the session so its position tracks its last edit: pruning keeps
  // the tail of the key order, and an existing key keeps its old position.
  delete next[sessionId];
  if (Object.keys(session).length > 0) next[sessionId] = session;
  return next;
}
