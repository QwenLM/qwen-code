/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpIcon, PencilIcon, XIcon } from 'lucide-react';
import type { DaemonVoiceMode } from '@qwen-code/sdk';
import {
  useConnection,
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import { isCommandPrefix } from '../components/composer/shell-mode-input';
import { useVoiceCapture } from './useVoiceCapture';
import { formatVoiceError } from './voice-error';
import {
  loadVoiceStatus,
  supportsVoiceCapture,
  type VoiceStatusRevision,
  type VoiceWorkspaceTarget,
} from './voice-workspace-target';
import styles from './VoiceButton.module.css';

/** Live waveform bar count in the recording pill. */
const BAR_COUNT = 16;
const COLLAPSED_BAR_COUNT = 8;
const NOTICE_TIMEOUT_MS = 2_000;
const HOLD_THRESHOLD_MS = 250;

export interface VoiceButtonProps {
  /** Insert the final transcript into the composer (user reviews, then sends). */
  onInsert: (text: string, options?: { focus?: boolean }) => void;
  onActiveChange?: (active: boolean) => void;
  onAvailableChange?: (available: boolean) => void;
  disabled?: boolean;
  target: VoiceWorkspaceTarget | undefined;
  statusRevision?: VoiceStatusRevision;
  portalContainer?: HTMLElement | null;
  portalVariant?: 'collapsed';
  /** Direct send while recording in collapsed mode (flushes and submits). */
  onSend?: () => void;
  /** Submit a reviewed transcript directly from the collapsed review card. */
  onSendTranscript?: (text: string) => void;
  /** Current session identifier so pending collapsed previews clear on switch. */
  sessionKey?: string;
  sendDisabled?: boolean;
  sendLoading?: boolean;
}

export interface VoiceButtonHandle {
  startHold: () => { release: () => void; abort: () => void } | undefined;
  /**
   * Finalize an active capture for a send: resolves with the final transcript
   * ('' when idle, empty, failed, or aborted) without inserting it — the
   * caller owns insertion so the text lands in the message being sent.
   */
  flush: () => Promise<string>;
}

const MicIcon = (): React.JSX.Element => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    aria-hidden="true"
    fill="currentColor"
  >
    <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z" />
    <path d="M17 11a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
  </svg>
);

const StopIcon = (): React.JSX.Element => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    aria-hidden="true"
    fill="currentColor"
  >
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>
);

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const mm = Math.floor(total / 60);
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export const VoiceButton = forwardRef<VoiceButtonHandle, VoiceButtonProps>(
  function VoiceButton(
    {
      onInsert,
      onActiveChange,
      onAvailableChange,
      disabled,
      target,
      statusRevision = { user: 0, workspace: 0 },
      portalContainer,
      portalVariant,
      onSend,
      onSendTranscript,
      sessionKey,
      sendDisabled,
      sendLoading,
    },
    ref,
  ): React.JSX.Element | null {
    const workspace = useWorkspace();
    const connection = useConnection();
    const signals = useWorkspaceEventSignals();
    const { t } = useI18n();
    const onInsertRef = useRef(onInsert);
    onInsertRef.current = onInsert;
    const onSendTranscriptRef = useRef(onSendTranscript);
    onSendTranscriptRef.current = onSendTranscript;
    const isCollapsed = Boolean(
      portalContainer && portalVariant === 'collapsed',
    );
    const isCollapsedRef = useRef(isCollapsed);
    isCollapsedRef.current = isCollapsed;
    const sessionKeyRef = useRef(sessionKey);
    sessionKeyRef.current = sessionKey;
    const captureSessionKeyRef = useRef<string | undefined>(sessionKey);
    const captureOwnerKeyRef = useRef<string | undefined>(target?.ownerKey);
    const [pendingTranscript, setPendingTranscript] = useState<string | null>(
      null,
    );
    const interimScrollRef = useRef<HTMLSpanElement>(null);
    const features = workspace.capabilities?.features ?? [];
    const captureSupported = supportsVoiceCapture(target, features);
    const settingsVersion =
      target?.sessionId &&
      target.sessionId === connection.sessionId &&
      (!target.cwd || target.cwd === connection.workspaceCwd)
        ? signals?.settingsVersion
        : undefined;
    const [localRevision, setLocalRevision] = useState(0);
    const [capabilityRefreshFailed, setCapabilityRefreshFailed] =
      useState(false);
    const probeCoalesceKey = useMemo(
      () =>
        target
          ? JSON.stringify([
              target.workspaceKey,
              settingsVersion ?? null,
              statusRevision.user,
              statusRevision.workspace,
              localRevision,
            ])
          : undefined,
      [
        localRevision,
        settingsVersion,
        statusRevision.user,
        statusRevision.workspace,
        target,
      ],
    );
    const queryKey = useMemo(
      () =>
        target
          ? JSON.stringify([
              target.workspaceKey,
              target.ownerKey,
              settingsVersion ?? null,
              statusRevision.user,
              statusRevision.workspace,
              localRevision,
            ])
          : undefined,
      [
        localRevision,
        settingsVersion,
        statusRevision.user,
        statusRevision.workspace,
        target,
      ],
    );
    const [voiceGate, setVoiceGate] = useState<{
      queryKey: string | undefined;
      enabled: boolean;
      mode: DaemonVoiceMode;
      settled: boolean;
    }>(() => ({
      queryKey,
      enabled: false,
      mode: 'hold',
      settled: false,
    }));
    const holdPointerIdRef = useRef<number | null>(null);
    const controlRef = useRef<HTMLButtonElement>(null);
    const holdStartedAtRef = useRef(0);
    const ignoreNextClickRef = useRef(false);
    const targetRef = useRef(target);
    targetRef.current = target;
    const requestGenerationRef = useRef(0);
    const capabilityRefreshGenerationRef = useRef(0);
    const mountedRef = useRef(false);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        capabilityRefreshGenerationRef.current += 1;
      };
    }, []);

    useEffect(() => {
      const generation = ++requestGenerationRef.current;
      const requestTarget = targetRef.current;
      let current = true;
      const canProbe = Boolean(
        requestTarget &&
          queryKey &&
          captureSupported &&
          !capabilityRefreshFailed,
      );
      setVoiceGate({
        queryKey,
        enabled: false,
        mode: 'hold',
        settled: !canProbe,
      });
      if (!canProbe || !requestTarget || !queryKey) {
        return undefined;
      }

      void loadVoiceStatus(workspace.client, requestTarget, {
        includeModels: false,
        coalesceKey: probeCoalesceKey,
      })
        .then((voice) => {
          if (current && requestGenerationRef.current === generation) {
            setVoiceGate({
              queryKey,
              enabled: voice.enabled === true,
              mode: voice.mode,
              settled: true,
            });
          }
        })
        .catch((error: unknown) => {
          // Keep `settled: false` on transient probe errors so a one-off
          // transport blip hides the trigger (fail-closed) without wiping an
          // unreviewed collapsed transcript; only a definitive `enabled: false`
          // settlement clears `pendingTranscript`.
          console.warn('[web-shell] Voice status probe failed:', error);
        });

      return () => {
        current = false;
      };
    }, [
      capabilityRefreshFailed,
      captureSupported,
      probeCoalesceKey,
      queryKey,
      workspace.client,
    ]);

    const voiceEnabled =
      captureSupported &&
      !capabilityRefreshFailed &&
      voiceGate.queryKey === queryKey &&
      voiceGate.enabled;
    const voiceDisabledSettled =
      !captureSupported ||
      capabilityRefreshFailed ||
      (voiceGate.queryKey === queryKey &&
        voiceGate.settled &&
        !voiceGate.enabled);
    // Surfaced when a recording finalizes with no transcript (e.g. silence).
    const [hasNoSpeech, setHasNoSpeech] = useState(false);
    const noticeMessage = hasNoSpeech ? t('voice.noSpeech') : undefined;
    useEffect(() => {
      if (!hasNoSpeech) return undefined;
      const timer = window.setTimeout(
        () => setHasNoSpeech(false),
        NOTICE_TIMEOUT_MS,
      );
      return () => window.clearTimeout(timer);
    }, [hasNoSpeech]);

    const {
      status,
      interimText,
      audioLevel,
      errorMessage,
      start,
      stop,
      releaseHold,
      abort,
      flush,
    } = useVoiceCapture({
      baseUrl: workspace.baseUrl,
      token: workspace.token,
      target: target
        ? { ownerKey: target.ownerKey, streamPath: target.streamPath }
        : undefined,
      sessionId: sessionKey,
      onFinal: (text) => {
        if (
          captureSessionKeyRef.current !== sessionKeyRef.current ||
          captureOwnerKeyRef.current !== targetRef.current?.ownerKey
        ) {
          return;
        }
        const trimmed = text.trim();
        if (trimmed) {
          setHasNoSpeech(false);
          if (isCollapsedRef.current && onSendTranscriptRef.current) {
            setPendingTranscript(trimmed);
          } else if (isCollapsed) {
            // The capture snapshots this callback. Expanding while it finishes
            // must not turn an append into replacement of the new selection.
            onInsertRef.current(trimmed, { focus: false });
          } else {
            onInsertRef.current(trimmed);
          }
        } else {
          setHasNoSpeech(true);
        }
      },
      onUnexpectedClose: ({ code }) => {
        if (code === 1013) return;
        setLocalRevision((revision) => revision + 1);
        if (code !== 1012) return;
        const refreshOwnerKey = targetRef.current?.ownerKey;
        const refreshGeneration = ++capabilityRefreshGenerationRef.current;
        setCapabilityRefreshFailed(true);
        const settleRefresh = () => {
          if (
            !mountedRef.current ||
            capabilityRefreshGenerationRef.current !== refreshGeneration ||
            targetRef.current?.ownerKey !== refreshOwnerKey
          ) {
            return;
          }
          setCapabilityRefreshFailed(false);
          setLocalRevision((revision) => revision + 1);
        };
        try {
          const refresh = workspace.refreshCapabilities?.();
          if (refresh) {
            void refresh.then(settleRefresh, settleRefresh);
          } else {
            settleRefresh();
          }
        } catch {
          settleRefresh();
        }
      },
    });

    const isActive =
      status === 'connecting' ||
      status === 'recording' ||
      status === 'transcribing';

    const startDictation = useCallback(() => {
      if (!voiceEnabled || disabled || isActive) return undefined;
      setHasNoSpeech(false);
      setPendingTranscript(null);
      captureSessionKeyRef.current = sessionKeyRef.current;
      captureOwnerKeyRef.current = targetRef.current?.ownerKey;
      start();
      return { release: releaseHold, abort };
    }, [abort, disabled, isActive, releaseHold, start, voiceEnabled]);

    useImperativeHandle(
      ref,
      () => ({
        startHold: startDictation,
        flush: async () => {
          const ownerKey = captureOwnerKeyRef.current;
          const captureSessionKey = captureSessionKeyRef.current;
          const generation = capabilityRefreshGenerationRef.current;
          const text = await flush();
          // Ignore transcripts if the capture was superseded mid-flush
          // (session switch, workspace/owner switch, unmount, or capability
          // refresh): neither return stale text nor show a no-speech notice
          // on a session that never owned the capture.
          if (
            !mountedRef.current ||
            capabilityRefreshGenerationRef.current !== generation ||
            targetRef.current?.ownerKey !== ownerKey ||
            sessionKeyRef.current !== captureSessionKey
          ) {
            return '';
          }
          if (isActive && !text.trim()) {
            setHasNoSpeech(true);
          }
          return text;
        },
      }),
      [flush, isActive, startDictation],
    );
    const isRecording = status === 'recording';

    useEffect(() => {
      if (isActive || status === 'error' || voiceDisabledSettled) {
        setPendingTranscript(null);
      }
    }, [isActive, status, voiceDisabledSettled]);

    useEffect(() => {
      if (!isActive) {
        captureSessionKeyRef.current = sessionKey;
        captureOwnerKeyRef.current = target?.ownerKey;
      }
    }, [isActive, sessionKey, target?.ownerKey]);

    useEffect(() => {
      if (!isCollapsed || status !== 'recording' || !interimText) return;
      const el = interimScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }, [interimText, isCollapsed, status]);

    const prevSessionKeyRef = useRef(sessionKey);
    const prevOwnerKeyRef = useRef(target?.ownerKey);
    useEffect(() => {
      const sessionChanged = prevSessionKeyRef.current !== sessionKey;
      const ownerChanged = prevOwnerKeyRef.current !== target?.ownerKey;
      prevSessionKeyRef.current = sessionKey;
      prevOwnerKeyRef.current = target?.ownerKey;
      if (sessionChanged || ownerChanged) {
        setPendingTranscript(null);
        return;
      }
      if (!isCollapsed && pendingTranscript !== null) {
        const text = pendingTranscript;
        setPendingTranscript(null);
        onInsertRef.current(text, { focus: false });
      }
    }, [isCollapsed, pendingTranscript, sessionKey, target?.ownerKey]);

    useEffect(() => {
      onActiveChange?.(isActive);
    }, [isActive, onActiveChange]);

    useEffect(
      () => () => {
        onActiveChange?.(false);
      },
      [onActiveChange],
    );

    useEffect(() => {
      onAvailableChange?.(voiceEnabled);
    }, [onAvailableChange, voiceEnabled]);

    useEffect(
      () => () => {
        onAvailableChange?.(false);
      },
      [onAvailableChange],
    );

    // Rolling waveform history, fed by the live RMS meter while recording.
    const [levels, setLevels] = useState<number[]>(() =>
      new Array(BAR_COUNT).fill(0),
    );
    useEffect(() => {
      if (!isRecording) {
        setLevels(new Array(BAR_COUNT).fill(0));
        return;
      }
      // Amplify the raw RMS for a livelier meter, clamped to [0, 1].
      setLevels((prev) => [...prev.slice(1), Math.min(1, audioLevel * 8)]);
    }, [audioLevel, isRecording]);

    // Elapsed timer, reset on each recording session.
    const [elapsedMs, setElapsedMs] = useState(0);
    useEffect(() => {
      if (!isRecording) {
        setElapsedMs(0);
        return;
      }
      const startedAt = performance.now();
      const id = setInterval(
        () => setElapsedMs(performance.now() - startedAt),
        200,
      );
      return () => clearInterval(id);
    }, [isRecording]);

    useLayoutEffect(() => {
      if (
        !voiceEnabled &&
        (status === 'recording' ||
          status === 'connecting' ||
          status === 'transcribing')
      ) {
        abort();
      }
    }, [abort, status, voiceEnabled]);

    const previousOwnerRef = useRef(target?.ownerKey);
    useLayoutEffect(() => {
      if (previousOwnerRef.current === target?.ownerKey) return;
      previousOwnerRef.current = target?.ownerKey;
      capabilityRefreshGenerationRef.current += 1;
      setHasNoSpeech(false);
      setCapabilityRefreshFailed(false);
    }, [target?.ownerKey]);

    if (!voiceEnabled) return null;

    const isConnecting = status === 'connecting';
    const isTranscribing = status === 'transcribing';
    const isError = status === 'error';
    const localizedError = isError
      ? formatVoiceError(errorMessage, t)
      : undefined;
    const isNotice = Boolean(noticeMessage) && !isError;
    // Stopping/aborting an in-progress capture must stay available even when the
    // composer is disabled (e.g. mid-turn) — only starting a new one is blocked.
    const canCancel = isRecording || isConnecting;

    const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
      if (voiceGate.mode === 'hold') {
        const ignore = event.detail !== 0 && ignoreNextClickRef.current;
        ignoreNextClickRef.current = false;
        if (ignore || (event.detail !== 0 && !isRecording && !isConnecting)) {
          return;
        }
      }
      if (isRecording) {
        stop();
      } else if (isConnecting) {
        abort();
      } else {
        startDictation();
      }
    };

    const handlePointerDown = (
      event: React.PointerEvent<HTMLButtonElement>,
    ) => {
      if (voiceGate.mode === 'hold' && holdPointerIdRef.current === null) {
        ignoreNextClickRef.current = false;
      }
      if (
        voiceGate.mode !== 'hold' ||
        event.button !== 0 ||
        disabled ||
        isConnecting ||
        isRecording
      ) {
        return;
      }
      event.preventDefault();
      holdPointerIdRef.current = event.pointerId;
      holdStartedAtRef.current = event.timeStamp;
      ignoreNextClickRef.current = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort; release on the button still works.
      }
      startDictation();
    };

    const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
      if (
        voiceGate.mode !== 'hold' ||
        holdPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      holdPointerIdRef.current = null;
      if (
        event.timeStamp - holdStartedAtRef.current >= HOLD_THRESHOLD_MS &&
        (isConnecting || isRecording)
      ) {
        stop();
      }
    };

    const handlePointerCancel = (
      event: React.PointerEvent<HTMLButtonElement>,
    ) => {
      if (
        voiceGate.mode !== 'hold' ||
        holdPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      holdPointerIdRef.current = null;
      ignoreNextClickRef.current = false;
      abort();
    };

    const handleContextMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
      if (voiceGate.mode === 'hold') {
        event.preventDefault();
      }
    };

    const visibleLevels = isCollapsed
      ? levels.slice(-COLLAPSED_BAR_COUNT)
      : levels;

    const label = isRecording
      ? t('voice.stopDictation')
      : isTranscribing
        ? t('voice.transcribing')
        : isConnecting
          ? t('voice.starting')
          : isError
            ? t('voice.errorRetry', { message: localizedError ?? '' })
            : isNotice
              ? t('voice.noSpeechRetry')
              : t('voice.startDictation');

    // Keep the primary interactive <button> at child index 0 across idle,
    // connecting, and recording so React reuses the DOM node and preserves
    // active setPointerCapture during hold-to-talk on touch browsers.
    let control: React.JSX.Element;
    if (isRecording) {
      control = (
        <button
          ref={controlRef}
          type="button"
          className={`${styles.pill}${isCollapsed ? ` ${styles.collapsedPill}` : ''}`}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onContextMenu={handleContextMenu}
          data-web-shell-collapsed-voice-pill={isCollapsed ? '' : undefined}
          aria-label={label}
          title={label}
        >
          <span className={styles.recDot} aria-hidden="true" />
          <span
            className={styles.wave}
            data-web-shell-voice-waveform
            aria-hidden="true"
          >
            {visibleLevels.map((lvl, i) => (
              <span
                key={i}
                className={styles.bar}
                style={{ height: `${2 + Math.round(lvl * 14)}px` }}
              />
            ))}
          </span>
          <span className={styles.time}>{formatElapsed(elapsedMs)}</span>
          <span className={styles.stop} aria-hidden="true">
            <StopIcon />
          </span>
        </button>
      );
    } else if (isTranscribing) {
      control = (
        <span
          className={`${styles.pill} ${styles.transcribing}${isCollapsed ? ` ${styles.collapsedPill}` : ''}`}
          role="status"
          aria-label={label}
        >
          <span className={styles.spinner} aria-hidden="true" />
          <span className={styles.time}>…</span>
        </span>
      );
    } else {
      // idle / connecting / error / notice → icon button
      const iconClass = [
        styles.iconBtn,
        isCollapsed ? styles.collapsedIconBtn : '',
        isError ? styles.error : '',
        isConnecting ? styles.connecting : '',
      ]
        .filter(Boolean)
        .join(' ');
      control = (
        <button
          ref={controlRef}
          type="button"
          className={iconClass}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onContextMenu={handleContextMenu}
          disabled={Boolean(disabled) && !canCancel}
          data-web-shell-voice-icon-btn=""
          data-web-shell-collapsed-voice-trigger={isCollapsed ? '' : undefined}
          aria-label={label}
          title={localizedError ?? noticeMessage ?? label}
        >
          <MicIcon />
        </button>
      );
    }

    const showReviewCard =
      isCollapsed && !isActive && !isError && pendingTranscript !== null;
    const showInterim =
      !showReviewCard && ((isRecording && interimText) || isError || isNotice);
    const commandPreview = isCommandPrefix(pendingTranscript ?? interimText);
    const showCollapsedSend =
      isCollapsed &&
      isRecording &&
      Boolean(onSend) &&
      !commandPreview &&
      interimText.trim().length > 0;
    const sendLabel = sendLoading ? t('common.loading') : t('editor.send');

    const content = (
      <span
        className={`${styles.root}${isCollapsed ? ` ${styles.collapsedRoot}` : ''}`}
      >
        {control}
        {showCollapsedSend && (
          <button
            type="button"
            className={styles.collapsedSendBtn}
            disabled={Boolean(sendDisabled || sendLoading)}
            data-web-shell-collapsed-voice-send
            aria-label={sendLabel}
            title={sendLabel}
            onClick={(event) => {
              event.stopPropagation();
              if (!sendDisabled && !sendLoading) onSend?.();
            }}
          >
            {sendLoading ? (
              <span className={styles.sendSpinner} aria-hidden="true" />
            ) : (
              <ArrowUpIcon size={18} aria-hidden="true" />
            )}
          </button>
        )}
        {showReviewCard && (
          <div
            className={styles.reviewCard}
            data-web-shell-collapsed-voice-review=""
          >
            <div
              className={styles.reviewText}
              data-web-shell-collapsed-voice-review-text=""
              role="status"
              aria-live="polite"
            >
              {pendingTranscript}
            </div>
            <div className={styles.reviewActions}>
              <button
                type="button"
                className={styles.reviewDiscardBtn}
                data-web-shell-collapsed-voice-discard=""
                aria-label={t('queue.delete')}
                title={t('queue.delete')}
                onClick={(event) => {
                  event.stopPropagation();
                  setPendingTranscript(null);
                }}
              >
                <XIcon size={16} aria-hidden="true" />
              </button>
              <div className={styles.reviewPrimaryActions}>
                <button
                  type="button"
                  className={styles.reviewEditBtn}
                  data-web-shell-collapsed-voice-edit=""
                  aria-label={t('queue.edit')}
                  title={t('queue.edit')}
                  onClick={(event) => {
                    event.stopPropagation();
                    const text = pendingTranscript;
                    setPendingTranscript(null);
                    onInsertRef.current(text, { focus: false });
                  }}
                >
                  <PencilIcon size={14} aria-hidden="true" />
                  <span>{t('queue.edit')}</span>
                </button>
                {onSendTranscript && !commandPreview && (
                  <button
                    type="button"
                    className={styles.reviewSendBtn}
                    disabled={Boolean(sendDisabled || sendLoading)}
                    data-web-shell-collapsed-voice-review-send=""
                    aria-label={sendLabel}
                    title={sendLabel}
                    onClick={(event) => {
                      event.stopPropagation();
                      const send = onSendTranscriptRef.current;
                      if (!send || sendDisabled || sendLoading) return;
                      send(pendingTranscript);
                      setPendingTranscript(null);
                    }}
                  >
                    {sendLoading ? (
                      <span className={styles.sendSpinner} aria-hidden="true" />
                    ) : (
                      <ArrowUpIcon size={18} aria-hidden="true" />
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        {showInterim && (
          <span
            ref={isCollapsed && isRecording ? interimScrollRef : undefined}
            className={`${styles.interim}${isCollapsed && isRecording ? ` ${styles.collapsedInterim}` : ''}${isError ? ` ${styles.error}` : ''}${isError || isNotice ? ` ${styles.feedback}` : ''}`}
            data-web-shell-collapsed-voice-interim={
              isCollapsed && isRecording ? '' : undefined
            }
          >
            <span role="status" aria-live="polite">
              {isError
                ? localizedError
                : isNotice
                  ? noticeMessage
                  : interimText}
            </span>
            {(isError || isNotice) && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={styles.dismiss}
                aria-label={t('voice.dismissFeedback')}
                title={t('voice.dismissFeedback')}
                onClick={() => {
                  setHasNoSpeech(false);
                  if (isError) abort();
                  controlRef.current?.focus();
                }}
              >
                <XIcon aria-hidden="true" />
              </Button>
            )}
          </span>
        )}
      </span>
    );

    return portalContainer ? createPortal(content, portalContainer) : content;
  },
);
