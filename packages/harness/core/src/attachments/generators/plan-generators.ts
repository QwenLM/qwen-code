/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Plan mode attachment generators.
 *
 * Plan reminders share the same history-based throttle on user prompts and
 * tool continuations.
 *
 *   getPlanModeAttachments()          — periodic throttled reminder (plan_mode full/sparse)
 *   getPlanModeReentryAttachment()    — one-shot reentry notification (plan_mode_reentry)
 *   getPlanModeExitAttachment()       — one-shot exit notification (plan_mode_exit)
 *
 * Throttle / cycling rules (spec: plan-attachment-analysis.md §4.1):
 *   TURNS_BETWEEN_ATTACHMENTS     = 5   (human turns between injections)
 *   FULL_REMINDER_EVERY_N         = 5   (every 5th attachment is 'full', rest 'sparse')
 *
 * State ownership:
 *   - Counts are derived from transcript messages, including after resume or
 *     compaction; tool continuations do not increment them.
 *   - Mode lifecycle flags (exit, reentry) live in PlanStateManager (per-session).
 *   - Plan active state is read from PlanStateManager (the single source of
 *     truth); permission mode is not consulted, since plan is not a permission
 *     mode value.
 */

import { fileExistsSync } from '../../utils/fsOperations.js';
import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  PlanModeAttachment,
  PlanModeReentryAttachment,
  PlanModeExitAttachment,
  VerifyPlanReminderAttachment,
} from '../types.js';
import type { PlanStateManager } from '../../plan/planStateManager.js';
import type { Message } from '../../protocol/transcript/message.js';
import { getAvailableAgentTypeNames } from './agent-generators.js';

// ── Constants ─────────────────────────────────────────────────────────────────

export const PLAN_MODE_ATTACHMENT_CONFIG = {
  /** Minimum human turns between plan_mode attachment injections. */
  TURNS_BETWEEN_ATTACHMENTS: 5,
  /** Emit a 'full' reminder once every N attachments; all others are 'sparse'. */
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
} as const;

// ── getPlanModeAttachments ────────────────────────────────────────────────────

/**
 * Emit a periodic plan_mode attachment when plan mode is active.
 *
 * The plan attachment count (for full/sparse cycling) and the turn distance
 * since the last attachment (for throttling) are both derived from messages[],
 * so they survive resume without any persistent counter state.
 *
 * Injection is throttled to once every TURNS_BETWEEN_ATTACHMENTS human turns
 * (or on the very first turn after entering plan mode).
 *
 * The reminderType cycles: 'full' on count 1, 6, 11, … ('sparse' otherwise).
 *
 * @param ctx              Per-agent mutable attachment context.
 * @param externalCtx      Read-only runtime snapshot (permissionMode, sessionId, etc.).
 * @param planStateManager Session-scoped plan lifecycle state.
 * @param messages         Current conversation history (used to derive counts).
 */
export function getPlanModeAttachments(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
  messages?: readonly Message[],
): PlanModeAttachment[] {
  // Plan is an independent state; check planStateManager instead of permissionMode.
  if (!planStateManager.isActive) return [];

  // Switching back from a fileless plan requires fresh file instructions,
  // even on a tool continuation within the usual five-prompt interval.
  const { turnCount, foundPlanAttachment, fileless } = planHistory(messages);
  if (
    !fileless &&
    foundPlanAttachment &&
    turnCount < PLAN_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS
  ) {
    return [];
  }

  // ── Full/sparse cycling: count plan_mode attachments since last exit ──
  const attachmentCount = countPlanAttachmentsSinceLastExit(messages) + 1;
  const reminderType: 'full' | 'sparse' =
    fileless ||
    attachmentCount %
      PLAN_MODE_ATTACHMENT_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS ===
      1
      ? 'full'
      : 'sparse';

  const planFilePath = resolvePlanFilePath(ctx, externalCtx, planStateManager);
  if (!planFilePath) return [];
  const planExists = fileExistsSync(planFilePath);
  const availableAgentTypes = getAvailableAgentTypeNames(externalCtx);

  return [
    new PlanModeAttachment({
      type: 'plan_mode' as const,
      reminderType,
      isActive: true,
      isSubAgent: !ctx.isMainAgent,
      planFilePath,
      planExists,
      ...(ctx.config?.isAsyncUserInteractionEnabled()
        ? { asyncUserInteraction: true }
        : {}),
      phase4Variant: planStateManager.phase4Variant,
      ...(availableAgentTypes ? { availableAgentTypes } : {}),
    }),
  ];
}

// ── getPlanModeReentryAttachment ──────────────────────────────────────────────

/**
 * Emit a one-shot plan_mode_reentry attachment when the user re-enters plan
 * mode after having previously exited it.
 *
 * Called only when the periodic reminder is due; emit alongside that reminder.
 * The flag is consumed only once an existing plan file can be referenced.
 */
export function getPlanModeReentryAttachment(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
): PlanModeReentryAttachment[] {
  if (!planStateManager.isActive) return [];
  const planFilePath = resolvePlanFilePath(ctx, externalCtx, planStateManager);
  if (!planFilePath || !fileExistsSync(planFilePath)) return [];
  if (!planStateManager.consumeReentryFlag()) return [];

  return [
    new PlanModeReentryAttachment({
      type: 'plan_mode_reentry' as const,
      planFilePath,
    }),
  ];
}

// ── getPlanModeExitAttachment ─────────────────────────────────────────────────

/**
 * Emit a one-shot plan_mode_exit attachment on the turn after plan mode exits.
 *
 * Consumes the exitAttachmentFlag from PlanStateManager.
 *
 * Race-condition guard: if the user re-entered plan mode before this turn ran
 * (planStateManager.isActive), we discard the flag and return [] to avoid
 * sending a misleading "you have exited plan mode" message while still in it.
 */
export function getPlanModeExitAttachment(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
  messages?: readonly Message[],
): PlanModeExitAttachment[] {
  const exitPending = planStateManager.consumeExitAttachmentFlag();
  // Plan state is managed by planStateManager, not by permissionMode value.
  if (planStateManager.isActive) return [];
  if (!exitPending && !planHistory(messages).foundPlanAttachment) {
    return [];
  }
  const planFilePath =
    resolvePlanFilePath(ctx, externalCtx, planStateManager) ?? '';
  const planExists = !!planFilePath && fileExistsSync(planFilePath);

  return [
    new PlanModeExitAttachment({
      type: 'plan_mode_exit' as const,
      planFilePath,
      planExists,
    }),
  ];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resolvePlanFilePath(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
): string | undefined {
  if (externalCtx?.plansDir && externalCtx.sessionId) {
    return planStateManager.getPlanFilePath(
      externalCtx.plansDir,
      externalCtx.sessionId,
      planScopedAgentId(ctx),
    );
  }
  return ctx.currentPlanFilePath || undefined;
}

/**
 * Returns the agent ID to scope the plan file path to.
 * Main agent uses undefined (the root plan file); sub-agents use their own ID.
 */
function planScopedAgentId(ctx: AttachmentToolUseContext): string | undefined {
  return ctx.isMainAgent ? undefined : ctx.agentId;
}

/** Reentry throttles reminders but does not itself define the plan format. */
function planHistory(messages: readonly Message[] = []) {
  let turnCount = 0;
  let foundPlanAttachment = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type === 'attachment') {
      if (msg.attachment.type === 'plan_mode_exit') break;
      if (msg.attachment.type === 'plan_mode') {
        return {
          turnCount,
          foundPlanAttachment: true,
          fileless: msg.attachment['planFilePath'] === undefined,
        };
      }
      if (msg.attachment.type === 'plan_mode_reentry')
        foundPlanAttachment = true;
      continue;
    }
    if (foundPlanAttachment || msg.type !== 'user' || msg.isMeta) continue;
    const content = msg.message.content;
    if (
      Array.isArray(content) &&
      content.some(
        (block) =>
          typeof block === 'object' &&
          block !== null &&
          block.type === 'tool_result' &&
          typeof block.tool_use_id === 'string',
      )
    )
      continue;
    turnCount++;
  }
  return { turnCount, foundPlanAttachment, fileless: false };
}

/**
 * Count plan_mode attachments since the last plan_mode_exit (or from session
 * start if no exit has occurred).
 *
 * Drives the full/sparse cycling: count % N === 1 → full.
 * The cycle resets each time the user exits and re-enters plan mode.
 */
function countPlanAttachmentsSinceLastExit(
  messages: readonly Message[] | undefined,
): number {
  if (!messages || messages.length === 0) return 0;

  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.type === 'attachment') {
      const { type } = msg.attachment;
      if (type === 'plan_mode_exit') break;
      if (type === 'plan_mode') count++;
    }
  }

  return count;
}

// ── getVerifyPlanReminderAttachment ───────────────────────────────────────────

/**
 * Emit a verify_plan_reminder attachment every 10 human turns after plan mode exit.
 *
 * Increments the turn counter and returns the attachment when the counter
 * hits a multiple of 10. Returns [] for all other turns and when still in
 * plan mode.
 *
 * @param planStateManager Session-scoped plan lifecycle state.
 */
export function getVerifyPlanReminderAttachment(
  planStateManager: PlanStateManager,
): VerifyPlanReminderAttachment[] {
  // Do not emit while still in plan mode.
  if (planStateManager.isActive) return [];

  planStateManager.incrementTurnsSincePlanExit();
  if (!planStateManager.shouldSendVerifyReminder()) return [];

  return [
    new VerifyPlanReminderAttachment({ type: 'verify_plan_reminder' as const }),
  ];
}
