/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useId, useState } from 'react';
import { AlarmClockIcon, CalendarDaysIcon, Undo2Icon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  buildSnoozePresets,
  defaultCustomSnoozeDate,
  formatDateTimeLocalInput,
  formatSnoozeTargetTime,
  parseCustomSnoozeInput,
} from './event-inbox-snooze';
import styles from './EventInboxPanel.module.css';

export interface InboxSnoozeTriggerButtonProps
  extends React.ComponentPropsWithoutRef<typeof Button> {
  compact?: boolean;
  label?: string;
}

/**
 * ForwardRef trigger wrapper for Radix `PopoverTrigger asChild` compatibility
 * across React 18 and React 19 hosts.
 */
export const InboxSnoozeTriggerButton = React.forwardRef<
  HTMLButtonElement,
  InboxSnoozeTriggerButtonProps
>(function InboxSnoozeTriggerButton(
  { compact = false, label, onClick, ...props },
  ref,
) {
  return (
    <Button
      ref={ref}
      type="button"
      size="xs"
      variant={compact ? 'ghost' : 'outline'}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
      {...props}
    >
      <AlarmClockIcon size={12} aria-hidden="true" />
      {!compact && label ? <span>{label}</span> : null}
    </Button>
  );
});

export interface InboxSnoozeMenuProps {
  onSnooze: (untilMs: number) => void;
  onUnsnooze?: () => void;
  isSnoozed?: boolean;
  variant?: 'card' | 'side';
  ariaLabel?: string;
  testId?: string;
}

export function InboxSnoozeMenu({
  onSnooze,
  onUnsnooze,
  isSnoozed = false,
  variant = 'card',
  ariaLabel,
  testId = 'event-inbox-snooze-trigger',
}: InboxSnoozeMenuProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerLabel = isSnoozed
    ? t('eventInbox.snooze.change')
    : t('eventInbox.snooze.action');

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <InboxSnoozeTriggerButton
          compact={variant === 'card'}
          label={triggerLabel}
          aria-label={ariaLabel ?? triggerLabel}
          title={triggerLabel}
          data-testid={testId}
        />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-64 max-w-[calc(100vw-1rem)] gap-1 p-1.5"
        data-testid="event-inbox-snooze-popover"
        onClick={(event) => event.stopPropagation()}
      >
        {open ? (
          <SnoozePopoverBody
            isSnoozed={isSnoozed}
            onSnooze={(untilMs) => {
              setOpen(false);
              onSnooze(untilMs);
            }}
            onUnsnooze={
              onUnsnooze
                ? () => {
                    setOpen(false);
                    onUnsnooze();
                  }
                : undefined
            }
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function SnoozePopoverBody({
  isSnoozed,
  onSnooze,
  onUnsnooze,
}: {
  isSnoozed: boolean;
  onSnooze: (untilMs: number) => void;
  onUnsnooze?: () => void;
}) {
  const { t, language } = useI18n();
  const customInputId = useId();
  const [openedAt] = useState(() => new Date());
  const [customOpen, setCustomOpen] = useState(false);
  const [customValue, setCustomValue] = useState(() =>
    formatDateTimeLocalInput(defaultCustomSnoozeDate(openedAt)),
  );
  const [customError, setCustomError] = useState<string | null>(null);

  const presets = buildSnoozePresets(openedAt);
  const nowMs = openedAt.getTime();

  const handleCustomSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = parseCustomSnoozeInput(customValue, new Date());
    if (!parsed.ok) {
      setCustomError(
        parsed.reason === 'past'
          ? t('eventInbox.snooze.errorPast')
          : parsed.reason === 'too_far'
            ? t('eventInbox.snooze.errorTooFar')
            : t('eventInbox.snooze.errorInvalid'),
      );
      return;
    }
    setCustomError(null);
    onSnooze(parsed.until.getTime());
  };

  return (
    <div className={styles.snoozeMenu} role="group">
      {isSnoozed && onUnsnooze ? (
        <>
          <button
            type="button"
            className={styles.snoozeMenuItem}
            onClick={onUnsnooze}
            data-testid="event-inbox-snooze-menu-unsnooze"
          >
            <Undo2Icon size={13} aria-hidden="true" />
            <span className={styles.snoozeMenuItemLabel}>
              {t('eventInbox.snooze.unsnooze')}
            </span>
          </button>
          <div className={styles.snoozeMenuSeparator} />
        </>
      ) : null}

      {presets.map((preset) => (
        <button
          key={preset.id}
          type="button"
          className={styles.snoozeMenuItem}
          data-testid={`event-inbox-snooze-preset-${preset.id}`}
          onClick={() => {
            const targetMs =
              preset.id === 'in_1_hour'
                ? Math.max(preset.until.getTime(), Date.now() + 60 * 60 * 1000)
                : preset.until.getTime();
            if (targetMs <= Date.now()) return;
            onSnooze(targetMs);
          }}
        >
          <AlarmClockIcon
            size={13}
            className="text-muted-foreground"
            aria-hidden="true"
          />
          <span className={styles.snoozeMenuItemLabel}>
            {t(`eventInbox.snooze.preset.${preset.id}`)}
          </span>
          <span className={styles.snoozeMenuItemHint}>
            {formatSnoozeTargetTime(preset.until.getTime(), nowMs, language)}
          </span>
        </button>
      ))}

      <div className={styles.snoozeMenuSeparator} />

      {!customOpen ? (
        <button
          type="button"
          className={styles.snoozeMenuItem}
          data-testid="event-inbox-snooze-custom-toggle"
          onClick={() => {
            setCustomValue(
              formatDateTimeLocalInput(defaultCustomSnoozeDate(new Date())),
            );
            setCustomError(null);
            setCustomOpen(true);
          }}
        >
          <CalendarDaysIcon
            size={13}
            className="text-muted-foreground"
            aria-hidden="true"
          />
          <span className={styles.snoozeMenuItemLabel}>
            {t('eventInbox.snooze.custom')}
          </span>
        </button>
      ) : (
        <form
          className={styles.snoozeCustomForm}
          onSubmit={handleCustomSubmit}
          noValidate
        >
          <label htmlFor={customInputId} className={styles.snoozeCustomLabel}>
            {t('eventInbox.snooze.customLabel')}
          </label>
          <input
            id={customInputId}
            type="datetime-local"
            className={styles.snoozeCustomInput}
            value={customValue}
            min={formatDateTimeLocalInput(new Date(Date.now() + 60_000))}
            aria-invalid={customError !== null}
            onChange={(event) => {
              setCustomValue(event.target.value);
              if (customError) setCustomError(null);
            }}
            data-testid="event-inbox-snooze-custom-input"
          />
          {customError ? (
            <p
              role="alert"
              className={styles.snoozeCustomError}
              data-testid="event-inbox-snooze-custom-error"
            >
              {customError}
            </p>
          ) : null}
          <div className={styles.snoozeCustomActions}>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setCustomOpen(false);
                setCustomError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              size="xs"
              variant="default"
              data-testid="event-inbox-snooze-custom-apply"
            >
              {t('eventInbox.snooze.apply')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
