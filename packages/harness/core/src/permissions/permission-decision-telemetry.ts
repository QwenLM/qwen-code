/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { EVENT_NAMES } from '../telemetry/eventNames.js';

import { publishQueryFact } from '../core/query-facts.js';

/**
 * Projects a {@link PermissionDecision} into the permission-decision telemetry
 * event, per the type-six design ("the telemetry side takes decision.stages and
 * builds permission_stages_json from it").
 *
 * The module is the sole source: this reads only what the decision exposes —
 * `kind`, `decidedBy`, and the `stages` trace — plus the call identity the host
 * already holds. The ask-authorization columns (winner, latencies) are settled
 * by the presenter, not visible here, so they arrive through the ask-metrics
 * side channel; an ask settlement nothing recorded — no handler installed, so
 * the module denied internally — projects as the dedicated no-handler row
 * rather than blank columns.
 */

import type {
  PermissionDecision,
  ToolCheckResult,
} from './manager/decision/index.js';
import type { Config } from '../config/config.js';
import type { ToolPermissionExtra } from '../tools/tool-checkers/checker-reasons.js';
import {
  buildPermissionDecisionAttributes,
  type PermissionCheckSource,
  type PermissionDecisionReportParams,
  type PermissionStageReport,
} from './permission-event.js';
import type { AskMetrics } from './ask-handler/permission-ask-metrics.js';

/** The call-site identity the decision itself does not carry. */
export interface PermissionDecisionTelemetryIdentity {
  sessionId?: string;
  taskId?: string;
  promptId?: string;
  toolCallId: string;
  parentToolCallId?: string;
  toolName: string;
  /** `'mcp'` for MCP tools, `'builtin'` otherwise (matches tool-lifecycle telemetry). */
  toolOrigin: string;
  mcpServerName?: string;
  permissionMode?: string;
  /** Monotonic index of this check within the tool call; a recheck bumps it. */
  checkSeq: number;
  /** Why this check ran; `'initial'` for the first judgement of a call. */
  checkSource?: PermissionCheckSource;
}

/**
 * Map the module's stage names to the telemetry stage vocabulary. Post-
 * componentization the checker folds rule/mode/tool logic into one `toolCheck`
 * verdict, so the module only ever reports `toolCheck` / `recheck` / `ask`; a
 * recheck is another tool-check run, and `ask` is the ask handler.
 */
function stageName(stage: string): string {
  switch (stage) {
    case 'ask':
      return 'ask_handler';
    case 'toolCheck':
    case 'recheck':
      return 'toolcheck';
    default:
      return stage;
  }
}

/** The identity columns shared by every permission-decision event. */
function identityBaseParams(
  identity: PermissionDecisionTelemetryIdentity,
): Pick<
  PermissionDecisionReportParams,
  | 'task_id'
  | 'prompt_id'
  | 'tool_call_id'
  | 'parent_tool_call_id'
  | 'permission_check_seq'
  | 'permission_check_source'
  | 'tool_name'
  | 'tool_origin'
  | 'mcp_server_name'
  | 'permission_mode'
> {
  return {
    task_id: identity.taskId,
    prompt_id: identity.promptId,
    tool_call_id: identity.toolCallId,
    parent_tool_call_id: identity.parentToolCallId,
    permission_check_seq: identity.checkSeq,
    permission_check_source: identity.checkSource ?? 'initial',
    tool_name: identity.toolName,
    tool_origin: identity.toolOrigin,
    mcp_server_name: identity.mcpServerName,
    permission_mode: identity.permissionMode,
  };
}

/** Read only host-authored route metadata, never prompt or model content. */
function classifierReportParams(
  check: ToolCheckResult | undefined,
): Pick<
  PermissionDecisionReportParams,
  | 'auto_classifier_route'
  | 'auto_classifier_fallback_reason'
  | 'auto_review_policy_version'
  | 'auto_review_risk'
  | 'auto_review_gate_reason'
  | 'auto_review_rule_id'
> {
  const extra = check?.extra as ToolPermissionExtra | undefined;
  const classifier = extra?.autoClassifier;
  const review = extra?.autoReview;
  return {
    ...(review
      ? {
          auto_review_policy_version: review.version,
          auto_review_gate_reason: review.reason,
          ...(review.risk ? { auto_review_risk: review.risk } : {}),
          ...(review.ruleId ? { auto_review_rule_id: review.ruleId } : {}),
        }
      : {}),
    ...(classifier ? { auto_classifier_route: classifier.route } : {}),
    ...((classifier?.route === 'jev_fallback_llm' ||
      classifier?.route === 'jev_hybrid_llm') &&
    classifier.fallbackReason
      ? { auto_classifier_fallback_reason: classifier.fallbackReason }
      : {}),
  };
}

/** Build the telemetry params from a decision + call identity. Pure. */
export function permissionDecisionToReportParams(
  decision: PermissionDecision<unknown>,
  identity: PermissionDecisionTelemetryIdentity,
  latencyMs: number,
  askMetrics?: AskMetrics,
): PermissionDecisionReportParams {
  let recheckIndex = 0;
  const stages: PermissionStageReport[] = decision.stages.map((entry) => {
    const check =
      entry.stage === 'toolCheck'
        ? decision.toolCheck
        : entry.stage === 'recheck'
          ? decision.history[recheckIndex++]
          : undefined;
    const observation = (check?.extra as ToolPermissionExtra | undefined)
      ?.autoClassifier?.observation;
    return {
      stage: stageName(entry.stage),
      verdict: entry.verdict,
      ...classifierReportParams(check),
      ...(observation?.stages.length
        ? {
            classifier_stages: observation.stages.map(
              ({ stage, duration_ms, request_ids, outcome }, index) => ({
                stage,
                duration_ms,
                request_ids: [...request_ids],
                outcome,
                ...(index === 0
                  ? { selection_reason: observation.selection_reason }
                  : {}),
                ...(stage === 'jev' && observation.context
                  ? {
                      budget_status: observation.context.budget_status,
                      omitted_events: observation.context.omitted_events,
                    }
                  : {}),
              }),
            ),
          }
        : {}),
    };
  });
  const decidedByAsk = decision.decidedBy === 'ask';
  const latestCheck = decision.history.at(-1) ?? decision.toolCheck;
  const latestOutcome = (latestCheck?.extra as ToolPermissionExtra | undefined)
    ?.autoClassifier?.outcome;
  return {
    ...identityBaseParams(identity),
    permission_final_verdict: decision.kind,
    permission_decided_by: decidedByAsk ? 'ask_handler' : 'toolcheck',
    permission_total_latency_ms: latencyMs,
    permission_stage_count: stages.length,
    permission_stages_json: stages,
    // A rule change can bypass Auto on recheck. Do not attribute the earlier
    // classifier route to the latest check; it remains in the stage trace.
    ...classifierReportParams(latestCheck),
    ...(latestOutcome ? { auto_classifier_outcome: latestOutcome } : {}),
    // Ask columns: recheck count comes from the decision's history; the rest are
    // presenter-side and arrive via the ask-metrics side channel. Both only when
    // the ask stage actually settled the call.
    ...(decidedByAsk ? { ask_recheck_count: decision.history.length } : {}),
    ...(decidedByAsk && askMetrics
      ? {
          ask_handler_kind: askMetrics.handlerKind,
          ask_prompt_channel: askMetrics.promptChannel,
          ask_winner_party: askMetrics.winnerParty as never,
          ask_decision_option: askMetrics.decisionOption as never,
          ask_hook_phase: askMetrics.hookPhase as never,
          ask_outcome: askMetrics.outcome,
          ask_wait_latency_ms: askMetrics.waitLatencyMs,
          ask_idle_latency_ms: askMetrics.idleLatencyMs,
          ask_has_feedback: askMetrics.hasFeedback,
          ask_update_count: askMetrics.updateCount,
        }
      : {}),
    // An ask that settled with nothing recorded: no handler was installed, so
    // the module denied internally (the case this row exists for — a headless
    // run stalling on permissions), or the turn ended before any channel could
    // record. Keep the funnel's last layer complete with the dedicated
    // no-handler point instead of blank ask columns.
    ...(decidedByAsk &&
    !askMetrics &&
    decision.settlement !== 'aborted' &&
    latestOutcome !== 'aborted'
      ? {
          ask_handler_kind: 'none_headless',
          ask_prompt_channel: 'none',
          ask_winner_party: 'none' as never,
          ask_decision_option: (decision.kind === 'deny'
            ? 'deny'
            : 'allow') as never,
          ...(decision.kind === 'deny'
            ? { permission_decision_point: 'ask_handler.no_handler.deny' }
            : {}),
        }
      : {}),
  };
}

/** Build the telemetry params for a pre-tool-use hook that denied the call. Pure. */
export function hookDenialToReportParams(
  identity: PermissionDecisionTelemetryIdentity,
  latencyMs: number,
  decisionPoint?: string,
): PermissionDecisionReportParams {
  return {
    ...identityBaseParams(identity),
    permission_final_verdict: 'deny',
    permission_decided_by: 'hook',
    permission_decision_point: decisionPoint,
    permission_total_latency_ms: latencyMs,
    permission_stage_count: 1,
    permission_stages_json: [{ stage: 'hook', verdict: 'deny' }],
  };
}

/** Project and emit. No-ops without a config; emission is telemetry-gated downstream. */
export function reportPermissionDecisionResult(
  config: Config | undefined,
  decision: PermissionDecision<unknown>,
  identity: PermissionDecisionTelemetryIdentity,
  latencyMs: number,
): void {
  if (!config) return;
  const askMetrics =
    decision.decidedBy === 'ask'
      ? config.permissionTelemetry.askMetrics.consume(identity.toolCallId)
      : undefined;
  emitPermissionDecision(
    config,
    identity.sessionId,
    permissionDecisionToReportParams(decision, identity, latencyMs, askMetrics),
  );
}

/**
 * Emit for a pre-tool-use hook denial — a check the hook settled before the
 * component ran, so there is no PermissionDecision to project. No-ops without a
 * config; emission is telemetry-gated downstream.
 */
export function reportHookDenial(
  config: Config | undefined,
  identity: PermissionDecisionTelemetryIdentity,
  latencyMs: number,
  decisionPoint?: string,
): void {
  if (!config) return;
  emitPermissionDecision(
    config,
    identity.sessionId,
    hookDenialToReportParams(identity, latencyMs, decisionPoint),
  );
}

function emitPermissionDecision(
  config: Config,
  sessionId: string | undefined,
  params: PermissionDecisionReportParams,
): void {
  const attributes = buildPermissionDecisionAttributes(params);
  publishQueryFact(EVENT_NAMES.PERMISSION_DECISION, attributes, config);

}
