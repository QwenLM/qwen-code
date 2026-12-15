import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RefreshCwIcon } from 'lucide-react';
import type {
  DaemonContextMemoryDetail,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { isTransientSessionReadError } from '../../utils/sessionErrors';
import { ContextUsageMessage } from '../messages/ContextUsageMessage';
import { ContextRequestInspector } from './ContextRequestInspector';
import { Button } from '../ui/button';
import { ContextCompressionFeedback } from '../ContextCompressionFeedback';
import type {
  ContextCompressionControls,
  ContextUsageControls,
} from '../../hooks/useContextUsageControls';
import { ContextInspectorPreviewDialog } from './ContextInspectorPreviewDialog';
import type {
  ContextInspectorReader,
  ContextInspectorTarget,
} from './contextInspectorTypes';
import type {
  ContextUsageReading,
  ContextUsageSource,
} from './contextUsageView';
import { ContextComposition } from './ContextComposition';
import type { ContextCompositionSource } from './context-composition-view';
import styles from './ContextUsagePanel.module.css';

interface InFlightRead {
  getContextUsage: DaemonSessionActions['getContextUsage'];
  sessionId: string;
  promise: Promise<DaemonSessionContextUsageStatus>;
}

interface InFlightSourceRead {
  source: ContextUsageSource;
  sessionId: string;
  abort: AbortController;
  promise: Promise<ContextUsageReading | null>;
}

interface Samples {
  at: Date;
  model: string;
  windowSize: number;
  totals: number[];
}

function collect(usage: ContextUsageReading['usage']) {
  const {
    modelName: model,
    contextWindowSize: windowSize,
    totalTokens,
  } = usage;
  const at = new Date();
  return (previous?: Samples): Samples | undefined => {
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) return undefined;
    const totals =
      previous?.model === model && previous.windowSize === windowSize
        ? previous.totals
        : [];
    return {
      at,
      model,
      windowSize,
      totals:
        usage.contextWindowKnown === false ||
        !Number.isFinite(windowSize) ||
        windowSize <= 0
          ? []
          : totals.at(-1) === totalTokens
            ? totals
            : [...totals.slice(-11), totalTokens],
    };
  };
}

function trendPoints({ totals, windowSize }: Samples) {
  const max = Math.max(windowSize, ...totals);
  const step = 70 / (totals.length - 1);
  return totals
    .map((total, i) => `${1 + step * i},${19 - (18 * total) / max}`)
    .join(' ');
}

export function ContextUsagePanel({
  sessionActions,
  sessionId,
  controls,
  onOpenMemoryFile,
  source,
  inspectorReader,
  canInspectContextPreview,
  compositionSource,
  notices,
}: {
  sessionActions?: DaemonSessionActions;
  sessionId: string;
  controls?: ContextCompressionControls &
    Partial<Pick<ContextUsageControls, 'sessionId' | 'getContextUsage'>>;
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  /** Backend-neutral reader; replaces the daemon transport when present. */
  source?: ContextUsageSource;
  /** Optional backend-neutral preview reader for P0/P1/P2 inspection. */
  inspectorReader?: ContextInspectorReader;
  /** Whether the active host advertised `session_context_preview`. */
  canInspectContextPreview?: boolean;
  /** Optional backend-neutral composition reader for on-demand inspection. */
  compositionSource?: ContextCompositionSource;
  /** Backend-specific honesty annotations rendered above the reading. */
  notices?: ReactNode;
}) {
  const { t, language } = useI18n();
  const [samples, setSamples] = useState<Samples>();
  const [status, setStatus] = useState<ContextUsageReading | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<false | 'transient' | 'hard'>(false);
  const [compositionRevision, setCompositionRevision] = useState(0);
  const [activeInspectTarget, setActiveInspectTarget] =
    useState<ContextInspectorTarget | null>(null);

  const getContextPreview = sessionActions?.getContextPreview;
  const activeInspectorReader = useMemo<
    ContextInspectorReader | undefined
  >(() => {
    if (inspectorReader) return inspectorReader;
    if (source || !canInspectContextPreview) return undefined;
    if (!getContextPreview) return undefined;
    return {
      readPreview: (request, opts) => getContextPreview(request, opts),
    };
  }, [inspectorReader, source, canInspectContextPreview, getContextPreview]);
  const hasInspectorReader = Boolean(activeInspectorReader);

  useEffect(() => {
    setActiveInspectTarget(null);
  }, [sessionId, hasInspectorReader]);
  const compressionRevision = useRef(0);
  const refreshRef = useRef<(queue?: boolean) => void>(() => {});
  // Outlives the effect closure so a StrictMode-replayed mount reuses the
  // in-flight request instead of issuing a second identical collection.
  const inFlightRef = useRef<InFlightRead | null>(null);
  const inFlightSourceRef = useRef<InFlightSourceRead | null>(null);
  const mountedRef = useRef(true);
  const liveControls = controls?.sessionId === sessionId ? controls : undefined;
  const getContextUsage =
    liveControls?.getContextUsage ?? sessionActions?.getContextUsage;
  const hasReader = Boolean(source || getContextUsage);
  const controlsRef = useRef(liveControls);
  controlsRef.current = liveControls;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const compressionResult = liveControls?.result;
  const [dismissedResult, setDismissedResult] = useState(compressionResult);
  const showCompressionResult = Boolean(
    compressionResult &&
      compressionResult !== dismissedResult &&
      (compressionResult.kind !== 'completed' || !error),
  );

  const compressingSession = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (compressionResult?.kind === 'completed') {
      const completedHere = compressingSession.current === sessionId;
      if (compressionResult.usage.sessionId !== sessionId) return;
      compressionRevision.current++;
      setCompositionRevision((n) => n + 1);
      setStatus(compressionResult.usage);
      // A retained result can restore the display, but has no collection time.
      setSamples(
        completedHere ? collect(compressionResult.usage.usage) : undefined,
      );
      setError(false);
    } else if (
      sourceRef.current &&
      (compressionResult?.kind === 'compressed' ||
        compressionResult?.kind === 'noop')
    ) {
      // Managed compression results carry no usage payload; re-read instead.
      setCompositionRevision((n) => n + 1);
      refreshRef.current(true);
    }
  }, [compressionResult, sessionId]);

  useEffect(() => {
    compressingSession.current = liveControls?.compressing
      ? sessionId
      : undefined;
  }, [sessionId, liveControls?.compressing]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Defer abort by a microtask so React StrictMode's synchronous remount
      // re-arms mountedRef and reuses the single in-flight read, while a real
      // unmount (closing the panel or switching sessions) aborts it.
      queueMicrotask(() => {
        if (!mountedRef.current && inFlightSourceRef.current) {
          inFlightSourceRef.current.abort.abort();
          inFlightSourceRef.current = null;
        }
      });
    };
  }, []);

  useEffect(() => {
    let active = true;
    let pending = false;
    let queued = false;
    setSamples(undefined);
    const previousResult = controlsRef.current?.result;
    setStatus((current) =>
      current?.sessionId === sessionId
        ? current
        : previousResult?.kind === 'completed' &&
            previousResult.usage.sessionId === sessionId
          ? previousResult.usage
          : null,
    );
    setError(false);
    setLoading(hasReader);

    const refresh = async (queueWhenPending = false) => {
      if (!active || !hasReader) return;
      if (pending) {
        // A compression result arrived mid-read: re-run once it settles so its
        // figures are not stale. Manual refresh clicks are not queued.
        if (queueWhenPending) queued = true;
        return;
      }
      pending = true;
      setLoading(true);
      setError(false);
      const revision = compressionRevision.current;
      let entry: InFlightRead | null = null;
      let sourceEntry: InFlightSourceRead | null = null;
      try {
        let snapshot: ContextUsageReading | null;
        if (source) {
          const existing = inFlightSourceRef.current;
          sourceEntry =
            existing &&
            existing.source === source &&
            existing.sessionId === sessionId
              ? existing
              : (() => {
                  const controller = new AbortController();
                  const created: InFlightSourceRead = {
                    source,
                    sessionId,
                    abort: controller,
                    promise: source.read({ signal: controller.signal }),
                  };
                  // Superseding a stale session/source cancels its tenant read.
                  existing?.abort.abort();
                  inFlightSourceRef.current = created;
                  return created;
                })();
          snapshot = await sourceEntry.promise;
        } else {
          const inFlight = inFlightRef.current;
          entry =
            inFlight &&
            inFlight.getContextUsage === getContextUsage &&
            inFlight.sessionId === sessionId
              ? inFlight
              : {
                  getContextUsage: getContextUsage!,
                  sessionId,
                  promise: getContextUsage!({
                    detail: true,
                    silent: true,
                    ...(controlsRef.current?.result
                      ? { syncCounters: true }
                      : {}),
                  }),
                };
          inFlightRef.current = entry;
          const raw = await entry.promise;
          snapshot =
            raw.sessionId === sessionId && raw.usage.contextWindowSize > 0
              ? raw
              : null;
        }
        if (!active || revision !== compressionRevision.current) return;
        if (queued) return;
        setStatus(snapshot);
        setSamples(snapshot ? collect(snapshot.usage) : undefined);
      } catch (err) {
        if (!active || revision !== compressionRevision.current) return;
        setError(isTransientSessionReadError(err) ? 'transient' : 'hard');
      } finally {
        pending = false;
        if (entry && inFlightRef.current === entry) inFlightRef.current = null;
        // Drop the settled source entry so a later manual refresh / compression
        // re-read issues a fresh read; only in-flight reads are deduped.
        if (sourceEntry && inFlightSourceRef.current === sourceEntry)
          inFlightSourceRef.current = null;
        if (active) setLoading(false);
        if (queued) {
          queued = false;
          void refresh();
        }
      }
    };
    refreshRef.current = (queue?: boolean) => void refresh(queue);
    void refresh();
    return () => {
      active = false;
    };
  }, [getContextUsage, source, sessionId, hasReader]);

  const refreshDisabled = !hasReader || loading || liveControls?.compressing;
  const handleRefresh = () => {
    setDismissedResult(compressionResult);
    setCompositionRevision((n) => n + 1);
    refreshRef.current();
  };

  return (
    <div className={styles.panel} aria-busy={loading}>
      <div className={styles.toolbar}>
        <span>{t('contextUsage.title')}</span>
        <div className={styles.actions}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('contextUsage.refresh')}
            title={t('contextUsage.refresh')}
            disabled={refreshDisabled}
            onClick={handleRefresh}
          >
            <RefreshCwIcon aria-hidden="true" />
          </Button>
          <span
            title={
              liveControls?.compressing
                ? undefined
                : !liveControls?.canCompress
                  ? t('contextUsage.compressUnavailable')
                  : loading
                    ? t('common.loading')
                    : undefined
            }
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!liveControls?.canCompress || loading}
              onClick={() => void liveControls?.compress()}
            >
              {t(
                liveControls?.compressing
                  ? 'contextUsage.compressing'
                  : 'contextUsage.compress',
              )}
            </Button>
          </span>
        </div>
      </div>
      {(liveControls?.compressing || showCompressionResult) && (
        <ContextCompressionFeedback
          controls={liveControls}
          className={styles.feedback}
        />
      )}
      {error !== 'hard' && notices}
      {error === 'transient' && status && (
        <div className={styles.feedback} role="status">
          {t('contextUsage.previousReading')}
        </div>
      )}
      {error !== 'hard' && hasReader && status && samples && (
        <div className={styles.samples}>
          <time dateTime={samples.at.toISOString()}>
            {t('contextUsage.sampledAt', {
              time: samples.at.toLocaleTimeString(language),
            })}
          </time>
          {samples.totals.length > 1 && (
            <span className={styles.trend}>
              {t('contextUsage.samples', { count: samples.totals.length })}
              <svg
                viewBox="0 0 72 20"
                width="72"
                height="20"
                role="img"
                aria-label={samples.totals.join(' → ')}
              >
                <polyline
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  points={trendPoints(samples)}
                />
              </svg>
            </span>
          )}
        </div>
      )}
      {error === 'hard' ? (
        <div className={styles.state} role="alert">
          <span>{t('contextUsage.loadError')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={refreshDisabled}
            onClick={handleRefresh}
          >
            {t('contextUsage.retry')}
          </Button>
        </div>
      ) : !hasReader ? (
        <div className={styles.state}>{t('contextUsage.unavailable')}</div>
      ) : loading && !status ? (
        <div className={styles.state} role="status">
          {t('common.loading')}
        </div>
      ) : status ? (
        <>
          <ContextUsageMessage
            status={status}
            compact
            onOpenMemoryFile={
              onOpenMemoryFile
                ? (file) => {
                    // Resolve the owner from the stable admission root, not the
                    // live cwd: a worktree/relocated session's cwd is under the
                    // registered root and would not match it exactly.
                    const root = status.workspaceRoot ?? status.workspaceCwd;
                    if (root !== undefined) onOpenMemoryFile(file, root);
                  }
                : undefined
            }
            onInspectTarget={
              activeInspectorReader ? setActiveInspectTarget : undefined
            }
          />
          <ContextComposition
            sessionId={sessionId}
            sessionActions={sessionActions}
            source={compositionSource}
            refreshRevision={compositionRevision}
          />
        </>
      ) : (
        <div className={styles.state}>{t('contextUsage.unavailable')}</div>
      )}
      {status?.sessionId === sessionId &&
        activeInspectorReader &&
        activeInspectTarget && (
          <ContextInspectorPreviewDialog
            sessionId={sessionId}
            target={activeInspectTarget}
            reader={activeInspectorReader}
            onClose={() => setActiveInspectTarget(null)}
          />
        )}
      <ContextRequestInspector
        sessionId={sessionId}
        getContextRequests={sessionActions?.getContextRequests}
        setContextRequestsCapture={sessionActions?.setContextRequestsCapture}
      />
    </div>
  );
}
