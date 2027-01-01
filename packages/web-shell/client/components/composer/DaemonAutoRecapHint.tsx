/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { XIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { followupKey } from '../../daemon/useDaemonFollowupSuggestion';
import { followupRecapMessages } from '../../followup-recap-messages';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { AutoRecapHint } from './AutoRecapHint';

export function DaemonAutoRecapHint({
  suggestions,
  inline,
  ...props
}: ComponentProps<typeof AutoRecapHint> & {
  suggestions: readonly string[];
  inline: string | null;
}) {
  const { language, t } = useI18n();
  if (!props.recap) return null;
  const copy = followupRecapMessages[language];
  const key = followupKey(props.recap);
  const list = suggestions.length > 0;
  const inlineKey = inline?.trim() ? followupKey(inline) : null;
  const inlineMatch = inlineKey !== null && inlineKey === key;
  const listMatch = suggestions.some((text) => followupKey(text) === key);
  const cue = inlineMatch
    ? copy.inline
    : list
      ? copy.list
      : inlineKey
        ? copy.inline
        : null;
  const duplicate = inlineMatch || listMatch;
  if (cue && duplicate) {
    return (
      <div
        className="flex min-w-0 items-center gap-1 px-2"
        data-web-shell-automatic-recap
      >
        <span className="min-w-0 flex-1 text-xs text-foreground" role="status">
          {cue}
        </span>
        <Button
          aria-label={t('recap.dismiss')}
          onClick={props.onDismiss}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <XIcon aria-hidden />
        </Button>
      </div>
    );
  }
  return (
    <>
      <AutoRecapHint {...props} />
      {cue && (
        <div className="px-2 text-xs text-foreground" role="status">
          {cue}
        </div>
      )}
    </>
  );
}
