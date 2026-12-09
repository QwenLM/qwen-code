/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * AUTO approval mode review filter, aligned with Qwen Code Next's
 * risk-blacklist policy (`risk_blacklist_v1`).
 *
 * Non-shell calls are auto-allowed unless they match an explicit `ask` rule,
 * target a protected configuration/hook path, or explicitly opt into review.
 * Shell-like calls (`run_shell_command`, `monitor`) are screened by
 * `evaluateShellAutoReview` (protected redirects/writes, dangerous commands,
 * dangerous removals, model `risk: true`, presets, or `classifyAllShell`) and
 * only sent to the LLM classifier when a risk trigger matches.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Content } from '@google/genai';
import type { TrustedUserAnswerSnapshot } from './trusted-user-answers.js';
import { ApprovalMode, type Config } from '../config/config.js';
import type { PermissionDeniedReason } from '../hooks/types.js';
export type { PermissionDeniedReason } from '../hooks/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { getToolCallRepeatKey } from '../tools/tool-call-repeat-key.js';
import type {
  AnyToolInvocation,
  AutoModeFallbackConfirmation,
  ToolCallConfirmationDetails,
} from '../tools/tools.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { classifyAction, type ClassifierResult } from './classifier.js';
import {
  consumePendingManualRetry,
  isDenialFallbackReason,
  recordAllow,
  recordBlock,
  recordUnavailable,
  shouldFallback,
  type AutoModeDenialState,
  type DenialFallbackReason,
} from './denialTracking.js';
import {
  evaluateShellAutoReview,
  hasProtectedShellWrite,
} from './auto-shell-review.js';
import type { PermissionCheckContext } from './types.js';

const autoModeDebugLogger = createDebugLogger('AUTO_MODE');

const PROTECTED_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.NOTEBOOK_EDIT,
]);

const SHELL_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.SHELL,
  ToolNames.MONITOR,
]);

/**
 * Predicate for whether the AUTO mode L5 branch should run for a given call.
 * Centralizes the rule "only when the session is in AUTO and the tool isn't
 * one that always needs direct user attention". Used by both the CLI
 * scheduler and the ACP Session path so they stay in sync.
 */
export function shouldRunAutoModeForCall(
  approvalMode: ApprovalMode,
  toolName: string,
): boolean {
  if (approvalMode !== ApprovalMode.AUTO) return false;
  if (toolName === ToolNames.ASK_USER_QUESTION) return false;
  if (toolName === ToolNames.EXIT_PLAN_MODE) return false;
  if (toolName === ToolNames.ENTER_PLAN_MODE) return false;
  return true;
}

/**
 * Leaf filenames protected from auto-approval because modifying them can
 * redirect shell startup, git behavior, or MCP tool execution. Aligned with
 * Qwen Code Next's `DANGEROUS_FILES`.
 */
const DANGEROUS_FILES: ReadonlySet<string> = new Set([
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
]);

/**
 * Directory segments protected from auto-approval. Aligned with Qwen Code
 * Next's `DANGEROUS_DIRECTORIES`.
 */
const DANGEROUS_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.vscode',
  '.idea',
  '.husky',
  '.qwen',
]);

/**
 * User/project-extensible and internal runtime subdirectories under `.qwen/`
 * (or `QWEN_HOME`) that are safe to edit without triggering classifier review.
 */
const SAFE_QWEN_SUBDIRS: ReadonlySet<string> = new Set([
  'commands',
  'agents',
  'skills',
  'worktrees',
  'memory',
  'agent-memory',
  'agent-memory-local',
  'plans',
]);

function normalizePathForAutoModePattern(filePath: string): string {
  return filePath.replace(/\\/g, '/').toLowerCase();
}

function isSafeQwenSubpath(relativePath: string): boolean {
  if (!relativePath || relativePath === 'todo.md') return true;
  const firstSegment = relativePath.split('/')[0] ?? '';
  if (SAFE_QWEN_SUBDIRS.has(firstSegment)) return true;
  // Auto-memory files live under `.qwen/projects/<project-id>/memory/...`.
  if (/^projects\/[^/]+\/memory(?:\/|$)/.test(relativePath)) return true;
  return false;
}

let qwenHomePrefixesCacheKey: string | undefined;
let qwenHomePrefixesCache: string[] | undefined;

function getNormalizedQwenHomePrefixes(): string[] {
  const qwenHome = process.env['QWEN_HOME'];
  if (!qwenHome) return [];
  if (
    qwenHomePrefixesCacheKey === qwenHome &&
    qwenHomePrefixesCache !== undefined
  ) {
    return qwenHomePrefixesCache;
  }

  const candidates = new Set<string>([path.resolve(qwenHome)]);
  if (qwenHome.startsWith('/') || /^[A-Za-z]:[\\/]/.test(qwenHome)) {
    candidates.add(qwenHome);
  }
  try {
    candidates.add(fs.realpathSync.native(qwenHome));
  } catch {
    // QWEN_HOME may not exist yet; the configured path still matters.
  }

  const prefixes = [...candidates].map((candidate) =>
    normalizePathForAutoModePattern(candidate).replace(/\/+$/, ''),
  );
  qwenHomePrefixesCacheKey = qwenHome;
  qwenHomePrefixesCache = prefixes;
  return prefixes;
}

function matchesQwenHomeSurface(normalizedPath: string): boolean {
  for (const normalizedQwenHome of getNormalizedQwenHomePrefixes()) {
    const qwenHomePrefix = `${normalizedQwenHome}/`;
    if (!normalizedPath.startsWith(qwenHomePrefix)) continue;
    const relativePath = normalizedPath.slice(qwenHomePrefix.length);
    if (!isSafeQwenSubpath(relativePath)) {
      return true;
    }
  }
  return false;
}

function matchesDangerousPath(normalizedPath: string): boolean {
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  const leaf = segments[segments.length - 1]!;
  if (leaf === '.git' || DANGEROUS_FILES.has(leaf)) {
    return true;
  }

  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (!DANGEROUS_DIRECTORIES.has(segment)) continue;
    if (segment === '.qwen') {
      const relativePath = segments.slice(i + 1).join('/');
      if (isSafeQwenSubpath(relativePath)) continue;
    }
    return true;
  }

  return false;
}

function getAutoModeWritePathCandidates(filePath: string): string[] {
  const candidates = new Set<string>([filePath]);

  try {
    candidates.add(fs.realpathSync.native(filePath));
  } catch {
    const parentDir = path.dirname(filePath);
    try {
      candidates.add(
        path.join(fs.realpathSync.native(parentDir), path.basename(filePath)),
      );
    } catch {
      // Best-effort only: new files often do not exist yet, and the raw path
      // still catches direct protected-path writes.
    }
  }

  return [...candidates];
}

export function isAutoModeProtectedWritePath(filePath: string): boolean {
  return getAutoModeWritePathCandidates(filePath).some((candidate) => {
    const normalized = normalizePathForAutoModePattern(candidate);
    return (
      matchesQwenHomeSurface(normalized) || matchesDangerousPath(normalized)
    );
  });
}

/**
 * Returns true when `classifyAllShell` is enabled and the tool is a
 * shell-like tool (Bash/Monitor). Used to force all shell commands
 * through the classifier even when they would otherwise skip review.
 */
export function shouldClassifyAllShellForAutoMode(
  toolName: string,
  config: Config,
): boolean {
  if (!SHELL_LIKE_TOOL_NAMES.has(toolName)) return false;
  return config.getAutoModeSettings()?.classifyAllShell === true;
}

/**
 * Returns true when an L4 `allow` verdict must still pass through the AUTO
 * classifier because it targets a protected path.
 */
export function shouldForceAutoModeReviewForAllow(
  ctx: PermissionCheckContext,
  cwdFallback = process.cwd(),
): boolean {
  if (
    PROTECTED_WRITE_TOOL_NAMES.has(ctx.toolName) &&
    ctx.filePath &&
    isAutoModeProtectedWritePath(ctx.filePath)
  ) {
    return true;
  }

  if (!SHELL_LIKE_TOOL_NAMES.has(ctx.toolName) || !ctx.command) return false;

  const cwd = ctx.cwd ?? cwdFallback;
  return hasProtectedShellWrite(ctx.command, cwd, isAutoModeProtectedWritePath);
}

export async function shouldRequireAutoModeReviewForAllow(
  invocation: Pick<AnyToolInvocation, 'requiresAutoReviewOnAllow'>,
  ctx: PermissionCheckContext,
  toolName: string,
  config: Config,
  pmExplicitAllow = false,
): Promise<boolean> {
  if (invocation.requiresAutoReviewOnAllow?.() === true) {
    return true;
  }

  if (
    PROTECTED_WRITE_TOOL_NAMES.has(ctx.toolName) &&
    ctx.filePath &&
    isAutoModeProtectedWritePath(ctx.filePath)
  ) {
    return true;
  }

  if (SHELL_LIKE_TOOL_NAMES.has(toolName) && ctx.command) {
    const review = await evaluateShellAutoReview({
      toolName,
      command: ctx.command,
      cwd: ctx.cwd ?? config.getCwd(),
      risk: ctx.toolParams?.['risk'] === true,
      explicitAllow: pmExplicitAllow,
      classifyAllShell: shouldClassifyAllShellForAutoMode(toolName, config),
      isProtectedWritePath: isAutoModeProtectedWritePath,
    });
    return review.shouldReview;
  }

  return false;
}

export async function confirmAutomaticReviewOnAllow(
  config: Config,
  invocation: AnyToolInvocation,
  signal: AbortSignal,
): Promise<'confirmed' | 'cancelled' | 'mode-changed' | 'requires-human'> {
  if (invocation.requiresAutoReviewOnAllow?.() !== true) return 'confirmed';
  const mode = config.getApprovalMode();
  if (mode !== ApprovalMode.AUTO && mode !== ApprovalMode.YOLO) {
    return 'mode-changed';
  }
  const confirmation = await invocation.getConfirmationDetails(signal);
  if (signal.aborted) return 'cancelled';
  const liveMode = config.getApprovalMode();
  if (liveMode !== ApprovalMode.AUTO && liveMode !== ApprovalMode.YOLO) {
    return 'mode-changed';
  }
  if (invocation.requiresUserInteraction?.()) return 'requires-human';
  await confirmation.onAutoConfirm?.(liveMode);
  return signal.aborted ? 'cancelled' : 'confirmed';
}

// ─── Top-level orchestrator ───────────────────────────────────────────────

/**
 * Unified decision returned by {@link evaluateAutoMode}.
 *
 * `via` records which layer produced the verdict; for `'classifier'` calls
 * the additional `shouldBlock`, `reason`, and `unavailable` fields surface
 * the classifier's verdict to the scheduler / UI / denialTracking.
 */
export type AutoModeDecision =
  | { via: 'fast-path:non-shell' }
  | { via: 'fast-path:shell-no-match' }
  | {
      via: 'classifier';
      shouldBlock: boolean;
      reason: string;
      unavailable: boolean;
      stage: ClassifierResult['stage'];
      durationMs: number;
    }
  | {
      via: 'fallback';
      reason: FallbackToAskReason;
      /**
       * A deterministic floor only a human can confirm; a `PermissionRequest`
       * hook answering `allow` must not waive it.
       */
      requiresHumanDecision?: boolean;
      /**
       * The approval-dialog explanation. The scheduler records an
       * `autoModeFallback` (and hides "always allow") only when one is present.
       */
      message?: string;
    };

/**
 * Reasons AUTO mode itself is unavailable before a per-call decision can run.
 * Kept distinct from per-call fallback and classifier-denial reasons.
 */
export type AutoModeUnavailableReason =
  | 'circuit-breaker'
  | 'disabled'
  | 'policy';

/**
 * Reasons a call falls through to manual approval even though AUTO mode is on.
 * This is not a denial: the user may still approve the pending request.
 */
export type FallbackToAskReason =
  | 'safety_check'
  | 'ask_rule'
  | 'plan_mode_floor'
  | 'org_ask_ceiling'
  | 'classifier_unavailable'
  | 'external_write'
  | 'external_directory'
  | DenialFallbackReason;

/** Outcome of {@link applyAutoModeDecision}. */
export type AutoModeOutcome =
  | { kind: 'approved' }
  | {
      kind: 'blocked';
      errorMessage: string;
      reason: PermissionDeniedReason;
    }
  | {
      kind: 'fallback';
      reason: FallbackToAskReason;
      message?: string;
      /**
       * Set when a deterministic security floor escalated rather than the
       * classifier. The confirmation must be given by a human, so a
       * `PermissionRequest` hook `allow` must not waive it — `hideAlwaysAllow`
       * is not enough, since that suppresses persisted allow rules rather than
       * programmatic approval.
       */
      requiresHumanDecision?: boolean;
    };

/** Stable identity for an AUTO-mode action within its filesystem context. */
export function getAutoModeActionFingerprint(
  toolName: string,
  toolParams: Record<string, unknown>,
  cwd: string,
): string {
  return getToolCallRepeatKey(toolName, { cwd, toolParams });
}

/** Resolve a fallback without consuming its one-shot retry yet. */
export function prepareAutoModeFallback(
  config: Config,
  actionFingerprint: string,
): {
  denialState: AutoModeDenialState;
  fallback: ReturnType<typeof shouldFallback>;
} {
  const denialState = config.getAutoModeDenialState();
  const fallback = shouldFallback(denialState, actionFingerprint);
  return { denialState, fallback };
}

/**
 * Apply an AUTO decision and denial-tracking update. Shared by the scheduler
 * and ACP paths; callers still handle their integration-specific responses.
 */
export function applyAutoModeDecision(
  decision: AutoModeDecision,
  config: Config,
  denialState: AutoModeDenialState,
  actionFingerprint?: string,
): AutoModeOutcome {
  switch (decision.via) {
    case 'fast-path:non-shell':
    case 'fast-path:shell-no-match':
      config.setAutoModeDenialState(
        recordAllow(denialState, actionFingerprint),
      );
      return { kind: 'approved' };
    case 'classifier':
      if (decision.shouldBlock) {
        if (decision.unavailable) {
          config.setAutoModeDenialState(recordUnavailable(denialState));
          return {
            kind: 'fallback',
            reason: 'classifier_unavailable',
            message: formatClassifierUnavailableFallbackMessage(decision),
          };
        }
        const blockedState = recordBlock(denialState, actionFingerprint);
        const fallback = shouldFallback(blockedState);
        if (fallback.fallback) {
          config.setAutoModeDenialState(
            consumePendingManualRetry(blockedState),
          );
          return {
            kind: 'fallback',
            reason: fallback.reason,
            message: formatDenialFallbackMessage(
              fallback.reason,
              decision.reason,
            ),
          };
        }
        config.setAutoModeDenialState(blockedState);
        return {
          kind: 'blocked',
          errorMessage: formatClassifierBlockMessage(decision),
          reason: 'classifier_blocked',
        };
      }
      config.setAutoModeDenialState(
        recordAllow(denialState, actionFingerprint),
      );
      return { kind: 'approved' };
    case 'fallback': {
      if (
        actionFingerprint !== undefined &&
        denialState.pendingManualRetryFingerprint === actionFingerprint
      ) {
        config.setAutoModeDenialState(consumePendingManualRetry(denialState));
      }
      const message =
        decision.message ??
        (isDenialFallbackReason(decision.reason)
          ? formatDenialFallbackMessage(decision.reason)
          : undefined);
      return {
        kind: 'fallback',
        reason: decision.reason,
        ...(decision.requiresHumanDecision
          ? { requiresHumanDecision: true }
          : {}),
        ...(message ? { message } : {}),
      };
    }
    default: {
      const _exhaustive: never = decision;
      // Make unexpected JS/interop values visible at runtime.
      autoModeDebugLogger.error(
        `Auto mode: unrecognised decision.via "${(decision as { via: string }).via}" — falling through to manual approval`,
      );
      void _exhaustive;
      return { kind: 'fallback', reason: 'safety_check' };
    }
  }
}

export function shouldFirePermissionDeniedForAutoMode(
  decision: AutoModeDecision,
  outcome: AutoModeOutcome,
): decision is Extract<AutoModeDecision, { via: 'classifier' }> {
  return (
    decision.via === 'classifier' &&
    decision.shouldBlock &&
    !decision.unavailable &&
    (outcome.kind === 'blocked' ||
      (outcome.kind === 'fallback' &&
        (outcome.reason === 'consecutive_block' ||
          outcome.reason === 'total_denial')))
  );
}

export function getAutoModePermissionDeniedReason(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): PermissionDeniedReason {
  return decision.unavailable ? 'classifier_unavailable' : 'classifier_blocked';
}

/**
 * Trailing guidance appended to classifier policy-denial tool results.
 * Centralised so the policy boundary (no equivalent-path workarounds, with an
 * exact-action retry available for manual review) stays in sync with the main
 * system prompt's Denied Tool Calls rule.
 */
export const AUTO_MODE_DENIAL_GUIDANCE =
  'Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. To request manual approval for this exact action, retry the same tool call without changing its arguments. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.';

function formatDenialFallbackMessage(
  reason: DenialFallbackReason,
  classifierReason?: string,
): string {
  switch (reason) {
    case 'classifier_blocked_retry':
      return 'Auto mode previously blocked this exact action. Review it manually.';
    case 'consecutive_block':
      return `Auto mode reached its consecutive denial limit on this action${classifierReason ? ` (${classifierReason})` : ''}. Review it manually.`;
    case 'consecutive_unavailable':
      return 'Auto mode could not classify consecutive actions. Review this action manually.';
    case 'total_denial':
      return `Auto mode reached its session denial limit${classifierReason ? ` (${classifierReason})` : ''}. Review it manually.`;
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

export function formatClassifierUnavailableFallbackMessage(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): string {
  const detail = decision.reason ? ` (${decision.reason})` : '';
  return `Auto Mode couldn't classify this action${detail}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.`;
}

export function decorateAutoModeFallbackConfirmation(
  confirmation: ToolCallConfirmationDetails,
  reason: AutoModeFallbackConfirmation['reason'],
  message: string,
): ToolCallConfirmationDetails {
  return {
    ...confirmation,
    ...(confirmation.type === 'ask_user_question'
      ? {}
      : { hideAlwaysAllow: true }),
    autoModeFallback: {
      reason,
      message,
    },
  } as ToolCallConfirmationDetails;
}

export function decorateClassifierUnavailableConfirmation(
  confirmation: ToolCallConfirmationDetails,
  message: string,
): ToolCallConfirmationDetails {
  return decorateAutoModeFallbackConfirmation(
    confirmation,
    'classifier_unavailable',
    message,
  );
}

/**
 * Build the tool-error message the scheduler / ACP session returns when the
 * classifier supplies a policy block. Keeping it here gives both paths the
 * same denial guidance.
 *
 * Callers are responsible for only invoking this on classifier verdicts —
 * `decision.via === 'classifier'` with `decision.shouldBlock === true`.
 */
export function formatClassifierBlockMessage(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): string {
  return `Blocked by auto mode policy: ${decision.reason}\n${AUTO_MODE_DENIAL_GUIDANCE}`;
}

export interface EvaluateAutoModeInput {
  ctx: PermissionCheckContext;
  /** True when a user-provided `permissions.ask` rule matched this call. */
  pmForcedAsk: boolean;
  /** True when an explicit `permissions.allow` rule matched this call. */
  pmExplicitAllow?: boolean;
  /** True when the tool invocation explicitly requires AUTO classifier review. */
  forceReview?: boolean;
  /** Raw tool params (forwarded to the classifier). */
  toolParams: Record<string, unknown>;
  /** Main session message history. */
  messages: readonly Content[];
  /** Session-scoped host-confirmed answers aligned to the same history read. */
  trustedUserAnswers?: TrustedUserAnswerSnapshot;
  config: Config;
  signal: AbortSignal;
  /**
   * When present, the L5.3 classifier is skipped and a call that requires
   * review resolves to `{ via: 'fallback', reason: skipClassifierReason }`.
   */
  skipClassifierReason?: DenialFallbackReason;
}

/**
 * Resolve a pending tool call under AUTO mode using the risk-blacklist policy
 * aligned with Qwen Code Next:
 * - Explicit `permissions.ask` rules fall back to manual confirmation.
 * - Non-shell calls auto-allow directly unless targeting a protected write
 *   path or explicitly opting into AUTO review.
 * - Shell-like calls (`run_shell_command`, `monitor`) auto-allow unless they
 *   match a risk trigger (protected path, dangerous command/removal, model
 *   `risk: true`, review preset, parse error, or `classifyAllShell`).
 * - Only calls requiring review consult the denial fallback / LLM classifier.
 */
export async function evaluateAutoMode(
  input: EvaluateAutoModeInput,
): Promise<AutoModeDecision> {
  // User `ask` rules require manual confirmation.
  if (input.pmForcedAsk) {
    return { via: 'fallback', reason: 'ask_rule' };
  }

  if (!SHELL_LIKE_TOOL_NAMES.has(input.ctx.toolName)) {
    const needsProtectedWriteReview =
      PROTECTED_WRITE_TOOL_NAMES.has(input.ctx.toolName) &&
      Boolean(
        input.ctx.filePath && isAutoModeProtectedWritePath(input.ctx.filePath),
      );
    if (!input.forceReview && !needsProtectedWriteReview) {
      return { via: 'fast-path:non-shell' };
    }
  } else if (!input.forceReview && input.ctx.command) {
    const review = await evaluateShellAutoReview({
      toolName: input.ctx.toolName,
      command: input.ctx.command,
      cwd: input.ctx.cwd ?? input.config.getCwd(),
      risk: input.toolParams['risk'] === true,
      explicitAllow: input.pmExplicitAllow === true,
      classifyAllShell: shouldClassifyAllShellForAutoMode(
        input.ctx.toolName,
        input.config,
      ),
      isProtectedWritePath: isAutoModeProtectedWritePath,
    });
    if (!review.shouldReview) {
      return { via: 'fast-path:shell-no-match' };
    }
  }

  // Caller (scheduler) has detected an armed fallback state; surface that
  // so the call drops to manual approval instead of burning a classifier
  // request that would deepen the denial streak.
  if (input.skipClassifierReason) {
    return { via: 'fallback', reason: input.skipClassifierReason };
  }

  const result: ClassifierResult = await classifyAction({
    toolName: input.ctx.toolName,
    toolParams: input.toolParams,
    messages: input.messages,
    trustedUserAnswers: input.trustedUserAnswers,
    config: input.config,
    signal: input.signal,
  });

  return {
    via: 'classifier',
    shouldBlock: result.shouldBlock,
    reason: result.reason,
    unavailable: result.unavailable === true,
    stage: result.stage,
    durationMs: result.durationMs,
  };
}
