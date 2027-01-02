/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LoaderCircleIcon } from 'lucide-react';
import { Button } from '../components/ui/button';

/**
 * Backend-agnostic error + retry block for asynchronously loaded session
 * lists. `inline` matches the archived workspace-group row (small, truncated,
 * retry beside the message); the default stacked form matches the managed
 * archive list (message above a full-size retry button). The retry action is
 * disabled while a reload is in flight so a source cannot be re-queried twice.
 */
export function ListErrorRetry({
  error,
  retryLabel,
  onRetry,
  disabled = false,
  inline = false,
}: {
  error: string;
  retryLabel: string;
  onRetry: () => void;
  disabled?: boolean;
  inline?: boolean;
}) {
  if (inline) {
    return (
      <div
        role="alert"
        className="mt-1.5 flex items-center gap-2 px-1 text-xs text-muted-foreground"
      >
        <span className="min-w-0 flex-1 truncate">{error}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={onRetry}
        >
          {retryLabel}
        </Button>
      </div>
    );
  }
  return (
    <div>
      <p role="alert">{error}</p>
      <Button variant="ghost" disabled={disabled} onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}

/**
 * Backend-agnostic "load more" pagination action. The default form is the
 * centered outline button with a spinner used by the archived workspace
 * groups; `ghost` matches the managed archive list's inline text button. Both
 * disable while loading so a page cannot be requested twice, and the spinner
 * only renders in the centered form.
 */
export function ListLoadMore({
  label,
  loading,
  onClick,
  ariaLabel,
  ghost = false,
}: {
  label: string;
  loading: boolean;
  onClick: () => void;
  ariaLabel?: string;
  ghost?: boolean;
}) {
  const button = (
    <Button
      type="button"
      variant={ghost ? 'ghost' : 'outline'}
      size={ghost ? undefined : 'sm'}
      disabled={loading}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {!ghost && loading && (
        <LoaderCircleIcon
          className="animate-spin"
          size={14}
          aria-hidden="true"
        />
      )}
      {label}
    </Button>
  );
  return ghost ? (
    button
  ) : (
    <div className="mt-2 flex justify-center">{button}</div>
  );
}
