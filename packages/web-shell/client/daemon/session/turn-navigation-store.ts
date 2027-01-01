/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnBookmark,
  DaemonSessionTurnBookmarksResult,
  DaemonSessionTurnChapter,
  DaemonSessionTurnIndexEntry,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  WEB_SHELL_HISTORICAL_MAX_BYTES,
  WEB_SHELL_HISTORICAL_MAX_PAGES,
  WEB_SHELL_NAVIGATION_PAGE_SIZE,
  WEB_SHELL_TURN_INDEX_MAX_BYTES,
  WEB_SHELL_TURN_INDEX_MAX_PAGES,
  WEB_SHELL_TURN_INDEX_PAGE_SIZE,
} from '../../constants/sessions.js';
import { extractHttpStatus } from './httpErrors.js';
import {
  createConversationSearchSnippet,
  type ConversationSearchMatch,
} from '../../utils/conversation-search-snippet.js';
import { stripReplyQuotesForPreview } from '../../utils/reply-quote.js';
import { isTimelineDividerAssistantBlock } from '../../utils/timeline-dividers.js';
import {
  HistoricalTranscriptPageTooLargeError,
  HistoricalTranscriptWindowFullError,
  HistoricalTranscriptPageTable,
  type HistoricalTranscriptPage,
  type HistoricalTranscriptRange,
  type HistoricalViewportRange,
  type MaterializedTranscriptPage,
  type TranscriptGapResolution,
} from './transcript-page-table.js';

class TurnIndexPageTooLargeError extends Error {
  constructor() {
    super('Turn-index page exceeds the cache budget');
    this.name = 'TurnIndexPageTooLargeError';
  }
}

const REPLAY_PASSIVE_EVENT_TYPES = new Set([
  'connected',
  'heartbeat',
  'ping',
  'session_snapshot',
  // Raw stream spellings: the provider forwards `event.type` straight from
  // `activeSession.events()`; the `session.*` forms only exist after UI
  // normalization and never reach this classifier.
  'artifact_changed',
  'source_changed',
  'sub_session_task_changed',
  'model_switched',
  'permission_request',
  'permission_resolved',
]);

export {
  createConversationSearchSnippet,
  type ConversationSearchMatch,
} from '../../utils/conversation-search-snippet.js';

export interface ConversationSearchHit extends ConversationSearchMatch {
  sessionId: string;
  snapshot: string;
  revision: number;
  recordId: string;
  liveBlockId?: string;
  turnId: string;
  turnOrdinal: number;
  role: 'user' | 'assistant';
}

export interface ConversationSearchResult {
  hits: ConversationSearchHit[];
  messageCount: number;
  matchCount: number;
  complete: boolean;
  truncated: boolean;
}

export interface ConversationSearchOptions extends HistoryViewportRequest {
  onProgress?: (result: ConversationSearchResult) => void;
  stopAfterMessages?: number;
}

export interface DaemonTurnIndexPage {
  start: number;
  end: number;
  snapshot: string;
  turns: readonly DaemonSessionTurnIndexEntry[];
  retainedBytes: number;
}

export interface DaemonProvisionalTurn {
  provisionalId: string;
  promptId: string;
  label: string;
  blockId?: string;
}

export interface DaemonTurnLocation {
  turnId: string;
  blockId: string;
  view: 'live' | 'historical';
  rangeId?: string;
  pageId?: string;
}

export interface DaemonSelectedTurnState {
  ordinal: number;
  turnId?: string;
  status: 'loading' | 'ready' | 'unavailable';
  location?: DaemonTurnLocation;
}

export interface DaemonTurnNavigationError {
  operation: 'index' | 'locate' | 'older' | 'newer';
  message: string;
  retryable: boolean;
  rangeId?: string;
  ordinal?: number;
}

export interface DaemonTurnBookmarkFallback {
  ordinal?: number;
  label?: string;
  timestamp?: string;
}

export interface DaemonTurnNavigationSnapshot {
  sessionId?: string;
  mode: 'legacy' | 'loading' | 'ready' | 'degraded';
  fallbackReason?: 'unsupported' | 'too_large' | 'initial_error';
  totalTurns: number;
  effectiveTurnCount: number;
  chapters?: readonly DaemonSessionTurnChapter[];
  bookmarksSupported: boolean;
  bookmarks: readonly DaemonSessionTurnBookmark[];
  indexPages: ReadonlyMap<number, DaemonTurnIndexPage>;
  provisionalTurns: readonly DaemonProvisionalTurn[];
  historicalPages: ReadonlyMap<string, HistoricalTranscriptPage>;
  historicalRanges: readonly HistoricalTranscriptRange[];
  locations: ReadonlyMap<string, DaemonTurnLocation>;
  selected?: DaemonSelectedTurnState;
  error?: DaemonTurnNavigationError;
}

/**
 * The provisional turn (still loading in) for an ordinal. The provisional
 * list is indexed by `ordinal - totalTurns`; the offset is one convention,
 * written once here so rail, pill and viewport cannot drift apart.
 */
export function provisionalTurnAt(
  state: Pick<DaemonTurnNavigationSnapshot, 'totalTurns' | 'provisionalTurns'>,
  ordinal: number,
): DaemonProvisionalTurn | undefined {
  return state.provisionalTurns[ordinal - state.totalTurns];
}

/**
 * The display label for an ordinal: its turn-index entry, else the
 * provisional turn loading in.
 */
export function turnLabel(
  state: Pick<
    DaemonTurnNavigationSnapshot,
    'totalTurns' | 'provisionalTurns' | 'indexPages'
  >,
  ordinal: number,
): string | undefined {
  for (const page of state.indexPages.values())
    for (const turn of page.turns)
      if (turn.ordinal === ordinal) return turn.label;
  return provisionalTurnAt(state, ordinal)?.label;
}

export interface DaemonTurnNavigationClient {
  owner: object;
  chapterTimeZone?: string;
  getTurnIndexPage(
    options: DaemonSessionTurnIndexPageOptions,
  ): Promise<DaemonSessionTurnIndexPage>;
  getChapterTitle?(
    firstTurnId: string,
    lastTurnId: string,
  ): Promise<string | null>;
  addTurnBookmark?(turnId: string): Promise<DaemonSessionTurnBookmarksResult>;
  removeTurnBookmark?(
    turnId: string,
  ): Promise<DaemonSessionTurnBookmarksResult>;
  getTranscriptPage(
    options: DaemonSessionTranscriptPageOptions,
  ): Promise<DaemonSessionTranscriptPage>;
  materializeTranscriptEvents(
    events: readonly DaemonEvent[],
    nextBlockOrdinal: number,
    excludedRecordIds: ReadonlySet<string>,
  ): MaterializedTranscriptPage;
}

export interface DaemonTurnNavigationSession {
  sessionId?: string;
  supported: boolean;
  client?: DaemonTurnNavigationClient;
  /**
   * When true (freshly created empty session), initialize an empty index
   * locally instead of issuing an initial `GET /session/:id/turn-index`.
   */
  skipInitialRefresh?: boolean;
}

export interface DaemonPromptAdmission {
  promptId: string;
  label: string;
  blockId?: string;
}

export interface DaemonTurnNavigationStore {
  getSnapshot(): DaemonTurnNavigationSnapshot;
  subscribe(listener: () => void): () => void;
  configure(session: DaemonTurnNavigationSession): void;
  observeLiveBlocks(blocks: readonly DaemonTranscriptBlock[]): void;
  recordPromptAdmitted(admission: DaemonPromptAdmission): void;
  recordPromptRemoved(promptId: string): void;
  handleSessionEvent(
    type: string,
    eventOwner?: object,
    options?: { replaying?: boolean },
  ): void;
  loadOrdinal(ordinal: number): Promise<void>;
  locateOrdinal(ordinal: number): Promise<DaemonTurnLocation>;
  refreshHead(): Promise<void>;
  loadOlder(rangeId: string): Promise<void>;
  loadNewer(rangeId: string): Promise<void>;
  retry(): Promise<void>;
  toggleBookmark(
    turnId: string,
    fallback?: DaemonTurnBookmarkFallback,
  ): Promise<boolean>;
}

export interface DaemonHistoryViewportSnapshot {
  sessionId?: string;
  revision: number;
  connected: boolean;
  pages: ReadonlyMap<string, HistoricalTranscriptPage>;
  ranges: readonly HistoricalViewportRange[];
}

export interface HistoryViewportRequest {
  isCurrent(): boolean;
}

export interface DaemonHistoryNavigationStore
  extends DaemonTurnNavigationStore {
  scanConversation(
    query: string,
    options: ConversationSearchOptions,
  ): Promise<ConversationSearchResult>;
  resolveMessageRecord(
    recordId: string,
    request: HistoryViewportRequest,
  ): Promise<ConversationSearchHit | undefined>;
  locateViewportSearchHit(
    hit: ConversationSearchHit,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation>;
  locateViewportOrdinal(
    ordinal: number,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation>;
  getViewportSnapshot(): DaemonHistoryViewportSnapshot;
  getChapterTitle(
    firstTurnId: string,
    lastTurnId: string,
  ): Promise<string | null>;
  captureLiveBoundary(): LiveHistoryBoundary;
  hasLiveOverlap(rangeId: string): boolean;
  openBeforeLive(
    beforeRecordId: string,
    request: HistoryViewportRequest,
  ): Promise<string>;
  setViewportAnchor(viewportId: string, pageId?: string): void;
  loadViewportBoundary(
    rangeId: string,
    direction: 'older' | 'newer',
    request: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void>;
}

export interface CreateDaemonTurnNavigationStoreOptions {
  captureLiveBoundary?: () => LiveHistoryBoundary;
  indexPageSize?: number;
  maxIndexPages?: number;
  maxIndexBytes?: number;
  maxHistoricalPages?: number;
  maxHistoricalBytes?: number;
}

export interface LiveHistoryBoundary extends HistoryViewportRequest {
  beforeRecordId?: string;
  reachable: boolean;
}

const EMPTY_MAP = new Map<never, never>();
const EMPTY_BOOKMARKS: readonly DaemonSessionTurnBookmark[] = Object.freeze([]);
const EMPTY_SNAPSHOT: DaemonTurnNavigationSnapshot = Object.freeze({
  mode: 'legacy',
  fallbackReason: 'unsupported',
  totalTurns: 0,
  effectiveTurnCount: 0,
  bookmarksSupported: false,
  bookmarks: EMPTY_BOOKMARKS,
  indexPages: EMPTY_MAP,
  provisionalTurns: Object.freeze([]),
  historicalPages: EMPTY_MAP,
  historicalRanges: Object.freeze([]),
  locations: EMPTY_MAP,
});

interface InternalIndexPage extends DaemonTurnIndexPage {
  accessedAt: number;
}

export function createDaemonTurnNavigationStore(
  options: CreateDaemonTurnNavigationStoreOptions = {},
): DaemonHistoryNavigationStore {
  const indexPageSize = options.indexPageSize ?? WEB_SHELL_TURN_INDEX_PAGE_SIZE;
  const maxIndexPages = options.maxIndexPages ?? WEB_SHELL_TURN_INDEX_MAX_PAGES;
  const maxIndexBytes = options.maxIndexBytes ?? WEB_SHELL_TURN_INDEX_MAX_BYTES;
  const listeners = new Set<() => void>();
  let snapshot = EMPTY_SNAPSHOT;
  let sessionId: string | undefined;
  let client: DaemonTurnNavigationClient | undefined;
  let clientOwner: object | undefined;
  let clientWasConnected = false;
  let skippedInitialRefresh = false;
  let sessionEpoch = 0;
  let chainEpoch = 0;
  let selectionGeneration = 0;
  let accessClock = 0;
  let pages = new Map<number, InternalIndexPage>();
  let provisionals: DaemonProvisionalTurn[] = [];
  const removedPromptIds = new Set<string>();
  let liveLocations = new Map<string, DaemonTurnLocation>();
  let livePromptAliases = new Map<string, DaemonTurnLocation>();
  let liveRecordIds = new Set<string>();
  let liveBlockIdByPromptId = new Map<string, string>();
  let lastLiveBlocks: readonly DaemonTranscriptBlock[] | undefined;
  const boundaryLoads = new Map<string, Promise<void>>();
  let headRequest: Promise<void> | undefined;
  let headReadGeneration = 0;
  let ownerRevision = 0;
  let headDirty = false;
  let headRetryPending = false;
  let initialHeadCoversReplay = false;
  const preConfigureReplayOwners = new WeakSet<object>();
  let tooLarge = false;
  let bookmarksSupported = false;
  let serverBookmarks: readonly DaemonSessionTurnBookmark[] = EMPTY_BOOKMARKS;
  let bookmarkMutationEpoch = 0;
  const pendingBookmarks = new Map<
    string,
    { desired: boolean; fallback?: DaemonSessionTurnBookmark }
  >();
  const bookmarkFlights = new Map<string, Promise<void>>();
  let pageTable = createPageTable();
  let viewportSnapshot: DaemonHistoryViewportSnapshot = Object.freeze({
    revision: 0,
    connected: false,
    pages: EMPTY_MAP,
    ranges: Object.freeze([]),
  });

  function createPageTable(): HistoricalTranscriptPageTable {
    return new HistoricalTranscriptPageTable({
      maxPages: options.maxHistoricalPages ?? WEB_SHELL_HISTORICAL_MAX_PAGES,
      maxRetainedBytes:
        options.maxHistoricalBytes ?? WEB_SHELL_HISTORICAL_MAX_BYTES,
      materialize(events, nextBlockOrdinal, excludedRecordIds) {
        if (!client)
          throw new Error('Session navigation client is unavailable');
        return client.materializeTranscriptEvents(
          events,
          nextBlockOrdinal,
          excludedRecordIds,
        );
      },
    });
  }

  function isCurrentClient(candidate: DaemonTurnNavigationClient): boolean {
    return client?.owner === candidate.owner;
  }

  function clientSupportsBookmarkMutation(
    candidate: DaemonTurnNavigationClient | undefined,
  ): boolean {
    return Boolean(candidate?.addTurnBookmark && candidate?.removeTurnBookmark);
  }

  function computeBookmarks(): readonly DaemonSessionTurnBookmark[] {
    if (pendingBookmarks.size === 0) return serverBookmarks;
    const byTurnId = new Map<string, DaemonSessionTurnBookmark>();
    for (const item of serverBookmarks) {
      byTurnId.set(item.turnId, item);
    }
    for (const [turnId, pending] of pendingBookmarks) {
      if (pending.desired) {
        if (!byTurnId.has(turnId) && pending.fallback) {
          byTurnId.set(turnId, pending.fallback);
        }
      } else {
        byTurnId.delete(turnId);
      }
    }
    return Object.freeze(
      [...byTurnId.values()].sort(
        (left, right) =>
          left.ordinal - right.ordinal ||
          left.turnId.localeCompare(right.turnId),
      ),
    );
  }

  function publish(update: Partial<DaemonTurnNavigationSnapshot> = {}): void {
    const selected = 'selected' in update ? update.selected : snapshot.selected;
    if (selected?.location?.view !== 'historical') pageTable.clearSelection();
    const table = pageTable.getSnapshot();
    const legacyRanges = table.ranges.filter(
      (range): range is HistoricalTranscriptRange => 'anchorTurnId' in range,
    );
    const legacyPageIds = new Set(
      legacyRanges.flatMap((range) => range.pageIds),
    );
    const legacyPages = new Map(
      [...table.pages].filter(([id]) => legacyPageIds.has(id)),
    );
    const historicalPages =
      legacyPages.size === snapshot.historicalPages.size &&
      [...legacyPages].every(
        ([id, page]) => snapshot.historicalPages.get(id) === page,
      )
        ? snapshot.historicalPages
        : legacyPages;
    const error = 'error' in update ? update.error : snapshot.error;
    const boundaryOperation =
      error?.operation === 'older' || error?.operation === 'newer'
        ? error.operation
        : undefined;
    const obsoleteBoundaryError =
      boundaryOperation !== undefined &&
      !table.ranges.some(
        (range) =>
          range.id === error?.rangeId &&
          range[boundaryOperation].kind === 'error',
      );
    const indexedTurnIds = new Set(
      [...indexedEntries(pages).values()].map((entry) => entry.turnId),
    );
    const locations = new Map<string, DaemonTurnLocation>();
    for (const [turnId, location] of liveLocations) {
      if (indexedTurnIds.has(turnId)) locations.set(turnId, location);
    }
    for (const [turnId, location] of livePromptAliases) {
      if (indexedTurnIds.has(turnId) && !locations.has(turnId)) {
        locations.set(turnId, location);
      }
    }
    for (const range of legacyRanges) {
      for (const pageId of range.pageIds) {
        const page = table.pages.get(pageId);
        if (!page) continue;
        for (const [turnId, blockId] of page.turnBlockById) {
          if (indexedTurnIds.has(turnId) && !locations.has(turnId)) {
            locations.set(turnId, {
              turnId,
              blockId,
              view: 'historical',
              rangeId: range.id,
              pageId,
            });
          }
        }
      }
    }
    snapshot = Object.freeze({
      ...snapshot,
      ...update,
      error: obsoleteBoundaryError ? undefined : error,
      sessionId,
      indexPages: new Map(
        [...pages.entries()].map(([start, page]) => [
          start,
          publicIndexPage(page),
        ]),
      ),
      provisionalTurns: Object.freeze([...provisionals]),
      effectiveTurnCount:
        (update.totalTurns ?? snapshot.totalTurns) + provisionals.length,
      historicalPages,
      historicalRanges: Object.freeze(legacyRanges),
      locations,
    });
    viewportSnapshot = Object.freeze({
      sessionId,
      revision: ownerRevision + chainEpoch,
      connected: client !== undefined,
      pages: table.pages,
      ranges: table.ranges,
    });
    for (const listener of listeners) listener();
  }

  function resetForSession(nextSessionId?: string): void {
    sessionId = nextSessionId;
    sessionEpoch += 1;
    chainEpoch += 1;
    selectionGeneration += 1;
    client = undefined;
    clientOwner = undefined;
    clientWasConnected = false;
    skippedInitialRefresh = false;
    pages = new Map();
    provisionals = [];
    removedPromptIds.clear();
    liveLocations = new Map();
    livePromptAliases = new Map();
    liveBlockIdByPromptId = new Map();
    liveRecordIds = new Set();
    lastLiveBlocks = undefined;
    headRequest = undefined;
    headDirty = false;
    headRetryPending = false;
    initialHeadCoversReplay = false;
    tooLarge = false;
    bookmarksSupported = false;
    serverBookmarks = EMPTY_BOOKMARKS;
    pendingBookmarks.clear();
    bookmarkFlights.clear();
    pageTable = createPageTable();
    snapshot = Object.freeze({
      ...EMPTY_SNAPSHOT,
      sessionId: nextSessionId,
    });
  }

  function resetChain(): void {
    chainEpoch += 1;
    selectionGeneration += 1;
    pages = new Map();
    provisionals = [];
    removedPromptIds.clear();
    livePromptAliases = new Map();
    headRetryPending = false;
    initialHeadCoversReplay = false;
    pageTable.reset();
    syncLiveRecordIds();
    snapshot = Object.freeze({
      ...snapshot,
      totalTurns: 0,
      effectiveTurnCount: 0,
      chapters: undefined,
      indexPages: new Map(),
      historicalPages: new Map(),
      historicalRanges: Object.freeze([]),
      locations: new Map(),
      selected: undefined,
      error: undefined,
    });
  }

  function configure(next: DaemonTurnNavigationSession): void {
    const sessionChanged = next.sessionId !== sessionId;
    if (sessionChanged) resetForSession(next.sessionId);
    if (!next.sessionId || !next.supported) {
      if (
        !sessionChanged &&
        (client !== undefined ||
          snapshot.mode !== 'legacy' ||
          snapshot.fallbackReason !== 'unsupported')
      ) {
        sessionEpoch += 1;
        chainEpoch += 1;
        selectionGeneration += 1;
        headRequest = undefined;
        headDirty = false;
        pendingBookmarks.clear();
        bookmarkFlights.clear();
      }
      client = undefined;
      clientOwner = undefined;
      clientWasConnected = false;
      initialHeadCoversReplay = false;
      provisionals = [];
      removedPromptIds.clear();
      livePromptAliases = new Map();
      if (
        snapshot.mode !== 'legacy' ||
        snapshot.fallbackReason !== 'unsupported' ||
        sessionChanged
      ) {
        pages = new Map();
        bookmarksSupported = false;
        serverBookmarks = EMPTY_BOOKMARKS;
        pendingBookmarks.clear();
        bookmarkFlights.clear();
        pageTable.reset();
        pageTable.setLiveRecordIds(liveRecordIds);
        publish({
          mode: 'legacy',
          fallbackReason: 'unsupported',
          totalTurns: 0,
          bookmarksSupported: false,
          bookmarks: EMPTY_BOOKMARKS,
          selected: undefined,
          error: undefined,
        });
      }
      return;
    }
    if (tooLarge) {
      client = next.client;
      clientOwner = next.client?.owner;
      clientWasConnected = next.client !== undefined;
      if (snapshot.fallbackReason !== 'too_large') {
        publish({
          mode: 'legacy',
          fallbackReason: 'too_large',
          totalTurns: 0,
          selected: undefined,
          error: undefined,
        });
      }
      return;
    }
    if (!next.client) {
      const disconnected = client !== undefined;
      let releasedBoundary = false;
      const clearedPendingBookmarks = pendingBookmarks.size > 0;
      if (client) {
        sessionEpoch += 1;
        selectionGeneration += 1;
        headRequest = undefined;
        headDirty = false;
        releasedBoundary = pageTable.releaseLoadingBoundaries();
        pendingBookmarks.clear();
        bookmarkFlights.clear();
      }
      client = undefined;
      clientWasConnected = false;
      initialHeadCoversReplay = false;
      if (
        sessionChanged ||
        disconnected ||
        releasedBoundary ||
        snapshot.selected?.status === 'loading' ||
        clearedPendingBookmarks
      ) {
        publish({
          ...(sessionChanged
            ? {
                mode: 'loading' as const,
                fallbackReason: undefined,
                totalTurns: 0,
              }
            : {}),
          ...(clearedPendingBookmarks ? { bookmarks: computeBookmarks() } : {}),
          selected: undefined,
          error: undefined,
        });
      }
      return;
    }
    const ownerChanged = clientOwner !== next.client.owner;
    if (ownerChanged && clientOwner !== undefined) {
      ownerRevision += 1;
      sessionEpoch += 1;
      selectionGeneration += 1;
      headRequest = undefined;
      headDirty = false;
      const clearedPendingBookmarks = pendingBookmarks.size > 0;
      pendingBookmarks.clear();
      bookmarkFlights.clear();
      const releaseSelection =
        pageTable.releaseLoadingBoundaries() ||
        snapshot.selected?.status === 'loading';
      if (releaseSelection || clearedPendingBookmarks) {
        publish({
          ...(releaseSelection
            ? { selected: undefined, error: undefined }
            : {}),
          ...(clearedPendingBookmarks ? { bookmarks: computeBookmarks() } : {}),
        });
      }
    }
    const shouldRefresh = ownerChanged || !clientWasConnected;
    client = next.client;
    clientOwner = next.client.owner;
    clientWasConnected = true;
    if (next.skipInitialRefresh === true) {
      if (shouldRefresh) {
        skippedInitialRefresh = true;
        initialHeadCoversReplay = false;
        publish({
          mode: 'ready',
          fallbackReason: undefined,
          totalTurns: 0,
          error: undefined,
        });
      }
      return;
    }
    const resumeSkippedRefresh = skippedInitialRefresh && pages.size === 0;
    skippedInitialRefresh = false;
    if (shouldRefresh) publish();
    if (
      (!shouldRefresh && !resumeSkippedRefresh) ||
      snapshot.fallbackReason === 'too_large'
    ) {
      return;
    }
    if (pages.size === 0)
      publish({ mode: 'loading', fallbackReason: undefined });
    const replayAlreadySeen = preConfigureReplayOwners.has(next.client.owner);
    preConfigureReplayOwners.delete(next.client.owner);
    initialHeadCoversReplay = shouldRefresh && !replayAlreadySeen;
    void refreshHead();
  }

  function observeLiveBlocks(blocks: readonly DaemonTranscriptBlock[]): void {
    if (blocks === lastLiveBlocks) return;
    lastLiveBlocks = blocks;
    const next = new Map<string, DaemonTurnLocation>();
    const blockIds = new Set<string>();
    const blockIdByPromptId = new Map<string, string>();
    const nextLiveRecordIds = new Set<string>();
    for (const block of blocks) {
      for (const recordId of block.sourceRecordIds ?? []) {
        nextLiveRecordIds.add(recordId);
      }
      if (block.kind !== 'user') continue;
      blockIds.add(block.id);
      const promptId = block.promptId ?? block.meta?.['promptId'];
      if (typeof promptId === 'string')
        blockIdByPromptId.set(promptId, block.id);
      for (const turnId of block.sourceRecordIds ?? []) {
        next.set(turnId, { turnId, blockId: block.id, view: 'live' });
      }
    }
    liveRecordIds = nextLiveRecordIds;
    liveBlockIdByPromptId = blockIdByPromptId;
    const nextLivePromptAliases = new Map(
      [...livePromptAliases].filter(
        ([turnId, location]) =>
          !next.has(turnId) && blockIds.has(location.blockId),
      ),
    );
    for (const entry of indexedEntries(pages).values()) {
      const blockId = blockIdByPromptId.get(entry.promptId ?? '');
      if (blockId && !next.has(entry.turnId)) {
        nextLivePromptAliases.set(entry.turnId, {
          turnId: entry.turnId,
          blockId,
          view: 'live',
        });
      }
    }
    const nextProvisionals = provisionals.map((provisional) => {
      const exactBlockId = blockIdByPromptId.get(provisional.promptId);
      const blockId = blockIds.has(provisional.blockId ?? '')
        ? provisional.blockId
        : exactBlockId;
      if (blockId === provisional.blockId) return provisional;
      const { blockId: _blockId, ...withoutBlockId } = provisional;
      return Object.freeze({
        ...withoutBlockId,
        ...(blockId ? { blockId } : {}),
      });
    });
    const provisionalsChanged = nextProvisionals.some(
      (provisional, index) => provisional !== provisionals[index],
    );
    if (
      !provisionalsChanged &&
      locationsEqual(liveLocations, next) &&
      locationsEqual(livePromptAliases, nextLivePromptAliases)
    ) {
      syncLiveRecordIds();
      return;
    }
    liveLocations = next;
    livePromptAliases = nextLivePromptAliases;
    provisionals = nextProvisionals;
    reconcileProvisionals();
    syncLiveRecordIds();
    publish();
  }

  function recordPromptAdmitted(admission: DaemonPromptAdmission): void {
    initialHeadCoversReplay = false;
    if (removedPromptIds.has(admission.promptId)) return;
    const blockId =
      admission.blockId ?? liveBlockIdByPromptId.get(admission.promptId);
    const entries = [...indexedEntries(pages).values()];
    const promptEntry = entries.find(
      (entry) => entry.promptId === admission.promptId,
    );
    if (promptEntry) {
      if (
        blockId &&
        !liveLocations.has(promptEntry.turnId) &&
        livePromptAliases.get(promptEntry.turnId)?.blockId !== blockId
      ) {
        livePromptAliases.set(promptEntry.turnId, {
          turnId: promptEntry.turnId,
          blockId,
          view: 'live',
        });
        syncLiveRecordIds();
        publish();
      }
      return;
    }
    if (
      snapshot.mode === 'legacy' ||
      provisionals.some((turn) => turn.promptId === admission.promptId) ||
      entries.some(
        (entry) =>
          blockId !== undefined &&
          findLiveLocation(entry.turnId)?.blockId === blockId,
      )
    ) {
      return;
    }
    if (provisionals.length >= indexPageSize) {
      enterTooLargeFallback();
      return;
    }
    provisionals = [
      ...provisionals,
      Object.freeze({
        provisionalId: `live:${admission.promptId}`,
        promptId: admission.promptId,
        label: compactLabel(admission.label),
        ...(blockId ? { blockId } : {}),
      }),
    ];
    publish();
  }

  function recordPromptRemoved(promptId: string): void {
    initialHeadCoversReplay = false;
    if (snapshot.mode === 'legacy') return;
    removedPromptIds.add(promptId);
    while (removedPromptIds.size > WEB_SHELL_TURN_INDEX_PAGE_SIZE) {
      removedPromptIds.delete(removedPromptIds.values().next().value!);
    }
    const next = provisionals.filter((turn) => turn.promptId !== promptId);
    if (next.length === provisionals.length) return;
    provisionals = next;
    publish();
  }

  function handleSessionEvent(
    type: string,
    eventOwner?: object,
    options?: { replaying?: boolean },
  ): void {
    const isReplaying = options?.replaying === true;
    if (eventOwner !== undefined && (!client || eventOwner !== clientOwner)) {
      if (isReplaying) {
        return;
      }
      if (
        type === 'replay_complete' ||
        type === 'session.replay_complete' ||
        !REPLAY_PASSIVE_EVENT_TYPES.has(type)
      ) {
        preConfigureReplayOwners.add(eventOwner);
      }
      return;
    }
    const isDestructive =
      type === 'session_rewound' ||
      type === 'session.rewound' ||
      type === 'session_messages_deleted';
    if (isReplaying) {
      if (isDestructive) {
        // Always invalidate — even while the initial head read is still in
        // flight with no cached pages yet — so a stale response cannot land
        // after a replayed rewind/delete and replay_complete refreshes once.
        initialHeadCoversReplay = false;
        skippedInitialRefresh = false;
        liveLocations = new Map();
        livePromptAliases = new Map();
        liveRecordIds = new Set();
        liveBlockIdByPromptId = new Map();
        lastLiveBlocks = undefined;
        resetChain();
        if (tooLarge) {
          publish({ mode: 'legacy', fallbackReason: 'too_large' });
        } else {
          publish({ mode: client ? 'loading' : snapshot.mode });
        }
        return;
      }
      if (!REPLAY_PASSIVE_EVENT_TYPES.has(type)) {
        // SSE replay starts after the snapshot's lastEventId, so index-mutating
        // frames arriving after the initial head read began can be newer than
        // that read; clear coverage so replay_complete runs one unified refresh.
        initialHeadCoversReplay = false;
        skippedInitialRefresh = false;
      }
      return;
    }
    if (isDestructive) {
      initialHeadCoversReplay = false;
      liveLocations = new Map();
      livePromptAliases = new Map();
      liveRecordIds = new Set();
      liveBlockIdByPromptId = new Map();
      lastLiveBlocks = undefined;
      resetChain();
      if (tooLarge) {
        publish({ mode: 'legacy', fallbackReason: 'too_large' });
        return;
      }
      publish({ mode: client ? 'loading' : snapshot.mode });
      void refreshHead();
      return;
    }
    if (type === 'turn_complete' || type === 'turn_error') {
      initialHeadCoversReplay = false;
      skippedInitialRefresh = false;
      void refreshHead();
      return;
    }
    if (type === 'replay_complete' || type === 'session.replay_complete') {
      if (skippedInitialRefresh) return;
      if (initialHeadCoversReplay && !headRetryPending) {
        initialHeadCoversReplay = false;
        return;
      }
      initialHeadCoversReplay = false;
      void refreshHead();
      return;
    }
    if (!REPLAY_PASSIVE_EVENT_TYPES.has(type)) {
      initialHeadCoversReplay = false;
    }
  }

  async function refreshHead(): Promise<void> {
    if (!client || !sessionId || snapshot.mode === 'legacy' || tooLarge) return;
    if (headRequest) {
      headDirty = true;
      return headRequest;
    }
    const request = async () => {
      do {
        headDirty = false;
        const activeClient: DaemonTurnNavigationClient | undefined = client;
        if (!activeClient) return;
        const capturedSession = sessionEpoch;
        const capturedChain = chainEpoch;
        const capturedBookmarkEpoch = bookmarkMutationEpoch;
        const readGeneration = ++headReadGeneration;
        try {
          const response = await activeClient.getTurnIndexPage({
            limit: indexPageSize,
            chapterTimeZone: activeClient.chapterTimeZone,
            ...(clientSupportsBookmarkMutation(activeClient)
              ? { includeBookmarks: true }
              : {}),
          });
          if (
            capturedSession !== sessionEpoch ||
            capturedChain !== chainEpoch ||
            readGeneration !== headReadGeneration ||
            !isCurrentClient(activeClient)
          ) {
            return;
          }
          admitHead(response, capturedBookmarkEpoch);
        } catch (error) {
          if (
            capturedSession !== sessionEpoch ||
            capturedChain !== chainEpoch ||
            readGeneration !== headReadGeneration ||
            !isCurrentClient(activeClient)
          ) {
            return;
          }
          handleIndexError(error);
          if (tooLarge) return;
        }
      } while (headDirty);
    };
    const trackedRequest = request().finally(() => {
      if (headRequest !== trackedRequest) return;
      headRequest = undefined;
      if (headDirty) void refreshHead();
    });
    headRequest = trackedRequest;
    return headRequest;
  }

  async function loadOrdinal(
    ordinal: number,
    generation = selectionGeneration,
  ): Promise<void> {
    assertOrdinal(ordinal);
    if (findIndexEntry(ordinal)) return;
    const head = newestPage();
    const activeClient = client;
    if (
      !head ||
      !activeClient ||
      !sessionId ||
      ordinal >= snapshot.totalTurns
    ) {
      throw new Error('Turn ordinal is unavailable');
    }
    const capturedSession = sessionEpoch;
    const capturedChain = chainEpoch;
    const expectedTotalTurns = snapshot.totalTurns;
    const start = Math.floor(ordinal / indexPageSize) * indexPageSize;
    try {
      const response = await activeClient.getTurnIndexPage({
        snapshot: head.snapshot,
        start,
        limit: indexPageSize,
      });
      if (
        capturedSession !== sessionEpoch ||
        capturedChain !== chainEpoch ||
        !isCurrentClient(activeClient)
      ) {
        return;
      }
      admitIndexPage(
        response,
        head.snapshot,
        start,
        expectedTotalTurns,
        ordinal,
      );
      publish(
        snapshot.error?.operation === 'index' &&
          snapshot.error.ordinal === ordinal
          ? { error: undefined }
          : {},
      );
    } catch (error) {
      if (
        capturedSession !== sessionEpoch ||
        capturedChain !== chainEpoch ||
        !isCurrentClient(activeClient)
      ) {
        return;
      }
      if (
        isTranscriptTooLarge(error) ||
        error instanceof TurnIndexPageTooLargeError
      ) {
        enterTooLargeFallback();
      } else if (generation === selectionGeneration) {
        publish({
          error: navigationError(
            'index',
            error,
            isRetryable(error),
            undefined,
            ordinal,
          ),
        });
        if (extractHttpStatus(error) === 409) void refreshHead();
      }
      throw error;
    }
  }

  async function scanConversation(
    query: string,
    request: ConversationSearchOptions,
    targetRecordId?: string,
  ): Promise<ConversationSearchResult> {
    const result: ConversationSearchResult = {
      hits: [],
      messageCount: 0,
      matchCount: 0,
      complete: false,
      truncated: false,
    };
    const activeClient = client;
    const activeSessionId = sessionId;
    if (!activeClient || !activeSessionId || snapshot.mode === 'legacy')
      return result;
    const isConversationMessageBlock = (
      block: DaemonTranscriptBlock,
    ): block is DaemonTranscriptBlock & { kind: 'user' | 'assistant' } =>
      block.kind === 'user' ||
      (block.kind === 'assistant' && !isTimelineDividerAssistantBlock(block));
    const remainingLive = new Set<DaemonTranscriptBlock>(
      (lastLiveBlocks ?? []).filter(isConversationMessageBlock),
    );
    const liveByRecord = new Map<string, DaemonTranscriptBlock[]>();
    const liveByBlockId = new Map(
      [...remainingLive].map((block) => [block.id, block]),
    );
    const unstampedByPrompt = new Map<string, DaemonTranscriptBlock[]>();
    const promptKey = (block: DaemonTranscriptBlock, promptId?: string) => {
      if (block.kind !== 'user' && block.kind !== 'assistant') return undefined;
      const id = block.promptId ?? block.meta?.['promptId'] ?? promptId;
      return typeof id === 'string' ? `${block.kind}:${id}` : undefined;
    };
    for (const block of remainingLive) {
      for (const id of block.sourceRecordIds ?? [])
        liveByRecord.set(id, [...(liveByRecord.get(id) ?? []), block]);
      const key = promptKey(block);
      if (!block.sourceRecordIds?.length && key)
        unstampedByPrompt.set(key, [
          ...(unstampedByPrompt.get(key) ?? []),
          block,
        ]);
    }
    const retainedTextLimit = Math.max(
      60,
      query.length,
      ...[...remainingLive].map((block) =>
        block.kind === 'user' || block.kind === 'assistant'
          ? block.text.length
          : 0,
      ),
    );
    const revision = viewportSnapshot.revision;
    const current = () =>
      request.isCurrent() &&
      viewportSnapshot.revision === revision &&
      isCurrentClient(activeClient);
    const check = () => {
      if (!current()) throw new Error('Conversation search cancelled');
    };
    check();
    const readIndex = async (snapshot?: string, start?: number) => {
      const page = await activeClient.getTurnIndexPage({
        limit: indexPageSize,
        ...(snapshot === undefined ? {} : { snapshot, start }),
      });
      check();
      validateIndexResponse(page, activeSessionId, snapshot, indexPageSize);
      return page;
    };
    let index = await readIndex();
    const searchSnapshot = index.snapshot;
    if (index.totalTurns === 0)
      return { ...result, messageCount: remainingLive.size, complete: true };
    if (index.start !== 0) index = await readIndex(searchSnapshot, 0);
    let indexOffset = 0;
    let nextTurn = index.turns[indexOffset];
    if (!nextTurn || nextTurn.ordinal !== 0)
      throw new Error('Conversation search index is incomplete');
    let currentTurn: DaemonSessionTurnIndexEntry | undefined;
    let page = await activeClient.getTranscriptPage({
      atRecordId: nextTurn.turnId,
      snapshot: searchSnapshot,
      limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
    });
    let lastRecordId: string | undefined;
    let lastMatchedRecordId: string | undefined;
    let lastEchoBlockId: string | undefined;
    let previousText = '';
    let messageTextLength = 0;
    let previousCursor: string | undefined;
    while (true) {
      check();
      validateHistoricalResponse(page, activeSessionId);
      const materialized = activeClient.materializeTranscriptEvents(
        page.events,
        1,
        new Set(),
      );
      const recordTurns = new Map<string, DaemonSessionTurnIndexEntry>();
      for (const recordId of materialized.encounteredRecordIds) {
        check();
        if (nextTurn && recordId === nextTurn.turnId) {
          currentTurn = nextTurn;
          indexOffset += 1;
          if (
            indexOffset >= index.turns.length &&
            currentTurn.ordinal + 1 < index.totalTurns
          ) {
            index = await readIndex(searchSnapshot, currentTurn.ordinal + 1);
            if (index.start !== currentTurn.ordinal + 1 || !index.turns.length)
              throw new Error('Conversation search index did not advance');
            indexOffset = 0;
          }
          nextTurn = index.turns[indexOffset];
        }
        if (currentTurn) recordTurns.set(recordId, currentTurn);
      }
      for (const block of materialized.blocks) {
        check();
        const ids = block.sourceRecordIds ?? [];
        const messageTurn = ids.map((id) => recordTurns.get(id)).find(Boolean);
        if (!isConversationMessageBlock(block) || !ids.length) continue;
        // 同一持久化消息可能投影为相邻块；只计一次，避免跨页重复结果。
        const recordId = ids[0]!;
        const sameMessage = recordId === lastRecordId;
        const text = sameMessage ? previousText + block.text : block.text;
        messageTextLength =
          (sameMessage ? messageTextLength : 0) + block.text.length;
        previousText = text.slice(-retainedTextLimit);
        if (!sameMessage) lastEchoBlockId = undefined;
        let matchedLive = false;
        for (const id of ids) {
          for (const live of liveByRecord.get(id) ?? [])
            matchedLive = remainingLive.delete(live) || matchedLive;
        }
        let echo: DaemonTranscriptBlock | undefined;
        if (
          !sameMessage &&
          !matchedLive &&
          block.kind === 'user' &&
          messageTurn
        ) {
          const blockId =
            livePromptAliases.get(messageTurn.turnId)?.blockId ??
            provisionals.find((turn) => turn.promptId === messageTurn.promptId)
              ?.blockId;
          const candidate = blockId ? liveByBlockId.get(blockId) : undefined;
          if (candidate?.kind === 'user' && remainingLive.has(candidate))
            echo = candidate;
        }
        if (!matchedLive && !echo && !lastEchoBlockId) {
          const key = promptKey(block, messageTurn?.promptId);
          const candidates = key ? unstampedByPrompt.get(key) : undefined;
          const index = candidates?.findIndex(
            (candidate) =>
              remainingLive.has(candidate) &&
              (candidate.kind === 'user' || candidate.kind === 'assistant') &&
              candidate.text.length === messageTextLength &&
              candidate.text === text,
          );
          if (index !== undefined && index >= 0)
            echo = candidates?.splice(index, 1)[0];
        }
        if (echo) {
          remainingLive.delete(echo);
          lastEchoBlockId = echo.id;
          const previousHit = result.hits.at(-1);
          if (sameMessage && previousHit?.recordId === recordId)
            previousHit.liveBlockId = echo.id;
        }
        if (!sameMessage) result.messageCount += 1;
        lastRecordId = ids.at(-1);
        const match = targetRecordId
          ? ids.includes(targetRecordId)
            ? { snippet: '', matchStart: 0, matchEnd: 0 }
            : undefined
          : createConversationSearchSnippet(
              block.kind === 'user' ? stripReplyQuotesForPreview(text) : text,
              query,
            );
        if (match && messageTurn && recordId !== lastMatchedRecordId) {
          lastMatchedRecordId = recordId;
          result.matchCount += 1;
          if (result.hits.length < 200)
            result.hits.push({
              sessionId: activeSessionId,
              snapshot: searchSnapshot,
              revision,
              recordId: targetRecordId ?? recordId,
              ...(lastEchoBlockId ? { liveBlockId: lastEchoBlockId } : {}),
              turnId: messageTurn.turnId,
              turnOrdinal: messageTurn.ordinal,
              role: block.kind,
              ...match,
            });
          else result.truncated = true;
          if (targetRecordId) return result;
        }
        if (
          request.stopAfterMessages !== undefined &&
          result.messageCount >= request.stopAfterMessages
        ) {
          return result;
        }
      }
      request.onProgress?.({ ...result, hits: [...result.hits] });
      check();
      if (!page.hasMore) {
        if (nextTurn)
          throw new Error(
            'Conversation search transcript omitted navigation turns',
          );
        return {
          ...result,
          messageCount: result.messageCount + remainingLive.size,
          complete: true,
        };
      }
      if (!page.nextCursor || page.nextCursor === previousCursor)
        throw new Error('Conversation search history did not advance');
      previousCursor = page.nextCursor;
      page = await activeClient.getTranscriptPage({
        cursor: page.nextCursor,
        limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
      });
    }
  }

  async function locateViewportSearchHit(
    hit: ConversationSearchHit,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation> {
    const activeClient = client;
    const capturedSession = sessionEpoch;
    try {
      return await walkViewportSearchHit(hit, request, () => {});
    } catch (error) {
      if (!(error instanceof HistoricalTranscriptWindowFullError)) throw error;
    }
    const entry = findIndexEntry(hit.turnOrdinal);
    const valid = () =>
      request.isCurrent() &&
      hit.sessionId === sessionId &&
      hit.revision === viewportSnapshot.revision &&
      capturedSession === sessionEpoch &&
      activeClient !== undefined &&
      isCurrentClient(activeClient);
    if (!valid() || !activeClient || entry?.entry.turnId !== hit.turnId)
      throw new Error('Conversation search result expired');
    let response = await activeClient.getTranscriptPage({
      atRecordId: hit.turnId,
      snapshot: entry.page.snapshot,
      limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
    });
    let previousCursor: string | undefined;
    while (valid()) {
      validateHistoricalResponse(response, sessionId);
      if (!previousCursor && response.targetRecordId !== hit.turnId)
        throw new Error(
          'Anchored transcript response did not contain its target',
        );
      const liveBlock = lastLiveBlocks?.find((block) =>
        block.sourceRecordIds?.includes(hit.recordId),
      );
      if (liveBlock) {
        const location: DaemonTurnLocation = {
          turnId: hit.turnId,
          blockId: liveBlock.id,
          view: 'live',
        };
        publish({
          selected: {
            ordinal: hit.turnOrdinal,
            turnId: hit.turnId,
            status: 'ready',
            location,
          },
          ...(snapshot.error?.operation === 'locate'
            ? { error: undefined }
            : {}),
        });
        return location;
      }
      const materialized = activeClient.materializeTranscriptEvents(
        response.events,
        1,
        new Set(),
      );
      if (
        materialized.blocks.some((block) =>
          block.sourceRecordIds?.includes(hit.recordId),
        )
      ) {
        // Keep the reading pin through every await. Only the final, exact page
        // replaces it; failed admission rolls back before the caller re-pins.
        releaseAnchor();
        if (!valid()) throw new Error('Conversation search result expired');
        const target = pageTable.admitAnchor(
          hit.turnOrdinal,
          hit.turnId,
          entry.page.snapshot,
          {
            ...response,
            targetRecordId: hit.turnId,
            hasOlder: Boolean(previousCursor) || response.hasOlder,
          },
          hit.recordId,
        );
        const blockId = pageTable
          .getSnapshot()
          .pages.get(target.pageId)!
          .blocks.find((block) =>
            block.sourceRecordIds?.includes(hit.recordId),
          )!.id;
        const location: DaemonTurnLocation = {
          ...target,
          blockId,
          turnId: hit.turnId,
          view: 'historical',
        };
        publish({
          selected: {
            ordinal: hit.turnOrdinal,
            turnId: hit.turnId,
            status: 'ready',
            location,
          },
          ...(snapshot.error?.operation === 'locate'
            ? { error: undefined }
            : {}),
        });
        return location;
      }
      if (
        !response.hasMore ||
        !response.nextCursor ||
        response.nextCursor === previousCursor
      )
        throw new Error('Conversation search message is unavailable');
      previousCursor = response.nextCursor;
      response = await activeClient.getTranscriptPage({
        cursor: previousCursor,
        limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
      });
    }
    throw new Error('Conversation search result expired');
  }

  async function walkViewportSearchHit(
    hit: ConversationSearchHit,
    request: HistoryViewportRequest,
    releaseAnchor: () => void,
  ): Promise<DaemonTurnLocation> {
    const activeClient = client;
    const capturedSession = sessionEpoch;
    const finishLiveLocation = (location: DaemonTurnLocation) => {
      publish({
        selected: {
          ordinal: hit.turnOrdinal,
          turnId: hit.turnId,
          status: 'ready',
          location,
        },
        ...(snapshot.error?.operation === 'locate' ? { error: undefined } : {}),
      });
      return location;
    };
    const valid = () =>
      request.isCurrent() &&
      hit.sessionId === sessionId &&
      hit.revision === viewportSnapshot.revision &&
      capturedSession === sessionEpoch &&
      activeClient !== undefined &&
      isCurrentClient(activeClient);
    if (!valid()) throw new Error('Conversation search result expired');
    await loadOrdinal(hit.turnOrdinal);
    if (
      !valid() ||
      findIndexEntry(hit.turnOrdinal)?.entry.turnId !== hit.turnId
    )
      throw new Error('Conversation search result expired');
    const location = await locateOrdinal(
      hit.turnOrdinal,
      { isCurrent: valid },
      releaseAnchor,
      hit.recordId === hit.turnId ? undefined : hit.recordId,
    );
    let rangeId = location.rangeId;
    while (valid()) {
      const liveBlock = lastLiveBlocks?.find((block) =>
        block.sourceRecordIds?.includes(hit.recordId),
      );
      if (liveBlock)
        return finishLiveLocation({
          turnId: hit.turnId,
          blockId: liveBlock.id,
          view: 'live',
        });
      const table = pageTable.getSnapshot();
      for (const range of table.ranges) {
        for (const pageId of range.pageIds) {
          const block = table.pages
            .get(pageId)
            ?.blocks.find((item) =>
              item.sourceRecordIds?.includes(hit.recordId),
            );
          if (block)
            return {
              turnId: hit.turnId,
              blockId: block.id,
              view: 'historical',
              rangeId: range.id,
              pageId,
            };
        }
      }
      if (location.view === 'live') {
        const alias = livePromptAliases.get(hit.turnId);
        if (hit.role === 'user' && hit.recordId === hit.turnId && alias)
          return finishLiveLocation(alias);
        break;
      }
      if (!rangeId) break;
      const range = table.ranges.find((item) => item.id === rangeId);
      if (
        !range ||
        (range.newer.kind !== 'loadable' &&
          range.newer.kind !== 'cached' &&
          range.newer.kind !== 'live' &&
          range.newer.kind !== 'loading' &&
          !(range.newer.kind === 'error' && range.newer.retryable))
      )
        break;
      if (range.newer.kind === 'cached') {
        rangeId = range.newer.rangeId;
        continue;
      }
      if (range.newer.kind === 'loading') {
        const pending = boundaryLoads.get(
          `${sessionEpoch}:${chainEpoch}:${range.id}:newer`,
        );
        if (!pending) break;
        await pending;
        continue;
      }
      const edge = range.pageIds.at(-1);
      releaseAnchor();
      if (edge) pageTable.select(range.id, edge);
      await loadViewportBoundary(
        range.id,
        'newer',
        { isCurrent: valid },
        releaseAnchor,
      );
      if (
        pageTable
          .getSnapshot()
          .ranges.find((item) => item.id === range.id)
          ?.pageIds.at(-1) === edge
      )
        break;
    }
    throw new Error('Conversation search message is unavailable');
  }

  async function locateOrdinal(
    ordinal: number,
    request?: HistoryViewportRequest,
    releaseAnchor?: () => void,
    targetRecordId?: string,
  ): Promise<DaemonTurnLocation> {
    assertOrdinal(ordinal);
    const generation = ++selectionGeneration;
    publish({
      selected: { ordinal, status: 'loading' },
      ...(snapshot.error?.operation === 'locate' ||
      (snapshot.error?.operation === 'index' &&
        snapshot.error.ordinal !== undefined)
        ? { error: undefined }
        : {}),
    });
    try {
      await loadOrdinal(ordinal, generation);
      if (generation !== selectionGeneration || request?.isCurrent() === false)
        throw new Error('Selection changed');
      const entryWithSnapshot = findIndexEntry(ordinal);
      if (!entryWithSnapshot) throw new Error('Turn metadata is unavailable');
      const existing = snapshot.locations.get(entryWithSnapshot.entry.turnId);
      if (
        existing &&
        (existing.view !== 'live' ||
          !targetRecordId ||
          lastLiveBlocks?.some((block) =>
            block.sourceRecordIds?.includes(targetRecordId),
          ))
      ) {
        if (
          existing.view === 'historical' &&
          existing.rangeId &&
          existing.pageId
        ) {
          pageTable.select(existing.rangeId, existing.pageId);
        }
        publish({
          selected: {
            ordinal,
            turnId: entryWithSnapshot.entry.turnId,
            status: 'ready',
            location: existing,
          },
        });
        return existing;
      }
      const activeClient = client;
      if (!activeClient) throw new Error('Session navigation is unavailable');
      const capturedSession = sessionEpoch;
      const capturedChain = chainEpoch;
      const response = await activeClient.getTranscriptPage({
        atRecordId: entryWithSnapshot.entry.turnId,
        snapshot: entryWithSnapshot.page.snapshot,
        limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
      });
      if (
        generation !== selectionGeneration ||
        request?.isCurrent() === false ||
        capturedSession !== sessionEpoch ||
        capturedChain !== chainEpoch ||
        !isCurrentClient(activeClient)
      ) {
        throw new Error('Selection changed');
      }
      validateTranscriptResponse(response, sessionId);
      if (response.partial || response.replayError) {
        throw new Error(
          response.replayError ?? 'Historical transcript page was partial',
        );
      }
      const live = findLiveLocation(entryWithSnapshot.entry.turnId);
      if (live && !targetRecordId) {
        publish({
          selected: {
            ordinal,
            turnId: entryWithSnapshot.entry.turnId,
            status: 'ready',
            location: live,
          },
          ...(snapshot.error?.operation === 'locate'
            ? { error: undefined }
            : {}),
        });
        return live;
      }
      releaseAnchor?.();
      const target = pageTable.admitAnchor(
        ordinal,
        entryWithSnapshot.entry.turnId,
        entryWithSnapshot.page.snapshot,
        response,
        targetRecordId,
      );
      const location: DaemonTurnLocation = {
        turnId: entryWithSnapshot.entry.turnId,
        blockId: target.blockId,
        view: 'historical',
        rangeId: target.rangeId,
        pageId: target.pageId,
      };
      publish({
        selected: {
          ordinal,
          turnId: entryWithSnapshot.entry.turnId,
          status: 'ready',
          location,
        },
        ...(snapshot.error?.operation === 'locate' ? { error: undefined } : {}),
      });
      return location;
    } catch (error) {
      if (
        generation === selectionGeneration &&
        request?.isCurrent() === false
      ) {
        publish({ selected: undefined });
      }
      if (
        generation === selectionGeneration &&
        request?.isCurrent() !== false
      ) {
        if (isTranscriptTooLarge(error)) {
          enterTooLargeFallback();
        } else {
          publish({
            selected: { ordinal, status: 'unavailable' },
            error: navigationError('locate', error),
          });
          if (
            extractHttpStatus(error) === 409 ||
            getErrorCode(error) === 'invalid_turn_anchor'
          ) {
            void refreshHead();
          }
        }
      }
      throw error;
    }
  }

  function loadBoundary(
    rangeId: string,
    direction: 'older' | 'newer',
    viewportRequest?: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void> {
    const key = `${sessionEpoch}:${chainEpoch}:${rangeId}:${direction}`;
    const pending = boundaryLoads.get(key);
    if (pending) return pending;
    const load = performBoundaryLoad(
      rangeId,
      direction,
      viewportRequest,
      beforeAdmit,
    ).finally(() => {
      if (boundaryLoads.get(key) === load) boundaryLoads.delete(key);
    });
    boundaryLoads.set(key, load);
    return load;
  }

  async function performBoundaryLoad(
    rangeId: string,
    direction: 'older' | 'newer',
    viewportRequest?: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void> {
    const activeClient = client;
    if (!activeClient || (viewportRequest && !viewportRequest.isCurrent()))
      return;
    const request = pageTable.beginBoundaryLoad(rangeId, direction);
    if (!request) return;
    const clearBoundaryError = () =>
      snapshot.error?.operation === direction &&
      snapshot.error.rangeId === rangeId
        ? { error: undefined }
        : {};
    publish(clearBoundaryError());
    const capturedSession = sessionEpoch;
    const capturedChain = chainEpoch;
    const isCurrentBoundary = () => {
      const boundary = pageTable
        .getSnapshot()
        .ranges.find((item) => item.id === rangeId)?.[direction];
      return (
        capturedSession === sessionEpoch &&
        capturedChain === chainEpoch &&
        isCurrentClient(activeClient) &&
        boundary?.kind === 'loading' &&
        boundary.request === request &&
        (viewportRequest?.isCurrent() ?? true)
      );
    };
    try {
      let response: DaemonSessionTranscriptPage;
      let recovery: TranscriptGapResolution | undefined;
      if (request.kind === 'gap') {
        const origin = pageTable
          .getSnapshot()
          .ranges.find((range) => range.id === rangeId);
        if (!origin) return;
        const beforeAnchor = 'beforeRecordId' in origin || request.beforeAnchor;
        const cursor =
          !beforeAnchor && 'anchorTurnId' in origin
            ? origin.gapCursor
            : undefined;
        response = await activeClient.getTranscriptPage(
          cursor
            ? { cursor, limit: WEB_SHELL_NAVIGATION_PAGE_SIZE }
            : {
                ...(beforeAnchor
                  ? { beforeRecordId: request.anchorRecordId }
                  : { atRecordId: request.anchorRecordId }),
                snapshot: request.snapshot,
                limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
              },
        );
        let fromAnchor = true;
        let newerCandidate: DaemonSessionTranscriptPage | undefined;
        let candidateFromAnchor = false;
        let previousFirstRecordId: string | undefined;
        while (true) {
          if (!isCurrentBoundary()) return;
          validateHistoricalResponse(response, sessionId);
          if (
            fromAnchor &&
            !beforeAnchor &&
            !cursor &&
            'anchorTurnId' in origin &&
            response.targetRecordId !== request.anchorRecordId
          ) {
            throw new Error('Gap recovery response did not contain its anchor');
          }
          const recordIds = activeClient.materializeTranscriptEvents(
            response.events,
            1,
            new Set(),
          ).encounteredRecordIds;
          const edge = recordIds.indexOf(request.afterRecordId);
          if (edge >= 0) {
            if (edge < recordIds.length - 1) {
              recovery = {
                excludedRecordIds: recordIds.slice(0, edge + 1),
                fromAnchor,
              };
            } else if (newerCandidate) {
              response = newerCandidate;
              recovery = {
                excludedRecordIds: [],
                fromAnchor: candidateFromAnchor,
              };
            } else {
              recovery = { excludedRecordIds: recordIds, fromAnchor };
            }
            break;
          }
          const firstRecordId = recordIds[0];
          if (!firstRecordId || firstRecordId === previousFirstRecordId) {
            throw new Error(
              'Gap recovery did not advance to the retained record',
            );
          }
          previousFirstRecordId = firstRecordId;
          newerCandidate = response;
          candidateFromAnchor = fromAnchor;
          response = await activeClient.getTranscriptPage({
            beforeRecordId: firstRecordId,
            snapshot: request.snapshot,
            limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
          });
          fromAnchor = false;
        }
      } else {
        response = await activeClient.getTranscriptPage(
          request.kind === 'older'
            ? {
                beforeRecordId: request.beforeRecordId,
                snapshot: request.snapshot,
                limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
              }
            : { cursor: request.cursor, limit: WEB_SHELL_NAVIGATION_PAGE_SIZE },
        );
      }
      if (!isCurrentBoundary()) return;
      const table = pageTable.getSnapshot();
      const currentRange = table.ranges.find((item) => item.id === rangeId);
      if (!currentRange || currentRange[direction].kind !== 'loading') return;
      validateHistoricalResponse(response, sessionId);
      const firstPageId = currentRange.pageIds[0];
      const rangeSnapshot = firstPageId
        ? table.pages.get(firstPageId)?.snapshot
        : undefined;
      if (!rangeSnapshot) return;
      beforeAdmit?.();
      if (!isCurrentBoundary()) return;
      pageTable.admitBoundary(
        rangeId,
        direction,
        request.kind !== 'cursor' ? request.snapshot : rangeSnapshot,
        response,
        recovery,
      );
      publish(clearBoundaryError());
    } catch (error) {
      if (!isCurrentBoundary()) return;
      const currentRange = pageTable
        .getSnapshot()
        .ranges.find((item) => item.id === rangeId);
      if (!currentRange || currentRange[direction].kind !== 'loading') return;
      if (
        viewportRequest &&
        error instanceof HistoricalTranscriptWindowFullError
      ) {
        pageTable.cancelBoundaryLoad(rangeId, direction, request);
        publish(clearBoundaryError());
        throw error;
      }
      if (isTranscriptTooLarge(error)) {
        enterTooLargeFallback();
      } else {
        const retryable = isRetryable(error);
        pageTable.failBoundaryLoad(rangeId, direction, request, retryable);
        publish({
          error: navigationError(direction, error, retryable, rangeId),
        });
        if (extractHttpStatus(error) === 409) void refreshHead();
      }
      throw error;
    } finally {
      if (
        viewportRequest &&
        !viewportRequest.isCurrent() &&
        capturedSession === sessionEpoch &&
        capturedChain === chainEpoch
      ) {
        pageTable.cancelBoundaryLoad(rangeId, direction, request);
        publish();
      }
    }
  }

  async function openBeforeLive(
    beforeRecordId: string,
    request: HistoryViewportRequest,
  ): Promise<string> {
    const activeClient = client;
    if (!activeClient || snapshot.mode === 'legacy' || !beforeRecordId) {
      throw new Error('Session history is unavailable');
    }
    const epoch = sessionEpoch;
    const chain = chainEpoch;
    const current = () =>
      epoch === sessionEpoch &&
      chain === chainEpoch &&
      isCurrentClient(activeClient) &&
      request.isCurrent();
    const head = await readFreshHead(activeClient, current);
    let response = await activeClient.getTranscriptPage({
      beforeRecordId,
      snapshot: head.snapshot,
      limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
    });
    let previousCursor: string | undefined;
    while (current()) {
      validateHistoricalResponse(response, sessionId);
      const target = pageTable.admitBefore(
        beforeRecordId,
        head.snapshot,
        response,
      );
      if (target) {
        publish();
        return target.rangeId;
      }
      if (
        !response.hasMore ||
        !response.nextCursor ||
        response.nextCursor === previousCursor
      ) {
        throw new Error('Earlier history could not be displayed');
      }
      previousCursor = response.nextCursor;
      response = await activeClient.getTranscriptPage({
        cursor: response.nextCursor,
        limit: WEB_SHELL_NAVIGATION_PAGE_SIZE,
      });
    }
    throw new Error('History view changed');
  }

  async function readFreshHead(
    activeClient: DaemonTurnNavigationClient,
    current: () => boolean,
  ): Promise<DaemonSessionTurnIndexPage> {
    await headRequest;
    if (!current()) throw new Error('History view changed');
    const generation = ++headReadGeneration;
    const capturedBookmarkEpoch = bookmarkMutationEpoch;
    try {
      const head = await activeClient.getTurnIndexPage({
        limit: indexPageSize,
        chapterTimeZone: activeClient.chapterTimeZone,
        ...(clientSupportsBookmarkMutation(activeClient)
          ? { includeBookmarks: true }
          : {}),
      });
      if (!current() || generation !== headReadGeneration)
        throw new Error('History view changed');
      admitHead(head, capturedBookmarkEpoch);
      if (!current()) throw new Error('History view changed');
      return head;
    } catch (error) {
      if (current() && generation === headReadGeneration)
        handleIndexError(error);
      throw error;
    }
  }

  async function loadViewportBoundary(
    rangeId: string,
    direction: 'older' | 'newer',
    request: HistoryViewportRequest,
    beforeAdmit?: () => void,
  ): Promise<void> {
    const range = pageTable
      .getSnapshot()
      .ranges.find((range) => range.id === rangeId);
    if (!range || !request.isCurrent()) return;
    if (direction !== 'newer' || range.newer.kind !== 'live') {
      return loadBoundary(rangeId, direction, request, beforeAdmit);
    }
    const boundary = options.captureLiveBoundary?.();
    const activeClient = client;
    if (
      !activeClient ||
      !boundary?.reachable ||
      !boundary.beforeRecordId ||
      hasLiveOverlap(range.id) ||
      ('beforeRecordId' in range &&
        boundary.beforeRecordId === range.beforeRecordId)
    )
      return;
    const revision = viewportSnapshot.revision;
    const current = () =>
      request.isCurrent() &&
      boundary.isCurrent() &&
      viewportSnapshot.revision === revision &&
      isCurrentClient(activeClient);
    const head = await readFreshHead(activeClient, current);
    pageTable.reopenLiveBoundary(
      rangeId,
      boundary.beforeRecordId,
      head.snapshot,
    );
    publish();
    return loadBoundary(
      rangeId,
      direction,
      { isCurrent: current },
      beforeAdmit,
    );
  }

  function hasLiveOverlap(rangeId: string): boolean {
    const table = pageTable.getSnapshot();
    const range = table.ranges.find((range) => range.id === rangeId);
    const edge = range
      ? table.pages.get(range.pageIds.at(-1)!)?.lastRecordId
      : undefined;
    return edge !== undefined && liveRecordIds.has(edge);
  }

  async function retry(): Promise<void> {
    const retriedHead = headRetryPending;
    if (retriedHead) await refreshHead();
    if (snapshot.error && !snapshot.error.retryable) return;
    const operation = snapshot.error?.operation;
    if (operation === 'index') {
      const ordinal = snapshot.error?.ordinal;
      if (ordinal !== undefined) return loadOrdinal(ordinal);
      if (!retriedHead) return refreshHead();
      return;
    }
    if (operation === 'locate' || snapshot.selected?.status === 'unavailable') {
      if (!snapshot.selected) return;
      await locateOrdinal(snapshot.selected.ordinal);
      return;
    }
    const rangeId = snapshot.error?.rangeId;
    const ranges = pageTable.getSnapshot().ranges;
    if (operation === 'older' || operation === 'newer') {
      const range = ranges.find(
        (item) =>
          (rangeId === undefined || item.id === rangeId) &&
          item[operation].kind === 'error',
      );
      if (range) await loadBoundary(range.id, operation);
      return;
    }
    for (const range of ranges) {
      if (range.older.kind === 'error' && range.older.retryable) {
        await loadBoundary(range.id, 'older');
        return;
      }
      if (range.newer.kind === 'error' && range.newer.retryable) {
        await loadBoundary(range.id, 'newer');
        return;
      }
    }
  }

  function admitHead(
    response: DaemonSessionTurnIndexPage,
    observedBookmarkEpoch: number,
  ): void {
    validateIndexResponse(response, sessionId, undefined, indexPageSize);
    if (response.start + response.turns.length !== response.totalTurns) {
      throw new Error('Turn-index head did not contain the newest page');
    }
    const nextHead = makeIndexPage(response);
    const oldEntries = indexedEntries(pages);
    const oldOrdinalsByTurnId = new Map(
      [...oldEntries].map(([ordinal, entry]) => [entry.turnId, ordinal]),
    );
    const shared = response.turns.filter((turn) =>
      oldEntries.has(turn.ordinal),
    );
    const compatible =
      snapshot.totalTurns === 0 ||
      (response.totalTurns >= snapshot.totalTurns &&
        shared.length > 0 &&
        shared.every(
          (turn) => oldEntries.get(turn.ordinal)?.turnId === turn.turnId,
        ) &&
        response.turns.every(
          (turn) =>
            oldOrdinalsByTurnId.get(turn.turnId) === undefined ||
            oldOrdinalsByTurnId.get(turn.turnId) === turn.ordinal,
        ));
    if (!compatible) resetChain();
    const retained = new Map<number, InternalIndexPage>();
    for (const [start, page] of pages) {
      if (page.end <= nextHead.start) retained.set(start, page);
    }
    retained.set(nextHead.start, nextHead);
    pages = retained;
    reconcileProvisionals(response.turns);
    evictIndexPages(nextHead.start);
    headRetryPending = false;
    const responseBookmarks = readTurnBookmarks(response);
    if (
      responseBookmarks !== undefined &&
      clientSupportsBookmarkMutation(client)
    ) {
      bookmarksSupported = true;
      if (observedBookmarkEpoch === bookmarkMutationEpoch) {
        serverBookmarks = responseBookmarks;
      }
    } else {
      bookmarksSupported = false;
      serverBookmarks = EMPTY_BOOKMARKS;
      pendingBookmarks.clear();
    }
    publish({
      mode: 'ready',
      fallbackReason: undefined,
      totalTurns: response.totalTurns,
      chapters: readChapterDirectory(response),
      bookmarksSupported,
      bookmarks: computeBookmarks(),
      ...(snapshot.error?.operation === 'index' ? { error: undefined } : {}),
    });
  }

  function admitIndexPage(
    response: DaemonSessionTurnIndexPage,
    expectedSnapshot: string,
    expectedStart: number,
    expectedTotalTurns: number,
    expectedOrdinal: number,
  ): void {
    validateIndexResponse(response, sessionId, expectedSnapshot, indexPageSize);
    const knownEntries = indexedEntries(pages);
    const knownOrdinalsByTurnId = new Map(
      [...knownEntries].map(([ordinal, entry]) => [entry.turnId, ordinal]),
    );
    if (
      response.start !== expectedStart ||
      response.totalTurns !== expectedTotalTurns ||
      expectedOrdinal < response.start ||
      expectedOrdinal >= response.start + response.turns.length ||
      response.turns.some(
        (turn) =>
          (knownEntries.get(turn.ordinal) !== undefined &&
            knownEntries.get(turn.ordinal)?.turnId !== turn.turnId) ||
          (knownOrdinalsByTurnId.get(turn.turnId) !== undefined &&
            knownOrdinalsByTurnId.get(turn.turnId) !== turn.ordinal),
      )
    ) {
      throw new Error('Frozen turn-index page changed');
    }
    const page = makeIndexPage(response);
    pages.set(page.start, page);
    reconcileProvisionals(response.turns);
    evictIndexPages(newestPage()?.start);
  }

  function makeIndexPage(
    response: DaemonSessionTurnIndexPage,
  ): InternalIndexPage {
    const page = {
      start: response.start,
      end: response.start + response.turns.length,
      snapshot: response.snapshot,
      turns: Object.freeze(
        response.turns.map((turn) => Object.freeze({ ...turn })),
      ),
      retainedBytes: estimateIndexPageBytes(response),
      accessedAt: ++accessClock,
    };
    if (maxIndexPages < 1 || page.retainedBytes > maxIndexBytes) {
      throw new TurnIndexPageTooLargeError();
    }
    return page;
  }

  function reconcileProvisionals(
    newEntries: readonly DaemonSessionTurnIndexEntry[] = [],
  ): void {
    const entries = [...indexedEntries(pages).values(), ...newEntries];
    for (const entry of entries) {
      const blockId = liveBlockIdByPromptId.get(entry.promptId ?? '');
      if (blockId && !liveLocations.has(entry.turnId)) {
        livePromptAliases.set(entry.turnId, {
          turnId: entry.turnId,
          blockId,
          view: 'live',
        });
      }
    }
    provisionals = provisionals.filter((provisional) => {
      const promptEntry = entries.find(
        (entry) => entry.promptId === provisional.promptId,
      );
      if (promptEntry) {
        if (provisional.blockId) {
          livePromptAliases.set(promptEntry.turnId, {
            turnId: promptEntry.turnId,
            blockId: provisional.blockId,
            view: 'live',
          });
        }
        return false;
      }
      return entries.every((entry) => {
        const blockId = liveLocations.get(entry.turnId)?.blockId;
        return !blockId || blockId !== provisional.blockId;
      });
    });
    syncLiveRecordIds();
  }

  function syncLiveRecordIds(): void {
    pageTable.setLiveRecordIds([...liveRecordIds, ...livePromptAliases.keys()]);
  }

  function evictIndexPages(pinnedHeadStart?: number): void {
    const selectedOrdinal = snapshot.selected?.ordinal;
    const retainedBytes = () =>
      [...pages.values()].reduce(
        (total, page) => total + page.retainedBytes,
        0,
      );
    while (pages.size > maxIndexPages || retainedBytes() > maxIndexBytes) {
      const candidate = [...pages.values()]
        .filter(
          (page) =>
            page.start !== pinnedHeadStart &&
            (selectedOrdinal === undefined ||
              selectedOrdinal < page.start ||
              selectedOrdinal >= page.end),
        )
        .sort((left, right) => left.accessedAt - right.accessedAt)[0];
      if (!candidate) break;
      pages.delete(candidate.start);
    }
    if (pages.size > maxIndexPages || retainedBytes() > maxIndexBytes) {
      throw new TurnIndexPageTooLargeError();
    }
  }

  function handleIndexError(error: unknown): void {
    initialHeadCoversReplay = false;
    if (
      isTranscriptTooLarge(error) ||
      error instanceof TurnIndexPageTooLargeError
    ) {
      enterTooLargeFallback();
      return;
    }
    headRetryPending = isRetryable(error);
    publish({
      mode: pages.size > 0 ? 'ready' : 'degraded',
      ...(pages.size === 0 ? { fallbackReason: 'initial_error' as const } : {}),
      ...(!snapshot.error || snapshot.error.operation === 'index'
        ? { error: navigationError('index', error) }
        : {}),
    });
  }

  function enterTooLargeFallback(): void {
    tooLarge = true;
    headRetryPending = false;
    initialHeadCoversReplay = false;
    chainEpoch += 1;
    selectionGeneration += 1;
    pages = new Map();
    provisionals = [];
    removedPromptIds.clear();
    livePromptAliases = new Map();
    bookmarksSupported = false;
    serverBookmarks = EMPTY_BOOKMARKS;
    pendingBookmarks.clear();
    bookmarkFlights.clear();
    pageTable.reset();
    publish({
      mode: 'legacy',
      fallbackReason: 'too_large',
      totalTurns: 0,
      bookmarksSupported: false,
      bookmarks: EMPTY_BOOKMARKS,
      selected: undefined,
      error: undefined,
    });
  }

  function newestPage(): InternalIndexPage | undefined {
    return [...pages.values()].sort((left, right) => right.end - left.end)[0];
  }

  function findIndexEntry(
    ordinal: number,
  ):
    | { entry: DaemonSessionTurnIndexEntry; page: InternalIndexPage }
    | undefined {
    for (const page of pages.values()) {
      const entry = page.turns.find((turn) => turn.ordinal === ordinal);
      if (entry) {
        page.accessedAt = ++accessClock;
        return { entry, page };
      }
    }
    return undefined;
  }

  function findLiveLocation(turnId: string): DaemonTurnLocation | undefined {
    return liveLocations.get(turnId) ?? livePromptAliases.get(turnId);
  }

  return {
    getSnapshot: () => snapshot,
    getViewportSnapshot: () => viewportSnapshot,
    hasLiveOverlap,
    captureLiveBoundary: () =>
      options.captureLiveBoundary?.() ?? {
        reachable: false,
        isCurrent: () => false,
      },
    openBeforeLive,
    setViewportAnchor: (viewportId, pageId) => {
      pageTable.setViewportAnchor(viewportId, pageId);
      if (pageId) pageTable.clearSelection();
    },
    loadViewportBoundary,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    configure,
    observeLiveBlocks,
    recordPromptAdmitted,
    recordPromptRemoved,
    handleSessionEvent,
    loadOrdinal,
    locateOrdinal,
    locateViewportOrdinal: locateOrdinal,
    async toggleBookmark(turnId, fallback) {
      const activeClient = client;
      if (
        !activeClient?.addTurnBookmark ||
        !activeClient?.removeTurnBookmark ||
        !bookmarksSupported
      ) {
        return false;
      }
      initialHeadCoversReplay = false;
      const currentlyBookmarked = snapshot.bookmarks.some(
        (item) => item.turnId === turnId,
      );
      const nextDesired = !currentlyBookmarked;
      let fallbackEntry: DaemonSessionTurnBookmark | undefined;
      if (nextDesired) {
        const existingServer = serverBookmarks.find(
          (item) => item.turnId === turnId,
        );
        const indexedEntry = [...indexedEntries(pages).values()].find(
          (entry) => entry.turnId === turnId,
        );
        const ordinal =
          existingServer?.ordinal ??
          indexedEntry?.ordinal ??
          fallback?.ordinal ??
          snapshot.totalTurns;
        const label =
          existingServer?.label ??
          indexedEntry?.label ??
          (fallback?.label ? compactLabel(fallback.label) : 'Prompt');
        const timestamp =
          existingServer?.timestamp ??
          indexedEntry?.timestamp ??
          fallback?.timestamp;
        fallbackEntry = Object.freeze({
          turnId,
          ordinal,
          label,
          ...(timestamp ? { timestamp } : {}),
          createdAt: existingServer?.createdAt ?? new Date().toISOString(),
        });
      }
      pendingBookmarks.set(turnId, {
        desired: nextDesired,
        fallback: fallbackEntry,
      });
      publish({ bookmarks: computeBookmarks() });

      const existingFlight = bookmarkFlights.get(turnId);
      if (existingFlight) {
        await existingFlight;
        return snapshot.bookmarks.some((item) => item.turnId === turnId);
      }
      const capturedSession = sessionEpoch;
      let lastError: unknown;
      const releasePending = (pending: {
        desired: boolean;
        fallback?: DaemonSessionTurnBookmark;
      }): void => {
        if (pendingBookmarks.get(turnId) === pending) {
          pendingBookmarks.delete(turnId);
          publish({ bookmarks: computeBookmarks() });
        }
      };
      const flight = (async () => {
        while (true) {
          const pending = pendingBookmarks.get(turnId);
          if (!pending) return;
          if (
            capturedSession !== sessionEpoch ||
            !isCurrentClient(activeClient)
          ) {
            return;
          }
          const desired = pending.desired;
          try {
            const result = desired
              ? await activeClient.addTurnBookmark!(turnId)
              : await activeClient.removeTurnBookmark!(turnId);
            if (
              capturedSession !== sessionEpoch ||
              !isCurrentClient(activeClient)
            ) {
              releasePending(pending);
              return;
            }
            bookmarkMutationEpoch += 1;
            serverBookmarks = normalizeTurnBookmarks(result.bookmarks);
            const latest = pendingBookmarks.get(turnId);
            if (!latest || latest.desired === desired) {
              pendingBookmarks.delete(turnId);
              publish({ bookmarks: computeBookmarks() });
              return;
            }
            publish({ bookmarks: computeBookmarks() });
          } catch (error) {
            if (
              capturedSession !== sessionEpoch ||
              !isCurrentClient(activeClient)
            ) {
              releasePending(pending);
              return;
            }
            pendingBookmarks.delete(turnId);
            publish({ bookmarks: computeBookmarks() });
            lastError = error;
            return;
          }
        }
      })().finally(() => {
        if (bookmarkFlights.get(turnId) === flight) {
          bookmarkFlights.delete(turnId);
        }
      });
      bookmarkFlights.set(turnId, flight);
      await flight;
      if (lastError !== undefined) throw lastError;
      return snapshot.bookmarks.some((item) => item.turnId === turnId);
    },
    async getChapterTitle(firstTurnId, lastTurnId) {
      const activeClient = client;
      const revision = viewportSnapshot.revision;
      if (!activeClient?.getChapterTitle) return null;
      const title = await activeClient.getChapterTitle(firstTurnId, lastTurnId);
      return isCurrentClient(activeClient) &&
        viewportSnapshot.revision === revision
        ? title
        : null;
    },
    scanConversation,
    resolveMessageRecord: async (recordId, request) =>
      (await scanConversation('', request, recordId)).hits[0],
    locateViewportSearchHit,
    refreshHead,
    loadOlder: (rangeId) => loadBoundary(rangeId, 'older'),
    loadNewer: (rangeId) => loadBoundary(rangeId, 'newer'),
    retry,
  };
}

function publicIndexPage(page: InternalIndexPage): DaemonTurnIndexPage {
  const { accessedAt: _accessedAt, ...value } = page;
  return Object.freeze(value);
}

function indexedEntries(
  pages: ReadonlyMap<number, InternalIndexPage>,
): Map<number, DaemonSessionTurnIndexEntry> {
  const entries = new Map<number, DaemonSessionTurnIndexEntry>();
  for (const page of pages.values()) {
    for (const turn of page.turns) entries.set(turn.ordinal, turn);
  }
  return entries;
}

function validateIndexResponse(
  response: DaemonSessionTurnIndexPage,
  sessionId: string | undefined,
  expectedSnapshot: string | undefined,
  maxPageSize: number,
): void {
  if (
    !sessionId ||
    response.sessionId !== sessionId ||
    (expectedSnapshot !== undefined &&
      response.snapshot !== expectedSnapshot) ||
    response.snapshot.length === 0 ||
    !Number.isInteger(response.start) ||
    response.start < 0 ||
    !Number.isInteger(response.totalTurns) ||
    response.totalTurns < 0 ||
    response.start + response.turns.length > response.totalTurns ||
    response.turns.length > maxPageSize ||
    new Set(response.turns.map((turn) => turn.turnId)).size !==
      response.turns.length ||
    response.turns.some(
      (turn, index) =>
        turn.ordinal !== response.start + index || turn.turnId.length === 0,
    )
  ) {
    throw new Error('Invalid turn-index response');
  }
}

function validateTranscriptResponse(
  response: DaemonSessionTranscriptPage,
  sessionId: string | undefined,
): void {
  if (
    !sessionId ||
    response.sessionId !== sessionId ||
    (response.hasMore && !response.nextCursor)
  ) {
    throw new Error('Invalid transcript page response');
  }
}

function estimateIndexPageBytes(response: DaemonSessionTurnIndexPage): number {
  let bytes = 128 + response.snapshot.length * 2;
  for (const turn of response.turns) {
    bytes +=
      96 +
      turn.turnId.length * 2 +
      turn.label.length * 2 +
      (turn.promptId?.length ?? 0) * 2 +
      (turn.timestamp?.length ?? 0) * 2 +
      (turn.detail?.length ?? 0) * 2;
  }
  return bytes;
}

function readChapterDirectory(
  response: DaemonSessionTurnIndexPage,
): readonly DaemonSessionTurnChapter[] | undefined {
  const chapters = response.chapters;
  if (!Array.isArray(chapters)) return undefined;
  let nextStart = 0;
  for (const chapter of chapters) {
    if (
      !chapter ||
      chapter.start !== nextStart ||
      !Number.isInteger(chapter.endExclusive) ||
      chapter.endExclusive <= chapter.start ||
      chapter.endExclusive - chapter.start > 24 ||
      typeof chapter.firstTurnId !== 'string' ||
      typeof chapter.lastTurnId !== 'string' ||
      typeof chapter.closed !== 'boolean'
    ) {
      return undefined;
    }
    nextStart = chapter.endExclusive;
  }
  return nextStart === response.totalTurns ? chapters : undefined;
}

function normalizeTurnBookmarks(
  bookmarks: readonly DaemonSessionTurnBookmark[] | undefined,
): readonly DaemonSessionTurnBookmark[] {
  if (!Array.isArray(bookmarks) || bookmarks.length === 0) {
    return EMPTY_BOOKMARKS;
  }
  const seen = new Set<string>();
  const normalized: DaemonSessionTurnBookmark[] = [];
  for (const item of bookmarks) {
    if (
      !item ||
      typeof item.turnId !== 'string' ||
      !item.turnId ||
      seen.has(item.turnId) ||
      !Number.isInteger(item.ordinal) ||
      item.ordinal < 0 ||
      typeof item.label !== 'string' ||
      typeof item.createdAt !== 'string'
    ) {
      continue;
    }
    seen.add(item.turnId);
    normalized.push(
      Object.freeze({
        turnId: item.turnId,
        ordinal: item.ordinal,
        label: item.label,
        ...(typeof item.timestamp === 'string' && item.timestamp
          ? { timestamp: item.timestamp }
          : {}),
        createdAt: item.createdAt,
      }),
    );
  }
  normalized.sort(
    (left, right) =>
      left.ordinal - right.ordinal || left.turnId.localeCompare(right.turnId),
  );
  return Object.freeze(normalized);
}

function readTurnBookmarks(
  response: DaemonSessionTurnIndexPage,
): readonly DaemonSessionTurnBookmark[] | undefined {
  if (!Array.isArray(response.bookmarks)) return undefined;
  return normalizeTurnBookmarks(response.bookmarks);
}

function locationsEqual(
  left: ReadonlyMap<string, DaemonTurnLocation>,
  right: ReadonlyMap<string, DaemonTurnLocation>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (!other || other.blockId !== value.blockId) return false;
  }
  return true;
}

function assertOrdinal(ordinal: number): void {
  if (!Number.isInteger(ordinal) || ordinal < 0) {
    throw new Error('Turn ordinal must be a non-negative integer');
  }
}

function compactLabel(label: string): string {
  const compacted = label.replace(/\s+/gu, ' ').trim();
  const codePoints = Array.from(compacted);
  return codePoints.length <= 160
    ? compacted
    : `${codePoints.slice(0, 159).join('')}…`;
}

function navigationError(
  operation: DaemonTurnNavigationError['operation'],
  error: unknown,
  retryable = isRetryable(error),
  rangeId?: string,
  ordinal?: number,
): DaemonTurnNavigationError {
  return Object.freeze({
    operation,
    message: error instanceof Error ? error.message : String(error),
    retryable,
    ...(rangeId ? { rangeId } : {}),
    ...(ordinal !== undefined ? { ordinal } : {}),
  });
}

function isRetryable(error: unknown): boolean {
  if (
    error instanceof HistoricalTranscriptPageTooLargeError ||
    error instanceof TurnIndexPageTooLargeError
  ) {
    return false;
  }
  const status = extractHttpStatus(error);
  return (
    status === undefined ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    status >= 500
  );
}

function validateHistoricalResponse(
  response: DaemonSessionTranscriptPage,
  sessionId: string | undefined,
): void {
  validateTranscriptResponse(response, sessionId);
  if (response.partial || response.replayError) {
    throw new Error(
      response.replayError ?? 'Historical transcript page was partial',
    );
  }
}

function isTranscriptTooLarge(error: unknown): boolean {
  return (
    extractHttpStatus(error) === 413 &&
    getErrorCode(error) === 'transcript_too_large'
  );
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const body = 'body' in error ? error.body : undefined;
  if (typeof body !== 'object' || body === null || !('code' in body)) {
    return undefined;
  }
  return typeof body.code === 'string' ? body.code : undefined;
}
