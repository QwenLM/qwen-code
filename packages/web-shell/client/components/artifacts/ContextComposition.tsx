/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  formatCompositionTokens,
  searchContextComposition,
  splitHighlightSegments,
  type ContextCompositionAccuracy,
  type ContextCompositionPromptLayerView,
  type ContextCompositionReading,
  type ContextCompositionSource,
  type ContextCompositionStartupItemView,
} from './context-composition-view';
import styles from './ContextComposition.module.css';

interface InFlightDaemonRead {
  getContextComposition: NonNullable<
    DaemonSessionActions['getContextComposition']
  >;
  sessionId: string;
  requestKey: string;
  promise: Promise<ContextCompositionReading>;
}

interface InFlightSourceRead {
  source: ContextCompositionSource;
  sessionId: string;
  requestKey: string;
  abort: AbortController;
  promise: Promise<ContextCompositionReading | null>;
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = splitHighlightSegments(text, query);
  return (
    <>
      {segments.map((seg, index) =>
        seg.match ? (
          <mark key={index} className={styles.highlight}>
            {seg.text}
          </mark>
        ) : (
          <span key={index}>{seg.text}</span>
        ),
      )}
    </>
  );
}

function AccuracyBadge({
  accuracy,
  t,
}: {
  accuracy: ContextCompositionAccuracy;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <span className={styles.badge} data-tone={accuracy}>
      {t(`contextComposition.badge.${accuracy}`)}
    </span>
  );
}

function formatPromptLayerTitle(
  layer: ContextCompositionPromptLayerView,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (layer.sourceKind) {
    case 'builtin_system':
      return t('contextComposition.layer.builtinSystem');
    case 'custom_system':
      return t('contextComposition.layer.customSystem');
    case 'output_style':
      return t('contextComposition.layer.outputStyle', {
        name: layer.meta?.styleName ?? layer.sourceLabel ?? '',
      });
    case 'media_guidance':
      return t('contextComposition.layer.mediaGuidance');
    case 'instruction_files':
      return t('contextComposition.layer.instructionFiles', {
        count: layer.meta?.fileCount ?? layer.meta?.filePaths?.length ?? 0,
      });
    case 'append_system':
      return t('contextComposition.layer.appendSystem');
    case 'auto_memory':
      return t('contextComposition.layer.autoMemory');
    default:
      return layer.sourceLabel ?? layer.id;
  }
}

function formatStartupItemTitle(
  item: ContextCompositionStartupItemView,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (item.sourceKind) {
    case 'environment':
      return t('contextComposition.startup.environment');
    case 'git_snapshot':
      return t('contextComposition.startup.gitSnapshot');
    case 'date_reminder':
      return t('contextComposition.startup.dateReminder');
    case 'mcp_instructions':
      return t('contextComposition.startup.mcpInstructions');
    case 'deferred_tools':
      return t('contextComposition.startup.deferredTools');
    default:
      return t('contextComposition.startup.unknownPrelude');
  }
}

export function ContextComposition({
  sessionId,
  sessionActions,
  source,
  refreshRevision = 0,
}: {
  sessionId: string;
  sessionActions?: DaemonSessionActions;
  /** Backend-neutral composition reader; replaces daemon transport when present. */
  source?: ContextCompositionSource;
  /** Incremented by ContextUsagePanel on manual refresh or compression settle. */
  refreshRevision?: number;
}) {
  const { t } = useI18n();
  const baseId = useId();
  const bodyId = `${baseId}-body`;
  const searchId = `${baseId}-search`;

  const [expanded, setExpanded] = useState(false);
  const [reading, setReading] = useState<ContextCompositionReading | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retryCounter, setRetryCounter] = useState(0);
  const [query, setQuery] = useState('');

  const [openSections, setOpenSections] = useState<{
    systemPrompt: boolean;
    startupContext: boolean;
    compression: boolean;
    turns: boolean;
  }>({
    systemPrompt: true,
    startupContext: false,
    compression: false,
    turns: true,
  });
  const [openStartupIds, setOpenStartupIds] = useState<Record<string, boolean>>(
    {},
  );
  const [openTurns, setOpenTurns] = useState<Record<number, boolean>>({});
  const [showSummaryContent, setShowSummaryContent] = useState(true);

  const mountedRef = useRef(true);
  const loadedKeyRef = useRef<string | null>(null);
  const inFlightDaemonRef = useRef<InFlightDaemonRead | null>(null);
  const inFlightSourceRef = useRef<InFlightSourceRead | null>(null);

  const getContextComposition = sessionActions?.getContextComposition;
  const hasReader = Boolean(source || getContextComposition);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current && inFlightSourceRef.current) {
          inFlightSourceRef.current.abort.abort();
          inFlightSourceRef.current = null;
        }
      });
    };
  }, []);

  // Reset UI and cached reading whenever session changes so cross-session
  // state can never linger across session switches.
  useEffect(() => {
    setReading(null);
    setError(false);
    setLoading(false);
    setQuery('');
    setOpenSections({
      systemPrompt: true,
      startupContext: false,
      compression: false,
      turns: true,
    });
    setOpenStartupIds({});
    setOpenTurns({});
    setShowSummaryContent(true);
    loadedKeyRef.current = null;
    inFlightSourceRef.current?.abort.abort();
    inFlightSourceRef.current = null;
    inFlightDaemonRef.current = null;
  }, [sessionId]);

  // On-demand read: fires ONLY when expanded; never polls.
  useEffect(() => {
    if (!expanded || !hasReader) return;
    const requestKey = `${sessionId}:${refreshRevision}:${retryCounter}`;
    if (loadedKeyRef.current === requestKey) {
      return;
    }

    let active = true;
    setLoading(true);
    setError(false);

    const run = async () => {
      let sourceEntry: InFlightSourceRead | null = null;
      let daemonEntry: InFlightDaemonRead | null = null;
      try {
        let next: ContextCompositionReading | null;
        if (source) {
          const existing = inFlightSourceRef.current;
          sourceEntry =
            existing &&
            existing.source === source &&
            existing.sessionId === sessionId &&
            existing.requestKey === requestKey
              ? existing
              : (() => {
                  const abort = new AbortController();
                  const created: InFlightSourceRead = {
                    source,
                    sessionId,
                    requestKey,
                    abort,
                    promise: source.read({ signal: abort.signal }),
                  };
                  existing?.abort.abort();
                  inFlightSourceRef.current = created;
                  return created;
                })();
          const raw = await sourceEntry.promise;
          next = raw && raw.sessionId === sessionId ? raw : null;
        } else {
          const existing = inFlightDaemonRef.current;
          daemonEntry =
            existing &&
            existing.getContextComposition === getContextComposition &&
            existing.sessionId === sessionId &&
            existing.requestKey === requestKey
              ? existing
              : {
                  getContextComposition: getContextComposition!,
                  sessionId,
                  requestKey,
                  promise: getContextComposition!({ silent: true }),
                };
          inFlightDaemonRef.current = daemonEntry;
          const raw = await daemonEntry.promise;
          next = raw.sessionId === sessionId ? raw : null;
        }
        if (!active) return;
        loadedKeyRef.current = requestKey;
        setReading(next);
        if (next?.composition.compression.isCompressed) {
          setOpenSections((prev) => ({ ...prev, compression: true }));
        }
      } catch {
        if (!active) return;
        setError(true);
      } finally {
        if (sourceEntry && inFlightSourceRef.current === sourceEntry) {
          inFlightSourceRef.current = null;
        }
        if (daemonEntry && inFlightDaemonRef.current === daemonEntry) {
          inFlightDaemonRef.current = null;
        }
        if (active) setLoading(false);
      }
    };

    void run();

    return () => {
      active = false;
    };
  }, [
    expanded,
    hasReader,
    sessionId,
    source,
    getContextComposition,
    refreshRevision,
    retryCounter,
  ]);

  const composition = reading?.composition;

  const search = useMemo(
    () =>
      composition
        ? searchContextComposition(composition, query, {
            formatLayerTitle: (layer) => formatPromptLayerTitle(layer, t),
            formatStartupTitle: (item) => formatStartupItemTitle(item, t),
          })
        : {
            query: '',
            active: false,
            totalMatches: 0,
            matchedPromptLayerIds: new Set<string>(),
            matchedStartupIds: new Set<string>(),
            compressionMatched: false,
            matchedTurnNumbers: new Set<number>(),
          },
    [composition, query, t],
  );

  const visiblePromptLayers = useMemo(() => {
    if (!composition) return [];
    return search.active
      ? composition.systemPrompt.layers.filter((layer) =>
          search.matchedPromptLayerIds.has(layer.id),
        )
      : composition.systemPrompt.layers;
  }, [composition, search]);

  const visibleStartupItems = useMemo(() => {
    if (!composition) return [];
    return search.active
      ? composition.startupContext.items.filter((item) =>
          search.matchedStartupIds.has(item.id),
        )
      : composition.startupContext.items;
  }, [composition, search]);

  const visibleTurns = useMemo(() => {
    if (!composition) return [];
    return search.active
      ? composition.turns.items.filter((turn) =>
          search.matchedTurnNumbers.has(turn.turnNumber),
        )
      : composition.turns.items;
  }, [composition, search]);

  const maxTurnTokens = useMemo(() => {
    if (!composition || composition.turns.items.length === 0) return 1;
    return Math.max(
      1,
      ...composition.turns.items.map((turn) => turn.estimatedTokens),
    );
  }, [composition]);

  const toggleSection = (key: keyof typeof openSections) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const showPromptSection = !search.active || visiblePromptLayers.length > 0;
  const showStartupSection = !search.active || visibleStartupItems.length > 0;
  const showCompressionSection = !search.active || search.compressionMatched;
  const showTurnsSection = !search.active || visibleTurns.length > 0;

  return (
    <section
      className={styles.container}
      aria-label={t('contextComposition.title')}
      data-testid="context-composition"
    >
      <button
        type="button"
        className={styles.rootToggle}
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {expanded ? (
          <ChevronDownIcon className={styles.chevron} size={15} aria-hidden />
        ) : (
          <ChevronRightIcon className={styles.chevron} size={15} aria-hidden />
        )}
        <span className={styles.rootHeading}>
          <span className={styles.rootTitle}>
            {t('contextComposition.title')}
          </span>
          {!expanded && (
            <span className={styles.rootHint}>
              {t('contextComposition.collapsedHint')}
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div id={bodyId} className={styles.body}>
          {!hasReader ? (
            <div className={styles.stateBox}>
              <span>{t('contextComposition.unavailable')}</span>
            </div>
          ) : loading && !composition ? (
            <div className={styles.stateBox} role="status">
              <span>{t('contextComposition.loading')}</span>
            </div>
          ) : error && !composition ? (
            <div className={styles.stateBox} role="alert">
              <span>{t('contextComposition.error')}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRetryCounter((n) => n + 1)}
              >
                {t('contextComposition.retry')}
              </Button>
            </div>
          ) : !composition ? (
            <div className={styles.stateBox}>
              <span>{t('contextComposition.unavailable')}</span>
            </div>
          ) : (
            <>
              {error && (
                <div className={styles.stateBox} role="alert">
                  <span>{t('contextComposition.error')}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setRetryCounter((n) => n + 1)}
                  >
                    {t('contextComposition.retry')}
                  </Button>
                </div>
              )}
              {loading && (
                <div className={styles.stateBox} role="status">
                  <span>{t('contextComposition.loading')}</span>
                </div>
              )}
              <div className={styles.metaHeader}>
                <div className={styles.metaPills}>
                  <AccuracyBadge accuracy={composition.overallAccuracy} t={t} />
                  {composition.lastReportedContextTokens !== undefined && (
                    <span className={styles.badge} data-tone="actual">
                      {t('contextComposition.lastReported', {
                        tokens: formatCompositionTokens(
                          composition.lastReportedContextTokens,
                        ),
                      })}
                    </span>
                  )}
                  {composition.isCompressed && (
                    <span className={styles.badge} data-tone="compressed">
                      {t('contextComposition.badge.compressed')}
                    </span>
                  )}
                </div>
                <span className={styles.noteLine}>
                  {t('contextComposition.activeContextNote')}
                </span>
                {(composition.redactionStats.internalLayersWithheld > 0 ||
                  composition.redactionStats.hiddenThoughtsOmitted > 0 ||
                  composition.redactionStats.secretsRedactedCount > 0) && (
                  <span className={styles.noteLine}>
                    {t('contextComposition.redactionNotice', {
                      internal:
                        composition.redactionStats.internalLayersWithheld,
                      thoughts:
                        composition.redactionStats.hiddenThoughtsOmitted,
                      secrets: composition.redactionStats.secretsRedactedCount,
                    })}
                  </span>
                )}
              </div>

              <div className={styles.searchWrap} role="search">
                <label htmlFor={searchId} className={styles.srOnly}>
                  {t('contextComposition.searchLabel')}
                </label>
                <div className={styles.searchBar}>
                  <SearchIcon
                    className={styles.searchIcon}
                    size={14}
                    aria-hidden
                  />
                  <input
                    id={searchId}
                    type="search"
                    className={styles.searchInput}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t('contextComposition.searchPlaceholder')}
                  />
                  {query.length > 0 && (
                    <button
                      type="button"
                      className={styles.searchClear}
                      aria-label={t('contextComposition.searchClear')}
                      onClick={() => setQuery('')}
                    >
                      <XIcon size={14} aria-hidden />
                    </button>
                  )}
                </div>
                {search.active && (
                  <div className={styles.searchStatus} aria-live="polite">
                    {search.totalMatches > 0
                      ? t('contextComposition.searchMatches', {
                          count: search.totalMatches,
                        })
                      : t('contextComposition.searchEmpty')}
                  </div>
                )}
              </div>

              {showPromptSection && (
                <div className={styles.section}>
                  <button
                    type="button"
                    className={styles.sectionToggle}
                    aria-expanded={search.active || openSections.systemPrompt}
                    aria-controls={`${baseId}-prompt`}
                    onClick={() => toggleSection('systemPrompt')}
                  >
                    <span className={styles.sectionTitleGroup}>
                      {search.active || openSections.systemPrompt ? (
                        <ChevronDownIcon size={14} aria-hidden />
                      ) : (
                        <ChevronRightIcon size={14} aria-hidden />
                      )}
                      <span>
                        {t('contextComposition.section.systemPrompt')}
                      </span>
                    </span>
                    <span className={styles.sectionMeta}>
                      <span>
                        ~
                        {formatCompositionTokens(
                          composition.systemPrompt.estimatedTokens,
                        )}
                      </span>
                      <AccuracyBadge
                        accuracy={composition.systemPrompt.accuracy}
                        t={t}
                      />
                    </span>
                  </button>
                  {(search.active || openSections.systemPrompt) && (
                    <div id={`${baseId}-prompt`} className={styles.sectionBody}>
                      {visiblePromptLayers.map((layer) => {
                        const title = formatPromptLayerTitle(layer, t);
                        return (
                          <div key={layer.id} className={styles.layerRow}>
                            <div className={styles.layerHeader}>
                              <span className={styles.layerName}>
                                <HighlightedText
                                  text={title}
                                  query={search.query}
                                />
                              </span>
                              <span className={styles.layerTokens}>
                                ~
                                {formatCompositionTokens(layer.estimatedTokens)}
                              </span>
                            </div>
                            <div className={styles.layerTags}>
                              <span className={styles.badge}>
                                {t(
                                  `contextComposition.tier.${layer.cacheTier}`,
                                )}
                              </span>
                              <span className={styles.badge}>
                                {layer.visibility === 'user_visible'
                                  ? t('contextComposition.badge.userVisible')
                                  : t('contextComposition.badge.metadataOnly')}
                              </span>
                              {layer.meta?.sandboxActive && (
                                <span className={styles.badge}>
                                  {t('contextComposition.layer.sandboxFlag')}
                                </span>
                              )}
                            </div>
                            {layer.meta?.styleDescription && (
                              <span className={styles.noteLine}>
                                <HighlightedText
                                  text={layer.meta.styleDescription}
                                  query={search.query}
                                />
                              </span>
                            )}
                            {layer.meta?.filePaths &&
                              layer.meta.filePaths.length > 0 && (
                                <div className={styles.fileList}>
                                  {layer.meta.filePaths.map((filePath) => (
                                    <span
                                      key={filePath}
                                      className={styles.chip}
                                    >
                                      <HighlightedText
                                        text={filePath}
                                        query={search.query}
                                      />
                                    </span>
                                  ))}
                                </div>
                              )}
                            {layer.visibility === 'metadata_only' &&
                              layer.sourceKind !== 'instruction_files' && (
                                <span className={styles.noteLine}>
                                  {t(
                                    'contextComposition.layer.internalWithheld',
                                  )}
                                </span>
                              )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {showStartupSection && (
                <div className={styles.section}>
                  <button
                    type="button"
                    className={styles.sectionToggle}
                    aria-expanded={search.active || openSections.startupContext}
                    aria-controls={`${baseId}-startup`}
                    onClick={() => toggleSection('startupContext')}
                  >
                    <span className={styles.sectionTitleGroup}>
                      {search.active || openSections.startupContext ? (
                        <ChevronDownIcon size={14} aria-hidden />
                      ) : (
                        <ChevronRightIcon size={14} aria-hidden />
                      )}
                      <span>
                        {t('contextComposition.section.startupContext')}
                      </span>
                    </span>
                    <span className={styles.sectionMeta}>
                      <span>
                        ~
                        {formatCompositionTokens(
                          composition.startupContext.estimatedTokens,
                        )}
                      </span>
                      <AccuracyBadge
                        accuracy={composition.startupContext.accuracy}
                        t={t}
                      />
                    </span>
                  </button>
                  {(search.active || openSections.startupContext) && (
                    <div
                      id={`${baseId}-startup`}
                      className={styles.sectionBody}
                    >
                      {composition.startupContext.skipped ? (
                        <span className={styles.noteLine}>
                          {t('contextComposition.startup.skipped')}
                        </span>
                      ) : visibleStartupItems.length === 0 ? (
                        <span className={styles.noteLine}>
                          {t('contextComposition.startup.empty')}
                        </span>
                      ) : (
                        visibleStartupItems.map((item) => {
                          const title = formatStartupItemTitle(item, t);
                          const hasContent =
                            item.visibility === 'user_visible' &&
                            Boolean(item.content);
                          const isItemOpen =
                            search.active || Boolean(openStartupIds[item.id]);
                          return (
                            <div key={item.id} className={styles.itemCard}>
                              {hasContent ? (
                                <button
                                  type="button"
                                  className={styles.itemToggle}
                                  aria-expanded={isItemOpen}
                                  aria-controls={`${baseId}-${item.id}`}
                                  onClick={() =>
                                    setOpenStartupIds((prev) => ({
                                      ...prev,
                                      [item.id]: !prev[item.id],
                                    }))
                                  }
                                >
                                  <span className={styles.sectionTitleGroup}>
                                    {isItemOpen ? (
                                      <ChevronDownIcon size={13} aria-hidden />
                                    ) : (
                                      <ChevronRightIcon size={13} aria-hidden />
                                    )}
                                    <span className={styles.layerName}>
                                      <HighlightedText
                                        text={title}
                                        query={search.query}
                                      />
                                    </span>
                                  </span>
                                  <span className={styles.sectionMeta}>
                                    <span>
                                      ~
                                      {formatCompositionTokens(
                                        item.estimatedTokens,
                                      )}
                                    </span>
                                    <span className={styles.badge}>
                                      {t(
                                        'contextComposition.badge.userVisible',
                                      )}
                                    </span>
                                  </span>
                                </button>
                              ) : (
                                <div className={styles.layerHeader}>
                                  <span className={styles.layerName}>
                                    <HighlightedText
                                      text={title}
                                      query={search.query}
                                    />
                                  </span>
                                  <span className={styles.sectionMeta}>
                                    <span>
                                      ~
                                      {formatCompositionTokens(
                                        item.estimatedTokens,
                                      )}
                                    </span>
                                    <span className={styles.badge}>
                                      {t(
                                        'contextComposition.badge.metadataOnly',
                                      )}
                                    </span>
                                  </span>
                                </div>
                              )}
                              {item.meta?.serverNames &&
                                item.meta.serverNames.length > 0 && (
                                  <span className={styles.noteLine}>
                                    <HighlightedText
                                      text={t(
                                        'contextComposition.startup.mcpServers',
                                        {
                                          names:
                                            item.meta.serverNames.join(', '),
                                        },
                                      )}
                                      query={search.query}
                                    />
                                  </span>
                                )}
                              {item.meta?.toolCount !== undefined && (
                                <span className={styles.noteLine}>
                                  {t(
                                    'contextComposition.startup.deferredToolsCount',
                                    { count: item.meta.toolCount },
                                  )}
                                </span>
                              )}
                              {hasContent && isItemOpen && (
                                <div id={`${baseId}-${item.id}`}>
                                  <pre className={styles.preBlock}>
                                    <HighlightedText
                                      text={item.content!}
                                      query={search.query}
                                    />
                                  </pre>
                                  {item.contentTruncated && (
                                    <span className={styles.noteLine}>
                                      {t('contextComposition.truncated')}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              )}

              {showCompressionSection && (
                <div className={styles.section}>
                  <button
                    type="button"
                    className={styles.sectionToggle}
                    aria-expanded={search.active || openSections.compression}
                    aria-controls={`${baseId}-compression`}
                    onClick={() => toggleSection('compression')}
                  >
                    <span className={styles.sectionTitleGroup}>
                      {search.active || openSections.compression ? (
                        <ChevronDownIcon size={14} aria-hidden />
                      ) : (
                        <ChevronRightIcon size={14} aria-hidden />
                      )}
                      <span>{t('contextComposition.section.compression')}</span>
                    </span>
                    <span className={styles.sectionMeta}>
                      {composition.compression.isCompressed ? (
                        <>
                          <span>
                            ~
                            {formatCompositionTokens(
                              composition.compression.summaryEstimatedTokens +
                                composition.compression
                                  .attachmentsEstimatedTokens,
                            )}
                          </span>
                          <AccuracyBadge accuracy="compressed" t={t} />
                        </>
                      ) : (
                        <AccuracyBadge
                          accuracy={composition.compression.accuracy}
                          t={t}
                        />
                      )}
                    </span>
                  </button>
                  {(search.active || openSections.compression) && (
                    <div
                      id={`${baseId}-compression`}
                      className={styles.sectionBody}
                    >
                      {!composition.compression.isCompressed ? (
                        <span className={styles.noteLine}>
                          {t('contextComposition.compression.notCompressed')}
                        </span>
                      ) : (
                        <>
                          <div className={styles.layerTags}>
                            <span className={styles.badge}>
                              {t(
                                'contextComposition.compression.summaryTokens',
                                {
                                  tokens: formatCompositionTokens(
                                    composition.compression
                                      .summaryEstimatedTokens,
                                  ),
                                },
                              )}
                            </span>
                            {composition.compression.restoredAttachmentCount >
                              0 && (
                              <span className={styles.badge}>
                                {t(
                                  'contextComposition.compression.attachmentsTokens',
                                  {
                                    count:
                                      composition.compression
                                        .restoredAttachmentCount,
                                    tokens: formatCompositionTokens(
                                      composition.compression
                                        .attachmentsEstimatedTokens,
                                    ),
                                  },
                                )}
                              </span>
                            )}
                            {composition.compression.compressionCount !==
                              undefined && (
                              <span className={styles.badge}>
                                {t('contextComposition.compression.count', {
                                  count:
                                    composition.compression.compressionCount,
                                })}
                              </span>
                            )}
                            {composition.compression.lastCompression
                              ?.originalTokenCount !== undefined &&
                              composition.compression.lastCompression
                                ?.newTokenCount !== undefined && (
                                <span
                                  className={styles.badge}
                                  data-tone={
                                    composition.compression.lastCompression
                                      .accuracy
                                  }
                                >
                                  {t(
                                    'contextComposition.compression.reduction',
                                    {
                                      before: formatCompositionTokens(
                                        composition.compression.lastCompression
                                          .originalTokenCount,
                                      ),
                                      after: formatCompositionTokens(
                                        composition.compression.lastCompression
                                          .newTokenCount,
                                      ),
                                    },
                                  )}
                                </span>
                              )}
                          </div>
                          {composition.compression.hasRetainedTail && (
                            <span className={styles.noteLine}>
                              {t('contextComposition.compression.retainedTail')}
                            </span>
                          )}
                          <span className={styles.noteLine}>
                            {t(
                              'contextComposition.compression.analysisExcluded',
                            )}
                          </span>
                          {composition.compression.summaryContent ? (
                            <>
                              <button
                                type="button"
                                className={styles.itemToggle}
                                aria-expanded={
                                  search.active || showSummaryContent
                                }
                                aria-controls={`${baseId}-summary-text`}
                                onClick={() =>
                                  setShowSummaryContent((prev) => !prev)
                                }
                              >
                                <span className={styles.sectionTitleGroup}>
                                  {search.active || showSummaryContent ? (
                                    <ChevronDownIcon size={13} aria-hidden />
                                  ) : (
                                    <ChevronRightIcon size={13} aria-hidden />
                                  )}
                                  <span>
                                    {search.active || showSummaryContent
                                      ? t('contextComposition.hideContent')
                                      : t('contextComposition.showContent')}
                                  </span>
                                </span>
                              </button>
                              {(search.active || showSummaryContent) && (
                                <div id={`${baseId}-summary-text`}>
                                  <pre className={styles.preBlock}>
                                    <HighlightedText
                                      text={
                                        composition.compression.summaryContent
                                      }
                                      query={search.query}
                                    />
                                  </pre>
                                  {composition.compression.summaryTruncated && (
                                    <span className={styles.noteLine}>
                                      {t('contextComposition.truncated')}
                                    </span>
                                  )}
                                </div>
                              )}
                            </>
                          ) : (
                            <span className={styles.noteLine}>
                              {t(
                                'contextComposition.compression.noVisibleSummary',
                              )}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {showTurnsSection && (
                <div className={styles.section}>
                  <button
                    type="button"
                    className={styles.sectionToggle}
                    aria-expanded={search.active || openSections.turns}
                    aria-controls={`${baseId}-turns`}
                    onClick={() => toggleSection('turns')}
                  >
                    <span className={styles.sectionTitleGroup}>
                      {search.active || openSections.turns ? (
                        <ChevronDownIcon size={14} aria-hidden />
                      ) : (
                        <ChevronRightIcon size={14} aria-hidden />
                      )}
                      <span>{t('contextComposition.section.turns')}</span>
                    </span>
                    <span className={styles.sectionMeta}>
                      <span>
                        {t('contextComposition.turns.count', {
                          count: composition.turns.totalTurns,
                        })}
                      </span>
                      <span>
                        ~
                        {formatCompositionTokens(
                          composition.turns.estimatedTokens,
                        )}
                      </span>
                      <AccuracyBadge
                        accuracy={composition.turns.accuracy}
                        t={t}
                      />
                    </span>
                  </button>
                  {(search.active || openSections.turns) && (
                    <div id={`${baseId}-turns`} className={styles.sectionBody}>
                      {composition.turns.truncated && (
                        <span className={styles.noteLine}>
                          {t('contextComposition.turns.truncatedNotice', {
                            shown: composition.turns.items.length,
                            total: composition.turns.totalTurns,
                            omitted: composition.turns.omittedEarlierTurns,
                          })}
                        </span>
                      )}
                      {visibleTurns.length === 0 ? (
                        <span className={styles.noteLine}>
                          {t('contextComposition.turns.empty')}
                        </span>
                      ) : (
                        visibleTurns.map((turn) => {
                          const isTurnOpen =
                            search.active ||
                            Boolean(openTurns[turn.turnNumber]);
                          const barWidth = Math.max(
                            4,
                            Math.round(
                              (turn.estimatedTokens / maxTurnTokens) * 100,
                            ),
                          );
                          const toolsTotal =
                            turn.breakdown.toolCallTokens +
                            turn.breakdown.toolResultTokens;
                          const snippet =
                            turn.userPreview ?? turn.assistantPreview;
                          return (
                            <div
                              key={turn.turnNumber}
                              className={styles.itemCard}
                            >
                              <button
                                type="button"
                                className={styles.turnToggle}
                                aria-expanded={isTurnOpen}
                                aria-controls={`${baseId}-turn-${turn.turnNumber}`}
                                onClick={() =>
                                  setOpenTurns((prev) => ({
                                    ...prev,
                                    [turn.turnNumber]: !prev[turn.turnNumber],
                                  }))
                                }
                              >
                                <span className={styles.turnHeaderLeft}>
                                  {isTurnOpen ? (
                                    <ChevronDownIcon size={13} aria-hidden />
                                  ) : (
                                    <ChevronRightIcon size={13} aria-hidden />
                                  )}
                                  <span className={styles.turnLabel}>
                                    {t('contextComposition.turns.turnLabel', {
                                      num: turn.turnNumber,
                                    })}
                                  </span>
                                  {snippet && !isTurnOpen && (
                                    <span className={styles.turnSnippet}>
                                      {snippet}
                                    </span>
                                  )}
                                </span>
                                <span className={styles.sectionMeta}>
                                  <span>
                                    ~
                                    {formatCompositionTokens(
                                      turn.estimatedTokens,
                                    )}
                                  </span>
                                  <AccuracyBadge
                                    accuracy={turn.accuracy}
                                    t={t}
                                  />
                                </span>
                              </button>
                              <div
                                className={styles.turnBarTrack}
                                aria-hidden="true"
                              >
                                <span
                                  className={styles.turnBarFill}
                                  style={{ width: `${barWidth}%` }}
                                />
                              </div>
                              <div className={styles.layerTags}>
                                <span className={styles.noteLine}>
                                  {t('contextComposition.turns.breakdown', {
                                    user: formatCompositionTokens(
                                      turn.breakdown.userTokens,
                                    ),
                                    assistant: formatCompositionTokens(
                                      turn.breakdown.assistantTokens,
                                    ),
                                    tools: formatCompositionTokens(toolsTotal),
                                  })}
                                </span>
                                {turn.breakdown.mediaTokens > 0 && (
                                  <span className={styles.badge}>
                                    {t('contextComposition.turns.mediaTag', {
                                      tokens: formatCompositionTokens(
                                        turn.breakdown.mediaTokens,
                                      ),
                                    })}
                                  </span>
                                )}
                                {turn.toolCallCount > 0 && (
                                  <span className={styles.badge}>
                                    {t('contextComposition.turns.toolsTag', {
                                      count: turn.toolCallCount,
                                    })}
                                  </span>
                                )}
                                {turn.hasCompactedContent && (
                                  <span
                                    className={styles.badge}
                                    data-tone="compressed"
                                  >
                                    {t(
                                      'contextComposition.turns.microcompacted',
                                    )}
                                  </span>
                                )}
                                {turn.hiddenThoughtPartCount > 0 && (
                                  <span className={styles.badge}>
                                    {t(
                                      'contextComposition.turns.hiddenThoughts',
                                      { count: turn.hiddenThoughtPartCount },
                                    )}
                                  </span>
                                )}
                              </div>
                              {isTurnOpen && (
                                <div
                                  id={`${baseId}-turn-${turn.turnNumber}`}
                                  className={styles.turnDetails}
                                >
                                  {turn.toolNames.length > 0 && (
                                    <div className={styles.fileList}>
                                      {turn.toolNames.map((toolName) => (
                                        <span
                                          key={toolName}
                                          className={styles.chip}
                                        >
                                          <HighlightedText
                                            text={toolName}
                                            query={search.query}
                                          />
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  {turn.userPreview && (
                                    <>
                                      <span className={styles.previewLabel}>
                                        {t(
                                          'contextComposition.turns.userHeading',
                                        )}
                                      </span>
                                      <pre className={styles.preBlock}>
                                        <HighlightedText
                                          text={turn.userPreview}
                                          query={search.query}
                                        />
                                      </pre>
                                      {turn.userPreviewTruncated && (
                                        <span className={styles.noteLine}>
                                          {t('contextComposition.truncated')}
                                        </span>
                                      )}
                                    </>
                                  )}
                                  {turn.assistantPreview && (
                                    <>
                                      <span className={styles.previewLabel}>
                                        {t(
                                          'contextComposition.turns.assistantHeading',
                                        )}
                                      </span>
                                      <pre className={styles.preBlock}>
                                        <HighlightedText
                                          text={turn.assistantPreview}
                                          query={search.query}
                                        />
                                      </pre>
                                      {turn.assistantPreviewTruncated && (
                                        <span className={styles.noteLine}>
                                          {t('contextComposition.truncated')}
                                        </span>
                                      )}
                                    </>
                                  )}
                                  {!turn.userPreview &&
                                    !turn.assistantPreview && (
                                      <span className={styles.noteLine}>
                                        {t(
                                          'contextComposition.turns.noVisiblePreview',
                                        )}
                                      </span>
                                    )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
