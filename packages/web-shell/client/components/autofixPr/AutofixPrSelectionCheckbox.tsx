/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type ReactNode } from 'react';
import styles from './AutofixPrSelectionCheckbox.module.css';

export interface AutofixPrSelectionCheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  children?: ReactNode;
  onToggle: () => void;
  testId?: string;
  className?: string;
}

export function AutofixPrSelectionCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  ariaLabel,
  children,
  onToggle,
  testId,
  className,
}: AutofixPrSelectionCheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  const classes = [styles.wrapper, disabled ? styles.disabled : '', className]
    .filter(Boolean)
    .join(' ');

  return (
    <label className={classes} data-testid={testId}>
      <input
        ref={inputRef}
        type="checkbox"
        className={styles.input}
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId ? `${testId}-input` : undefined}
        onChange={() => {
          if (!disabled) onToggle();
        }}
      />
      {children !== undefined && (
        <span className={styles.label}>{children}</span>
      )}
    </label>
  );
}
