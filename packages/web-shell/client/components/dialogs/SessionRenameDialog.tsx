import { useRef, useState, type RefObject } from 'react';
import { Loader2Icon, SparklesIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  useSessionTitleHistory,
  type SessionTitleHistoryLoader,
  type SessionTitleHistorySource,
} from '../sidebar/sessionTitleHistory';
import {
  useSessionTitleSuggestion,
  type SessionTitleSuggestionHandler,
} from '../sidebar/sessionTitleSuggestion';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

interface SessionRenameDialogProps {
  title?: string;
  value: string;
  busy: boolean;
  error?: string;
  onChange: (value: string) => void;
  onSubmit: (displayName: string) => void;
  onClose: () => void;
  onSuggestTitle?: SessionTitleSuggestionHandler;
  onLoadTitleHistory?: SessionTitleHistoryLoader;
  titleHistoryCacheKey?: string;
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
}

function titleHistorySourceLabel(
  source: SessionTitleHistorySource,
  t: (key: string) => string,
): string {
  switch (source) {
    case 'prompt':
      return t('sidebar.titleHistorySourcePrompt');
    case 'auto':
      return t('sidebar.titleHistorySourceAuto');
    default:
      return t('sidebar.titleHistorySourceManual');
  }
}

export function SessionRenameDialog({
  title,
  value,
  busy,
  error,
  onChange,
  onSubmit,
  onClose,
  onSuggestTitle,
  onLoadTitleHistory,
  titleHistoryCacheKey,
  modalRestoreFocusRef,
}: SessionRenameDialogProps) {
  const { t } = useI18n();
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { suggesting, cancelSuggest, handleSuggest, suggestLabel } =
    useSessionTitleSuggestion({
      onSuggestTitle,
      inputRef,
      disabled: busy,
      t,
      onStart: () => setSuggestError(null),
      onAccept: onChange,
      onError: (_err, message) => setSuggestError(message),
    });
  const { result: titleHistory } = useSessionTitleHistory(
    onLoadTitleHistory,
    titleHistoryCacheKey ?? `rename:${title}`,
    Boolean(onLoadTitleHistory),
  );
  const historyEntries = titleHistory?.history ?? [];

  const handleClose = () => {
    cancelSuggest();
    onClose();
  };

  const alertMessage = error || suggestError;

  return (
    <DialogShell
      title={title ?? t('sidebar.rename')}
      size="sm"
      modalRestoreFocusRef={modalRestoreFocusRef}
      onClose={handleClose}
    >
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
            aria-label={title ?? t('sidebar.rename')}
            className="min-w-0 flex-1"
            maxLength={256}
            value={value}
            disabled={busy}
            onChange={(event) => {
              cancelSuggest();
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
        {historyEntries.length > 0 && (
          <div className="flex flex-col gap-1.5" data-session-title-history>
            <div className="text-xs font-medium text-muted-foreground">
              {t('sidebar.titleHistory')}
            </div>
            <ul className="max-h-36 overflow-y-auto rounded-md border border-border/60 bg-muted/30 divide-y divide-border/40">
              {historyEntries.map((entry, idx) => (
                <li
                  key={`${entry.source}:${entry.updatedAt ?? idx}:${entry.displayName}`}
                >
                  <button
                    type="button"
                    disabled={busy}
                    title={entry.displayName}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                    onClick={() => {
                      cancelSuggest();
                      if (suggestError) setSuggestError(null);
                      onChange(entry.displayName.slice(0, 256));
                      inputRef.current?.focus();
                    }}
                  >
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {titleHistorySourceLabel(entry.source, t)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {entry.displayName}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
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
