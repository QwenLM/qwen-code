/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  useDaemonConnection,
  useDaemonHistoryNavigationStore,
} from '../daemon/session/DaemonSessionProvider';
import { WEB_SHELL_HISTORICAL_MAX_PAGES } from '../constants/sessions';
import {
  transcriptBlocksToLocalizedMessages,
  type Translator,
} from '../adapters/localizedMessages';
import type { Message } from '../adapters/types';
import { enrichModelChangeLabels } from '../utils/timeline-dividers';
import type {
  ConversationSearchHit,
  ConversationSearchMatch,
} from '../daemon/session/turn-navigation-store';

export function useTranscriptViewport(liveMessages: Message[], t: Translator) {
  const store = useDaemonHistoryNavigationStore();
  const { models } = useDaemonConnection();
  const state = useSyncExternalStore(
    store.subscribe,
    store.getViewportSnapshot,
    store.getViewportSnapshot,
  );
  const navigation = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const viewportId = useId();
  const intent = useRef(0);
  const [view, setView] = useState<{
    revision: number;
    rangeId: string;
    liveBoundary?: string;
  }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const selecting = useRef(false);
  const boundaryLoading = useRef(false);
  const retryAction = useRef<
    | { ordinal: number; hit?: ConversationSearchHit }
    | { direction: 'older' | 'newer' }
    | undefined
  >(undefined);
  const [target, setTarget] = useState<{
    blockId: string;
    token: number;
    searchMatch?: ConversationSearchMatch;
    passive?: boolean;
  }>();
  const pinnedPage = useRef<string | undefined>(undefined);
  const range =
    view?.revision === state.revision
      ? state.ranges.find((range) => range.id === view.rangeId)
      : undefined;
  const returnToLive = useCallback(() => {
    intent.current += 1;
    store.setViewportAnchor(viewportId);
    pinnedPage.current = undefined;
    selecting.current = false;
    boundaryLoading.current = false;
    setTarget(undefined);
    setView(undefined);
    setLoading(false);
    setError(false);
  }, [store, viewportId]);
  useEffect(() => {
    returnToLive();
    return () => {
      intent.current += 1;
      store.setViewportAnchor(viewportId);
    };
  }, [state.revision, store, viewportId, returnToLive]);

  const blocks = useMemo(
    () =>
      range?.pageIds.flatMap((id) => state.pages.get(id)?.blocks ?? []) ?? [],
    [range?.pageIds, state.pages],
  );
  const assumePriorConversation = range !== undefined;
  const messages = useMemo(
    () =>
      enrichModelChangeLabels(
        transcriptBlocksToLocalizedMessages(blocks, t, false, {
          assumePriorConversation,
        }),
        models,
      ),
    [assumePriorConversation, blocks, models, t],
  );
  const toolSources = useMemo(() => {
    const sources = new Map<string, string>();
    for (const block of blocks) {
      if (block.kind === 'tool' && !sources.has(block.toolCallId))
        sources.set(block.toolCallId, block.id);
    }
    return sources;
  }, [blocks]);
  const pin = useCallback(
    (sourceBlockId?: string) => {
      const pageId = range?.pageIds.find((id) =>
        state.pages.get(id)?.blocks.some((block) => block.id === sourceBlockId),
      );
      if (pageId) {
        pinnedPage.current = pageId;
        store.setViewportAnchor(viewportId, pageId);
      }
    },
    [range?.pageIds, state.pages, store, viewportId],
  );

  const cancelSelection = useCallback(() => {
    setTarget(undefined);
    if (!selecting.current) return;
    intent.current += 1;
    selecting.current = false;
    setLoading(false);
    store.setViewportAnchor(viewportId, pinnedPage.current);
  }, [store, viewportId]);

  const selectOrdinal = useCallback(
    async (
      ordinal: number,
      hit?: ConversationSearchHit,
      isCurrent?: () => boolean,
    ) => {
      retryAction.current = { ordinal, ...(hit ? { hit } : {}) };
      const token = ++intent.current;
      boundaryLoading.current = false;
      const revision = state.revision;
      const request = {
        isCurrent: () =>
          intent.current === token &&
          (isCurrent?.() ?? true) &&
          store.getViewportSnapshot().revision === revision,
      };
      selecting.current = true;
      setTarget(undefined);
      setLoading(true);
      setError(false);
      try {
        const provisional =
          navigation.provisionalTurns[ordinal - navigation.totalTurns];
        const location = hit
          ? await store.locateViewportSearchHit(hit, request, () =>
              store.setViewportAnchor(viewportId),
            )
          : provisional?.blockId
            ? { blockId: provisional.blockId, view: 'live' as const }
            : await store.locateViewportOrdinal(ordinal, request, () =>
                store.setViewportAnchor(viewportId),
              );
        if (!request.isCurrent()) return 'cancelled' as const;
        if (location.view === 'historical') {
          if (
            !location.rangeId ||
            !store
              .getViewportSnapshot()
              .ranges.some((item) => item.id === location.rangeId)
          )
            throw new Error('History view expired');
          pinnedPage.current = location.pageId;
          store.setViewportAnchor(viewportId, location.pageId);
          setView({ revision, rangeId: location.rangeId });
        } else {
          pinnedPage.current = undefined;
          store.setViewportAnchor(viewportId);
          setView(undefined);
        }
        setTarget({
          blockId: location.blockId,
          token,
          searchMatch: hit && hit.matchEnd > hit.matchStart ? hit : undefined,
        });
        return true;
      } catch {
        if (!request.isCurrent()) return 'cancelled' as const;
        store.setViewportAnchor(viewportId, pinnedPage.current);
        if (store.getViewportSnapshot().connected) setError(true);
        return false;
      } finally {
        if (
          intent.current === token &&
          store.getViewportSnapshot().revision === revision
        ) {
          if (!request.isCurrent())
            store.setViewportAnchor(viewportId, pinnedPage.current);
          selecting.current = false;
          setLoading(false);
        }
      }
    },
    [
      navigation.provisionalTurns,
      navigation.totalTurns,
      state.revision,
      store,
      viewportId,
    ],
  );

  const continueLive = useCallback(
    (
      blockId?: string,
      searchMatch?: ConversationSearchMatch,
      passive = false,
    ) => {
      returnToLive();
      if (blockId)
        setTarget({ blockId, token: intent.current, searchMatch, passive });
    },
    [returnToLive],
  );

  const load = useCallback(
    async (direction: 'older' | 'newer', beforeAdmit?: () => void) => {
      if (loading || boundaryLoading.current || selecting.current || !range)
        return;
      // On short pages, read-ahead can reach the next boundary while the
      // reader still needs the page it would evict. Wait for the next scroll.
      if (
        direction === 'newer' &&
        range.newer.kind === 'loadable' &&
        range.pageIds.length >= WEB_SHELL_HISTORICAL_MAX_PAGES &&
        pinnedPage.current === range.pageIds[0]
      )
        return;
      boundaryLoading.current = true;
      retryAction.current = { direction };
      const token = ++intent.current;
      const liveBoundary = store.captureLiveBoundary();
      const revision = state.revision;
      const isCurrentIntent = () =>
        intent.current === token &&
        store.getViewportSnapshot().revision === revision;
      const request = { isCurrent: isCurrentIntent };
      setLoading(true);
      setError(false);
      try {
        let rangeId = range.id;
        const edge = range[direction];
        if (edge.kind === 'cached') rangeId = edge.rangeId;
        else
          await store.loadViewportBoundary(
            range.id,
            direction,
            request,
            beforeAdmit,
          );
        if (!request.isCurrent()) throw new Error('History view changed');
        const admitted = store
          .getViewportSnapshot()
          .ranges.find((range) => range.id === rangeId);
        if (!admitted) throw new Error('History view expired');
        if (range?.id !== admitted.id) {
          store.setViewportAnchor(
            viewportId,
            direction === 'older'
              ? admitted.pageIds.at(-1)
              : admitted.pageIds[0],
          );
        }
        setView((previous) => ({
          revision,
          rangeId: admitted.id,
          liveBoundary:
            direction === 'newer' && admitted.newer.kind === 'live'
              ? liveBoundary.beforeRecordId
              : previous?.liveBoundary,
        }));
      } catch {
        if (isCurrentIntent()) setError(true);
      } finally {
        if (intent.current === token) {
          boundaryLoading.current = false;
          setLoading(false);
        }
      }
    },
    [loading, range, state.revision, store, viewportId],
  );

  const liveBoundary = store.captureLiveBoundary();
  return {
    navigation,
    store,
    target,
    selectOrdinal,
    selectSearchHit: (hit: ConversationSearchHit, isCurrent?: () => boolean) =>
      selectOrdinal(hit.turnOrdinal, hit, isCurrent),
    cancelSelection,
    continueLive,
    messages: range ? messages : liveMessages,
    blocks: range ? blocks : undefined,
    toolSources,
    historical: !!range,
    viewKey: range
      ? `${state.sessionId ?? ''}:${state.revision}:${range.id}`
      : `${state.sessionId ?? ''}:live`,
    range,
    loading,
    error,
    connected: state.connected,
    canContinueLive:
      !!range &&
      liveBoundary.reachable &&
      !!liveBoundary.beforeRecordId &&
      (store.hasLiveOverlap(range.id) ||
        liveBoundary.beforeRecordId === view?.liveBoundary),
    retry: (beforeAdmit?: () => void) => {
      const action = retryAction.current;
      if (action)
        void ('ordinal' in action
          ? selectOrdinal(action.ordinal, action.hit)
          : load(action.direction, beforeAdmit));
    },
    pin,
    load,
    returnToLive,
  };
}
