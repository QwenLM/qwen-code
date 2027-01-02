/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cn } from '@/lib/utils';

export function RunningRingIcon({
  className,
  label,
}: {
  className?: string;
  label?: string;
}) {
  return (
    <svg
      className={cn(
        'animate-spin [animation-duration:1.15s] motion-reduce:animate-none',
        className,
      )}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth={1.7}
      data-running-ring=""
      data-slot={label ? 'spinner' : undefined}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeOpacity="0.22"
      />
      <path
        d="M4.206 16.5a9 9 0 0 1 12.294-12.294"
        stroke="currentColor"
        strokeLinecap="round"
      />
    </svg>
  );
}
