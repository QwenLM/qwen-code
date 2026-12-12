import { useEffect, useRef, useState, type ReactNode } from 'react';
import { RefreshCwIcon } from 'lucide-react';
import type {
  DaemonContextMemoryDetail,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { isTransientSessionReadError } from '../../utils/sessionErrors';
import { ContextUsageMessage } from '../messages/ContextUsageMessage';
import { Button } from '../ui/button';
import { ContextCompressionFeedback } from '../ContextCompressionFeedback';
import type {
  ContextCompressionControls,
  ContextUsageControls,
} from '../../hooks/useContextUsageControls';
import type {
  ContextUsageReading,
  ContextUsageSource,
} from './contextUsageView';
import styles from './ContextUsagePanel.module.css';

interface InFlightRead {
  getContextUsage: DaemonSessionActions['getContextUsage'];
  sessionId: string;
  promise: Promise<DaemonSessionContextUsageStatus>;
}

export function ContextUsagePanel({
  sessionActions,
  sessionId,
  controls,
  onOpenMemoryFile,
  source,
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
  /** Backend-specific honesty annotations rendered above the reading. */
  notices?: ReactNode;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<ContextUsageReading | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<false | 'transient' | 'hard'>(false);
  const compressionRevision = useRef(0);
  const refreshRef = useRef<() => void>(() => {});
  // Outlives the effect closure so a StrictMode-replayed mount reuses the
  // in-flight request instead of issuing a second identical collection.
  const inFlightRef = useRef<InFlightRead | null>(null);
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

  useEffect(() => {
    if (compressionResult?.kind === 'completed') {
      compressionRevision.current++;
      setStatus(compressionResult.usage);
      setError(false);
    } else if (
      sourceRef.current &&
      (compressionResult?.kind === 'compressed' ||
        compressionResult?.kind === 'noop')
    ) {
      // Managed compression results carry no usage payload; re-read instead.
      refreshRef.current();
    }
  }, [compressionResult]);

  useEffect(() => {
    let active = true;
    let pending = false;
    const abort = new AbortController();
    const previousResult = controlsRef.current?.result;
    setStatus((current) =>
      current?.sessionId === sessionId
        ? current
        : previousResult?.kind === 'completed'
          ? previousResult.usage
          : null,
    );
    setError(false);
    setLoading(hasReader);

    const refresh = async () => {
      if (!active || pending || !hasReader) return;
      pending = true;
      setLoading(true);
      setError(false);
      const revision = compressionRevision.current;
      let entry: InFlightRead | null = null;
      try {
        let snapshot: ContextUsageReading | null;
        if (source) {
          snapshot = await source.read({ signal: abort.signal });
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
        setStatus(snapshot);
      } catch (err) {
        if (!active || revision !== compressionRevision.current) return;
        setError(isTransientSessionReadError(err) ? 'transient' : 'hard');
      } finally {
        pending = false;
        if (entry && inFlightRef.current === entry) inFlightRef.current = null;
        if (active) setLoading(false);
      }
    };
    refreshRef.current = () => void refresh();
    void refresh();
    return () => {
      active = false;
      abort.abort();
    };
  }, [getContextUsage, source, sessionId, hasReader]);

  const refreshDisabled = !hasReader || loading || liveControls?.compressing;
  const handleRefresh = () => {
    setDismissedResult(compressionResult);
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
      {notices}
      {error === 'transient' && status && (
        <div className={styles.feedback} role="status">
          {t('contextUsage.previousReading')}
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
        />
      ) : (
        <div className={styles.state}>{t('contextUsage.unavailable')}</div>
      )}
    </div>
  );
}
