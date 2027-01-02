import { useState, useEffect, useId, useRef } from 'react';
import { useStreamingState } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import { useStreamingLoadingMetrics } from '../hooks/useStreamingLoadingMetrics';
import { formatTokenCount } from '../utils/formatTokenCount';
import { formatSpeed } from './artifacts/tokenUsageTotals';
import type { ComposerCompressionStripProps } from './composer/ComposerCompressionStrip';
import { COMPOSER_COMPRESSION_NARROW_QUERY } from './composer/composer-compression-strip-policy';
import { compactRetryReasonText } from './sidebar/retry-status-label';
import styles from './StreamingStatus.module.css';

export interface StreamingRetryStatus {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  retryAt: number;
  statusCode?: number;
  phase?: 'http' | 'rate_limit';
  errorMessage?: string;
}

interface StreamingStatusProps {
  startedAt?: number;
  backgroundLabel?: string;
  backgroundKind?: string;
  /** Live model-retry backoff state; shown in the single-line status row. */
  retryStatus?: StreamingRetryStatus;
  /** Skip the active retry backoff wait and retry immediately. */
  onRetryNow?: () => void;
  /**
   * When true, the daemon reports the session has an in-flight prompt. The
   * indicator stays visible even while streamingState is idle, so long tool
   * calls that produce >3s silent gaps do not hide the loading state mid-turn
   * (#9487). The daemon's session live state is the authoritative source.
   */
  hasActivePrompt?: boolean;
  showResponseTokensPerSecond?: boolean;
  /**
   * Cancels the in-flight turn. When provided, the cancel hint renders as a
   * stop button instead of plain text; without it the button stays disabled.
   */
  onCancel?: () => void;
  /**
   * The two-press Esc cancel is armed. The hint switches to the confirm copy
   * so the status line reflects what the next Esc will do.
   */
  cancelArmed?: boolean;
  cancelHint?: boolean;
  /** Optional compression state folded into this single status line. */
  compression?: ComposerCompressionStripProps;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const PEER_DISPLAY_RE =
  /^Message from (another session|a trusted controller|a process this session started) \((.+?)\):(?:\s*([\s\S]*))?$/;

function formatBackgroundStatus(
  label: string,
  kind: string | undefined,
  t: ReturnType<typeof useI18n>['t'],
): { text: string; title: string } {
  if (kind === 'peer') {
    const match = PEER_DISPLAY_RE.exec(label);
    if (match) {
      const [, sender, who, body = ''] = match;
      // Keep the receiver-authored sender class in front so a peer-chosen
      // name can never occupy the attribution slot (peer-envelope.ts: a
      // sender that could choose the class string could impersonate a grant).
      const prefix =
        sender === 'a trusted controller'
          ? t('background.peerController', { who })
          : sender === 'a process this session started'
            ? t('background.peerProcess', { who })
            : t('background.peerFrom', { who });
      return {
        text: body ? `${prefix}: ${body}` : prefix,
        title: label,
      };
    }
    if (label !== 'peer') {
      return { text: label, title: label };
    }
  }
  const full = t('background.processing', { label });
  return { text: full, title: full };
}

export function StreamingStatus({
  startedAt,
  backgroundLabel,
  backgroundKind,
  retryStatus,
  onRetryNow,
  hasActivePrompt,
  showResponseTokensPerSecond = false,
  onCancel,
  cancelArmed = false,
  cancelHint = true,
  compression,
}: StreamingStatusProps) {
  const streamingState = useStreamingState();
  const isNarrow = useIsLargeScreen(COMPOSER_COMPRESSION_NARROW_QUERY);
  const isCompressing = Boolean(compression?.controls?.compressing);
  const isActive =
    streamingState !== 'idle' || hasActivePrompt === true || isCompressing;
  const {
    estimatedOutputTokens,
    actualOutputTokens,
    receivingElapsedMs,
    isReceivingContent,
  } = useStreamingLoadingMetrics(isActive, startedAt);
  const { t } = useI18n();
  const estimateDescriptionId = useId();
  const backgroundDescriptionId = useId();
  const [elapsed, setElapsed] = useState(() =>
    startedAt === undefined ? 0 : elapsedSeconds(startedAt),
  );
  const startTime = useRef(Date.now());
  const [dotFrame, setDotFrame] = useState(0);
  const [, setRetryTick] = useState(0);
  const [retryNowBusy, setRetryNowBusy] = useState(false);
  const retryNowBusyTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  // A finger emits touchstart before the compatibility mousedown, which tells
  // us not to dismiss the software keyboard mid-tap: the viewport resize
  // would move this button before its click arrives (#12462).
  const pressWasTouchRef = useRef(false);
  // Tracks whether the previous effect run was active, so a silent gap (active
  // via hasActivePrompt while the host's startedAt goes undefined) keeps the
  // turn's original anchor instead of restarting the elapsed clock at zero.
  const wasActiveRef = useRef(false);

  useEffect(() => {
    if (!isActive) {
      wasActiveRef.current = false;
      setElapsed(0);
      return;
    }

    if (startedAt !== undefined || !wasActiveRef.current) {
      startTime.current = startedAt ?? Date.now();
    }
    wasActiveRef.current = true;
    setElapsed(elapsedSeconds(startTime.current));
    const interval = setInterval(() => {
      setElapsed(elapsedSeconds(startTime.current));
    }, 1000);
    return () => clearInterval(interval);
  }, [isActive, startedAt]);

  useEffect(() => {
    if (!isActive) return;
    const interval = setInterval(() => {
      setDotFrame((f) => (f + 1) % SPINNER_FRAMES.length);
    }, 250);
    return () => clearInterval(interval);
  }, [isActive]);

  const retryAt = retryStatus?.retryAt;
  useEffect(() => {
    if (!isActive || retryAt === undefined) return;
    setRetryTick((tick) => tick + 1);
    const interval = setInterval(() => setRetryTick((tick) => tick + 1), 1000);
    return () => clearInterval(interval);
  }, [isActive, retryAt]);

  useEffect(() => {
    if (!isActive || retryStatus) return;
    if (retryNowBusyTimerRef.current !== undefined) {
      clearTimeout(retryNowBusyTimerRef.current);
      retryNowBusyTimerRef.current = undefined;
    }
    setRetryNowBusy(false);
  }, [isActive, retryStatus]);

  useEffect(
    () => () => {
      if (retryNowBusyTimerRef.current !== undefined) {
        clearTimeout(retryNowBusyTimerRef.current);
        retryNowBusyTimerRef.current = undefined;
      }
    },
    [],
  );

  if (!isActive) return null;
  const retryNow = Date.now();

  const spinnerChar = SPINNER_FRAMES[dotFrame % SPINNER_FRAMES.length];
  const arrow = isReceivingContent ? '↓' : '↑';
  const timeStr = t('stream.duration', {
    hours: Math.floor(elapsed / 3600),
    minutes: Math.floor((elapsed % 3600) / 60),
    seconds: elapsed % 60,
  });
  // The counter is a chars/4 estimate, not API usage — explain the derivation
  // on hover, and via a screen-reader description for non-hover users.
  const tokenStr =
    estimatedOutputTokens > 0 ? (
      <span
        title={t('stream.tokensEstimate')}
        aria-describedby={estimateDescriptionId}
      >
        {' · '}
        {arrow}{' '}
        {t('stream.tokens', {
          count: formatTokenCount(estimatedOutputTokens),
        })}
      </span>
    ) : null;
  const tokenRateStr =
    showResponseTokensPerSecond &&
    streamingState === 'responding' &&
    isReceivingContent &&
    actualOutputTokens > 0 &&
    receivingElapsedMs >= 500
      ? ` · ${t('tokenUsage.tokensPerSecond', { rate: formatTokensPerSecond(actualOutputTokens / (receivingElapsedMs / 1000)) })}`
      : '';
  // Same copy on every pointer: touch devices may still have a hardware Esc
  // (iPad + keyboard), and the hint is a tappable button for those that don't.
  const cancelLabel = cancelArmed
    ? t('stream.cancelArmed')
    : t('stream.cancel');
  const backgroundStatus = backgroundLabel
    ? formatBackgroundStatus(backgroundLabel, backgroundKind, t)
    : undefined;
  const retryAttempt = Math.max(0, Math.trunc(retryStatus?.attempt ?? 0));
  const retryMaxRetries = Math.max(0, Math.trunc(retryStatus?.maxRetries ?? 0));
  const retryRemainingSeconds = retryStatus
    ? Math.max(0, Math.ceil((retryStatus.retryAt - retryNow) / 1000))
    : 0;
  const retryRemaining = t('stream.duration', {
    hours: Math.floor(retryRemainingSeconds / 3600),
    minutes: Math.floor((retryRemainingSeconds % 3600) / 60),
    seconds: retryRemainingSeconds % 60,
  });
  const retryStatusLabel = retryStatus
    ? t('stream.retryStatus', {
        attempt: retryAttempt,
        maxRetries: retryMaxRetries,
        remaining: retryRemaining,
      })
    : '';
  const retryCompactReason = retryStatus
    ? retryStatus.statusCode !== undefined
      ? String(retryStatus.statusCode)
      : compactRetryReasonText(retryStatus.errorMessage)
    : undefined;
  const retryLine = retryCompactReason
    ? `${retryStatusLabel} · ${retryCompactReason}`
    : retryStatusLabel;
  const retryTitleBase = retryStatus
    ? t('stream.retryStatusTitle', {
        attempt: retryAttempt,
        maxRetries: retryMaxRetries,
        remaining: retryRemaining,
      })
    : '';
  const retryTitleDetails = retryStatus
    ? [
        retryStatus.statusCode !== undefined
          ? String(retryStatus.statusCode)
          : undefined,
        retryStatus.errorMessage,
      ].filter((part): part is string => Boolean(part))
    : [];
  const retryTitle =
    retryTitleDetails.length > 0
      ? `${retryTitleBase} — ${retryTitleDetails.join(' · ')}`
      : retryTitleBase;
  const handleRetryNowClick = () => {
    if (!onRetryNow || retryNowBusy) return;
    setRetryNowBusy(true);
    onRetryNow();
    if (retryNowBusyTimerRef.current !== undefined) {
      clearTimeout(retryNowBusyTimerRef.current);
    }
    retryNowBusyTimerRef.current = setTimeout(() => {
      retryNowBusyTimerRef.current = undefined;
      setRetryNowBusy(false);
    }, 800);
  };

  const handleCancelClick = () => {
    if (isCompressing && compression?.onCancelCompress) {
      compression.onCancelCompress();
      compression.onReturnFocus?.();
      return;
    }
    onCancel?.();
  };
  const showCompressionCancel =
    isCompressing &&
    compression?.controls?.canCancel !== false &&
    Boolean(compression?.onCancelCompress ?? onCancel);

  return (
    <>
      <div
        className={styles.status}
        data-web-shell-streaming-status=""
        data-compression-status={isCompressing ? 'compressing' : undefined}
        data-has-background-label={
          !isCompressing && backgroundStatus ? '' : undefined
        }
      >
        <span className={styles.spinner}>{spinnerChar}</span>
        {isCompressing ? (
          <>
            <span className={styles.compressionLabel}>
              {t(
                isNarrow
                  ? 'composerCompression.ringCompressingShort'
                  : 'composerCompression.stripCompressing',
              )}
            </span>
            <span className={`${styles.meta} ${styles.streamingMeta}`}>
              {' · '}
              {timeStr}
              {showCompressionCancel && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={styles.cancelHint}
                    data-web-shell-streaming-cancel
                    onTouchStart={() => {
                      pressWasTouchRef.current = true;
                    }}
                    onPointerDown={(event) => {
                      pressWasTouchRef.current = event.pointerType !== 'mouse';
                    }}
                    onMouseDown={(event) => {
                      if (pressWasTouchRef.current) event.preventDefault();
                    }}
                    onClick={handleCancelClick}
                  >
                    {t('composerCompression.cancel')}
                  </button>
                </>
              )}
            </span>
          </>
        ) : (
          <>
            {backgroundStatus && (
              <span
                className={styles.label}
                title={backgroundStatus.title}
                aria-describedby={backgroundDescriptionId}
              >
                {backgroundStatus.text}
              </span>
            )}
            <span className={`${styles.meta} ${styles.streamingMeta}`}>
              {retryStatus ? (
                <span
                  className={styles.retryStatus}
                  title={retryTitle}
                  aria-label={retryTitle}
                  data-web-shell-retry-status=""
                >
                  {retryLine}
                </span>
              ) : (
                <>
                  {backgroundStatus ? (
                    timeStr
                  ) : (
                    <>
                      <span className={styles.elapsed}>{timeStr}</span>
                      <span className={styles.compactLabel}>
                        {t('turn.processing')}
                      </span>
                    </>
                  )}
                  {tokenStr}
                  {tokenRateStr}
                </>
              )}
              {retryStatus && onRetryNow && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={styles.cancelHint}
                    data-web-shell-streaming-retry-now
                    onTouchStart={() => {
                      pressWasTouchRef.current = true;
                    }}
                    onPointerDown={(event) => {
                      pressWasTouchRef.current = event.pointerType !== 'mouse';
                    }}
                    onMouseDown={(event) => {
                      if (pressWasTouchRef.current) event.preventDefault();
                    }}
                    onClick={handleRetryNowClick}
                    disabled={retryNowBusy || !onRetryNow}
                  >
                    {t('stream.retryNow')}
                  </button>
                </>
              )}
              {cancelHint && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={styles.cancelHint}
                    data-web-shell-streaming-cancel
                    onTouchStart={() => {
                      pressWasTouchRef.current = true;
                    }}
                    onPointerDown={(event) => {
                      pressWasTouchRef.current = event.pointerType !== 'mouse';
                    }}
                    onMouseDown={(event) => {
                      if (pressWasTouchRef.current) event.preventDefault();
                    }}
                    onClick={handleCancelClick}
                    disabled={!onCancel}
                  >
                    {cancelLabel}
                  </button>
                </>
              )}
            </span>
          </>
        )}
      </div>
      {/* Outside the status div so the visible line's text stays exact for
          assistive tech and text assertions alike. */}
      {!isCompressing && backgroundStatus && (
        <span id={backgroundDescriptionId} className={styles.srOnly}>
          {backgroundStatus.title}
        </span>
      )}
      {!isCompressing && estimatedOutputTokens > 0 && (
        <span id={estimateDescriptionId} className={styles.srOnly}>
          {t('stream.tokensEstimate')}
        </span>
      )}
    </>
  );
}

function formatTokensPerSecond(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0';
  return formatSpeed(rate);
}

function elapsedSeconds(startedAt: number): number {
  return Math.max(0, Math.ceil((Date.now() - startedAt) / 1000));
}
