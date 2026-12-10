import { useEffect, useRef, useState } from 'react';
import { Loader2Icon, SparklesIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  describeSessionTitleSuggestionFailure,
  type SessionTitleSuggestionHandler,
} from '../sidebar/sessionTitleSuggestion';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

interface SessionRenameDialogProps {
  value: string;
  busy: boolean;
  error?: string;
  onChange: (value: string) => void;
  onSubmit: (displayName: string) => void;
  onClose: () => void;
  onSuggestTitle?: SessionTitleSuggestionHandler;
}

export function SessionRenameDialog({
  value,
  busy,
  error,
  onChange,
  onSubmit,
  onClose,
  onSuggestTitle,
}: SessionRenameDialogProps) {
  const { t } = useI18n();
  const [suggesting, setSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number | null>(null);

  const cancelPendingFocus = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  const cancelSuggest = () => {
    cancelPendingFocus();
    const active = abortRef.current;
    if (active) {
      abortRef.current = null;
      active.abort();
    }
    setSuggesting(false);
  };

  useEffect(
    () => () => {
      cancelPendingFocus();
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [],
  );

  const handleClose = () => {
    cancelSuggest();
    onClose();
  };

  const handleSuggest = async () => {
    if (!onSuggestTitle || suggesting || busy) return;
    cancelPendingFocus();
    inputRef.current?.focus();
    setSuggestError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setSuggesting(true);
    try {
      const result = await onSuggestTitle(controller.signal);
      if (controller.signal.aborted || abortRef.current !== controller) return;
      abortRef.current = null;
      setSuggesting(false);
      const suggested = result.title?.trim() ?? '';
      if (suggested) {
        onChange(suggested.slice(0, 256));
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else if (result.reason !== 'aborted') {
        setSuggestError(
          describeSessionTitleSuggestionFailure(result.reason, t),
        );
      }
    } catch {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      abortRef.current = null;
      setSuggesting(false);
      setSuggestError(t('sidebar.renameAiSuggestFailed'));
    }
  };

  const suggestLabel = suggesting
    ? t('sidebar.renameAiSuggesting')
    : t('sidebar.renameAiSuggest');
  const alertMessage = error || suggestError;

  return (
    <DialogShell title={t('sidebar.rename')} size="sm" onClose={handleClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const displayName = value.trim();
          if (!busy && displayName && displayName.length <= 256) {
            cancelSuggest();
            onSubmit(displayName);
          }
        }}
      >
        <div className="flex items-center gap-2">
          <Input
            ref={inputRef}
            autoFocus
            aria-label={t('sidebar.rename')}
            className="min-w-0 flex-1"
            maxLength={256}
            value={value}
            disabled={busy}
            onChange={(event) => {
              if (abortRef.current) cancelSuggest();
              if (suggestError) setSuggestError(null);
              onChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                (event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229)
              ) {
                event.preventDefault();
              }
            }}
          />
          {onSuggestTitle && (
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="shrink-0"
              disabled={busy || suggesting}
              aria-busy={suggesting || undefined}
              aria-label={suggestLabel}
              title={suggestLabel}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void handleSuggest()}
            >
              {suggesting ? (
                <Loader2Icon
                  className="h-4 w-4 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <SparklesIcon className="h-4 w-4" aria-hidden="true" />
              )}
            </Button>
          )}
        </div>
        {alertMessage && (
          <p role="alert" className="text-sm text-destructive">
            {alertMessage}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={handleClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            disabled={busy || !value.trim() || value.trim().length > 256}
          >
            {t('common.save')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
