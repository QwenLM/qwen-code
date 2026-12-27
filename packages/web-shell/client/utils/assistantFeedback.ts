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

// Only explicit local edits can be retried. A missing session does not tell
// us which marks another tab cleared, so never reconstruct it from old values.
interface PendingEdit {
  before: AssistantFeedbackRating | undefined;
  rating: AssistantFeedbackRating | null;
}

const pending = new Map<string, Map<string, PendingEdit>>();
let mountedPanes = 0;

export function watchAssistantFeedbackStorage(): () => void {
  mountedPanes++;
  updateStorageListener();
  return () => {
    mountedPanes--;
    updateStorageListener();
  };
}

function updateStorageListener(): void {
  if (typeof window === 'undefined') return;
  if (mountedPanes || pending.size)
    window.addEventListener('storage', onFeedbackStorage);
  else window.removeEventListener('storage', onFeedbackStorage);
}

export function resetAssistantFeedbackCacheForTests(): void {
  pending.clear();
  updateStorageListener();
}

// A delayed event can predate our click. Only the live value can confirm a
// write or show that another tab changed the same turn in the meantime.
function retireSettledEdits(store: AssistantFeedbackStore): void {
  for (const [id, edits] of pending) {
    const session = store[id];
    if (!session) continue;
    for (const [turn, { before, rating }] of edits) {
      const current = session[turn];
      // The pane supplies the old mark for a clear while absent. A direct
      // clear with no comparison value is an unconditional removal.
      const guarded = before !== undefined || rating !== null;
      if (
        current === (rating ?? undefined) ||
        (guarded && current !== before)
      ) {
        edits.delete(turn);
      }
    }
    if (!edits.size) pending.delete(id);
  }
}

function onFeedbackStorage(event: StorageEvent): void {
  if (event.key !== ASSISTANT_FEEDBACK_STORAGE_KEY && event.key !== null)
    return;
  try {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
  } catch {
    return;
  }
  if (event.key === null || event.newValue === null) pending.clear();
  else if (pending.size) retireSettledEdits(readAssistantFeedbackStore());
  updateStorageListener();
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

/** Malformed and future payloads are not a source of ratings. */
export function readAssistantFeedbackStore(): AssistantFeedbackStore {
  return loadFeedback() ?? {};
}

function loadFeedback(): AssistantFeedbackStore | undefined {
  if (typeof window === 'undefined') return undefined;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY);
  } catch {
    return undefined;
  }
  return keepMostRecentSessions(parseFeedbackStore(raw) ?? {});
}

function parseFeedbackStore(
  raw: string | null,
): AssistantFeedbackStore | undefined {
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
  return store;
}

// Start from storage on every click, including when another pane made the
// last edit. Only explicit changes can cross the ten-session boundary.
export function saveAssistantFeedbackRating(
  sessionId: string,
  turnId: string,
  rating: AssistantFeedbackRating | null,
  displayed?: AssistantFeedbackRating,
): { store: AssistantFeedbackStore; persisted: boolean } {
  const latest = loadFeedback();
  const previous = latest ?? {};
  retireSettledEdits(previous);
  const edits = pending.get(sessionId);
  const prior = edits?.get(turnId);
  edits?.delete(turnId);
  if (!edits?.size) pending.delete(sessionId);

  const merged = { ...previous };
  for (const [id, changes] of pending) {
    const session = { ...previous[id] };
    for (const [turn, edit] of changes) {
      if (edit.rating === null) delete session[turn];
      else session[turn] = edit.rating;
    }
    delete merged[id];
    if (Object.keys(session).length) merged[id] = session;
  }
  const store = setAssistantFeedbackRating(merged, sessionId, turnId, rating);
  // A read error must not turn a partial view into a whole-store overwrite.
  const persisted = latest !== undefined && writeAssistantFeedbackStore(store);
  if (persisted) {
    for (const id of pending.keys()) {
      // Writing a payload without an already absent session cannot confirm
      // any clears against it. Wait until that session is present again.
      if (previous[id] || store[id]) pending.delete(id);
    }
  }

  const current = previous[sessionId]?.[turnId];
  const clearWhileAbsent =
    rating === null && !previous[sessionId] && !store[sessionId];
  if (
    (!persisted && current !== (rating ?? undefined)) ||
    (clearWhileAbsent && (!prior || prior.before !== undefined))
  ) {
    const changes = pending.get(sessionId) ?? new Map<string, PendingEdit>();
    changes.set(turnId, {
      before: current ?? prior?.before ?? displayed,
      rating,
    });
    setBoundedMapEntry(
      pending,
      sessionId,
      changes,
      MAX_ASSISTANT_FEEDBACK_SESSIONS,
    );
  }
  updateStorageListener();
  return { store, persisted };
}

export function writeAssistantFeedbackStore(
  store: AssistantFeedbackStore,
): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({ v: STORAGE_VERSION, ...keepMostRecentSessions(store) }),
    );
    return true;
  } catch (error) {
    console.warn('[web-shell] failed to persist assistant feedback:', error);
    return false;
  }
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
