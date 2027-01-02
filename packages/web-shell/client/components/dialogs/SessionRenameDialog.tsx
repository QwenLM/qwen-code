import { useRef, useState, type RefObject } from 'react';
import { Loader2Icon, SparklesIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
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
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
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
