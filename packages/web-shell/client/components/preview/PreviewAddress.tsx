/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { ArrowLeftIcon, ArrowRightIcon, CopyIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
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
  const address = draft ?? (href || entry);
  const showError = invalid || (!!entry && !href && draft === undefined);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  return (
    <>
      <form
        className="flex shrink-0 gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const input = address.trim();
          const next = parseWebPreviewUrl(
            /^localhost:\d+(?:[/?#]|$)/i.test(input)
              ? `http://${input}`
              : input,
            window.location.href,
            baseUrl,
          );
          setInvalid(!next);
          if (!next) return;
          setDraft(undefined);
          onOpen(next.href);
        }}
      >
        <Input
          aria-label={t('webPreview.address')}
          aria-invalid={showError}
          placeholder="http://localhost:3000"
          value={address}
          onChange={(event) => {
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Escape' &&
              draft !== undefined &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              event.stopPropagation();
              setDraft(undefined);
              setInvalid(false);
            }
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
                () => setFeedback(t('webPreview.addressCopied')),
                () => setFeedback(t('webPreview.copyFailed')),
              );
            }}
          >
            <CopyIcon />
          </Button>
        )}
        <Button type="submit">{t('webPreview.open')}</Button>
      </form>
      {feedback && (
        <p role="status" className="text-xs">
          {feedback}
        </p>
      )}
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
  return (
    <>
      {([-1, 1] as const).map((step) => {
        const label = t(
          step === -1 ? 'webPreview.previousRoute' : 'webPreview.nextRoute',
        );
        return (
          <Button
            key={step}
            type="button"
            variant="ghost"
            size="icon"
            disabled={index + step < 0 || index + step >= count}
            title={label}
            aria-label={label}
            onClick={() => onGo(index + step)}
          >
            {step === -1 ? <ArrowLeftIcon /> : <ArrowRightIcon />}
          </Button>
        );
      })}
    </>
  );
}
