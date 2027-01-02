/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  MAX_CUSTOM_WAKE_HORIZON_MS,
  caseWakeKey,
  computeTomorrowMorning,
  getCaseEventVersions,
  isValidCustomWakeTime,
  type CaseWakeCondition,
  type CaseWakeEntry,
} from './inbox-case-wake';
import styles from './InboxCaseWakePicker.module.css';

const ONE_MINUTE_MS = 60 * 1000;
const THIRTY_MINUTES_MS = 30 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const wakeTimeFormatters = new Map<string, Intl.DateTimeFormat>();

export interface InboxCaseWakePickerProps {
  item: DaemonInboxCase;
  entry?: CaseWakeEntry;
  sessionBusy?: boolean;
  onSet: (condition: CaseWakeCondition) => void;
  onClear: () => void;
}

function formatWakeTime(at: number, language: string) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  let formatter = wakeTimeFormatters.get(language);
  if (!formatter && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
    formatter = new Intl.DateTimeFormat(language, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    wakeTimeFormatters.set(language, formatter);
  }
  return (
    <time dateTime={date.toISOString()}>
      {formatter ? formatter.format(date) : date.toLocaleString(language)}
    </time>
  );
}

function formatLocalDateTimeInput(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function parseLocalDateTimeInput(raw: string): number | undefined {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    trimmed,
  );
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return undefined;
  }
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function WakePickerBody({
  item,
  entry,
  sessionBusy = false,
  onSet,
  onClear,
}: InboxCaseWakePickerProps) {
  const { language, t } = useI18n();
  const label = (key: string) => t(`eventInbox.wake.${key}`);
  const panelId = useId();
  const customInputId = useId();
  const errorId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);

  const [open, setOpen] = useState(false);
  const [customValue, setCustomValue] = useState('');
  const [submitInvalid, setSubmitInvalid] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);

  useEffect(() => {
    if (focusRequest === 0) return;
    toggleRef.current?.focus();
  }, [focusRequest]);

  const now = Date.now();
  const trimmedCustom = customValue.trim();
  const parsedCustom = trimmedCustom
    ? parseLocalDateTimeInput(trimmedCustom)
    : undefined;
  const customValid =
    parsedCustom !== undefined && isValidCustomWakeTime(parsedCustom, now);
  const showInvalid =
    (trimmedCustom.length > 0 && !customValid) || submitInvalid;
  const canWakeOnSessionIdle = Boolean(
    sessionBusy && item.sessionId && item.sessionId.trim().length > 0,
  );

  function applyCondition(condition: CaseWakeCondition) {
    onSet(condition);
    setOpen(false);
    setCustomValue('');
    setSubmitInvalid(false);
    setFocusRequest((value) => value + 1);
  }

  function handleCustomSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const currentNow = Date.now();
    const parsed = parseLocalDateTimeInput(customValue);
    if (parsed === undefined || !isValidCustomWakeTime(parsed, currentNow)) {
      setSubmitInvalid(true);
      return;
    }
    applyCondition({ kind: 'until', until: parsed });
  }

  function handleRootKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!open || event.key !== 'Escape') return;
    event.stopPropagation();
    setOpen(false);
    toggleRef.current?.focus();
  }

  function renderActiveCondition(active: CaseWakeEntry) {
    switch (active.condition.kind) {
      case 'until':
        return (
          <span>
            {label('activeUntil')}{' '}
            {formatWakeTime(active.condition.until, language)}
          </span>
        );
      case 'session_idle':
        return (
          <span>
            {label('activeSessionIdle')} ·{' '}
            <bdi>{active.condition.sessionId}</bdi>
          </span>
        );
      case 'case_updated':
        return <span>{label('activeCaseUpdated')}</span>;
    }
  }

  return (
    <div
      className={styles.root}
      data-testid="inbox-case-wake-picker"
      onKeyDown={handleRootKeyDown}
    >
      <div className={styles.summaryRow}>
        {entry && (
          <>
            <span
              className={styles.activeBadge}
              data-testid="inbox-case-wake-active"
            >
              {renderActiveCondition(entry)}
            </span>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid="inbox-case-wake-clear"
              onClick={() => {
                setOpen(false);
                onClear();
                setFocusRequest((value) => value + 1);
              }}
            >
              {label('wakeNow')}
            </Button>
          </>
        )}
        <Button
          ref={toggleRef}
          type="button"
          size="xs"
          variant="outline"
          aria-expanded={open}
          aria-controls={panelId}
          data-testid="inbox-case-wake-toggle"
          onClick={() => {
            setOpen((prev) => !prev);
            setSubmitInvalid(false);
          }}
        >
          {entry ? label('change') : label('later')}
        </Button>
      </div>

      {open && (
        <div
          id={panelId}
          className={styles.panel}
          data-testid="inbox-case-wake-panel"
        >
          <div className={styles.presets}>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                applyCondition({
                  kind: 'until',
                  until: Date.now() + THIRTY_MINUTES_MS,
                })
              }
            >
              {label('in30m')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                applyCondition({
                  kind: 'until',
                  until: Date.now() + TWO_HOURS_MS,
                })
              }
            >
              {label('in2h')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                applyCondition({
                  kind: 'until',
                  until: computeTomorrowMorning(Date.now()),
                })
              }
            >
              {label('tomorrowMorning')}
            </Button>
            {canWakeOnSessionIdle && item.sessionId && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  applyCondition({
                    kind: 'session_idle',
                    sessionId: item.sessionId!,
                    workspaceId: item.workspaceId,
                  })
                }
              >
                {label('sessionIdle')}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                applyCondition({
                  kind: 'case_updated',
                  updatedAt: item.updatedAt,
                  eventVersions: getCaseEventVersions(item),
                })
              }
            >
              {label('nextUpdate')}
            </Button>
          </div>

          <form
            className={styles.customForm}
            noValidate
            onSubmit={handleCustomSubmit}
          >
            <label className={styles.customLabel} htmlFor={customInputId}>
              {label('customLabel')}
            </label>
            <div className={styles.customControls}>
              <Input
                id={customInputId}
                type="datetime-local"
                className={styles.customInput}
                value={customValue}
                min={formatLocalDateTimeInput(now + ONE_MINUTE_MS)}
                max={formatLocalDateTimeInput(now + MAX_CUSTOM_WAKE_HORIZON_MS)}
                aria-invalid={showInvalid ? 'true' : undefined}
                aria-describedby={showInvalid ? errorId : undefined}
                onChange={(event) => {
                  setCustomValue(event.target.value);
                  setSubmitInvalid(false);
                }}
              />
              <Button
                type="submit"
                size="xs"
                variant="default"
                disabled={trimmedCustom.length === 0 || !customValid}
              >
                {label('customApply')}
              </Button>
            </div>
            {showInvalid && (
              <p id={errorId} role="alert" className={styles.error}>
                {label('customInvalid')}
              </p>
            )}
          </form>

          <p className={styles.note}>{label('earlyWakeNote')}</p>
        </div>
      )}
    </div>
  );
}

export function InboxCaseWakePicker(props: InboxCaseWakePickerProps) {
  if (props.item.state !== 'awaiting_user') return null;
  return (
    <WakePickerBody
      key={caseWakeKey(props.item.workspaceId, props.item.id)}
      {...props}
    />
  );
}
