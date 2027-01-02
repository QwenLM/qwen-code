/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeftIcon, ArrowRightIcon, CopyIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { isImeComposingEscape } from '../overlays/overlay-stack';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { isLoopbackPreviewUrl } from './preview-bridge';
import { parseWebPreviewUrl } from './web-preview';

export function PreviewAddress({
  entry,
  href,
  baseUrl,
  onOpen,
}: {
  entry: string;
  href: string;
  baseUrl: string;
  onOpen: (href: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const feedbackTimerRef = useRef<number | undefined>(undefined);
  const address = draft ?? (href || entry);
  const showError = invalid || (!!entry && !href && draft === undefined);
  useEffect(() => {
    setDraft(undefined);
    setInvalid(false);
  }, [entry, baseUrl]);
  useEffect(() => () => window.clearTimeout(feedbackTimerRef.current), []);
  const showFeedback = (message: string) => {
    setFeedback(message);
    window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(
      () => setFeedback(undefined),
      2000,
    );
  };

  return (
    <>
      <form
        className="flex shrink-0 gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const input = address.trim();
          let next = parseWebPreviewUrl(input, window.location.href, baseUrl);
          if (!next && /^[\w.-]+:\d+(?:[/?#]|$)/.test(input)) {
            const candidate = parseWebPreviewUrl(
              `http://${input}`,
              window.location.href,
              baseUrl,
            );
            if (candidate && isLoopbackPreviewUrl(candidate)) next = candidate;
          }
          setInvalid(!next);
          if (!next) return;
          setDraft(undefined);
          onOpen(next.href);
        }}
      >
        <Input
          aria-label={t('webPreview.address')}
          aria-invalid={showError}
          data-web-preview-address="true"
          data-web-preview-draft={draft !== undefined ? 'true' : 'false'}
          placeholder="http://localhost:3000"
          value={address}
          onChange={(event) => {
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onKeyDown={(event) => {
            if (
              draft === undefined ||
              isImeComposingEscape(event.nativeEvent) ||
              event.key !== 'Escape'
            ) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            setDraft(undefined);
            setInvalid(false);
          }}
          autoComplete="off"
          spellCheck={false}
        />
        {href && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            title={t('webPreview.copyAddress')}
            aria-label={t('webPreview.copyAddress')}
            onClick={() => {
              void writeClipboardText(href).then(
                () => showFeedback(t('webPreview.addressCopied')),
                () => showFeedback(t('webPreview.copyFailed')),
              );
            }}
          >
            <CopyIcon />
          </Button>
        )}
        <Button type="submit">{t('webPreview.open')}</Button>
      </form>
      <p role="status" className="text-xs empty:sr-only">
        {feedback}
      </p>
      {showError && (
        <p role="alert" className="text-sm text-destructive">
          {t('webPreview.invalidUrl')}
        </p>
      )}
    </>
  );
}

export function PreviewHistory({
  index,
  count,
  onGo,
}: {
  index: number;
  count: number;
  onGo: (index: number) => void;
}) {
  const { t } = useI18n();
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const focusedArrow = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (focusedArrow.current?.disabled) {
      const enabled = index === 0 ? next : previous;
      enabled.current?.focus();
    }
  }, [index, count]);

  return (
    <>
      {([-1, 1] as const).map((step) => {
        const target = index + step;
        const label = t(
          step === -1 ? 'webPreview.previousRoute' : 'webPreview.nextRoute',
        );
        return (
          <Button
            key={step}
            ref={step === -1 ? previous : next}
            type="button"
            variant="ghost"
            size="icon"
            disabled={target < 0 || target >= count}
            title={label}
            aria-label={label}
            onFocus={(event) => {
              focusedArrow.current = event.currentTarget;
            }}
            onBlur={(event) => {
              // Disabling the focused arrow can fire blur before the other one is enabled.
              if (!event.currentTarget.disabled) focusedArrow.current = null;
            }}
            onClick={() => onGo(target)}
          >
            {step === -1 ? (
              <ArrowLeftIcon className="rtl:-scale-x-100" />
            ) : (
              <ArrowRightIcon className="rtl:-scale-x-100" />
            )}
          </Button>
        );
      })}
    </>
  );
}
