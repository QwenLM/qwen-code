/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  estimateDaemonTranscriptBlockBytes,
  type DaemonEvent,
  type DaemonSessionTranscriptPage,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

export type FrozenTranscriptBoundaryRequest =
  | { kind: 'older'; beforeRecordId: string; snapshot: string }
  | { kind: 'cursor'; cursor: string }
  | {
      kind: 'gap';
      anchorRecordId: string;
      afterRecordId: string;
      snapshot: string;
      beforeAnchor?: true;
    };

export interface TranscriptGapResolution {
  excludedRecordIds: readonly string[];
  fromAnchor: boolean;
}

export type TranscriptBoundary =
  | { kind: 'end' }
  | { kind: 'live' }
  | { kind: 'cached'; rangeId: string }
  | { kind: 'loadable'; request: FrozenTranscriptBoundaryRequest }
  | { kind: 'loading'; request: FrozenTranscriptBoundaryRequest }
  | {
      kind: 'error';
      request: FrozenTranscriptBoundaryRequest;
      retryable: boolean;
    };

export interface HistoricalTranscriptPage {
  id: string;
  snapshot: string;
  blocks: readonly DaemonTranscriptBlock[];
  recordIds: ReadonlySet<string>;
  firstRecordId?: string;
  lastRecordId?: string;
  retainedBytes: number;
  turnBlockById: ReadonlyMap<string, string>;
  newerRequest?: FrozenTranscriptBoundaryRequest;
}

export interface HistoricalTranscriptRange {
  id: string;
  anchorOrdinal: number;
  anchorTurnId: string;
  /** Forward cursor into the window after the original turn was evicted. */
  gapCursor?: string;
  pageIds: readonly string[];
  older: TranscriptBoundary;
  newer: TranscriptBoundary;
}

export interface SequentialHistoricalTranscriptRange {
  id: string;
  beforeRecordId: string;
  snapshot: string;
  pageIds: readonly string[];
  older: TranscriptBoundary;
  newer: TranscriptBoundary;
}

export type HistoricalViewportRange =
  | HistoricalTranscriptRange
  | SequentialHistoricalTranscriptRange;

export interface HistoricalTranscriptPageTableSnapshot {
  pages: ReadonlyMap<string, HistoricalTranscriptPage>;
  ranges: readonly HistoricalViewportRange[];
  retainedBytes: number;
}

export interface MaterializedTranscriptPage {
  blocks: readonly DaemonTranscriptBlock[];
  nextBlockOrdinal: number;
  encounteredRecordIds: readonly string[];
}

export interface HistoricalTranscriptPageTableOptions {
  maxPages: number;
  maxRetainedBytes: number;
  materialize(
    events: readonly DaemonEvent[],
    nextBlockOrdinal: number,
    excludedRecordIds: ReadonlySet<string>,
  ): MaterializedTranscriptPage;
}

export interface AdmittedHistoricalTarget {
  rangeId: string;
  pageId: string;
  blockId: string;
}

export class HistoricalTranscriptPageTooLargeError extends Error {
  constructor() {
    super('Historical transcript page exceeds the cache budget');
    this.name = 'HistoricalTranscriptPageTooLargeError';
  }
}

export class HistoricalTranscriptWindowFullError extends Error {
  constructor() {
    super('Historical transcript window is full; move the selection and retry');
    this.name = 'HistoricalTranscriptWindowFullError';
  }
}

/**
 * Blank the retained HTML of a tool block's MCP App display. `html: ''` is
 * the documented degrade path — replay mounts the iframe only for non-empty
 * `html` and never re-fetches the `ui://` resource, so the document must be
 * dropped whole (never truncated); the block then renders its
 * `fallbackText`, or an explanation when that text is empty. Returns the block
 * unchanged when nothing was dropped.
 */
function dropMcpAppHtml(block: DaemonTranscriptBlock): DaemonTranscriptBlock {
  if (block.kind !== 'tool') return block;
  const rawOutput = block.rawOutput;
  if (
    typeof rawOutput !== 'object' ||
    rawOutput === null ||
    (rawOutput as Record<string, unknown>)['type'] !== 'mcp_app' ||
    (rawOutput as Record<string, unknown>)['html'] === '' ||
    typeof (rawOutput as Record<string, unknown>)['html'] !== 'string'
  ) {
    return block;
  }
  return {
    ...block,
    rawOutput: {
      ...(rawOutput as Record<string, unknown>),
      html: '',
      fallbackText:
        (rawOutput as Record<string, unknown>)['fallbackText'] ||
        'MCP App HTML omitted because the historical page exceeds its size limit.',
    },
  };
}

type BoundaryDirection = 'older' | 'newer';

const EMPTY_SNAPSHOT: HistoricalTranscriptPageTableSnapshot = Object.freeze({
  pages: new Map(),
  ranges: Object.freeze([]),
  retainedBytes: 0,
});

export class HistoricalTranscriptPageTable {
  private snapshot = EMPTY_SNAPSHOT;
  private nextPageId = 1;
  private nextRangeId = 1;
  private nextBlockOrdinal = 1;
  private readonly rangeAccess = new Map<string, number>();
  private accessClock = 0;
  private selectedRangeId: string | undefined;
  private selectedPageId: string | undefined;
  private liveRecordIds = new Set<string>();
  private readonly viewportPins = new Map<string, string>();
  private readonly cachedBoundaryRequests = new Map<
    string,
    FrozenTranscriptBoundaryRequest
  >();

  constructor(private readonly options: HistoricalTranscriptPageTableOptions) {
    if (!Number.isInteger(options.maxPages) || options.maxPages < 1) {
      throw new RangeError(
        'Historical transcript maxPages must be a positive integer',
      );
    }
  }

  getSnapshot(): HistoricalTranscriptPageTableSnapshot {
    return this.snapshot;
  }

  reset(): void {
    this.snapshot = EMPTY_SNAPSHOT;
    this.nextPageId = 1;
    this.nextRangeId = 1;
    this.nextBlockOrdinal = 1;
    this.rangeAccess.clear();
    this.selectedRangeId = undefined;
    this.selectedPageId = undefined;
    this.liveRecordIds.clear();
    this.viewportPins.clear();
    this.cachedBoundaryRequests.clear();
  }

  setLiveRecordIds(recordIds: Iterable<string>): void {
    this.liveRecordIds = new Set(recordIds);
  }

  releaseLoadingBoundaries(): boolean {
    let changed = false;
    const ranges = this.snapshot.ranges.map((range) => {
      const older = releaseBoundary(range.older);
      const newer = releaseBoundary(range.newer);
      if (older === range.older && newer === range.newer) return range;
      changed = true;
      return Object.freeze({ ...range, older, newer });
    });
    if (!changed) return false;
    this.snapshot = Object.freeze({
      ...this.snapshot,
      ranges: Object.freeze(ranges),
      retainedBytes: this.measureRetainedBytes(this.snapshot.pages, ranges),
    });
    return true;
  }

  findTurn(turnId: string): AdmittedHistoricalTarget | undefined {
    for (const range of this.snapshot.ranges) {
      if (!('anchorTurnId' in range)) continue;
      for (const pageId of range.pageIds) {
        const blockId = this.snapshot.pages
          .get(pageId)
          ?.turnBlockById.get(turnId);
        if (blockId) {
          this.select(range.id, pageId);
          return { rangeId: range.id, pageId, blockId };
        }
      }
    }
    return undefined;
  }

  select(rangeId: string, pageId: string): void {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    if (!range?.pageIds.includes(pageId)) return;
    this.selectedRangeId = rangeId;
    this.selectedPageId = pageId;
    this.touch(rangeId);
  }

  clearSelection(): void {
    this.selectedRangeId = undefined;
    this.selectedPageId = undefined;
  }

  setViewportAnchor(viewportId: string, pageId?: string): void {
    if (pageId === undefined) {
      this.viewportPins.delete(viewportId);
    } else if (this.snapshot.pages.has(pageId)) {
      this.viewportPins.set(viewportId, pageId);
    }
  }

  admitBefore(
    beforeRecordId: string,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
  ): AdmittedHistoricalTarget | undefined {
    const existing = this.snapshot.ranges.find(
      (range) =>
        'beforeRecordId' in range &&
        range.beforeRecordId === beforeRecordId &&
        range.newer.kind === 'live',
    );
    if (existing) {
      const page = this.snapshot.pages.get(existing.pageIds.at(-1)!);
      if (page)
        return {
          rangeId: existing.id,
          pageId: page.id,
          blockId: page.blocks.at(-1)!.id,
        };
    }
    assertContinuationCursor(response);
    const materialized = this.materializePage(
      snapshot,
      response.events,
      this.liveRecordIds,
    );
    const blocks = filterOverlappingBlocks(
      materialized.page.blocks,
      this.liveRecordIds,
    );
    if (blocks.length === 0) return undefined;
    const filteredPage = this.pageFromBlocks(
      materialized.page.id,
      snapshot,
      blocks,
    );
    if (!filteredPage.firstRecordId || !filteredPage.lastRecordId) {
      throw new Error('Historical page has no persisted boundary');
    }
    const page = this.fitPageWithinBudget(
      this.withNewerRequest(filteredPage, {
        kind: 'gap',
        anchorRecordId: beforeRecordId,
        afterRecordId: filteredPage.lastRecordId,
        snapshot,
      }),
    );
    const rangeId = `history-range-${this.nextRangeId++}`;
    const range: SequentialHistoricalTranscriptRange = Object.freeze({
      id: rangeId,
      beforeRecordId,
      snapshot,
      pageIds: Object.freeze([page.id]),
      older: this.nextBoundary('older', snapshot, page, response),
      newer: { kind: 'live' as const },
    });
    const previous = this.snapshot;
    const previousRequests = new Map(this.cachedBoundaryRequests);
    const previousAccess = new Map(this.rangeAccess);
    const pages = new Map(previous.pages);
    let ranges = [...previous.ranges];
    try {
      for (const cached of previous.ranges) {
        if ('anchorTurnId' in cached) continue;
        if (
          !cached.pageIds.some((id) =>
            [...(pages.get(id)?.recordIds ?? [])].some((id) =>
              page.recordIds.has(id),
            ),
          )
        )
          continue;
        if (
          cached.pageIds.some((id) =>
            [...this.viewportPins.values()].includes(id),
          )
        ) {
          throw new HistoricalTranscriptWindowFullError();
        }
        ranges = this.restoreCachedBoundaries(
          ranges.filter((r) => r.id !== cached.id),
          cached.id,
        );
        for (const id of cached.pageIds) pages.delete(id);
        this.rangeAccess.delete(cached.id);
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(cached.id, 'older'),
        );
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(cached.id, 'newer'),
        );
      }
      pages.set(page.id, page);
      this.snapshot = {
        pages,
        ranges: Object.freeze([...ranges, range]),
        retainedBytes: 0,
      };
      this.evict(rangeId, page.id);
      return { rangeId, pageId: page.id, blockId: blocks.at(-1)!.id };
    } catch (error) {
      this.snapshot = previous;
      this.cachedBoundaryRequests.clear();
      for (const [key, value] of previousRequests)
        this.cachedBoundaryRequests.set(key, value);
      this.rangeAccess.clear();
      for (const [key, value] of previousAccess)
        this.rangeAccess.set(key, value);
      throw error;
    }
  }

  admitAnchor(
    ordinal: number,
    turnId: string,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    targetRecordId?: string,
  ): AdmittedHistoricalTarget {
    const previous = this.snapshot;
    const requests = new Map(this.cachedBoundaryRequests);
    const access = new Map(this.rangeAccess);
    const selectedRange = this.selectedRangeId;
    const selectedPage = this.selectedPageId;
    try {
      return this.admitAnchorPage(
        ordinal,
        turnId,
        snapshot,
        response,
        targetRecordId,
      );
    } catch (error) {
      this.snapshot = previous;
      this.cachedBoundaryRequests.clear();
      for (const [key, value] of requests)
        this.cachedBoundaryRequests.set(key, value);
      this.rangeAccess.clear();
      for (const [key, value] of access) this.rangeAccess.set(key, value);
      this.selectedRangeId = selectedRange;
      this.selectedPageId = selectedPage;
      throw error;
    }
  }

  private admitAnchorPage(
    ordinal: number,
    turnId: string,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    targetRecordId?: string,
  ): AdmittedHistoricalTarget {
    assertContinuationCursor(response);
    if (response.targetRecordId !== turnId) {
      throw new Error(
        'Anchored transcript response did not contain its target',
      );
    }
    const cached = this.findTurn(turnId);
    if (
      cached &&
      (!targetRecordId ||
        this.snapshot.pages.get(cached.pageId)?.recordIds.has(targetRecordId))
    )
      return cached;

    // Exact-message navigation may need pages after a live user turn. Keep
    // that turn as the historical anchor while searching for its record.
    const knownRecordIds = targetRecordId
      ? new Set([...this.liveRecordIds].filter((id) => id !== turnId))
      : this.liveRecordIds;
    const materialized = this.materializePage(
      snapshot,
      response.events,
      knownRecordIds,
    );
    const reachedLive = [...materialized.encounteredRecordIds].some(
      (recordId) => this.liveRecordIds.has(recordId),
    );
    const filteredBlocks = filterOverlappingBlocks(
      materialized.page.blocks,
      knownRecordIds,
    );
    const filteredPage =
      filteredBlocks.length === materialized.page.blocks.length
        ? materialized.page
        : this.pageFromBlocks(materialized.page.id, snapshot, filteredBlocks);
    const page = this.fitPageWithinBudget(
      this.withNewerRequest(filteredPage, forwardRequest(response)),
    );
    const blockId =
      page.turnBlockById.get(turnId) ??
      (targetRecordId
        ? page.blocks.find((block) =>
            block.sourceRecordIds?.includes(targetRecordId),
          )?.id
        : undefined);
    if (!blockId) {
      throw new Error('Anchored transcript target could not be materialized');
    }

    const rangeId = `history-range-${this.nextRangeId++}`;
    const older: TranscriptBoundary =
      response.hasOlder && page.firstRecordId
        ? {
            kind: 'loadable',
            request: {
              kind: 'older',
              beforeRecordId: page.firstRecordId,
              snapshot,
            },
          }
        : { kind: 'end' };
    const newer: TranscriptBoundary =
      reachedLive && (!targetRecordId || !response.hasMore)
        ? { kind: 'live' }
        : response.hasMore && response.nextCursor
          ? {
              kind: 'loadable',
              request: { kind: 'cursor', cursor: response.nextCursor },
            }
          : { kind: 'end' };
    const range: HistoricalTranscriptRange = Object.freeze({
      id: rangeId,
      anchorOrdinal: ordinal,
      anchorTurnId: turnId,
      pageIds: Object.freeze([page.id]),
      older,
      newer,
    });
    if (
      this.measureRetainedBytes(new Map([[page.id, page]]), [range]) >
      this.options.maxRetainedBytes
    ) {
      throw new HistoricalTranscriptPageTooLargeError();
    }
    const pages = new Map(this.snapshot.pages);
    let retainedRanges = [...this.snapshot.ranges];
    for (const cachedRange of this.snapshot.ranges) {
      if (!('anchorTurnId' in cachedRange)) continue;
      if (
        !cachedRange.pageIds.some((pageId) =>
          [...(pages.get(pageId)?.recordIds ?? [])].some((recordId) =>
            page.recordIds.has(recordId),
          ),
        )
      ) {
        continue;
      }
      // A cursor after this anchor cannot recover records deduplicated into
      // another range. Replace overlapping ranges instead of creating a gap.
      if (
        cachedRange.pageIds.some((id) =>
          [...this.viewportPins.values()].includes(id),
        )
      ) {
        throw new HistoricalTranscriptWindowFullError();
      }
      retainedRanges = this.restoreCachedBoundaries(
        retainedRanges.filter((item) => item.id !== cachedRange.id),
        cachedRange.id,
      );
      for (const pageId of cachedRange.pageIds) pages.delete(pageId);
      this.rangeAccess.delete(cachedRange.id);
      this.cachedBoundaryRequests.delete(
        this.boundaryKey(cachedRange.id, 'older'),
      );
      this.cachedBoundaryRequests.delete(
        this.boundaryKey(cachedRange.id, 'newer'),
      );
    }
    pages.set(page.id, page);
    const ranges = Object.freeze([...retainedRanges, range]);
    this.snapshot = Object.freeze({
      pages,
      ranges,
      retainedBytes: this.measureRetainedBytes(pages, ranges),
    });
    this.select(rangeId, page.id);
    this.evict(rangeId, page.id);
    return { rangeId, pageId: page.id, blockId };
  }

  beginBoundaryLoad(
    rangeId: string,
    direction: BoundaryDirection,
  ): FrozenTranscriptBoundaryRequest | undefined {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    const boundary = range?.[direction];
    if (!range || (boundary?.kind === 'error' && !boundary.retryable)) {
      return undefined;
    }
    if (boundary?.kind !== 'loadable' && boundary?.kind !== 'error') {
      return undefined;
    }
    const request = boundary.request;
    this.replaceRange(rangeId, {
      ...range,
      [direction]: { kind: 'loading', request },
    });
    return request;
  }

  reopenLiveBoundary(
    rangeId: string,
    beforeRecordId: string,
    snapshot: string,
  ): void {
    const range = this.snapshot.ranges.find((range) => range.id === rangeId);
    if (!range || range.newer.kind !== 'live') return;
    const edge = this.snapshot.pages.get(range.pageIds.at(-1)!);
    if (!edge?.lastRecordId)
      throw new Error('Historical page has no retained edge');
    const nextRange: HistoricalViewportRange = {
      ...range,
      ...('beforeRecordId' in range ? { beforeRecordId, snapshot } : {}),
      newer: {
        kind: 'loadable',
        request: {
          kind: 'gap',
          beforeAnchor: true,
          anchorRecordId: beforeRecordId,
          afterRecordId: edge.lastRecordId,
          snapshot,
        },
      },
    };
    const pages = new Map(this.snapshot.pages);
    for (const id of range.pageIds) {
      const page = pages.get(id)!;
      if (!page.lastRecordId) continue;
      const { newerRequest, ...rest } = page;
      pages.set(
        id,
        this.withNewerRequest(
          {
            ...rest,
            retainedBytes: page.retainedBytes - requestBytes(newerRequest),
          },
          {
            kind: 'gap',
            beforeAnchor: true,
            anchorRecordId: beforeRecordId,
            afterRecordId: page.lastRecordId,
            snapshot,
          },
        ),
      );
    }
    const ranges = this.snapshot.ranges.map((range) =>
      range.id === rangeId ? Object.freeze(nextRange) : range,
    );
    const retainedBytes = this.measureRetainedBytes(pages, ranges);
    if (retainedBytes > this.options.maxRetainedBytes)
      throw new HistoricalTranscriptWindowFullError();
    this.snapshot = Object.freeze({
      pages,
      ranges: Object.freeze(ranges),
      retainedBytes,
    });
  }

  failBoundaryLoad(
    rangeId: string,
    direction: BoundaryDirection,
    request: FrozenTranscriptBoundaryRequest,
    retryable: boolean,
  ): void {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    if (!range || range[direction].kind !== 'loading') return;
    this.replaceRange(rangeId, {
      ...range,
      [direction]: { kind: 'error', request, retryable },
    });
  }

  cancelBoundaryLoad(
    rangeId: string,
    direction: BoundaryDirection,
    request: FrozenTranscriptBoundaryRequest,
  ): void {
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    const boundary = range?.[direction];
    if (range && boundary?.kind === 'loading' && boundary.request === request) {
      this.replaceRange(rangeId, {
        ...range,
        [direction]: { kind: 'loadable', request },
      });
    }
  }

  admitBoundary(
    rangeId: string,
    direction: BoundaryDirection,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    recovery?: TranscriptGapResolution,
  ): void {
    const previousSnapshot = this.snapshot;
    const previousCachedBoundaryRequests = new Map(this.cachedBoundaryRequests);
    const previousRangeAccess = new Map(this.rangeAccess);
    try {
      this.admitBoundaryPage(rangeId, direction, snapshot, response, recovery);
    } catch (error) {
      this.snapshot = previousSnapshot;
      this.cachedBoundaryRequests.clear();
      for (const [key, request] of previousCachedBoundaryRequests) {
        this.cachedBoundaryRequests.set(key, request);
      }
      this.rangeAccess.clear();
      for (const [key, access] of previousRangeAccess) {
        this.rangeAccess.set(key, access);
      }
      throw error;
    }
  }

  private admitBoundaryPage(
    rangeId: string,
    direction: BoundaryDirection,
    snapshot: string,
    response: DaemonSessionTranscriptPage,
    recovery?: TranscriptGapResolution,
  ): void {
    assertContinuationCursor(response);
    const range = this.snapshot.ranges.find((item) => item.id === rangeId);
    if (!range || range[direction].kind !== 'loading') return;
    const admittedRequest = range[direction].request;
    const knownRecordIds = this.allRecordIds(range);
    for (const recordId of recovery?.excludedRecordIds ?? []) {
      knownRecordIds.add(recordId);
    }
    const materialized = this.materializePage(
      snapshot,
      response.events,
      knownRecordIds,
    );
    const page = materialized.page;
    const reachedLive =
      direction === 'newer' &&
      [...materialized.encounteredRecordIds].some((recordId) =>
        this.liveRecordIds.has(recordId),
      );
    const cachedRangeId = this.findOverlappingRange(
      materialized.encounteredRecordIds,
      rangeId,
      direction,
    );
    const blocks = filterOverlappingBlocks(page.blocks, knownRecordIds);
    const filteredPage =
      blocks.length === page.blocks.length
        ? page
        : this.pageFromBlocks(page.id, snapshot, blocks);
    const sequentialTerminal =
      ('beforeRecordId' in range ||
        (admittedRequest.kind === 'gap' &&
          admittedRequest.beforeAnchor === true)) &&
      recovery?.fromAnchor === true;
    // Backward pages can end in records that produce no visible block.
    // Resume after those records too, or the same suffix is fetched again
    // and its backward cursor can leak into forward pagination.
    const backward =
      direction === 'older' || (recovery && !recovery.fromAnchor);
    let afterRecordId = backward ? filteredPage.lastRecordId : undefined;
    if (backward) {
      for (const id of materialized.encounteredRecordIds) {
        if (!knownRecordIds.has(id)) afterRecordId = id;
      }
    }
    const newerRequest = afterRecordId
      ? {
          kind: 'gap' as const,
          ...(admittedRequest.kind === 'gap' && admittedRequest.beforeAnchor
            ? { beforeAnchor: true as const }
            : {}),
          anchorRecordId:
            admittedRequest.kind === 'gap'
              ? admittedRequest.anchorRecordId
              : 'anchorTurnId' in range
                ? range.anchorTurnId
                : range.beforeRecordId,
          afterRecordId,
          snapshot: 'beforeRecordId' in range ? range.snapshot : snapshot,
        }
      : sequentialTerminal || backward
        ? undefined
        : forwardRequest(response);
    const pageWithRequest = this.withNewerRequest(filteredPage, newerRequest);
    if (pageWithRequest.blocks.length === 0) {
      if (recovery && !recovery.fromAnchor && !reachedLive && !cachedRangeId) {
        throw new Error('Gap recovery did not materialize newer records');
      }
      this.finishBoundaryWithoutPage(
        range,
        direction,
        response,
        reachedLive || sequentialTerminal,
        cachedRangeId,
      );
      const activeRangeId =
        'beforeRecordId' in range ? rangeId : (this.selectedRangeId ?? rangeId);
      const activeRange = this.snapshot.ranges.find(
        (item) => item.id === activeRangeId,
      );
      this.evict(
        activeRangeId,
        (activeRangeId === this.selectedRangeId
          ? this.selectedPageId
          : undefined) ??
          activeRange?.pageIds[0] ??
          range.pageIds[0]!,
        activeRangeId === rangeId
          ? { direction, request: admittedRequest }
          : undefined,
      );
      return;
    }

    const admittedPage = this.fitPageWithinBudget(pageWithRequest);
    const pages = new Map(this.snapshot.pages);
    pages.set(admittedPage.id, admittedPage);
    const pageIds =
      direction === 'older'
        ? [admittedPage.id, ...range.pageIds]
        : [...range.pageIds, admittedPage.id];
    const boundary =
      reachedLive || sequentialTerminal
        ? ({ kind: 'live' } as const)
        : cachedRangeId
          ? this.cachedBoundary(
              rangeId,
              direction,
              cachedRangeId,
              admittedRequest,
            )
          : direction === 'newer'
            ? requestBoundary(newerRequest)
            : this.nextBoundary(direction, snapshot, admittedPage, response);
    const nextRange = Object.freeze({
      ...range,
      pageIds: Object.freeze(pageIds),
      [direction]: boundary,
    });
    const ranges = Object.freeze(
      this.restoreCachedBoundaries(this.snapshot.ranges, rangeId).map((item) =>
        item.id === rangeId ? nextRange : item,
      ),
    );
    this.snapshot = Object.freeze({
      pages,
      ranges,
      retainedBytes: this.measureRetainedBytes(pages, ranges),
    });
    this.touch(rangeId);
    const activeRangeId =
      'beforeRecordId' in range ? rangeId : (this.selectedRangeId ?? rangeId);
    const activeRange = this.snapshot.ranges.find(
      (item) => item.id === activeRangeId,
    );
    this.evict(
      activeRangeId,
      (activeRangeId === this.selectedRangeId
        ? this.selectedPageId
        : undefined) ??
        [...this.viewportPins.values()].find((id) =>
          range.pageIds.includes(id),
        ) ??
        activeRange?.pageIds[0] ??
        range.pageIds[0]!,
      activeRangeId === rangeId
        ? { direction, request: admittedRequest, pageId: admittedPage.id }
        : undefined,
    );
  }

  private materializePage(
    snapshot: string,
    events: readonly DaemonEvent[],
    excludedRecordIds: ReadonlySet<string>,
  ): {
    page: HistoricalTranscriptPage;
    encounteredRecordIds: ReadonlySet<string>;
  } {
    const result = this.options.materialize(
      events,
      this.nextBlockOrdinal,
      excludedRecordIds,
    );
    this.nextBlockOrdinal = Math.max(
      this.nextBlockOrdinal,
      result.nextBlockOrdinal,
    );
    const pageId = `history-page-${this.nextPageId++}`;
    const page = this.pageFromBlocks(
      pageId,
      snapshot,
      result.blocks.map((block) => ({
        ...block,
        id: `${pageId}:${block.id}`,
        ...(block.kind === 'tool' && block.parentBlockId
          ? { parentBlockId: `${pageId}:${block.parentBlockId}` }
          : {}),
      })),
    );
    return {
      page,
      encounteredRecordIds: new Set(result.encounteredRecordIds),
    };
  }

  private pageFromBlocks(
    id: string,
    snapshot: string,
    blocks: readonly DaemonTranscriptBlock[],
  ): HistoricalTranscriptPage {
    const recordIds = new Set<string>();
    const turnBlockById = new Map<string, string>();
    let retainedBytes = 160 + id.length * 2 + snapshot.length * 2;
    for (const block of blocks) {
      retainedBytes += estimateDaemonTranscriptBlockBytes(block);
      for (const recordId of block.sourceRecordIds ?? []) {
        recordIds.add(recordId);
        if (block.kind === 'user') turnBlockById.set(recordId, block.id);
      }
    }
    retainedBytes += recordIds.size * 48 + turnBlockById.size * 48;
    const orderedIds = [...recordIds];
    return Object.freeze({
      id,
      snapshot,
      blocks: Object.freeze([...blocks]),
      recordIds,
      firstRecordId: orderedIds[0],
      lastRecordId: orderedIds.at(-1),
      retainedBytes,
      turnBlockById,
    });
  }

  /**
   * Return the page when it fits the budget. When it does not, degrade
   * per document before failing per page: retained MCP App HTML is the one
   * payload whose loss renderers absorb via `fallbackText`, and a single
   * 4 MiB App document is estimated at twice its size (UTF-16 code units
   * times two), so two of them would otherwise make the whole navigation
   * page permanently `unavailable`. Only a page with nothing left to degrade
   * fails closed.
   */
  private fitPageWithinBudget(
    page: HistoricalTranscriptPage,
  ): HistoricalTranscriptPage {
    if (page.retainedBytes <= this.options.maxRetainedBytes) return page;
    const blocks = page.blocks.map(dropMcpAppHtml);
    if (blocks.every((block, index) => block === page.blocks[index])) {
      throw new HistoricalTranscriptPageTooLargeError();
    }
    const degraded = this.withNewerRequest(
      this.pageFromBlocks(page.id, page.snapshot, blocks),
      page.newerRequest,
    );
    if (degraded.retainedBytes > this.options.maxRetainedBytes) {
      throw new HistoricalTranscriptPageTooLargeError();
    }
    return degraded;
  }

  private withNewerRequest(
    page: HistoricalTranscriptPage,
    newerRequest: FrozenTranscriptBoundaryRequest | undefined,
  ): HistoricalTranscriptPage {
    return Object.freeze({
      ...page,
      ...(newerRequest ? { newerRequest } : {}),
      retainedBytes: page.retainedBytes + requestBytes(newerRequest),
    });
  }

  private nextBoundary(
    direction: BoundaryDirection,
    snapshot: string,
    page: HistoricalTranscriptPage,
    response: DaemonSessionTranscriptPage,
  ): TranscriptBoundary {
    assertContinuationCursor(response);
    if (direction === 'older') {
      if (!response.hasMore) return { kind: 'end' };
      return page.firstRecordId
        ? {
            kind: 'loadable',
            request: {
              kind: 'older',
              beforeRecordId: page.firstRecordId,
              snapshot,
            },
          }
        : {
            kind: 'loadable',
            request: { kind: 'cursor', cursor: response.nextCursor },
          };
    }
    return response.hasMore && response.nextCursor
      ? {
          kind: 'loadable',
          request: { kind: 'cursor', cursor: response.nextCursor },
        }
      : { kind: 'end' };
  }

  private finishBoundaryWithoutPage(
    range: HistoricalViewportRange,
    direction: BoundaryDirection,
    response: DaemonSessionTranscriptPage,
    reachedLive: boolean,
    cachedRangeId: string | undefined,
  ): void {
    assertContinuationCursor(response);
    const current = range[direction];
    if (current.kind !== 'loading') return;
    const terminal: TranscriptBoundary = reachedLive
      ? { kind: 'live' }
      : cachedRangeId
        ? this.cachedBoundary(
            range.id,
            direction,
            cachedRangeId,
            current.request,
          )
        : response.hasMore
          ? {
              kind: 'loadable',
              request: { kind: 'cursor', cursor: response.nextCursor },
            }
          : { kind: 'end' };
    this.replaceRange(range.id, { ...range, [direction]: terminal });
  }

  private allRecordIds(origin: HistoricalViewportRange): Set<string> {
    const ids = new Set(this.liveRecordIds);
    for (const range of this.snapshot.ranges) {
      if ('anchorTurnId' in range !== 'anchorTurnId' in origin) continue;
      for (const pageId of range.pageIds) {
        const page = this.snapshot.pages.get(pageId)!;
        for (const id of page.recordIds) {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  private findOverlappingRange(
    recordIds: ReadonlySet<string>,
    excludedRangeId: string,
    direction: BoundaryDirection,
  ): string | undefined {
    const encountered = [...recordIds];
    const origin = this.snapshot.ranges.find(
      (range) => range.id === excludedRangeId,
    )!;
    for (const range of this.snapshot.ranges) {
      if (range.id === excludedRangeId) continue;
      if ('anchorTurnId' in range !== 'anchorTurnId' in origin) continue;
      const edgePageId =
        direction === 'older' ? range.pageIds.at(-1) : range.pageIds[0];
      const edgePage = edgePageId
        ? this.snapshot.pages.get(edgePageId)
        : undefined;
      const edgeRecordId =
        direction === 'older'
          ? edgePage?.lastRecordId
          : edgePage?.firstRecordId;
      if (!edgeRecordId) continue;
      const edgeIndex = encountered.indexOf(edgeRecordId);
      if (edgeIndex < 0) continue;
      const rangeRecordIds = new Set<string>();
      for (const pageId of range.pageIds) {
        for (const recordId of this.snapshot.pages.get(pageId)?.recordIds ??
          []) {
          rangeRecordIds.add(recordId);
        }
      }
      const overlapBand =
        direction === 'older'
          ? encountered.slice(0, edgeIndex + 1)
          : encountered.slice(edgeIndex);
      if (overlapBand.every((recordId) => rangeRecordIds.has(recordId))) {
        return range.id;
      }
    }
    return undefined;
  }

  private cachedBoundary(
    rangeId: string,
    direction: BoundaryDirection,
    cachedRangeId: string,
    request: FrozenTranscriptBoundaryRequest,
  ): TranscriptBoundary {
    this.cachedBoundaryRequests.set(
      this.boundaryKey(rangeId, direction),
      request,
    );
    return { kind: 'cached', rangeId: cachedRangeId };
  }

  private boundaryKey(rangeId: string, direction: BoundaryDirection): string {
    return `${rangeId}:${direction}`;
  }

  private replaceRange(rangeId: string, next: HistoricalViewportRange): void {
    const ranges = Object.freeze(
      this.snapshot.ranges.map((range) =>
        range.id === rangeId ? Object.freeze(next) : range,
      ),
    );
    this.snapshot = Object.freeze({
      ...this.snapshot,
      ranges,
      retainedBytes: this.measureRetainedBytes(this.snapshot.pages, ranges),
    });
    this.touch(rangeId);
  }

  private touch(rangeId: string): void {
    this.rangeAccess.set(rangeId, ++this.accessClock);
  }

  private evict(
    activeRangeId: string,
    targetPageId: string,
    admittedBoundary?: {
      direction: BoundaryDirection;
      request: FrozenTranscriptBoundaryRequest;
      pageId?: string;
    },
  ): void {
    const pages = new Map(this.snapshot.pages);
    let ranges = [...this.snapshot.ranges];
    const overBudget = () =>
      pages.size > this.options.maxPages ||
      this.measureRetainedBytes(pages, ranges) > this.options.maxRetainedBytes;

    while (overBudget()) {
      const inactive = ranges
        .filter(
          (range) =>
            range.id !== activeRangeId &&
            range.id !== this.selectedRangeId &&
            !range.pageIds.some((id) =>
              [...this.viewportPins.values()].includes(id),
            ),
        )
        .sort(
          (left, right) =>
            (this.rangeAccess.get(left.id) ?? 0) -
            (this.rangeAccess.get(right.id) ?? 0),
        )[0];
      if (inactive) {
        ranges = ranges.filter((range) => range.id !== inactive.id);
        ranges = this.restoreCachedBoundaries(ranges, inactive.id);
        for (const pageId of inactive.pageIds) {
          pages.delete(pageId);
        }
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(inactive.id, 'older'),
        );
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(inactive.id, 'newer'),
        );
        this.rangeAccess.delete(inactive.id);
        continue;
      }
      const active = ranges.find((range) => range.id === activeRangeId);
      if (!active || active.pageIds.length <= 1) {
        if (active && admittedBoundary) {
          this.cachedBoundaryRequests.delete(
            this.boundaryKey(active.id, admittedBoundary.direction),
          );
          ranges = ranges.map((range) =>
            range.id === active.id
              ? Object.freeze({
                  ...range,
                  [admittedBoundary.direction]: {
                    kind: 'loading' as const,
                    request: admittedBoundary.request,
                  },
                })
              : range,
          );
          this.snapshot = Object.freeze({
            pages,
            ranges: Object.freeze(ranges),
            retainedBytes: this.measureRetainedBytes(pages, ranges),
          });
          throw new HistoricalTranscriptWindowFullError();
        }
        if (overBudget()) throw new HistoricalTranscriptWindowFullError();
        break;
      }
      const edges =
        admittedBoundary?.direction === 'older'
          ? [active.pageIds.at(-1), active.pageIds[0]]
          : [active.pageIds[0], active.pageIds.at(-1)];
      const removable = edges.find(
        (pageId) =>
          pageId !== targetPageId &&
          pageId !== this.selectedPageId &&
          pageId !== admittedBoundary?.pageId &&
          ![...this.viewportPins.values()].includes(pageId!),
      );
      if (!removable) throw new HistoricalTranscriptWindowFullError();
      const removedFirst = removable === active.pageIds[0];
      // Gap recovery walks backwards. After paging past the initial turn
      // it can no longer reach the window from that turn. Keep the cursor
      // that reopens the next page, including when that page has no prompt.
      const resume =
        removedFirst && 'anchorTurnId' in active
          ? pages.get(removable)?.newerRequest
          : undefined;
      pages.delete(removable);
      const pageIds = active.pageIds.filter((pageId) => pageId !== removable);
      const firstPage = pageIds[0] ? pages.get(pageIds[0]) : undefined;
      const lastPage = pages.get(pageIds.at(-1)!);
      if (!removedFirst && !lastPage?.newerRequest) {
        throw new HistoricalTranscriptWindowFullError();
      }
      if (removedFirst) {
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(active.id, 'older'),
        );
      } else {
        this.cachedBoundaryRequests.delete(
          this.boundaryKey(active.id, 'newer'),
        );
      }
      ranges = this.restoreCachedBoundaries(ranges, active.id);
      ranges = ranges.map((range) =>
        range.id === active.id
          ? Object.freeze({
              ...range,
              ...(resume?.kind === 'cursor'
                ? { gapCursor: resume.cursor }
                : {}),
              pageIds: Object.freeze(pageIds),
              ...(removedFirst && firstPage?.firstRecordId
                ? {
                    older: {
                      kind: 'loadable' as const,
                      request: {
                        kind: 'older' as const,
                        beforeRecordId: firstPage.firstRecordId,
                        snapshot: firstPage.snapshot,
                      },
                    },
                  }
                : removedFirst && admittedBoundary?.direction === 'older'
                  ? {
                      older: {
                        kind: 'loadable' as const,
                        request: admittedBoundary.request,
                      },
                    }
                  : !removedFirst
                    ? {
                        newer: requestBoundary(lastPage?.newerRequest),
                      }
                    : {}),
            })
          : range,
      );
    }
    this.snapshot = Object.freeze({
      pages,
      ranges: Object.freeze(ranges),
      retainedBytes: this.measureRetainedBytes(pages, ranges),
    });
  }

  private measureRetainedBytes(
    pages: ReadonlyMap<string, HistoricalTranscriptPage>,
    ranges: readonly HistoricalViewportRange[],
  ): number {
    let bytes = 128;
    for (const page of pages.values()) bytes += page.retainedBytes;
    for (const range of ranges) {
      bytes +=
        128 +
        range.id.length * 2 +
        ('anchorTurnId' in range
          ? range.anchorTurnId.length + (range.gapCursor?.length ?? 0)
          : range.beforeRecordId.length + range.snapshot.length) *
          2 +
        range.pageIds.length * 24;
      bytes += this.measureBoundaryBytes(range.id, 'older', range.older);
      bytes += this.measureBoundaryBytes(range.id, 'newer', range.newer);
    }
    return bytes;
  }

  private measureBoundaryBytes(
    rangeId: string,
    direction: BoundaryDirection,
    boundary: TranscriptBoundary,
  ): number {
    if (boundary.kind === 'end' || boundary.kind === 'live') return 24;
    if (boundary.kind === 'cached') {
      const request = this.cachedBoundaryRequests.get(
        this.boundaryKey(rangeId, direction),
      );
      return 48 + boundary.rangeId.length * 2 + requestBytes(request);
    }
    return 48 + requestBytes(boundary.request);
  }

  private restoreCachedBoundaries(
    ranges: readonly HistoricalViewportRange[],
    removedRangeId: string,
  ): HistoricalViewportRange[] {
    return ranges.map((range) => {
      const older = this.restoreCachedBoundary(range, 'older', removedRangeId);
      const newer = this.restoreCachedBoundary(range, 'newer', removedRangeId);
      return older === range.older && newer === range.newer
        ? range
        : Object.freeze({ ...range, older, newer });
    });
  }

  private restoreCachedBoundary(
    range: HistoricalViewportRange,
    direction: BoundaryDirection,
    removedRangeId: string,
  ): TranscriptBoundary {
    const boundary = range[direction];
    if (boundary.kind !== 'cached' || boundary.rangeId !== removedRangeId) {
      return boundary;
    }
    const key = this.boundaryKey(range.id, direction);
    const request = this.cachedBoundaryRequests.get(key);
    this.cachedBoundaryRequests.delete(key);
    if (!request) {
      throw new Error('Cached transcript boundary lost its request');
    }
    return { kind: 'loadable', request };
  }
}

function filterOverlappingBlocks(
  blocks: readonly DaemonTranscriptBlock[],
  knownRecordIds: ReadonlySet<string>,
): DaemonTranscriptBlock[] {
  return blocks.filter(
    (block) =>
      !block.sourceRecordIds?.some((recordId) => knownRecordIds.has(recordId)),
  );
}

function requestBytes(
  request: FrozenTranscriptBoundaryRequest | undefined,
): number {
  if (!request) return 0;
  if (request.kind === 'gap') {
    return (
      80 +
      (request.beforeAnchor ? 16 : 0) +
      2 *
        (request.anchorRecordId.length +
          request.afterRecordId.length +
          request.snapshot.length)
    );
  }
  return request.kind === 'older'
    ? 64 + request.beforeRecordId.length * 2 + request.snapshot.length * 2
    : 48 + request.cursor.length * 2;
}

function forwardRequest(
  response: DaemonSessionTranscriptPage,
): FrozenTranscriptBoundaryRequest | undefined {
  return response.hasMore && response.nextCursor
    ? { kind: 'cursor', cursor: response.nextCursor }
    : undefined;
}

function requestBoundary(
  request: FrozenTranscriptBoundaryRequest | undefined,
): TranscriptBoundary {
  return request ? { kind: 'loadable', request } : { kind: 'end' };
}

function releaseBoundary(boundary: TranscriptBoundary): TranscriptBoundary {
  return boundary.kind === 'loading'
    ? { kind: 'loadable', request: boundary.request }
    : boundary;
}

function assertContinuationCursor(
  response: DaemonSessionTranscriptPage,
): asserts response is DaemonSessionTranscriptPage &
  ({ hasMore: false } | { hasMore: true; nextCursor: string }) {
  if (response.hasMore && !response.nextCursor) {
    throw new Error('Transcript continuation response omitted its cursor');
  }
}
