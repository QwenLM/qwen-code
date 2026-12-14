/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

export type SessionBackgroundMode =
  | 'none'
  | 'background-only'
  | 'concurrent-background';

export type SidebarBackgroundTagVariant = 'background-only' | 'concurrent';

export interface SessionBackgroundStatus {
  mode: SessionBackgroundMode;
  backgroundOnly: boolean;
  concurrentBackground: boolean;
  hasBackgroundTasks: boolean;
}

export function classifySessionBackgroundState(
  session: Pick<
    DaemonSessionSummary,
    'hasActivePrompt' | 'hasRunningBackgroundTasks'
  >,
): SessionBackgroundStatus {
  const hasBackgroundTasks = session.hasRunningBackgroundTasks === true;
  if (!hasBackgroundTasks) {
    return {
      mode: 'none',
      backgroundOnly: false,
      concurrentBackground: false,
      hasBackgroundTasks: false,
    };
  }
  const backgroundOnly = !session.hasActivePrompt;
  return {
    mode: backgroundOnly ? 'background-only' : 'concurrent-background',
    backgroundOnly,
    concurrentBackground: !backgroundOnly,
    hasBackgroundTasks: true,
  };
}

export function getSidebarBackgroundTagVariant(options: {
  status: SessionBackgroundStatus;
  useActionSheet: boolean;
  detailed: boolean;
  hasAttention: boolean;
  liveStarting?: boolean;
}): SidebarBackgroundTagVariant | null {
  if (options.liveStarting || options.hasAttention) return null;
  if (options.status.backgroundOnly) {
    return 'background-only';
  }
  if (
    options.status.concurrentBackground &&
    (options.useActionSheet || options.detailed)
  ) {
    return 'concurrent';
  }
  return null;
}

export function getSidebarBackgroundTagKeys(
  variant: SidebarBackgroundTagVariant,
): { shortKey: string; ariaKey: string } {
  return variant === 'concurrent'
    ? {
        shortKey: 'bgStatus.sidebar.concurrentShort',
        ariaKey: 'bgStatus.sidebar.concurrentAria',
      }
    : {
        shortKey: 'bgStatus.sidebar.bgOnlyShort',
        ariaKey: 'bgStatus.sidebar.bgOnlyAria',
      };
}

export function resolveLastChatTimestamp(
  session: Pick<DaemonSessionSummary, 'lastUserPromptAt' | 'recencyAt'>,
): string | undefined {
  const promptTime = session.lastUserPromptAt?.trim();
  if (promptTime) return promptTime;
  const recencyTime = session.recencyAt?.trim();
  if (recencyTime) return recencyTime;
  return undefined;
}
