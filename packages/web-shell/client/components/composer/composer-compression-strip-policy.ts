/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import type { ComposerCompressionStripProps } from './ComposerCompressionStrip';

export const COMPOSER_COMPRESSION_HIGH_WATERMARK_PCT = 80;
export const COMPOSER_COMPRESSION_NEXT_THRESHOLD_PCT = 90;
export const COMPOSER_COMPRESSION_FULL_PCT = 100;
export const COMPOSER_COMPRESSION_NARROW_QUERY = '(max-width: 520px)';

export interface ComposerCompressionStripVisibilityInput {
  controls?: Pick<
    ContextCompressionControls,
    'compressing' | 'result' | 'canCompress'
  >;
  tokenCount?: number;
  contextWindow?: number;
}

export function isComposerCompressionUsageKnown({
  tokenCount = 0,
  contextWindow = 0,
}: Pick<
  ComposerCompressionStripVisibilityInput,
  'tokenCount' | 'contextWindow'
>): boolean {
  return contextWindow > 0 && tokenCount > 0;
}

export function composerCompressionPercentage(
  tokenCount = 0,
  contextWindow = 0,
): number {
  return contextWindow > 0 ? (tokenCount / contextWindow) * 100 : 0;
}

export function composerCompressionHighWatermarkLevel(pct: number): number {
  if (pct >= COMPOSER_COMPRESSION_FULL_PCT) {
    return COMPOSER_COMPRESSION_FULL_PCT;
  }
  if (pct >= COMPOSER_COMPRESSION_NEXT_THRESHOLD_PCT) {
    return COMPOSER_COMPRESSION_NEXT_THRESHOLD_PCT;
  }
  return COMPOSER_COMPRESSION_HIGH_WATERMARK_PCT;
}

export function isComposerCompressionHighWatermarkUsage(
  tokenCount = 0,
  contextWindow = 0,
): boolean {
  if (!isComposerCompressionUsageKnown({ tokenCount, contextWindow })) {
    return false;
  }
  return (
    composerCompressionPercentage(tokenCount, contextWindow) >=
    COMPOSER_COMPRESSION_HIGH_WATERMARK_PCT
  );
}

export function isComposerCompressionHighWatermarkCandidate({
  controls,
  tokenCount = 0,
  contextWindow = 0,
}: ComposerCompressionStripVisibilityInput): boolean {
  if (!controls?.canCompress) return false;
  return isComposerCompressionHighWatermarkUsage(tokenCount, contextWindow);
}

export function hasComposerSubmissionAttachments(
  images: readonly unknown[] | undefined,
  files: readonly unknown[] | undefined,
  metadata: { inputAnnotations?: readonly unknown[] } | undefined,
): boolean {
  return (
    (images?.length ?? 0) > 0 ||
    (files?.length ?? 0) > 0 ||
    (metadata?.inputAnnotations?.length ?? 0) > 0
  );
}

export function buildComposerCompressionStripProps(
  controls: ContextCompressionControls | undefined,
  tokenCount: number | undefined,
  contextWindow: number | undefined,
  sessionId: string | undefined,
  onOpenContextUsage?: () => void,
  onReturnFocus?: () => void,
): ComposerCompressionStripProps {
  return {
    controls,
    tokenCount: tokenCount ?? 0,
    contextWindow: contextWindow ?? 0,
    sessionId: sessionId ?? undefined,
    onCancelCompress: controls?.cancelCompress,
    onOpenContextUsage,
    onReturnFocus,
  };
}
