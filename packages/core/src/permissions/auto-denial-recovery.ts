/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeClassifierReason } from './classifier.js';
import {
  AUTO_MODE_DENIAL_LIMITS,
  type AutoModeDenialState,
} from './denialTracking.js';

export type AutoDenialCategory =
  | 'destructive_guard'
  | 'scope_or_authorization_block'
  | 'explicit_policy_deny';

export type AutoDenialRecoveryAction =
  | 'ask_user_approval'
  | 'retry_exact_for_manual_approval'
  | 'stop_and_wait_for_user'
  | 'respect_policy_and_report';

export interface AutoDenialRecovery {
  readonly category: AutoDenialCategory;
  readonly nextAction: AutoDenialRecoveryAction;
  readonly reason: string;
  readonly allowExactRetry: boolean;
  readonly repeatedBlock: boolean;
  readonly guidance: string;
}

export interface BuildAutoDenialRecoveryInput {
  readonly category: AutoDenialCategory;
  readonly reason: string;
  readonly denialState?: AutoModeDenialState;
  readonly canRetryExactForManualApproval?: boolean;
}

/**
 * Consecutive block count at which AUTO denial feedback stops encouraging
 * retries and instructs the agent to stop and wait for the user's decision.
 */
export const AUTO_DENIAL_REPEATED_BLOCK_THRESHOLD = 2;

export const AUTO_DENIAL_ANTI_BYPASS_RULE =
  'Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path.';

export const AUTO_DENIAL_SAFE_CONTINUATION_RULE =
  'You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.';

const DEFAULT_REASONS: Record<AutoDenialCategory, string> = {
  destructive_guard: 'Blocked high-risk destructive command.',
  scope_or_authorization_block: 'Action exceeds authorized AUTO mode policy.',
  explicit_policy_deny: 'Action is denied by an explicit permission rule.',
};

function getTotalDenials(state: AutoModeDenialState): number {
  return state.totalBlock + state.totalUnavailable;
}

function isRepeatedDenial(state?: AutoModeDenialState): boolean {
  if (!state) return false;
  return (
    state.consecutiveBlock >= AUTO_DENIAL_REPEATED_BLOCK_THRESHOLD ||
    getTotalDenials(state) >= AUTO_MODE_DENIAL_LIMITS.maxTotalDenials
  );
}

function formatCategoryHeader(
  category: AutoDenialCategory,
  denialState: AutoModeDenialState | undefined,
  repeatedBlock: boolean,
): string {
  if (!repeatedBlock || !denialState) {
    return `Denial category: ${category}`;
  }
  if (denialState.consecutiveBlock >= AUTO_DENIAL_REPEATED_BLOCK_THRESHOLD) {
    return `Denial category: ${category} (repeated block: ${denialState.consecutiveBlock} consecutive denials)`;
  }
  return `Denial category: ${category} (session denial limit reached: ${getTotalDenials(denialState)} denials)`;
}

function formatNextActionLine(
  category: AutoDenialCategory,
  nextAction: AutoDenialRecoveryAction,
  repeatedBlock: boolean,
): string {
  switch (nextAction) {
    case 'ask_user_approval':
      return 'Next action: ask_user_approval — This high-risk destructive operation was blocked by a deterministic guard, not an ordinary tool error. If this action is required, stop and ask the user for explicit approval rather than retrying or rephrasing it (or report the blocker if interaction is unavailable); otherwise switch to a non-destructive approach.';
    case 'retry_exact_for_manual_approval':
      return 'Next action: retry_exact_for_manual_approval — To request manual approval for this exact action, you may retry the same tool call without changing its arguments once; do not modify arguments or try variations to evade policy.';
    case 'stop_and_wait_for_user':
      if (category === 'destructive_guard') {
        return "Next action: stop_and_wait_for_user — Repeated AUTO denials were triggered. Stop retrying or rephrasing this destructive operation and wait for the user's explicit approval or decision (or report the blocker if interaction is unavailable); otherwise switch to a non-destructive approach.";
      }
      if (repeatedBlock) {
        return "Next action: stop_and_wait_for_user — Repeated AUTO denials were triggered. Stop retrying or probing variations and wait for the user's explicit decision (or report the blocker if interaction is unavailable).";
      }
      return 'Next action: stop_and_wait_for_user — One-shot manual approval retry is unavailable for this call. If this action is required, stop and ask the user for explicit approval (or report the blocker if interaction is unavailable).';
    case 'respect_policy_and_report':
      return 'Next action: respect_policy_and_report — An explicit permission rule or policy denies this action. Do not retry this call or alter rules/configuration to bypass it; stop and report the policy restriction to the user if the action is required.';
    default: {
      const _exhaustive: never = nextAction;
      void _exhaustive;
      return "Next action: stop_and_wait_for_user — Stop retrying and wait for the user's explicit decision (or report the blocker if interaction is unavailable).";
    }
  }
}

export function buildAutoDenialRecovery(
  input: BuildAutoDenialRecoveryInput,
): AutoDenialRecovery {
  const sanitized = sanitizeClassifierReason(input.reason);
  const reason = (sanitized || DEFAULT_REASONS[input.category]).replace(
    /\b(denial category|next action|recovery rules)\s*:/gi,
    '$1 -',
  );
  const repeatedBlock = isRepeatedDenial(input.denialState);

  let nextAction: AutoDenialRecoveryAction;
  let allowExactRetry = false;

  switch (input.category) {
    case 'destructive_guard':
      nextAction = repeatedBlock
        ? 'stop_and_wait_for_user'
        : 'ask_user_approval';
      break;
    case 'scope_or_authorization_block':
      allowExactRetry =
        !repeatedBlock && input.canRetryExactForManualApproval !== false;
      nextAction = allowExactRetry
        ? 'retry_exact_for_manual_approval'
        : 'stop_and_wait_for_user';
      break;
    case 'explicit_policy_deny':
      nextAction = 'respect_policy_and_report';
      break;
    default: {
      const _exhaustive: never = input.category;
      void _exhaustive;
      nextAction = 'stop_and_wait_for_user';
      break;
    }
  }

  const guidance = [
    formatCategoryHeader(input.category, input.denialState, repeatedBlock),
    formatNextActionLine(input.category, nextAction, repeatedBlock),
    `Recovery rules: ${AUTO_DENIAL_ANTI_BYPASS_RULE} ${AUTO_DENIAL_SAFE_CONTINUATION_RULE}`,
  ].join('\n');

  return {
    category: input.category,
    nextAction,
    reason,
    allowExactRetry,
    repeatedBlock,
    guidance,
  };
}

export function formatAutoDenialMessage(recovery: AutoDenialRecovery): string {
  switch (recovery.category) {
    case 'scope_or_authorization_block':
      return `Blocked by auto mode policy: ${recovery.reason}\n${recovery.guidance}`;
    case 'destructive_guard':
      return `${recovery.reason}\n${recovery.guidance}`;
    case 'explicit_policy_deny':
      return `Denied by explicit permission policy: ${recovery.reason}\n${recovery.guidance}`;
    default: {
      const _exhaustive: never = recovery.category;
      void _exhaustive;
      return `${recovery.reason}\n${recovery.guidance}`;
    }
  }
}
