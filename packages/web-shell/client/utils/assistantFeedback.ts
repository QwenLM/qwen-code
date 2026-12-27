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
  // The baseline can stand in for storage only until the session returns.
  evicted?: boolean;
}
const prunedSessions = new Map<string, SessionSnapshot>();

// A click may see the eviction before its event arrives. If another write
// already replaced the metadata, only the turns cleared locally are known.
let lastObserved: AssistantFeedbackStore = {};
const earlyEvictions = new Map<string, 'handled' | Set<string>>();
let mountedPanes = 0;

function forgetObservedStore(): void {
  lastObserved = {};
  earlyEvictions.clear();
}

// An observed refill ends the previous eviction, including any turns
// cleared while its notification was in flight.
function observeStore(store: AssistantFeedbackStore): AssistantFeedbackStore {
  lastObserved = keepMostRecentSessions(store);
  for (const id of earlyEvictions.keys()) {
    if (lastObserved[id]) earlyEvictions.delete(id);
  }
  return lastObserved;
}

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
  else {
    forgetObservedStore();
    window.removeEventListener('storage', onFeedbackStorage);
  }
}

export function resetAssistantFeedbackCacheForTests(): void {
  resetAssistantFeedbackCache();
}

function resetAssistantFeedbackCache(): void {
  prunedSessions.clear();
  forgetObservedStore();
  updateStorageListener();
}

/** Replay only local changes whose baseline another tab has not replaced. */
export function readPrunedAssistantFeedbackSession(
  sessionId: string,
  latest?: Ratings,
  evicted?: Ratings,
): Readonly<Ratings> | undefined {
  const snapshot = prunedSessions.get(sessionId);
  if (!snapshot) return undefined;
  const { intended, base } = snapshot;
  // A refilled session supersedes eviction history. For a failed write,
  // missing storage can mean that a different tab cleared the last mark.
  if (!base) return latest ?? intended;
  const current = latest ?? (snapshot.evicted ? base : undefined);
  let merged: Ratings | undefined;
  for (const turn of new Set([
    ...Object.keys(base),
    ...Object.keys(intended),
  ])) {
    const rating = intended[turn];
    const currentMark = current?.[turn];
    if (rating === base[turn] || rating === currentMark) continue;
    // A refill supersedes untouched turns, but may omit an edited turn.
    // Retry a switch in that case only with evidence of eviction.
    if (
      currentMark !== base[turn] &&
      !(
        currentMark === undefined &&
        (snapshot.evicted || evicted?.[turn] === base[turn])
      )
    )
      continue;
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

function cacheSession(id: string, snapshot: SessionSnapshot): void {
  // Prefer dropping a recoverable eviction to losing an unsaved click.
  if (
    !prunedSessions.has(id) &&
    prunedSessions.size === MAX_ASSISTANT_FEEDBACK_SESSIONS
  ) {
    const oldest = [...prunedSessions].find(([, entry]) => !entry.base);
    if (oldest) prunedSessions.delete(oldest[0]);
    else if (!snapshot.base) return;
  }
  setBoundedMapEntry(
    prunedSessions,
    id,
    snapshot,
    MAX_ASSISTANT_FEEDBACK_SESSIONS,
  );
}

function rememberEviction(id: string, stored: Ratings): void {
  const intended = readPrunedAssistantFeedbackSession(id, stored);
  // A failed clear is a real edit even when no other marks remain.
  cacheSession(
    id,
    intended && intended !== stored
      ? { intended, base: stored, evicted: true }
      : { intended: stored },
  );
}

// A storage event can predate our most recent click. Its old value tells us
// what was evicted, but only the live store can retire a failed local edit.
function onFeedbackStorage(event: StorageEvent): void {
  if (event.key !== ASSISTANT_FEEDBACK_STORAGE_KEY && event.key !== null)
    return;
  let raw: string | null;
  try {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    raw = window.localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY);
  } catch {
    discardEvictionSnapshots();
    return;
  }
  // A reset invalidates the cache even when a sibling has already
  // written a different session by the time the reset event arrives.
  if (raw === null || event.key === null || event.newValue === null) {
    resetAssistantFeedbackCache();
    return;
  }
  const parsed = parseFeedbackStore(raw);
  if (!parsed) {
    discardEvictionSnapshots();
    return;
  }
  observeStore(parsed.store);
  const before = parseFeedbackStore(event.oldValue)?.store ?? {};
  const change =
    raw === event.newValue ? parsed : parseFeedbackStore(event.newValue);
  // Older writers have no explicit eviction list. Only infer eviction
  // between two full stores, never when a click cleared the last mark.
  const ids = Object.keys(before);
  const removed =
    change &&
    Object.keys(change.store).length === MAX_ASSISTANT_FEEDBACK_SESSIONS &&
    (change.evicted || ids.length === MAX_ASSISTANT_FEEDBACK_SESSIONS)
      ? ids.filter(
          (id) =>
            !change.store[id] &&
            (!change.evicted || change.evicted.includes(id)),
        )
      : [];
  // The payload records the transition even if other writes have landed.
  // Use the live value to decide whether a session is still missing.
  for (const id of removed) {
    const early = earlyEvictions.get(id);
    earlyEvictions.delete(id);
    if (parsed.store[id]) continue;
    if (early === 'handled' && !prunedSessions.has(id)) continue;
    const stored = before[id]!;
    if (early instanceof Set) {
      // Keep untouched marks without reversing a newer clear.
      for (const turn of early) delete stored[turn];
      if (!Object.keys(stored).length) continue;
    }
    rememberEviction(id, stored);
  }
  for (const [id, snapshot] of prunedSessions) {
    const current = parsed.store[id];
    if (!current) {
      // Only a removal of this session can retire an eviction snapshot.
      if (!change || !before[id] || change.store[id] || removed.includes(id))
        continue;
      delete snapshot.evicted;
    }
    if (!snapshot.base) {
      prunedSessions.delete(id);
      continue;
    }
    const merged = readPrunedAssistantFeedbackSession(
      id,
      current,
      removed.includes(id) ? before[id] : undefined,
    );
    if (!merged || merged === current) prunedSessions.delete(id);
    else prunedSessions.set(id, { intended: merged, base: current ?? {} });
  }
  updateStorageListener();
}

function discardEvictionSnapshots(): AssistantFeedbackStore {
  forgetObservedStore();
  // A reset invalidates disk eviction history, but gives no evidence that
  // a pending write ever landed.
  for (const [id, snapshot] of prunedSessions) {
    if (!snapshot.base) prunedSessions.delete(id);
    else delete snapshot.evicted;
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
  const parsed = parseFeedbackStore(raw);
  if (!parsed) return discardEvictionSnapshots();
  const { store, evicted } = parsed;
  if (
    evicted?.length &&
    Object.keys(store).length === MAX_ASSISTANT_FEEDBACK_SESSIONS
  ) {
    for (const id of evicted) {
      if (store[id]) continue;
      const snapshot = prunedSessions.get(id);
      const before = lastObserved[id] ?? snapshot?.base;
      if (!before || snapshot?.evicted) continue;
      rememberEviction(id, before);
      setBoundedMapEntry(
        earlyEvictions,
        id,
        'handled',
        MAX_ASSISTANT_FEEDBACK_SESSIONS,
      );
    }
    updateStorageListener();
  }
  return observeStore(store);
}

function parseFeedbackStore(
  raw: string | null,
): { store: AssistantFeedbackStore; evicted?: readonly string[] } | undefined {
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
  // Only an absent field denotes a legacy writer. A malformed field
  // cannot establish that a missing session was evicted rather than cleared.
  if (evicted === undefined) return { store };
  return {
    store,
    evicted: Array.isArray(evicted)
      ? evicted.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
      : [],
  };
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
  if (
    rating === null &&
    !previous[sessionId] &&
    !prunedSessions.has(sessionId)
  ) {
    const early = earlyEvictions.get(sessionId);
    if (early !== 'handled') {
      const cleared = early ?? new Set<string>();
      cleared.add(turnId);
      setBoundedMapEntry(
        earlyEvictions,
        sessionId,
        cleared,
        MAX_ASSISTANT_FEEDBACK_SESSIONS,
      );
    }
  }
  for (const [id, snapshot] of prunedSessions) {
    if (id !== sessionId && !snapshot.base) continue;
    const ratings = readPrunedAssistantFeedbackSession(id, previous[id]);
    // Another session's click cannot acknowledge an edit while we wait
    // for the eviction event, or a clear while the session is evicted.
    if (
      !previous[id] &&
      (!ratings || (snapshot.evicted && !Object.keys(ratings).length))
    )
      continue;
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

function sameRatings(left: Ratings, right: Ratings): boolean {
  const turns = Object.keys(left);
  return (
    turns.length === Object.keys(right).length &&
    turns.every((turn) => left[turn] === right[turn])
  );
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
    observeStore(kept);
  } catch (error) {
    // A full or disabled localStorage must not break the click that just
    // happened; the mark still shows for this page.
    console.warn('[web-shell] failed to persist assistant feedback:', error);
  }
  // Snapshots must track the intended state of every session whose content is
  // not on disk after this attempt — a session evicted at the cap, or one a
  // failed write left on disk with stale content (a cleared rating a sibling
  // pane would otherwise re-insert).
  for (const sessionId of new Set([
    ...touched,
    ...Object.keys(previous),
    ...Object.keys(store),
  ])) {
    const prior = prunedSessions.get(sessionId);
    if (touched.has(sessionId)) prunedSessions.delete(sessionId);
    if (persisted) {
      if (store[sessionId] && !kept[sessionId]) {
        rememberEviction(sessionId, store[sessionId]);
      }
      continue;
    }
    if (prunedSessions.has(sessionId)) continue;
    // Keep the complete baseline, including turns the click removed.
    const landed = previous[sessionId];
    const inherited = prior?.base
      ? prior.evicted
        ? prior.base
        : undefined
      : prior?.intended;
    const base = landed ?? inherited ?? {};
    const intended = store[sessionId] ?? {};
    if (!sameRatings(intended, base)) {
      cacheSession(sessionId, {
        intended,
        base,
        evicted: !landed && !!inherited,
      });
    } else if (!landed && inherited) {
      cacheSession(sessionId, { intended: inherited });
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
