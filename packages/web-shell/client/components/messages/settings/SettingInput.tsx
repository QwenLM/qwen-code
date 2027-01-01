/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../../i18n';
import { Input } from '../../ui/input';
import { Textarea } from '../../ui/textarea';

// A commit may be rejected (busy session, failed command). The saved value
// does not change in that case, so the draft has to be restored explicitly.
export function applyCommitResult(result: unknown, restore: () => void): void {
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    void (result as Promise<unknown>).then(
      (applied) => {
        if (applied === false) restore();
      },
      () => restore(),
    );
    return;
  }
  if (result === false) restore();
}

export function SettingInput({
  name,
  label,
  type,
  value,
  minimum,
  maximum,
  disabled,
  invalid,
  onCommit,
  onValidationError,
  onClearError,
  onClearValidationError,
  placeholder,
  className = 'w-[min(80px,50vw)] max-md:w-full',
}: {
  name: string;
  label: string;
  type: 'number' | 'integer' | 'text' | 'hints';
  value: unknown;
  minimum?: number;
  maximum?: number;
  disabled: boolean;
  invalid?: boolean;
  onCommit: (value: unknown) => unknown;
  onValidationError: (message: string) => void;
  onClearError: () => void;
  onClearValidationError: () => void;
  placeholder?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const currentValue =
    type === 'hints' && Array.isArray(value)
      ? value.join('\n')
      : String(value ?? '');
  const [draft, setDraft] = useState(currentValue);
  const skipBlurCommitRef = useRef(false);
  const prevValueRef = useRef(currentValue);
  const clearValidationErrorRef = useRef(onClearValidationError);
  clearValidationErrorRef.current = onClearValidationError;

  useEffect(() => {
    setDraft(currentValue);
    if (prevValueRef.current !== currentValue) {
      prevValueRef.current = currentValue;
      clearValidationErrorRef.current();
    }
  }, [currentValue]);

  // A draft-local validation error belongs to this mounted input's edit, so
  // unmounting the row (category/scope switch or filter change) clears it
  // instead of annotating a fresh valid value on remount.
  useEffect(() => () => clearValidationErrorRef.current(), []);

  const commit = (event?: React.FocusEvent<HTMLInputElement>) => {
    if (skipBlurCommitRef.current) {
      skipBlurCommitRef.current = false;
      return;
    }
    if (
      name.startsWith('permissions.autoMode.') &&
      !draft.trim() &&
      !event?.currentTarget.validity.badInput
    ) {
      setDraft(currentValue);
      if (currentValue) onCommit(undefined);
      return;
    }
    if (type === 'hints') {
      if (draft === currentValue) return;
      const hints = draft
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      setDraft(hints.join('\n'));
      applyCommitResult(onCommit(hints), () => setDraft(currentValue));
      return;
    }
    if (type !== 'text') {
      if (event?.currentTarget.validity?.badInput) {
        setDraft(currentValue);
        onValidationError(t('settings.invalidNumber'));
        return;
      }
      const trimmed = draft.trim();
      if (trimmed === currentValue.trim()) {
        setDraft(currentValue);
        onClearError();
        return;
      }
      const parsed = Number(trimmed);
      if (!trimmed || !Number.isFinite(parsed)) {
        setDraft(currentValue);
        onValidationError(t('settings.invalidNumber'));
        return;
      }
      if (type === 'integer' && !Number.isInteger(parsed)) {
        setDraft(currentValue);
        onValidationError(t('settings.invalidInteger'));
        return;
      }
      if (
        (minimum !== undefined && parsed < minimum) ||
        (maximum !== undefined && parsed > maximum)
      ) {
        setDraft(currentValue);
        if (minimum !== undefined && maximum !== undefined) {
          onValidationError(
            t('settings.numberOutOfRange', { min: minimum, max: maximum }),
          );
        } else if (minimum !== undefined) {
          onValidationError(t('settings.numberTooSmall', { min: minimum }));
        } else if (maximum !== undefined) {
          onValidationError(t('settings.numberTooLarge', { max: maximum }));
        }
        return;
      }
      onClearError();
      if (parsed !== value) {
        applyCommitResult(onCommit(parsed), () => setDraft(currentValue));
      } else {
        setDraft(currentValue);
      }
      return;
    }
    onClearError();
    const nextValue =
      name === 'general.voice.language' ||
      name.startsWith('permissions.autoMode.')
        ? draft.trim()
        : name === 'ui.brand.name' && draft.length > 0 && !draft.trim()
          ? ''
          : draft;
    if (nextValue === currentValue) {
      if (draft !== currentValue) setDraft(currentValue);
      return;
    }
    // Keep in sync with MAX_BRAND_NAME_LENGTH and EDITABLE_LOGO in
    // packages/cli/src/services/web-shell-brand.ts; the daemon re-validates.
    if (name === 'ui.brand.name' && nextValue.length > 80) {
      onValidationError(t('settings.invalidBrandName'));
      return;
    }
    if (
      name === 'ui.brand.logoPath' &&
      nextValue &&
      !/^brand\/[A-Za-z0-9][A-Za-z0-9_-]*\.svg$/.test(nextValue)
    ) {
      onValidationError(t('settings.invalidBrandLogoPath'));
      return;
    }
    if (nextValue !== draft) setDraft(nextValue);
    applyCommitResult(onCommit(nextValue), () => setDraft(currentValue));
  };

  if (type === 'hints') {
    return (
      <Textarea
        name={name}
        aria-label={label}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        value={draft}
        className="w-72 max-w-full max-h-48 field-sizing-fixed"
        rows={3}
        onChange={(event) => {
          setDraft(event.target.value);
          onClearError();
        }}
        onBlur={() => commit()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.stopPropagation();
            skipBlurCommitRef.current = true;
            setDraft(currentValue);
            onClearError();
            event.currentTarget.blur();
          }
        }}
      />
    );
  }
  return (
    <Input
      type={type === 'text' ? 'text' : 'number'}
      name={name}
      min={type !== 'text' ? minimum : undefined}
      max={type !== 'text' ? maximum : undefined}
      step={type === 'integer' ? 1 : type === 'number' ? 'any' : undefined}
      autoComplete="off"
      aria-label={label}
      aria-invalid={invalid || undefined}
      value={draft}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      onChange={(event) => {
        setDraft(event.target.value);
        onClearError();
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          skipBlurCommitRef.current = true;
          setDraft(currentValue);
          onClearError();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

export const AUTO_COMPACT_THRESHOLD_KEY = 'context.autoCompactThreshold';

export function formatThresholdPercent(fraction: number) {
  return String(Number((fraction * 100).toFixed(2)));
}

export function PercentThresholdInput({
  name,
  label,
  value,
  defaultValue,
  minimum = 0.01,
  maximum = 1,
  disabled,
  onCommit,
  invalid,
  onInvalid,
  onClearError,
  onClearValidationError,
}: {
  name: string;
  label: string;
  value: unknown;
  defaultValue: number;
  minimum?: number;
  maximum?: number;
  disabled: boolean;
  onCommit: (value: number) => unknown;
  invalid: boolean;
  onInvalid: (message: string) => void;
  onClearError: () => void;
  onClearValidationError: () => void;
}) {
  const { t } = useI18n();
  const invalidStoredValue =
    typeof value === 'number' && !(value > 0 && value <= 1);
  const fraction =
    typeof value === 'number' && !invalidStoredValue ? value : defaultValue;
  const currentPercent = formatThresholdPercent(fraction);
  const [draft, setDraft] = useState(currentPercent);

  const edited = useRef(false);
  const clearValidationErrorRef = useRef(onClearValidationError);
  clearValidationErrorRef.current = onClearValidationError;
  useEffect(() => () => clearValidationErrorRef.current(), [value]);

  useEffect(() => {
    edited.current = false;
    setDraft(currentPercent);
  }, [value, currentPercent]);

  const commit = () => {
    // Older settings may have more precision or be below the editor minimum.
    if (!edited.current) {
      onClearValidationError();
      return;
    }
    edited.current = false;
    if (!invalidStoredValue && draft === currentPercent) return;
    const trimmed = draft.trim().replace(/%\s*$/, '');
    const parsed = Number(trimmed) / 100;
    if (
      !trimmed ||
      !Number.isFinite(parsed) ||
      parsed < minimum ||
      parsed > maximum
    ) {
      setDraft(currentPercent);
      onInvalid(
        t('settings.autoCompactThreshold.invalid', {
          min: formatThresholdPercent(minimum),
          max: formatThresholdPercent(maximum),
        }),
      );
      return;
    }
    const next = Number(parsed.toFixed(4));
    if (invalidStoredValue || next !== fraction) {
      applyCommitResult(onCommit(next), () => setDraft(currentPercent));
    } else {
      setDraft(currentPercent);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        type="text"
        inputMode="decimal"
        name={name}
        autoComplete="off"
        aria-label={`${label} (%)`}
        aria-invalid={invalid || undefined}
        value={draft}
        disabled={disabled}
        placeholder={formatThresholdPercent(defaultValue)}
        className="w-[min(80px,50vw)] max-md:w-full"
        onInput={() => {
          edited.current = true;
          onClearError();
        }}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            onClearError();
            edited.current = false;
            setDraft(currentPercent);
          }
        }}
      />
      <span aria-hidden="true" className="text-muted-foreground">
        %
      </span>
      {invalidStoredValue && (
        <span className="text-xs text-muted-foreground" role="status">
          {t('settings.invalidNumber')}{' '}
          {t('settings.defaultValue', { value: currentPercent + '%' })}
        </span>
      )}
    </div>
  );
}
