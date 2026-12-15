/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, type ReactNode } from 'react';
import { ChartGanttIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import type { ChatTarget } from './trajectory-links';

export const OpenTrajectory = createContext<
  ((target: ChatTarget) => void) | undefined
>(undefined);

/** Provides the chat-side jump only while a trajectory session is live. */
export function OpenTrajectoryScope({
  sessionId,
  openFromChat,
  children,
}: {
  sessionId: string | undefined;
  openFromChat: ((target: ChatTarget) => void) | undefined;
  children: ReactNode;
}) {
  return (
    <OpenTrajectory.Provider value={sessionId ? openFromChat : undefined}>
      {children}
    </OpenTrajectory.Provider>
  );
}

export function TrajectoryLink({
  target,
  className,
}: {
  target: ChatTarget;
  className: string;
}) {
  const open = useContext(OpenTrajectory);
  const { t } = useI18n();
  if (!open) return null;
  const label = t('trajectory.link.open');
  return (
    <button
      type="button"
      className={className}
      title={label}
      aria-label={label}
      onClick={() => open(target)}
    >
      <ChartGanttIcon size={14} aria-hidden="true" />
    </button>
  );
}
