/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LoaderCircleIcon } from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import type {
  CompressOutcome,
  ContextCompressionControls,
} from '../../hooks/useContextUsageControls';
import { useI18n } from '../../i18n';
import { contextCompressionDisabledReasonMessageKey } from '../context-compression-ux-messages';
import { Button } from '../ui/button';
import { MAX_COMPRESS_INSTRUCTIONS_CHARS } from './context-compression-modes-messages';
import styles from './ContextCompressionActions.module.css';

export { MAX_COMPRESS_INSTRUCTIONS_CHARS };
const INSTRUCTIONS_COUNTER_THRESHOLD = 1600;

export interface ContextCompressionActionsProps {
  controls?: ContextCompressionControls;
  onOpenDetails?: () => void;
  onOpenCompactionSettings?: () => void;
  onShowSnapshot?: () => void;
  preserveFocus?: () => void;
  onRequestPin?: () => void;
  instructions: string;
  onInstructionsChange: (value: string) => void;
  getLatestInstructions: () => string;
  instructionsOpen: boolean;
  onInstructionsOpenChange: (open: boolean) => void;
  disabledReasonId?: string;
}

export function ContextCompressionActions({
  controls,
  onOpenDetails,
  onOpenCompactionSettings,
  onShowSnapshot,
  preserveFocus,
  onRequestPin,
  instructions,
  onInstructionsChange,
  getLatestInstructions,
  instructionsOpen,
  onInstructionsOpenChange,
  disabledReasonId,
}: ContextCompressionActionsProps) {
  const { t } = useI18n();
  const id = useId();
  const [submitting, setSubmitting] = useState(false);
  const composing = useRef(false);
  const mounted = useRef(true);
  const formRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const activeElement = () => {
    const doc = formRef.current?.ownerDocument ?? document;
    let active: Element | null = doc.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A reopened card remounts with the form already open; focusing then would
  // steal focus from the ring (or the composer during a hover preview).
  const wasInstructionsOpen = useRef(instructionsOpen);
  useEffect(() => {
    if (instructionsOpen && !wasInstructionsOpen.current)
      inputRef.current?.focus();
    wasInstructionsOpen.current = instructionsOpen;
  }, [instructionsOpen]);

  const trimmedInstructions = instructions.trim();
  const charCount = instructions.length;
  const atLimit = charCount >= MAX_COMPRESS_INSTRUCTIONS_CHARS;
  const showCounter = charCount >= INSTRUCTIONS_COUNTER_THRESHOLD || atLimit;
  const disabledReason =
    controls && !controls.compressing && !controls.canCompress
      ? controls.disabledReason
      : undefined;
  const disabledReasonText = disabledReason
    ? t(contextCompressionDisabledReasonMessageKey(disabledReason))
    : undefined;

  const submitInstructions = async () => {
    if (
      !controls ||
      !controls.canCompress ||
      !trimmedInstructions ||
      submitting
    ) {
      return;
    }
    const submitted = trimmedInstructions;
    if (activeElement() === submitRef.current) inputRef.current?.focus();
    setSubmitting(true);
    try {
      let outcome: CompressOutcome | void;
      try {
        outcome = await controls.compress({
          instructions: submitted,
        });
      } catch {
        return;
      }
      const succeeded =
        outcome === undefined ||
        outcome === 'completed' ||
        outcome === 'compressed' ||
        outcome === 'noop';
      if (!succeeded) return;
      if (getLatestInstructions().trim() !== submitted) return;
      const formHadFocus = Boolean(formRef.current?.contains(activeElement()));
      onInstructionsChange('');
      onInstructionsOpenChange(false);
      if (mounted.current && formHadFocus) toggleRef.current?.focus();
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  };

  const handleInstructionsKeyDown = (
    event: KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (
      event.key !== 'Enter' ||
      event.shiftKey ||
      composing.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void submitInstructions();
  };

  if (
    !controls &&
    !onOpenDetails &&
    !onOpenCompactionSettings &&
    !onShowSnapshot
  )
    return null;

  return (
    <div className={styles.root}>
      <div className={styles.actionRow}>
        {controls && (
          <span
            title={
              !controls.canCompress && !controls.compressing
                ? (disabledReasonText ?? t('contextUsage.compressUnavailable'))
                : undefined
            }
          >
            {controls.compressing ? (
              controls.canCancel ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={styles.actionButton}
                  disabled={Boolean(controls.cancelling)}
                  onClick={() => {
                    preserveFocus?.();
                    void controls.cancel?.();
                  }}
                >
                  {t(
                    controls.cancelling
                      ? 'contextCompressionUx.cancelling'
                      : 'contextCompressionUx.cancel',
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={styles.actionButton}
                  disabled
                  aria-label={t('contextUsage.compressing')}
                >
                  <LoaderCircleIcon
                    aria-hidden="true"
                    className="size-3.5 animate-spin motion-reduce:animate-none"
                  />
                </Button>
              )
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={styles.actionButton}
                disabled={!controls.canCompress}
                aria-describedby={disabledReason ? disabledReasonId : undefined}
                onClick={() => {
                  preserveFocus?.();
                  void controls.compress();
                }}
              >
                {t('contextUsage.compress')}
              </Button>
            )}
          </span>
        )}
        {onOpenCompactionSettings && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={styles.actionButton}
            onClick={onOpenCompactionSettings}
          >
            {t('contextUsage.compactionSettings')}
          </Button>
        )}
        {onOpenDetails && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={styles.actionButton}
            onClick={onOpenDetails}
          >
            {t('contextUsage.viewDetails')}
          </Button>
        )}
        {onShowSnapshot && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={styles.actionButton}
            onClick={onShowSnapshot}
          >
            {t('contextCompressionModes.viewSnapshot')}
          </Button>
        )}
      </div>
      {controls?.supportsCustomInstructions && (
        <div className={styles.instructions}>
          <Button
            ref={toggleRef}
            type="button"
            variant="ghost"
            size="sm"
            className={`${styles.actionButton} ${styles.instructionsToggle}`}
            aria-expanded={instructionsOpen}
            aria-controls={instructionsOpen ? `${id}-instructions` : undefined}
            disabled={!controls.canCompress && !instructionsOpen}
            onClick={() => {
              if (instructionsOpen) {
                onInstructionsOpenChange(false);
                return;
              }
              onRequestPin?.();
              onInstructionsOpenChange(true);
            }}
          >
            {t(
              instructionsOpen
                ? 'contextCompressionModes.hideInstructions'
                : 'contextCompressionModes.addInstructions',
            )}
          </Button>
          {instructionsOpen && (
            <div
              ref={formRef}
              id={`${id}-instructions`}
              className={styles.instructionsForm}
            >
              <label className="sr-only" htmlFor={`${id}-input`}>
                {t('contextCompressionModes.instructionsLabel')}
              </label>
              <textarea
                ref={inputRef}
                id={`${id}-input`}
                className={styles.instructionsInput}
                data-web-shell-context-instructions
                aria-describedby={`${id}-instructions-hint`}
                rows={3}
                maxLength={MAX_COMPRESS_INSTRUCTIONS_CHARS}
                value={instructions}
                placeholder={t(
                  'contextCompressionModes.instructionsPlaceholder',
                )}
                onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
                  onInstructionsChange(
                    event.target.value.slice(
                      0,
                      MAX_COMPRESS_INSTRUCTIONS_CHARS,
                    ),
                  )
                }
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={() => {
                  composing.current = false;
                }}
                onKeyDown={handleInstructionsKeyDown}
              />
              <div className={styles.instructionsMeta}>
                <span id={`${id}-instructions-hint`}>
                  {t('contextCompressionModes.instructionsHint')}
                </span>
                {showCounter && (
                  <span
                    className={atLimit ? styles.counterAtLimit : styles.counter}
                    data-at-limit={atLimit ? 'true' : undefined}
                  >
                    {t('contextCompressionModes.instructionsCounter', {
                      count: charCount,
                      max: MAX_COMPRESS_INSTRUCTIONS_CHARS,
                    })}
                  </span>
                )}
              </div>
              {atLimit && (
                <span className={styles.limitWarning} role="status">
                  {t('contextCompressionModes.instructionsLimit', {
                    max: MAX_COMPRESS_INSTRUCTIONS_CHARS,
                  })}
                </span>
              )}
              <div className={styles.instructionsSubmitRow}>
                <Button
                  ref={submitRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  className={styles.actionButton}
                  disabled={
                    !controls.canCompress || !trimmedInstructions || submitting
                  }
                  onClick={() => void submitInstructions()}
                >
                  {t('contextCompressionModes.compressWithInstructions')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
