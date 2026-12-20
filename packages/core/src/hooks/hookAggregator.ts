/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HookEventName,
  HookType,
  DefaultHookOutput,
  PreToolUseHookOutput,
  PostToolUseHookOutput,
  PostToolUseFailureHookOutput,
  UserPromptExpansionHookOutput,
  PostToolBatchHookOutput,
  StopHookOutput,
  PermissionRequestHookOutput,
  isToolArtifactLike,
  toUpdatedToolInput,
  toUpdatedToolOutput,
} from './types.js';
import type { HookOutput, HookExecutionResult } from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';

import { portableGrant } from '../extension/agent-plugins-v1/hook-protocol.js';

const debugLogger = createDebugLogger('HOOK_AGGREGATOR');

/**
 * Ranking for PreToolUse `hookSpecificOutput.permissionDecision` values.
 * Higher rank wins when multiple hooks match the same tool call, so a
 * `deny` can never be silently overridden by another hook's `allow`.
 */
const PERMISSION_DECISION_RANK: Record<'allow' | 'ask' | 'deny', number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

/**
 * Aggregated result from multiple hook executions
 */
export interface AggregatedHookResult {
  success: boolean;
  allOutputs: HookOutput[];
  errors: Error[];
  totalDuration: number;
  finalOutput?: HookOutput;
}

/**
 * HookAggregator merges multiple hook outputs using event-specific rules.
 *
 * Different events have different merging strategies:
 * - PreToolUse/PostToolUse: OR logic for decisions, concatenation for messages
 */
export class HookAggregator {
  /**
   * Aggregate results from multiple hook executions
   */
  aggregateResults(
    results: HookExecutionResult[],
    eventName: HookEventName,
  ): AggregatedHookResult {
    // StopFailure special handling: fire-and-forget, ignore all outputs and errors
    if (eventName === HookEventName.StopFailure) {
      let totalDuration = 0;
      for (const result of results) {
        totalDuration += result.duration;
      }
      return {
        success: true, // Always return success
        allOutputs: [],
        errors: [], // Ignore errors
        totalDuration,
        finalOutput: undefined,
      };
    }

    const allOutputs: HookOutput[] = [];
    const errors: Error[] = [];
    let totalDuration = 0;
    const isStopEvent =
      eventName === HookEventName.Stop ||
      eventName === HookEventName.SubagentStop;
    const isToolEvent =
      eventName === HookEventName.PreToolUse ||
      eventName === HookEventName.PostToolUse ||
      eventName === HookEventName.PostToolUseFailure ||
      eventName === HookEventName.PostToolBatch;

    for (const result of results) {
      totalDuration += result.duration;

      if (!result.success && result.error) {
        errors.push(result.error);
      }

      if (result.output) {
        if (
          (isToolEvent || eventName === HookEventName.PreCompact) &&
          result.exitCode !== undefined &&
          result.exitCode !== 0 &&
          result.exitCode !== 2 &&
          result.outcome !== 'blocking'
        ) {
          // Keep diagnostics and context without applying a failed command's
          // control decisions.
          const output = { ...result.output };
          delete output.continue;
          delete output.stopReason;
          delete output.decision;
          delete output.reason;
          if (
            (eventName === HookEventName.PreToolUse ||
              eventName === HookEventName.PostToolUse) &&
            output.hookSpecificOutput
          ) {
            output.hookSpecificOutput = { ...output.hookSpecificOutput };
            delete output.hookSpecificOutput['permissionDecision'];
            delete output.hookSpecificOutput['permissionDecisionReason'];
            delete output.hookSpecificOutput['updatedInput'];
            delete output.hookSpecificOutput['updatedToolOutput'];
          }
          allOutputs.push(output);
        } else if (
          isStopEvent &&
          result.hookConfig.type === HookType.Command &&
          result.outcome === 'non_blocking_error' &&
          result.output.hookSpecificOutput?.['additionalContext'] !== undefined
        ) {
          const specific = { ...result.output.hookSpecificOutput };
          delete specific['additionalContext'];
          allOutputs.push({ ...result.output, hookSpecificOutput: specific });
        } else if (
          !result.success &&
          (eventName === HookEventName.SessionStart ||
            eventName === HookEventName.FileChanged) &&
          result.output.hookSpecificOutput
        ) {
          const specific = { ...result.output.hookSpecificOutput };
          delete specific['watchPaths'];
          delete specific['sessionTitle'];
          delete specific['reloadSkills'];
          delete specific['initialUserMessage'];
          allOutputs.push({ ...result.output, hookSpecificOutput: specific });
        } else {
          allOutputs.push(result.output);
        }
      }
    }

    const success = errors.length === 0;
    const finalOutput = this.mergeOutputs(allOutputs, eventName);

    // Tool triggers see the merged output without the command exit status.
    // Preserve exit code 2 when it would otherwise become a turn stop.
    if (
      finalOutput?.continue === false &&
      finalOutput.decision !== 'block' &&
      finalOutput.decision !== 'deny' &&
      isToolEvent &&
      results.some((result) => result.exitCode === 2)
    ) {
      finalOutput.decision = 'deny';
    }

    return {
      success,
      allOutputs,
      errors,
      totalDuration,
      finalOutput,
    };
  }

  /**
   * Merge multiple hook outputs based on event type
   */
  private mergeOutputs(
    outputs: HookOutput[],
    eventName: HookEventName,
  ): HookOutput | undefined {
    if (outputs.length === 0) {
      return undefined;
    }

    if (outputs.length === 1) {
      return this.createSpecificHookOutput(outputs[0], eventName);
    }

    let merged: HookOutput;

    switch (eventName) {
      case HookEventName.PreToolUse:
      case HookEventName.PostToolUse:
      case HookEventName.PostToolUseFailure:
      case HookEventName.PostToolBatch:
      case HookEventName.Stop:
      case HookEventName.UserPromptSubmit:
      case HookEventName.UserPromptExpansion:
      case HookEventName.SubagentStop:
      case HookEventName.TodoCreated:
      case HookEventName.TodoCompleted:
      case HookEventName.PreCompact:
        merged = this.mergeWithOrLogic(outputs, eventName);
        break;
      case HookEventName.PermissionRequest:
        merged = this.mergePermissionRequestOutputs(outputs);
        break;
      case HookEventName.PermissionDenied:
        merged = this.mergeSimple(outputs);
        // Any hook may allow the retry; a later hook's output must not drop it.
        if (outputs.some((o) => o.hookSpecificOutput?.['retry'] === true)) {
          merged.hookSpecificOutput = {
            ...merged.hookSpecificOutput,
            retry: true,
          };
        }
        break;
      default:
        merged = this.mergeSimple(outputs);
    }

    return this.createSpecificHookOutput(merged, eventName);
  }

  /**
   * Merge outputs using OR logic for decisions and concatenation for messages.
   *
   * Rules:
   * - Any "block" or "deny" decision results in blocking (most restrictive wins)
   * - Reasons are concatenated with newlines
   * - continue=false takes precedence over continue=true
   * - Additional context is concatenated
   * - For PostToolUse, decision and reason are required fields
   */
  private mergeWithOrLogic(
    outputs: HookOutput[],
    eventName?: HookEventName,
  ): HookOutput {
    const merged: HookOutput = {};
    const reasons: string[] = [];
    const preCompactVetoReasons: string[] = [];
    const preToolUseBlockReasons: string[] = [];
    const additionalContexts: string[] = [];
    const artifacts: unknown[] = [];
    let hasBlock = false;
    let hasContinueFalse = false;
    let stopReason: string | undefined;
    const otherHookSpecificFields: Record<string, unknown> = {};
    const isPreToolUse = eventName === HookEventName.PreToolUse;
    const isPreCompact = eventName === HookEventName.PreCompact;
    let winningPermissionDecision: 'allow' | 'ask' | 'deny' | undefined;
    let winningPermissionRank = 0;
    const winningPermissionReasons: string[] = [];
    const replacementKey = isPreToolUse
      ? 'updatedInput'
      : eventName === HookEventName.PostToolUse
        ? 'updatedToolOutput'
        : undefined;
    let replacementInvalid = false;

    for (const output of outputs) {
      // Check for blocking decisions
      if (output.decision === 'block' || output.decision === 'deny') {
        hasBlock = true;
        if (isPreCompact) {
          const reason = [output.stopReason, output.reason].find(
            (value) => typeof value === 'string' && value.trim(),
          );
          if (reason) preCompactVetoReasons.push(reason);
        } else if (
          isPreToolUse &&
          typeof output.reason === 'string' &&
          output.reason.trim() &&
          output.reason !==
            output.hookSpecificOutput?.['permissionDecisionReason']
        ) {
          preToolUseBlockReasons.push(output.reason);
        }
      }

      // A top-level native ask must survive aggregation with a portable grant.
      if (
        isPreToolUse &&
        output.decision === 'ask' &&
        winningPermissionRank < PERMISSION_DECISION_RANK.ask
      ) {
        winningPermissionDecision = 'ask';
        winningPermissionRank = PERMISSION_DECISION_RANK.ask;
        winningPermissionReasons.length = 0;
      }

      // Collect reasons
      if (typeof output.reason === 'string' && output.reason.trim()) {
        reasons.push(output.reason);
      }

      // Check continue flag
      if (output.continue === false) {
        hasContinueFalse = true;
        if (typeof output.stopReason === 'string' && output.stopReason.trim()) {
          stopReason = output.stopReason;
        }
      }

      // Extract additional context
      this.extractAdditionalContext(output, additionalContexts);

      // Collect other hookSpecificOutput fields (later values win)
      if (
        output.hookSpecificOutput &&
        typeof output.hookSpecificOutput === 'object'
      ) {
        // PreToolUse permission decisions aggregate most-restrictive-first
        // (deny > ask > allow), independent of hook completion/config order.
        if (isPreToolUse) {
          if (portableGrant in output.hookSpecificOutput) {
            Object.assign(otherHookSpecificFields, { [portableGrant]: true });
          }
          const decision = output.hookSpecificOutput['permissionDecision'];
          if (
            decision === 'allow' ||
            decision === 'ask' ||
            decision === 'deny'
          ) {
            const rank = PERMISSION_DECISION_RANK[decision];
            if (rank > winningPermissionRank) {
              winningPermissionRank = rank;
              winningPermissionDecision = decision;
              winningPermissionReasons.length = 0;
            }
            if (rank === winningPermissionRank) {
              const reason =
                output.hookSpecificOutput['permissionDecisionReason'];
              if (typeof reason === 'string' && reason.length > 0) {
                winningPermissionReasons.push(reason);
              }
            }
          }
        }
        for (const [key, value] of Object.entries(output.hookSpecificOutput)) {
          if (key === 'artifacts' && Array.isArray(value)) {
            const validArtifacts = value.filter(isToolArtifactLike);
            artifacts.push(...validArtifacts);
            if (validArtifacts.length !== value.length) {
              debugLogger.warn(
                'Dropped malformed hookSpecificOutput.artifacts entries',
              );
            }
          } else if (key === 'artifacts') {
            debugLogger.warn(
              'Dropped malformed hookSpecificOutput.artifacts; expected array',
            );
          } else if (
            isPreToolUse &&
            (key === 'permissionDecision' || key === 'permissionDecisionReason')
          ) {
            // Handled by the ranking logic above, not last-wins.
          } else if (key === replacementKey) {
            // Last replacement in hook order wins, but never over an invalid
            // one, which must still reject the call or withhold the output.
            if (value !== undefined && !replacementInvalid) {
              otherHookSpecificFields[key] = value;
              replacementInvalid =
                (isPreToolUse
                  ? toUpdatedToolInput(value)
                  : toUpdatedToolOutput(value)) === null;
            }
          } else if (key !== 'additionalContext' && key !== 'artifacts') {
            otherHookSpecificFields[key] = value;
          }
        }
      }

      // Copy other fields (later values win for simple fields)
      if (output.suppressOutput !== undefined) {
        merged.suppressOutput = output.suppressOutput;
      }
      if (output.systemMessage !== undefined) {
        merged.systemMessage = output.systemMessage;
      }
    }

    // Concatenate terminal sequences from all outputs
    this.mergeTerminalSequences(outputs, merged);

    // Set merged decision
    if (hasBlock) {
      merged.decision = 'block';
    } else if (outputs.some((o) => o.decision === 'allow')) {
      merged.decision = 'allow';
    }

    // Set merged reason
    const useVetoReasons = isPreCompact && hasBlock;
    const mergedReasons = useVetoReasons ? preCompactVetoReasons : reasons;
    if (mergedReasons.length > 0) {
      merged.reason = mergedReasons.join('\n');
    }

    // Set continue flag
    if (hasContinueFalse) {
      merged.continue = false;
      if (stopReason && !useVetoReasons) {
        merged.stopReason = stopReason;
      }
    }

    // Build hookSpecificOutput
    const hookSpecificOutput: Record<string, unknown> = {
      ...otherHookSpecificFields,
    };
    // PreToolUse reads permissionDecision before the legacy top-level decision.
    if (
      winningPermissionDecision !== undefined &&
      (!hasBlock || winningPermissionDecision === 'deny')
    ) {
      hookSpecificOutput['permissionDecision'] = winningPermissionDecision;
      if (winningPermissionReasons.length > 0) {
        // Permission reasons take priority over merged.reason. Keep sibling
        // blocks visible without including messages from successful hooks.
        if (winningPermissionDecision === 'deny') {
          winningPermissionReasons.push(...preToolUseBlockReasons);
        }
        hookSpecificOutput['permissionDecisionReason'] =
          winningPermissionReasons.join('\n');
      }
    }
    if (additionalContexts.length > 0) {
      hookSpecificOutput['additionalContext'] = additionalContexts.join('\n');
    }
    if (artifacts.length > 0) {
      hookSpecificOutput['artifacts'] = artifacts;
    }

    if (Object.keys(hookSpecificOutput).length > 0) {
      merged.hookSpecificOutput = hookSpecificOutput;
    }

    return merged;
  }

  /**
   * Merge outputs for mergePermissionRequestOutputs events.
   *
   * Rules:
   * - behavior: deny wins over allow (security priority)
   * - message: concatenated with newlines
   * - updatedInput: later values win, except over an invalid one
   * - updatedPermissions: concatenated
   * - interrupt: true wins over false
   */
  private mergePermissionRequestOutputs(outputs: HookOutput[]): HookOutput {
    const merged: HookOutput = {};
    const messages: string[] = [];
    let hasDecision = false;
    let hasDeny = false;
    let hasAllow = false;
    let interrupt = false;
    let updatedInput: unknown;
    let updatedInputInvalid = false;
    const allUpdatedPermissions: Array<{ type: string; tool?: string }> = [];

    for (const output of outputs) {
      const specific = output.hookSpecificOutput;
      if (!specific) continue;

      const decision = specific['decision'] as
        | {
            behavior?: string;
            message?: string;
            updatedInput?: Record<string, unknown>;
            updatedPermissions?: Array<{ type: string; tool?: string }>;
            interrupt?: boolean;
          }
        | undefined;

      if (!decision) continue;
      hasDecision = true;

      // Check behavior
      if (decision['behavior'] === 'deny') {
        hasDeny = true;
      } else if (decision['behavior'] === 'allow') {
        hasAllow = true;
      }

      // Collect message
      if (decision['message']) {
        messages.push(decision['message'] as string);
      }

      // Check interrupt - true wins
      if (decision['interrupt'] === true) {
        interrupt = true;
      }

      // Collect updatedInput - the last one wins, but never over an invalid
      // one, which must still reject the call.
      if (decision['updatedInput'] !== undefined && !updatedInputInvalid) {
        updatedInput = decision['updatedInput'];
        updatedInputInvalid = toUpdatedToolInput(updatedInput) === null;
      }

      // Collect updatedPermissions
      if (decision['updatedPermissions']) {
        allUpdatedPermissions.push(
          ...(decision['updatedPermissions'] as Array<{
            type: string;
            tool?: string;
          }>),
        );
      }

      // Copy other fields
      if (output.continue !== undefined) {
        merged.continue = output.continue;
      }
      if (output.reason !== undefined) {
        merged.reason = output.reason;
      }
    }

    // Build merged decision
    const mergedDecision: Record<string, unknown> = {};

    if (hasDeny) {
      mergedDecision['behavior'] = 'deny';
    } else if (hasAllow) {
      mergedDecision['behavior'] = 'allow';
    }

    if (messages.length > 0) {
      mergedDecision['message'] = messages.join('\n');
    }

    if (interrupt) {
      mergedDecision['interrupt'] = true;
    }

    if (updatedInput !== undefined) {
      mergedDecision['updatedInput'] = updatedInput;
    }

    if (allUpdatedPermissions.length > 0) {
      mergedDecision['updatedPermissions'] = allUpdatedPermissions;
    }

    if (hasDecision) {
      merged.hookSpecificOutput = { decision: mergedDecision };
    }

    this.mergeTerminalSequences(outputs, merged);

    return merged;
  }

  /**
   * Simple merge for events without special logic
   */
  private mergeSimple(outputs: HookOutput[]): HookOutput {
    const additionalContexts: string[] = [];
    let merged: HookOutput = {};

    for (const output of outputs) {
      // Collect additionalContext for concatenation
      this.extractAdditionalContext(output, additionalContexts);
      // Exclude terminalSequence from spread — it is concatenated below
      const { terminalSequence: _ts, ...rest } = output;
      void _ts;
      merged = { ...merged, ...rest };
    }

    // Merge additionalContext with concatenation
    if (additionalContexts.length > 0) {
      merged.hookSpecificOutput = {
        ...merged.hookSpecificOutput,
        additionalContext: additionalContexts.join('\n'),
      };
    }

    // Concatenate all terminalSequence values
    this.mergeTerminalSequences(outputs, merged);

    return merged;
  }

  /**
   * Create the appropriate specific hook output class based on event type
   */
  private createSpecificHookOutput(
    output: HookOutput,
    eventName: HookEventName,
  ): DefaultHookOutput {
    switch (eventName) {
      case HookEventName.PreToolUse:
        return new PreToolUseHookOutput(output);
      case HookEventName.PostToolUse:
        return new PostToolUseHookOutput(output);
      case HookEventName.PostToolUseFailure:
        return new PostToolUseFailureHookOutput(output);
      case HookEventName.UserPromptExpansion:
        return new UserPromptExpansionHookOutput(output);
      case HookEventName.PostToolBatch:
        return new PostToolBatchHookOutput(output);
      case HookEventName.Stop:
      case HookEventName.SubagentStop:
        return new StopHookOutput(output);
      case HookEventName.PermissionRequest:
        return new PermissionRequestHookOutput(output);
      default:
        return new DefaultHookOutput(output);
    }
  }

  /**
   * Concatenate terminalSequence values from all outputs into merged.
   */
  private mergeTerminalSequences(
    outputs: HookOutput[],
    merged: HookOutput,
  ): void {
    const sequences = outputs
      .map((o) => o.terminalSequence)
      .filter((s): s is string => typeof s === 'string' && s.length > 0);
    if (sequences.length > 0) {
      merged.terminalSequence = sequences.join('');
    } else {
      delete merged.terminalSequence;
    }
  }

  /**
   * Extract additional context from hook-specific outputs
   */
  private extractAdditionalContext(
    output: HookOutput,
    contexts: string[],
  ): void {
    const context = output.hookSpecificOutput?.['additionalContext'];
    if (typeof context === 'string') {
      contexts.push(context);
    }
  }
}
