/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { SquareIcon, Volume2Icon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../components/ui/tooltip';
import {
  clearReadAloudError,
  readAloudPlaybackId,
  toggleReadAloud,
  useReadAloud,
  type ReadAloudErrorCode,
} from './read-aloud-controller';

const ERROR_DISMISS_MS = 6_000;

const ERROR_KEYS: Record<ReadAloudErrorCode, string> = {
  unsupported: 'readAloud.error.unsupported',
  'no-local-voice': 'readAloud.error.noLocalVoice',
  'empty-text': 'readAloud.error.emptyText',
  'synthesis-failed': 'readAloud.error.synthesisFailed',
};

export interface ReadAloudButtonProps {
  content: string;
  /**
   * Stable identity of the message being read. Playback outlives the row that
   * renders it (the transcript virtualizes and unmounts off-screen rows), so
   * keying by the message id lets a remounted row re-attach to the playback
   * still in flight. Falls back to a per-mount id when omitted.
   */
  messageId?: string;
  /**
   * Stable key of the owning transcript/session. Message ids are per-session
   * ordinals, so the playback id is qualified by this key when present.
   */
  sessionKey?: string;
  className?: string;
  activeClassName?: string;
  errorClassName?: string;
}

export function ReadAloudButton({
  content,
  messageId,
  sessionKey,
  className,
  activeClassName,
  errorClassName,
}: ReadAloudButtonProps) {
  const fallbackId = useId();
  const playbackId =
    messageId !== undefined
      ? readAloudPlaybackId(sessionKey, messageId)
      : fallbackId;
  const { t, language } = useI18n();
  const { supported, activeId, error } = useReadAloud();

  const isSpeaking = activeId === playbackId;
  const messageError = error?.id === playbackId ? error : null;

  useEffect(() => {
    if (!messageError) return undefined;
    const timer = window.setTimeout(() => {
      clearReadAloudError(playbackId);
    }, ERROR_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [messageError, playbackId]);

  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      void toggleReadAloud(playbackId, content, language);
      if (event.detail > 0) event.currentTarget.blur();
    },
    [content, language, playbackId],
  );

  if (!supported) return null;

  const label = isSpeaking ? t('readAloud.stop') : t('readAloud.play');
  const buttonClass =
    isSpeaking && activeClassName
      ? `${className ?? ''} ${activeClassName}`.trim()
      : className;

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={buttonClass}
            aria-label={label}
            aria-pressed={isSpeaking}
            data-read-aloud-active={isSpeaking ? 'true' : undefined}
            onClick={handleClick}
          >
            {isSpeaking ? (
              <SquareIcon aria-hidden="true" />
            ) : (
              <Volume2Icon aria-hidden="true" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" variant="black">
          {label}
        </TooltipContent>
      </Tooltip>
      {messageError && (
        <span
          role="status"
          aria-live="polite"
          className={errorClassName}
          data-read-aloud-error={messageError.code}
        >
          {t(ERROR_KEYS[messageError.code])}
        </span>
      )}
    </>
  );
}
