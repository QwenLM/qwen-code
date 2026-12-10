import { useEffect, useRef } from 'react';
import type { SelectionExplanation } from '../../hooks/useSelectionExplanation';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function SelectionExplanationPanel({
  tabId,
  chat,
  onInputMount,
  onDraftChange,
  onAsk,
  onStop,
}: {
  tabId: string;
  chat: SelectionExplanation;
  onInputMount?: (tabId: string, input: HTMLTextAreaElement) => void;
  onDraftChange: (draft: string) => void;
  onAsk: (question?: string) => void;
  onStop: () => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (inputRef.current) onInputMount?.(tabId, inputRef.current);
  }, [tabId, onInputMount]);
  const turns = chat.pending ? [...chat.turns, chat.pending] : chat.turns;
  const error = chat.draftTooLong ? 'tooLong' : chat.error;
  const status = chat.running
    ? 'explain.loading'
    : chat.pending && !chat.error
      ? 'explain.stopped'
      : null;

  return (
    <section
      aria-label={t('explain.title')}
      data-keyboard-scope="selection-explanation"
      data-approval-shortcuts-ignore="true"
      className="flex h-full min-h-0 flex-col gap-3 p-3"
    >
      <div className="min-h-0 grow space-y-3 overflow-auto break-words">
        <p className="text-xs text-muted-foreground">
          {t('explain.contextOff')}
        </p>
        <blockquote className="whitespace-pre-wrap border-s-2 ps-2 text-sm">
          {chat.selection}
        </blockquote>
        {turns.map(({ question, answer }, index) => (
          <div key={index} className="space-y-2 whitespace-pre-wrap text-sm">
            {question && <p className="font-medium">{question}</p>}
            {answer && <p>{answer}</p>}
          </div>
        ))}
        {status && <p role="status">{t(status)}</p>}
        {error && <p role="alert">{t(`explain.${error}`)}</p>}
      </div>
      <form
        className="flex shrink-0 flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const question = chat.draft.trim();
          if (question && !chat.running) onAsk(question);
        }}
      >
        <textarea
          ref={inputRef}
          aria-label={t('explain.ask')}
          placeholder={t('explain.ask')}
          className="min-h-16 resize-y rounded-md border bg-background p-2 text-sm"
          value={chat.draft}
          onChange={(event) => onDraftChange(event.currentTarget.value)}
        />
        <div className="flex justify-end gap-2">
          {chat.running ? (
            <Button type="button" variant="outline" size="sm" onClick={onStop}>
              {t('explain.stop')}
            </Button>
          ) : chat.pending && !chat.draftTooLong ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onAsk()}
            >
              {t('explain.retry')}
            </Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            disabled={chat.running || !chat.draft.trim()}
          >
            {t('explain.send')}
          </Button>
        </div>
      </form>
    </section>
  );
}
