/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { DaemonUserMessage } from '../adapters/messageTypes.js';
import type { PromptFile, PromptImage } from '../adapters/promptTypes.js';
import { startsWithShellBang } from '../components/composer/shell-mode-input.js';

export interface PendingWelcomePrompt {
  readonly token: symbol;
  readonly sourceVersion: number;
  readonly workspaceCwd: string | undefined;
  readonly allocatedSessionId?: string;
  readonly startedAt: number;
  readonly message: DaemonUserMessage;
}

export function shouldShowPendingWelcomePrompt(params: {
  startedWithoutSession: boolean;
  preserveComposer: boolean;
  retry?: boolean;
  optimisticUserMessage?: boolean;
  hasInFlightCreate: boolean;
  overloadPaused?: boolean;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  shellCommandEnabled?: boolean;
}): boolean {
  if (
    !params.startedWithoutSession ||
    params.preserveComposer ||
    params.retry ||
    params.optimisticUserMessage === false ||
    params.hasInFlightCreate ||
    params.overloadPaused
  ) {
    return false;
  }
  const trimmed = params.text.trimStart();
  if (
    trimmed.startsWith('/') ||
    (params.shellCommandEnabled !== false &&
      startsWithShellBang(trimmed) &&
      !/[\r\n]/.test(trimmed))
  ) {
    return false;
  }
  return (
    trimmed.length > 0 ||
    (params.images?.length ?? 0) > 0 ||
    (params.files?.length ?? 0) > 0
  );
}

export function createPendingWelcomePrompt(params: {
  token: symbol;
  sourceVersion: number;
  workspaceCwd: string | undefined;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  inputAnnotations?: DaemonInputAnnotation[];
  now?: number;
}): PendingWelcomePrompt {
  const startedAt = params.now ?? Date.now();
  const images =
    params.images && params.images.length > 0
      ? params.images.map(({ data, media_type }) => ({
          data,
          mimeType: media_type || 'image/png',
        }))
      : undefined;
  const files =
    params.files && params.files.length > 0
      ? params.files.map((file) => ({
          name: file.name,
          mimeType: file.media_type || 'text/plain',
          ...(file.text !== undefined ? { text: file.text } : {}),
          ...(file.data !== undefined ? { data: file.data } : {}),
        }))
      : undefined;
  const inputAnnotations =
    params.inputAnnotations && params.inputAnnotations.length > 0
      ? params.inputAnnotations
      : undefined;
  return {
    token: params.token,
    sourceVersion: params.sourceVersion,
    workspaceCwd: params.workspaceCwd,
    startedAt,
    message: {
      id: 'pending-welcome-user',
      role: 'user',
      content: params.text,
      timestamp: startedAt,
      ...(images ? { images } : {}),
      ...(files ? { files } : {}),
      ...(inputAnnotations ? { inputAnnotations } : {}),
    },
  };
}

export function resolveActivePendingWelcomePrompt(params: {
  pending: PendingWelcomePrompt | null;
  managedMode: boolean;
  currentSourceVersion: number;
  currentWorkspaceCwd: string | undefined;
  currentSessionId: string | undefined;
  projectedMessageCount: number;
}): PendingWelcomePrompt | null {
  const { pending } = params;
  if (
    !pending ||
    params.managedMode ||
    params.projectedMessageCount > 0 ||
    pending.sourceVersion !== params.currentSourceVersion ||
    pending.workspaceCwd !== params.currentWorkspaceCwd
  ) {
    return null;
  }
  if (
    params.currentSessionId !== undefined &&
    pending.allocatedSessionId !== params.currentSessionId
  ) {
    return null;
  }
  return pending;
}
