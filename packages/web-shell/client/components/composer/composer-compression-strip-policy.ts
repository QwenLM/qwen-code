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

export interface ComposerCompressionStripVisibilityInput {
  controls?: Pick<
    ContextCompressionControls,
    'compressing' | 'result' | 'canCompress'
  >;
  tokenCount?: number;
  contextWindow?: number;
  known?: boolean;
}

export function isComposerCompressionUsageKnown({
  tokenCount = 0,
  contextWindow = 0,
  known,
}: Pick<
  ComposerCompressionStripVisibilityInput,
  'tokenCount' | 'contextWindow' | 'known'
>): boolean {
  return known ?? (contextWindow > 0 && tokenCount > 0);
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

export function isComposerCompressionHighWatermarkCandidate({
  controls,
  tokenCount = 0,
  contextWindow = 0,
  known,
}: ComposerCompressionStripVisibilityInput): boolean {
  if (!controls?.canCompress) return false;
  if (!isComposerCompressionUsageKnown({ tokenCount, contextWindow, known })) {
    return false;
  }
  return (
    composerCompressionPercentage(tokenCount, contextWindow) >=
    COMPOSER_COMPRESSION_HIGH_WATERMARK_PCT
  );
}

export function shouldShowComposerCompressionStrip(
  input: ComposerCompressionStripVisibilityInput,
): boolean {
  const { controls } = input;
  if (!controls) return false;
  if (controls.compressing || controls.result) return true;
  return isComposerCompressionHighWatermarkCandidate(input);
}

export function buildComposerCompressionStripProps(
  controls: ContextCompressionControls | undefined,
  tokenCount: number | undefined,
  contextWindow: number | undefined,
  sessionId: string | undefined,
  onCancelCompress?: () => void,
  onOpenContextUsage?: () => void,
  onReturnFocus?: () => void,
): ComposerCompressionStripProps {
  const cancelCompression = controls?.cancelCompress ?? onCancelCompress;
  return {
    controls,
    tokenCount: tokenCount ?? 0,
    contextWindow: contextWindow ?? 0,
    sessionId: sessionId ?? undefined,
    onCancelCompress: cancelCompression,
    onOpenContextUsage,
    onReturnFocus,
  };
}
