/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowUpRightIcon,
  CornerDownRightIcon,
  SparklesIcon,
} from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useI18n } from '../i18n';
import { Button } from './ui/button';

function followupKey(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ');
}

export interface FollowupSuggestionsProps {
  readonly suggestions: readonly string[];
  readonly disabled?: boolean;
  readonly onSelect: (text: string) => void;
}

/**
 * Clickable follow-up prompt list rendered directly beneath the latest
 * completed assistant turn (inside the transcript tail). Clicking an option
 * submits it immediately while leaving any unsent composer draft intact; the
 * list clears as soon as a follow-up is clicked or a new turn begins.
 */
export function FollowupSuggestions({
  suggestions,
  disabled = false,
  onSelect,
}: FollowupSuggestionsProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);

  useEffect(() => {
    firingRef.current = false;
  }, [suggestions]);

  if (suggestions.length === 0) return null;

  return (
    <div
      className="mt-3 mb-2 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
    >
      <div className="mb-1.5 flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        <SparklesIcon
          size={12}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0 opacity-80"
        />
        <span>{t('chat.followupSuggestions')}</span>
      </div>
      <ul
        role="list"
        className="m-0 flex list-none flex-col divide-y divide-border/50 border-t border-border/50 p-0"
      >
        {suggestions.map((text) => (
          <li key={followupKey(text)} className="min-w-0">
            <Button
              type="button"
              variant="ghost"
              disabled={disabled}
              title={text}
              data-web-shell-followup-chip
              className="group h-auto min-h-[40px] w-full cursor-pointer items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-start text-[13.5px] font-normal leading-snug text-foreground/90 whitespace-normal transition-colors hover:bg-accent/55 hover:text-foreground disabled:cursor-default disabled:opacity-55 pointer-coarse:min-h-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                if (disabled || firingRef.current) return;
                firingRef.current = true;
                try {
                  onSelect(text);
                } finally {
                  queueMicrotask(() => {
                    firingRef.current = false;
                  });
                }
              }}
            >
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <CornerDownRightIcon
                  size={14}
                  strokeWidth={1.6}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-muted-foreground/70 transition-colors group-hover:text-foreground/80"
                />
                <span className="line-clamp-2 min-w-0 flex-1 break-words">
                  {text}
                </span>
              </span>
              <ArrowUpRightIcon
                size={14}
                strokeWidth={1.6}
                aria-hidden="true"
                className="shrink-0 text-muted-foreground/50 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground/80"
              />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
