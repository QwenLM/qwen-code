/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatHeaderTitleState } from '../utils/session-header-title';

export function SessionHeaderTitle({
  title,
  loadingLabel,
}: {
  title: ChatHeaderTitleState;
  loadingLabel: string;
}) {
  if (title.kind === 'loading') {
    return (
      <span
        className="inline-block h-4 w-36 max-w-full align-middle animate-pulse rounded-md bg-muted"
        role="status"
        aria-label={loadingLabel}
        data-testid="chat-header-title-skeleton"
      />
    );
  }
  return <>{title.text}</>;
}
