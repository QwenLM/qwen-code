/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../i18n';
import type { ChatHeaderTitleState } from '../utils/session-header-title';
import { Input } from './ui/input';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

export function SessionHeaderTitle({
  title,
  onRename,
}: {
  title: ChatHeaderTitleState;
  onRename?: (name: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [original, setOriginal] = useState<string>();
  const [saving, setSaving] = useState(false);
  if (title.kind === 'loading') {
    return (
      <span
        className="inline-block h-4 w-36 max-w-full align-middle animate-pulse rounded-md bg-muted"
        role="status"
        aria-label={t('session.resolving')}
        data-testid="chat-header-title-skeleton"
      />
    );
  }
  if (!onRename || title.kind !== 'title') return <>{title.text}</>;

  const label = t('local.rename');
  if (original !== undefined) {
    return (
      <Input
        autoFocus
        aria-label={label}
        className="h-7 max-w-full px-1.5 font-semibold"
        defaultValue={original}
        maxLength={256}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            setOriginal(undefined);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onBlur={(event) => {
          setOriginal(undefined);
          const next = event.currentTarget.value.trim();
          if (!next || next === original.trim() || next === title.text) return;
          setSaving(true);
          void onRename(next).finally(() => setSaving(false));
        }}
      />
    );
  }
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger
          className="block max-w-full cursor-pointer truncate rounded-md px-1.5 py-1 text-start hover:bg-muted focus-visible:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          aria-label={`${label}: ${title.text}`}
          disabled={saving}
          onClick={() => setOriginal(title.text)}
        >
          {title.text}
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={8}>
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
