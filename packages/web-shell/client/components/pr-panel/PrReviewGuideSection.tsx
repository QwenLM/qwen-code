/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Loader2Icon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  SparklesIcon,
} from 'lucide-react';
import {
  fetchWorkspaceGitHubPrReviewGuide,
  generateWorkspaceGitHubPrReviewGuide,
  type DaemonGitHubPrReviewGuideFileStatus,
  type DaemonGitHubPrReviewGuideLookCloselyKind,
  type DaemonGitHubPrReviewGuideResponse,
  type DaemonGitHubPrReviewGuideStop,
  type DaemonWorkspacePrReviewGuideFetchOptions,
  type DaemonWorkspacePrReviewGuideGenerateOptions,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatPrReviewGuideStopForChat } from './pr-add-to-chat';
import styles from './PrReviewGuideSection.module.css';

export interface PrReviewGuideSectionProps {
  workspaceCwd: string;
  prNumber: number;
  prUrl?: string;
  repo?: string;
  currentHeadSha?: string;
  supported: boolean;
  hidden?: boolean;
  refreshSeq?: number;
  onOpenFileDiff: (filePath: string) => void;
  onAddToChatText?: (text: string) => void;
  fetchGuide?: (
    options?: DaemonWorkspacePrReviewGuideFetchOptions,
  ) => Promise<DaemonGitHubPrReviewGuideResponse>;
  generateGuide?: (
    options?: DaemonWorkspacePrReviewGuideGenerateOptions,
  ) => Promise<DaemonGitHubPrReviewGuideResponse>;
}

const STATUS_BADGE: Record<
  DaemonGitHubPrReviewGuideFileStatus,
  { letter: string; className: string }
> = {
  added: { letter: 'A', className: styles.statusAdded },
  removed: { letter: 'D', className: styles.statusRemoved },
  modified: { letter: 'M', className: styles.statusModified },
  renamed: { letter: 'R', className: styles.statusRenamed },
  copied: { letter: 'C', className: styles.statusAdded },
  changed: { letter: 'M', className: styles.statusModified },
};

const LOOK_CLOSELY_KEYS: Record<
  DaemonGitHubPrReviewGuideLookCloselyKind,
  string
> = {
  risk: 'prPanel.guide.lookCloselyKind.risk',
  tradeoff: 'prPanel.guide.lookCloselyKind.tradeoff',
  contract: 'prPanel.guide.lookCloselyKind.contract',
  product: 'prPanel.guide.lookCloselyKind.product',
  accessibility: 'prPanel.guide.lookCloselyKind.accessibility',
};

const MECHANICAL_REASON_KEYS: Record<string, string> = {
  lockfile: 'prPanel.guide.mechanicalReason.lockfile',
  snapshot: 'prPanel.guide.mechanicalReason.snapshot',
  generated: 'prPanel.guide.mechanicalReason.generated',
  rename_only: 'prPanel.guide.mechanicalReason.rename_only',
  mechanical: 'prPanel.guide.mechanicalReason.mechanical',
};

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

function isFallbackGuideStop(stop: DaemonGitHubPrReviewGuideStop): boolean {
  return /^other-changes(?:-\d+)?$/.test(stop.id);
}

export function PrReviewGuideSection({
  workspaceCwd,
  prNumber,
  prUrl,
  repo,
  currentHeadSha,
  supported,
  hidden = false,
  refreshSeq = 0,
  onOpenFileDiff,
  onAddToChatText,
  fetchGuide: fetchGuideOverride,
  generateGuide: generateGuideOverride,
}: PrReviewGuideSectionProps) {
  const { t } = useI18n();
  const { client } = useWorkspace();

  const [response, setResponse] =
    useState<DaemonGitHubPrReviewGuideResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorSource, setErrorSource] = useState<'load' | 'generate'>('load');
  const [lastGenerateForce, setLastGenerateForce] = useState(false);
  const [activeStopIndex, setActiveStopIndex] = useState(0);
  const [stopListOpen, setStopListOpen] = useState(false);
  const [mechanicalOpen, setMechanicalOpen] = useState(false);
  const [propHeadOverride, setPropHeadOverride] = useState<string | null>(null);

  const genRef = useRef(0);
  const aliveRef = useRef(true);
  const identityRef = useRef('');
  const generatingRef = useRef(false);
  const readAbortRef = useRef<AbortController | null>(null);
  const postAbortRef = useRef<AbortController | null>(null);
  const responseRef = useRef(response);
  responseRef.current = response;
  const prevPropHeadRef = useRef(currentHeadSha);
  const headShaRef = useRef(currentHeadSha);
  headShaRef.current = currentHeadSha;
  const clientRef = useRef(client);
  clientRef.current = client;
  const fetchGuideRef = useRef(fetchGuideOverride);
  fetchGuideRef.current = fetchGuideOverride;
  const generateGuideRef = useRef(generateGuideOverride);
  generateGuideRef.current = generateGuideOverride;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      readAbortRef.current?.abort();
      postAbortRef.current?.abort();
    };
  }, []);

  const loadCachedGuide = useCallback(
    async function readGuide(headHint?: string) {
      if (!supported) return;
      // Ignore cache refreshes while a generate POST is in flight so the POST
      // retains ownership of response/loading cleanup and never sticks in flight.
      if (generatingRef.current) return;
      readAbortRef.current?.abort();
      const controller = new AbortController();
      readAbortRef.current = controller;
      const gen = ++genRef.current;
      const requestHeadSha = headShaRef.current;
      setLoading(true);
      setError(null);

      const opts: DaemonWorkspacePrReviewGuideFetchOptions = {
        ...(repo ? { repo } : {}),
        ...(headHint ? { headSha: headHint } : {}),
        signal: controller.signal,
      };

      try {
        const customFetch = fetchGuideRef.current;
        const res = customFetch
          ? await customFetch(opts)
          : await fetchWorkspaceGitHubPrReviewGuide(
              clientRef.current,
              workspaceCwd,
              prNumber,
              opts,
            );
        if (
          controller.signal.aborted ||
          genRef.current !== gen ||
          !aliveRef.current
        ) {
          return;
        }
        const latestHeadSha = headShaRef.current;
        const responseHeadSha = res.currentHeadSha ?? res.guide?.headSha;
        if (
          latestHeadSha &&
          latestHeadSha !== requestHeadSha &&
          responseHeadSha &&
          responseHeadSha !== latestHeadSha
        ) {
          // The first decision may itself be cached. On conflict, omit the
          // hint so the daemon resolves the live head instead of reading by SHA.
          void readGuide(requestHeadSha ? latestHeadSha : undefined);
          return;
        }
        const previousGuide = responseRef.current?.guide;
        const nextGuide = res.guide;
        const sameGuide = Boolean(
          previousGuide &&
            nextGuide &&
            previousGuide.headSha === nextGuide.headSha &&
            previousGuide.generatedAt === nextGuide.generatedAt,
        );
        setResponse(res);
        setPropHeadOverride(null);
        if (!sameGuide) {
          setActiveStopIndex(0);
          setStopListOpen(false);
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          genRef.current !== gen ||
          !aliveRef.current
        ) {
          return;
        }
        setErrorSource('load');
        setError(extractErrorMessage(err, tRef.current('prPanel.guide.error')));
      } finally {
        if (genRef.current === gen && aliveRef.current) {
          setLoading(false);
        }
      }
    },
    [prNumber, repo, supported, workspaceCwd],
  );

  const handleGenerate = useCallback(
    async (force = false) => {
      if (!supported || generatingRef.current) return;
      generatingRef.current = true;
      readAbortRef.current?.abort();
      postAbortRef.current?.abort();
      const controller = new AbortController();
      postAbortRef.current = controller;
      const gen = ++genRef.current;
      const requestHeadSha = headShaRef.current;
      setLoading(false);
      setGenerating(true);
      setLastGenerateForce(force);
      setError(null);
      let recheckHead = false;

      const opts: DaemonWorkspacePrReviewGuideGenerateOptions = {
        ...(repo ? { repo } : {}),
        ...(force ? { force: true } : {}),
        signal: controller.signal,
      };

      try {
        const customGenerate = generateGuideRef.current;
        const res = customGenerate
          ? await customGenerate(opts)
          : await generateWorkspaceGitHubPrReviewGuide(
              clientRef.current,
              workspaceCwd,
              prNumber,
              opts,
            );
        if (
          controller.signal.aborted ||
          genRef.current !== gen ||
          !aliveRef.current
        ) {
          return;
        }
        const latestHeadSha = headShaRef.current;
        const responseHeadSha = res.currentHeadSha ?? res.guide?.headSha;
        const conflictingHead =
          latestHeadSha &&
          latestHeadSha !== requestHeadSha &&
          responseHeadSha &&
          responseHeadSha !== latestHeadSha
            ? latestHeadSha
            : null;
        recheckHead = !requestHeadSha && !!conflictingHead;
        setResponse(res);
        setPropHeadOverride(recheckHead ? null : conflictingHead);
        setActiveStopIndex(0);
        setStopListOpen(false);
      } catch (err) {
        if (
          controller.signal.aborted ||
          genRef.current !== gen ||
          !aliveRef.current
        ) {
          return;
        }
        setErrorSource('generate');
        setError(extractErrorMessage(err, tRef.current('prPanel.guide.error')));
      } finally {
        if (genRef.current === gen && aliveRef.current) {
          generatingRef.current = false;
          setGenerating(false);
          if (recheckHead) void loadCachedGuide();
        }
      }
    },
    [loadCachedGuide, prNumber, repo, supported, workspaceCwd],
  );

  // Reset local state only when the PR identity changes; an explicit refresh
  // (`refreshSeq`) keeps the current guide visible while re-checking cache.
  useEffect(() => {
    const nextIdentity = `${workspaceCwd}\0${prNumber}\0${repo ?? ''}`;
    const identityChanged = identityRef.current !== nextIdentity;
    identityRef.current = nextIdentity;
    readAbortRef.current?.abort();
    if (identityChanged) {
      prevPropHeadRef.current = headShaRef.current;
      postAbortRef.current?.abort();
      generatingRef.current = false;
      setGenerating(false);
      setLoading(false);
      setResponse(null);
      setPropHeadOverride(null);
      setError(null);
      setActiveStopIndex(0);
      setStopListOpen(false);
      setMechanicalOpen(false);
    }
    if (supported) {
      const head = headShaRef.current;
      const useHint =
        identityChanged || responseRef.current?.currentHeadSha === head;
      void loadCachedGuide(useHint ? head : undefined);
    }
  }, [loadCachedGuide, prNumber, refreshSeq, repo, supported, workspaceCwd]);

  // Only a change from a known head establishes that the parent advanced.
  useEffect(() => {
    const prev = prevPropHeadRef.current;
    prevPropHeadRef.current = currentHeadSha;
    if (prev === currentHeadSha) return;
    const serverHead =
      responseRef.current?.currentHeadSha ??
      responseRef.current?.guide?.headSha;
    if (currentHeadSha && serverHead) {
      const mismatch = currentHeadSha !== serverHead;
      setPropHeadOverride(mismatch && prev ? currentHeadSha : null);
      if (mismatch) {
        void loadCachedGuide(prev ? currentHeadSha : undefined);
      }
    } else {
      setPropHeadOverride(null);
    }
  }, [currentHeadSha, loadCachedGuide]);

  const guide = response?.guide ?? null;
  const staleByServer = response?.stale === true;
  const staleByPropOverride = Boolean(
    guide && propHeadOverride && guide.headSha !== propHeadOverride,
  );
  const isStale = Boolean(guide && (staleByServer || staleByPropOverride));
  const effectiveHeadSha = staleByPropOverride
    ? propHeadOverride
    : (response?.currentHeadSha ?? propHeadOverride ?? currentHeadSha);
  const stops = guide?.stops ?? [];
  const safeStopIndex =
    stops.length > 0 ? Math.min(activeStopIndex, stops.length - 1) : 0;
  const activeStop: DaemonGitHubPrReviewGuideStop | undefined =
    stops[safeStopIndex];
  const nextStop: DaemonGitHubPrReviewGuideStop | undefined =
    stops[safeStopIndex + 1];

  const stopDisplayTitle = useCallback(
    (stop: DaemonGitHubPrReviewGuideStop): string =>
      isFallbackGuideStop(stop)
        ? tRef.current('prPanel.guide.fallbackStopTitle')
        : stop.title,
    [],
  );
  const stopDisplaySummary = useCallback(
    (stop: DaemonGitHubPrReviewGuideStop): string =>
      isFallbackGuideStop(stop)
        ? tRef.current('prPanel.guide.fallbackStopSummary')
        : stop.summary,
    [],
  );

  const handleAskStop = useCallback(
    (stop: DaemonGitHubPrReviewGuideStop, question?: string) => {
      if (!onAddToChatText) return;
      onAddToChatText(
        formatPrReviewGuideStopForChat({
          prNumber,
          prUrl,
          stopIndex: safeStopIndex,
          stopCount: stops.length,
          title: stopDisplayTitle(stop),
          summary: stopDisplaySummary(stop),
          files: stop.files,
          lookClosely: stop.lookClosely,
          question,
        }),
      );
    },
    [
      onAddToChatText,
      prNumber,
      prUrl,
      safeStopIndex,
      stopDisplaySummary,
      stopDisplayTitle,
      stops.length,
    ],
  );

  const renderReasonLabel = (reason: string): string => {
    const key = MECHANICAL_REASON_KEYS[reason];
    return key ? t(key) : reason;
  };

  return (
    <div
      className={`${styles.section} ${hidden ? styles.sectionHidden : ''}`}
      data-testid="pr-panel-guide-section"
      aria-hidden={hidden || undefined}
    >
      {!supported ? (
        <div className={styles.stateCard} data-testid="pr-guide-unsupported">
          <p className={styles.stateDesc}>{t('prPanel.guide.unsupported')}</p>
        </div>
      ) : loading && !guide ? (
        <div className={styles.inlineStatus} data-testid="pr-guide-loading">
          <Loader2Icon
            size={14}
            className={styles.spinIcon}
            aria-hidden="true"
          />
          <span>{t('prPanel.guide.loading')}</span>
        </div>
      ) : (generating || response?.inFlight) && !guide ? (
        <div className={styles.inlineStatus} data-testid="pr-guide-generating">
          <Loader2Icon
            size={14}
            className={styles.spinIcon}
            aria-hidden="true"
          />
          <span style={{ flex: 1 }}>{t('prPanel.guide.generating')}</span>
          {!generating && response?.inFlight && (
            <button
              type="button"
              className={styles.secondaryBtn}
              data-testid="pr-guide-refresh-status-btn"
              onClick={() => void loadCachedGuide()}
            >
              {t('prPanel.guide.retry')}
            </button>
          )}
        </div>
      ) : error && !guide ? (
        <div className={styles.bannerError} data-testid="pr-guide-error">
          <span className={styles.bannerText}>{error}</span>
          <button
            type="button"
            className={styles.secondaryBtn}
            data-testid="pr-guide-retry-btn"
            onClick={() => {
              if (errorSource === 'generate') {
                void handleGenerate(lastGenerateForce);
              } else {
                void loadCachedGuide();
              }
            }}
          >
            {t('prPanel.guide.retry')}
          </button>
        </div>
      ) : !guide ? (
        <div className={styles.stateCard} data-testid="pr-guide-empty">
          <div className={styles.stateHeader}>
            <SparklesIcon size={15} aria-hidden="true" />
            <span>{t('prPanel.guide.emptyTitle')}</span>
          </div>
          <p className={styles.stateDesc}>{t('prPanel.guide.emptyDesc')}</p>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={generating}
            data-testid="pr-guide-generate-btn"
            onClick={() => void handleGenerate(false)}
          >
            <SparklesIcon size={13} aria-hidden="true" />
            <span>{t('prPanel.guide.generate')}</span>
          </button>
        </div>
      ) : (
        <>
          {isStale && (
            <div
              className={styles.bannerStale}
              data-testid="pr-guide-stale-banner"
            >
              <span className={styles.bannerText}>
                <AlertTriangleIcon size={14} aria-hidden="true" />
                <span>
                  {t('prPanel.guide.staleNotice', {
                    cachedSha: guide.headSha.slice(0, 7),
                    headSha: (effectiveHeadSha ?? '').slice(0, 7),
                  })}
                </span>
              </span>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={generating}
                data-testid="pr-guide-regenerate-btn"
                onClick={() => void handleGenerate(true)}
              >
                <RefreshCwIcon
                  size={12}
                  className={generating ? styles.spinIcon : undefined}
                  aria-hidden="true"
                />
                <span>
                  {generating
                    ? t('prPanel.guide.generating')
                    : t('prPanel.guide.regenerate')}
                </span>
              </button>
            </div>
          )}

          {error && (
            <div className={styles.bannerError} data-testid="pr-guide-error">
              <span className={styles.bannerText}>{error}</span>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={generating}
                data-testid="pr-guide-retry-btn"
                onClick={() => {
                  if (errorSource === 'generate') {
                    void handleGenerate(lastGenerateForce);
                  } else {
                    void loadCachedGuide();
                  }
                }}
              >
                {t('prPanel.guide.retry')}
              </button>
            </div>
          )}

          <div className={styles.overviewCard} data-testid="pr-guide-overview">
            <p className={styles.overviewSummary}>{guide.summary}</p>
            <div className={styles.overviewMeta}>
              <span>
                {t('prPanel.guide.metaStats', {
                  stops: stops.length,
                  files: guide.totalFiles,
                })}
              </span>
              {!isStale && (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={generating}
                  data-testid="pr-guide-regenerate-btn"
                  onClick={() => void handleGenerate(true)}
                >
                  <RefreshCwIcon
                    size={12}
                    className={generating ? styles.spinIcon : undefined}
                    aria-hidden="true"
                  />
                  <span>
                    {generating
                      ? t('prPanel.guide.generating')
                      : t('prPanel.guide.regenerate')}
                  </span>
                </button>
              )}
            </div>
          </div>

          {stops.length > 0 && activeStop ? (
            <>
              <div className={styles.stopNavBar}>
                <button
                  type="button"
                  className={styles.stopProgressBtn}
                  aria-expanded={stopListOpen}
                  aria-label={t('prPanel.guide.toggleStopsList')}
                  data-testid="pr-guide-stop-list-toggle"
                  onClick={() => setStopListOpen((open) => !open)}
                >
                  <span>
                    {t('prPanel.guide.stopProgress', {
                      current: safeStopIndex + 1,
                      total: stops.length,
                    })}
                  </span>
                  <ChevronDownIcon size={13} aria-hidden="true" />
                </button>
                <div className={styles.stopNavArrows}>
                  <button
                    type="button"
                    className={styles.navIconBtn}
                    disabled={safeStopIndex <= 0}
                    aria-label={t('prPanel.guide.prevStop')}
                    data-testid="pr-guide-prev-stop"
                    onClick={() =>
                      setActiveStopIndex((idx) => Math.max(0, idx - 1))
                    }
                  >
                    <ChevronLeftIcon size={14} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={styles.navIconBtn}
                    disabled={safeStopIndex >= stops.length - 1}
                    aria-label={t('prPanel.guide.nextStop')}
                    data-testid="pr-guide-next-stop"
                    onClick={() =>
                      setActiveStopIndex((idx) =>
                        Math.min(stops.length - 1, idx + 1),
                      )
                    }
                  >
                    <ChevronRightIcon size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {stopListOpen && (
                <div
                  className={styles.stopList}
                  data-testid="pr-guide-stop-list"
                >
                  {stops.map((stop, idx) => (
                    <button
                      key={stop.id}
                      type="button"
                      className={`${styles.stopListItem} ${idx === safeStopIndex ? styles.stopListItemActive : ''}`}
                      data-testid={`pr-guide-stop-nav-${idx}`}
                      onClick={() => {
                        setActiveStopIndex(idx);
                        setStopListOpen(false);
                      }}
                    >
                      <span className={styles.stopListItemTitle}>
                        <span className={styles.stopIndexBadge}>{idx + 1}</span>
                        <span>{stopDisplayTitle(stop)}</span>
                      </span>
                      {stop.lookClosely && (
                        <AlertTriangleIcon size={12} aria-hidden="true" />
                      )}
                    </button>
                  ))}
                </div>
              )}

              <article
                className={styles.stopCard}
                data-testid="pr-guide-active-stop"
              >
                <h3 className={styles.stopTitle}>
                  {stopDisplayTitle(activeStop)}
                </h3>
                {stopDisplaySummary(activeStop) && (
                  <p className={styles.stopSummary}>
                    {stopDisplaySummary(activeStop)}
                  </p>
                )}

                {activeStop.lookClosely && (
                  <div
                    className={styles.lookCloselyBox}
                    data-testid="pr-guide-look-closely"
                  >
                    <div className={styles.lookCloselyHeader}>
                      <AlertTriangleIcon size={13} aria-hidden="true" />
                      <span>{t('prPanel.guide.lookClosely')}</span>
                      <span className={styles.lookCloselyKind}>
                        {t(LOOK_CLOSELY_KEYS[activeStop.lookClosely.kind])}
                      </span>
                    </div>
                    <p className={styles.lookCloselyNote}>
                      {activeStop.lookClosely.note}
                    </p>
                  </div>
                )}

                {activeStop.changes.length > 0 && (
                  <div className={styles.subSection}>
                    <span className={styles.subHeading}>
                      {t('prPanel.guide.changesHeading')}
                    </span>
                    <ul className={styles.changesList}>
                      {activeStop.changes.map((change, idx) => (
                        <li key={idx}>{change}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className={styles.subSection}>
                  <span className={styles.subHeading}>
                    {t('prPanel.guide.filesHeading')}
                  </span>
                  <div className={styles.fileList}>
                    {activeStop.files.map((file) => {
                      const badge = STATUS_BADGE[file.status];
                      return (
                        <button
                          key={file.path}
                          type="button"
                          className={styles.fileBtn}
                          aria-label={t('prPanel.guide.openFileDiffAria', {
                            path: file.path,
                          })}
                          data-testid="pr-guide-file-btn"
                          onClick={() => onOpenFileDiff(file.path)}
                        >
                          <span className={styles.fileMainRow}>
                            <span className={styles.filePathWrap}>
                              <span
                                className={`${styles.statusBadge} ${badge.className}`}
                              >
                                {badge.letter}
                              </span>
                              <span className={styles.filePath}>
                                {file.path}
                              </span>
                            </span>
                            <span className={styles.fileStats}>
                              <span className={styles.statAdd}>
                                +{file.additions}
                              </span>
                              <span className={styles.statDel}>
                                −{file.deletions}
                              </span>
                            </span>
                          </span>
                          {file.note && (
                            <span className={styles.fileNote}>{file.note}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {activeStop.questions &&
                  activeStop.questions.length > 0 &&
                  onAddToChatText && (
                    <div className={styles.subSection}>
                      <span className={styles.subHeading}>
                        {t('prPanel.guide.questionsHeading')}
                      </span>
                      <div className={styles.questionList}>
                        {activeStop.questions.map((question, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className={styles.questionBtn}
                            data-testid="pr-guide-question-btn"
                            onClick={() => handleAskStop(activeStop, question)}
                          >
                            <MessageSquarePlusIcon
                              size={13}
                              aria-hidden="true"
                              style={{ flexShrink: 0, marginTop: 2 }}
                            />
                            <span>{question}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                {(onAddToChatText || nextStop) && (
                  <div className={styles.stopFooter}>
                    {onAddToChatText && (
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        data-testid="pr-guide-ask-stop"
                        onClick={() => handleAskStop(activeStop)}
                      >
                        <MessageSquarePlusIcon size={13} aria-hidden="true" />
                        <span>{t('prPanel.guide.askStop')}</span>
                      </button>
                    )}
                    {nextStop && (
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        data-testid="pr-guide-next-named"
                        onClick={() => setActiveStopIndex(safeStopIndex + 1)}
                      >
                        <span>
                          {t('prPanel.guide.nextStopNamed', {
                            title: nextStop.title,
                          })}
                        </span>
                        <ChevronRightIcon size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
              </article>
            </>
          ) : (
            <div className={styles.stateCard}>
              <p className={styles.stateDesc}>
                {t('prPanel.guide.mechanicalOnly')}
              </p>
            </div>
          )}

          {guide.mechanicalFiles.length > 0 && (
            <div
              className={styles.mechanicalCard}
              data-testid="pr-guide-mechanical"
            >
              <button
                type="button"
                className={styles.mechanicalToggle}
                aria-expanded={mechanicalOpen}
                data-testid="pr-guide-mechanical-toggle"
                onClick={() => setMechanicalOpen((open) => !open)}
              >
                <span>
                  {t('prPanel.guide.mechanicalHeading', {
                    count: guide.mechanicalFiles.length,
                  })}
                </span>
                {mechanicalOpen ? (
                  <ChevronDownIcon size={14} aria-hidden="true" />
                ) : (
                  <ChevronRightIcon size={14} aria-hidden="true" />
                )}
              </button>
              {mechanicalOpen && (
                <div
                  className={styles.fileList}
                  data-testid="pr-guide-mechanical-list"
                >
                  {guide.mechanicalFiles.map((file) => {
                    const badge = STATUS_BADGE[file.status];
                    return (
                      <button
                        key={file.path}
                        type="button"
                        className={styles.fileBtn}
                        aria-label={t('prPanel.guide.openFileDiffAria', {
                          path: file.path,
                        })}
                        data-testid="pr-guide-mechanical-file-btn"
                        onClick={() => onOpenFileDiff(file.path)}
                      >
                        <span className={styles.fileMainRow}>
                          <span className={styles.filePathWrap}>
                            <span
                              className={`${styles.statusBadge} ${badge.className}`}
                            >
                              {badge.letter}
                            </span>
                            <span className={styles.filePath}>{file.path}</span>
                          </span>
                          <span className={styles.reasonBadge}>
                            {renderReasonLabel(file.reason)}
                          </span>
                          <span className={styles.fileStats}>
                            <span className={styles.statAdd}>
                              +{file.additions}
                            </span>
                            <span className={styles.statDel}>
                              −{file.deletions}
                            </span>
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {guide.filesTruncated && (
            <p className={styles.truncatedNote}>
              {t('prPanel.guide.filesTruncated')}
            </p>
          )}
        </>
      )}
    </div>
  );
}
