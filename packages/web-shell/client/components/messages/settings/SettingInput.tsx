/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../../i18n';
import { Input } from '../../ui/input';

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
  type: 'number' | 'integer' | 'text';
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
  const currentValue = String(value ?? '');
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
    if (draft !== currentValue) {
      applyCommitResult(onCommit(draft), () => setDraft(currentValue));
    }
  };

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
