import { ChevronDown, ChevronUp, HistoryIcon, PenLine, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import {
  canDraftStep,
  isRecapPlaceholder,
  type ManualRecap,
} from './manual-recap';

export function ManualRecapDetails({
  recap,
  preview,
  summary,
}: {
  recap: ManualRecap;
  preview: string;
  summary: ReactNode;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [notice, setNotice] = useState('');
  const { evidence, locate, draft, dismiss } = recap;
  const toggle = t(expanded ? 'common.collapse' : 'common.expand');
  const iconClass = 'size-8 pointer-coarse:size-[44px] max-sm:size-[44px]';
  const source = (id: string, label: string) => (
    <Button
      type="button"
      size="xs"
      variant="link"
      className="h-auto min-h-8 max-w-full whitespace-normal pointer-coarse:min-h-[44px] max-sm:min-h-[44px]"
      onClick={() => setNotice(locate(id) ? '' : 'recap.sourceMissing')}
    >
      {t(label)}
    </Button>
  );
  const fields = (['goal', 'done', 'blocked', 'next'] as const).filter(
    (key) => {
      const value = evidence[key];
      return (
        value &&
        (key === 'goal' || !isRecapPlaceholder(value)) &&
        (expanded || key === 'blocked' || key === 'next')
      );
    },
  );
  return (
    <Card
      data-manual-recap=""
      className="mt-2 min-w-0 gap-0 rounded-lg bg-muted px-2 py-1 text-xs leading-[18px] ring-0 [overflow-wrap:anywhere]"
    >
      <div className="flex items-start">
        <div className="min-w-0 flex-1 self-center">
          {expanded ? (
            summary
          ) : (
            <div role="status" className="flex items-center gap-1">
              <HistoryIcon
                size={15}
                className="shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span className="sr-only">{t('recap.title')}</span>
              <span dir="auto" className="truncate">
                {preview}
              </span>
            </div>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={iconClass}
          aria-expanded={expanded}
          aria-label={toggle}
          title={toggle}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronUp /> : <ChevronDown />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={iconClass}
          aria-label={t('recap.dismiss')}
          title={t('recap.dismiss')}
          onClick={dismiss}
        >
          <X />
        </Button>
      </div>
      {fields.length > 0 && (
        <div className="flex items-end">
          <dl className="grid min-w-0 flex-1 grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-2 self-center">
            {fields.map((key) => (
              <div className="contents" key={key}>
                <dt className="text-muted-foreground">{t(`recap.${key}`)}</dt>
                <dd className={expanded ? 'min-w-0' : 'truncate'} dir="auto">
                  {evidence[key]}
                </dd>
              </div>
            ))}
          </dl>
          {evidence.next && canDraftStep(evidence.next) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={iconClass}
              aria-label={t('recap.draft')}
              title={t('recap.draft')}
              onClick={() => setNotice(draft() ? '' : 'recap.draftBlocked')}
            >
              <PenLine />
            </Button>
          )}
        </div>
      )}
      {expanded && (
        <div className="flex flex-wrap">
          {source(evidence.requestId, 'recap.request')}
          {evidence.answerId && source(evidence.answerId, 'recap.answer')}
        </div>
      )}
      <div aria-live="polite">{notice && t(notice)}</div>
    </Card>
  );
}
