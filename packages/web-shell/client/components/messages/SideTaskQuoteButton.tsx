/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useRef, useState } from 'react';
import { QuoteIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { SideTaskQuoteContext } from '../reply-quote-bridge';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './AssistantMessage.module.css';

export function SideTaskQuoteButton({ content }: { content: string }) {
  const { t } = useI18n();
  const quoteToMain = useContext(SideTaskQuoteContext);
  const [quoteBlocked, setQuoteBlocked] = useState(false);
  const quoteButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!quoteToMain) setQuoteBlocked(false);
  }, [quoteToMain]);

  useEffect(() => {
    if (!quoteBlocked) return;
    const clearIfOutside = (event: PointerEvent) => {
      const button = quoteButtonRef.current;
      const inside =
        !!button &&
        (event.composedPath().includes(button) ||
          button.contains(event.target as Node | null));
      if (!inside) setQuoteBlocked(false);
    };
    document.addEventListener('pointerdown', clearIfOutside, true);
    return () =>
      document.removeEventListener('pointerdown', clearIfOutside, true);
  }, [quoteBlocked]);

  if (!quoteToMain) return null;

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={quoteButtonRef}
            type="button"
            className={`${styles.copyButton} ${styles.quoteButton}`}
            aria-label={t('sideTask.quoteToMain')}
            onClick={() => setQuoteBlocked(quoteToMain(content) === 'command')}
            onBlur={() => setQuoteBlocked(false)}
          >
            <QuoteIcon />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" variant="black">
          {t('sideTask.quoteToMain')}
        </TooltipContent>
      </Tooltip>
      {quoteBlocked && (
        <span role="status" className={styles.quoteBlocked}>
          {t('sideTask.quoteBlocked')}
        </span>
      )}
    </>
  );
}
