/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { XIcon } from 'lucide-react';
import { followupKey } from '../../daemon/useDaemonFollowupSuggestion';
import { followupRecapMessages } from '../../followup-recap-messages';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function AutoRecapHint({
  recap,
  suggestions,
  inline,
  onDismiss,
}: {
  recap: string | null;
  suggestions: readonly string[];
  inline: string | null;
  onDismiss: () => void;
}) {
  const { language, t } = useI18n();
  if (!recap) return null;
  const copy = followupRecapMessages[language];
  const key = followupKey(recap);
  const list = suggestions.length > 0;
  const cue = list ? copy.list : inline?.trim() ? copy.inline : null;
  const duplicate = list
    ? suggestions.some((text) => followupKey(text) === key)
    : inline && followupKey(inline) === key;
  return (
    <div
      className="flex min-w-0 items-center gap-1 px-2 text-sm text-muted-foreground"
      data-web-shell-automatic-recap
    >
      <div className="min-w-0 flex-1" role="status">
        {!duplicate && (
          <div className="truncate" title={recap}>
            {t('recap.label')}: {recap}
          </div>
        )}
        {cue && <div className="text-xs text-foreground">{cue}</div>}
      </div>
      <Button
        aria-label={t('recap.dismiss')}
        onClick={onDismiss}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <XIcon aria-hidden />
      </Button>
    </div>
  );
}
