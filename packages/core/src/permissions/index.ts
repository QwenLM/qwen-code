/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export * from './types.js';
export * from './rule-parser.js';
export { PermissionManager } from './permission-manager.js';
export type { PermissionManagerConfig } from './permission-manager.js';
export { extractShellOperations } from './shell-semantics.js';
export type { ShellOperation } from './shell-semantics.js';
export {
  AUTO_DENIAL_ANTI_BYPASS_RULE,
  AUTO_DENIAL_REPEATED_BLOCK_THRESHOLD,
  AUTO_DENIAL_SAFE_CONTINUATION_RULE,
  buildAutoDenialRecovery,
  formatAutoDenialMessage,
  type AutoDenialCategory,
  type AutoDenialRecovery,
  type AutoDenialRecoveryAction,
  type BuildAutoDenialRecoveryInput,
} from './auto-denial-recovery.js';
export {
  applyAutoModeDecision,
  confirmAutomaticReviewOnAllow,
  decorateAutoModeFallbackConfirmation,
  decorateClassifierUnavailableConfirmation,
  evaluateAutoMode,
  getAutoModeActionFingerprint,
  prepareAutoModeEvaluation,
  prepareAutoModeFallback,
  recordAutoModeAllow,
  formatClassifierBlockMessage,
  formatClassifierUnavailableFallbackMessage,
  type AutoModeUnavailableReason,
  getAutoModePermissionDeniedReason,
  type AutoModeDecision,
  type FallbackToAskReason,
  type AutoModeOutcome,
  type EvaluateAutoModeInput,
  type PermissionDeniedReason,
  SAFE_TOOL_ALLOWLIST,
  isInSafeToolAllowlist,
  isAutoModeProtectedWritePath,
  shouldFirePermissionDeniedForAutoMode,
  shouldClassifyAllShellForAutoMode,
  shouldForceAutoModeReviewForAllow,
  shouldRequireAutoModeReviewForAllow,
  shouldRunAutoModeForCall,
} from './autoMode.js';
export {
  evaluateShellAutoReview,
  type EvaluateShellAutoReviewInput,
  type ShellAutoReviewReason,
  type ShellAutoReviewResult,
} from './auto-shell-review.js';
export {
  type AutoModeDenialState,
  type DenialFallbackReason,
  AUTO_MODE_DENIAL_LIMITS,
  createDenialState,
  formatDenialStateLog,
  isApproveOutcome,
  isDenialFallbackReason,
  recordAllow,
  recordBlock,
  recordFallbackApprove,
  recordUnavailable,
  resetDenialState,
  shouldFallback,
} from './denialTracking.js';
export { MAX_TRANSCRIPT_MESSAGES } from './classifier-transcript.js';
export {
  isDestructiveCommand,
  extractLastUserPrompt,
  type DestructiveCommandResult,
} from './destructive-commands.js';
