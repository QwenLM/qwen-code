import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { canDraftStep, type ManualRecap } from './manual-recap';

export function ManualRecapDetails({ recap }: { recap: ManualRecap }) {
  const { t } = useI18n();
  const [notice, setNotice] = useState('');
  const { evidence, locate, draft } = recap;
  const actionClass = 'h-auto min-h-[44px] max-w-full whitespace-normal';
  const source = (id: string, label: string) => (
    <Button
      type="button"
      variant="outline"
      className={actionClass}
      onClick={() => setNotice(locate(id) ? '' : 'recap.sourceMissing')}
    >
      {t(label)}
    </Button>
  );
  return (
    <div
      data-manual-recap
      className="mt-2 text-foreground [overflow-wrap:anywhere]"
    >
      <dl className="grid grid-cols-[fit-content(35%)_minmax(0,1fr)] gap-x-3 gap-y-1">
        {(['goal', 'done', 'blocked', 'next'] as const).map((key) => (
          <div className="contents" key={key}>
            <dt className="font-medium text-muted-foreground">
              {t(`recap.${key}`)}
            </dt>
            <dd dir="auto">{evidence[key] || t('recap.unknown')}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-2 flex flex-wrap gap-2">
        {source(evidence.requestId, 'recap.request')}
        {evidence.answerId && source(evidence.answerId, 'recap.answer')}
        {evidence.next && canDraftStep(evidence.next) && (
          <Button
            type="button"
            className={actionClass}
            onClick={() => setNotice(draft() ? '' : 'recap.draftBlocked')}
          >
            {t('recap.draft')}
          </Button>
        )}
      </div>
      <div aria-live="polite">{notice && t(notice)}</div>
    </div>
  );
}
