/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Config } from '../config/config.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import type { Terminal } from '../core/query-event.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import type { GetModelPolicyResult } from '../core/model-policy.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import {
  getPromptSuggestionFeatureConfig,
  type PromptSuggestionMode,
} from '../config-service/features/promptSuggestion.js';

import { mergeModelConfig } from '../provider/model/modelConfig.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { runLogger } from '../utils/runLogger.js';

export interface PromptSuggestionForkSource {
  config: Config;
  snapshot: CacheSafeQuerySnapshot;
  customContext?: Readonly<Record<string, string>>;
}

/** Hook-requested stops must not launch another prediction from the completed snapshot. */
export function canGeneratePromptSuggestionFork(
  terminal: Pick<Terminal, 'reason' | 'terminalDetail'>,
): boolean {
  return (
    terminal.reason === 'end_turn' && terminal.terminalDetail !== 'hook_stopped'
  );
}

/**
 * Capture at turn completion, before hydration or yielding the SDK result.
 * Background tool and prompt refreshes may replace the live snapshot afterwards.
 */
export function capturePromptSuggestionForkSource(
  config: Config,
  promptId: string,
  requestSetId: string,
  customContext?: Readonly<Record<string, string>>,
): PromptSuggestionForkSource | undefined {
  // The SDK captures before yielding its success frame. An optional suggestion
  // must never turn a completed foreground task into an error.
  try {
    const gate = getPromptSuggestionFeatureConfig();
    if (!gate.enabled || !gate.forkEnabled) return undefined;
    const snapshot = config.getCacheSafeQuerySnapshot?.();
    const sessionId = config.getSessionId();
    if (
      !snapshot?.lastAssistantUsage ||
      snapshot.completedTurn?.sessionId !== sessionId ||
      snapshot.completedTurn.promptId !== promptId ||
      snapshot.completedTurn.requestSetId !== requestSetId ||
      snapshot.forkContextMessages.at(-1)?.role !== 'assistant'
    )
      return undefined;
    const requestContext =
      snapshot.completedTurn.customContext ?? customContext;
    return {
      config,
      snapshot,
      customContext: requestContext && { ...requestContext },
    };
  } catch (error) {
    runLogger.debug('[PromptSuggestion] Fork snapshot unavailable', { error });
    return undefined;
  }
}

// Validate once in the background, after the main result is available and
// before the request projection can repair gaps with synthetic tool results.
function hasCompleteToolHistory(snapshot: CacheSafeQuerySnapshot): boolean {
  const pending = new Set<string>();
  for (const message of snapshot.forkContextMessages) {
    if (message.role === 'tool') {
      if (!pending.delete(message.toolCallId)) return false;
      continue;
    }
    if (pending.size) return false;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        if (pending.has(call.id)) return false;
        pending.add(call.id);
      }
    }
  }
  return pending.size === 0;
}

const FORK_NO_TOOLS_CONSTRAINT =
  'Do not call any tools; output plain text only.';

export async function generateForkSuggestion(
  source: PromptSuggestionForkSource,
  prompt: string,
  parentBusinessInfo: Readonly<BusinessInfo>,
  policy: GetModelPolicyResult | undefined,
  signal: AbortSignal,
  outputTokens: number,
  promptMode: PromptSuggestionMode,
): Promise<string | null> {
  const { config, snapshot } = source;
  const parent = snapshot.modelResolution;
  const turn = snapshot.completedTurn;
  if (!turn || !hasCompleteToolHistory(snapshot)) return null;
  // A different model can require different history projection (e.g. thinking
  // signatures or inline connection credentials). Never silently switch routes.
  if (policy?.model && policy.model !== parent.model.key) {
    runLogger.debug(
      '[PromptSuggestion] Skipped incompatible fork model policy',
    );
    return null;
  }
  const resolution = await raceWithAbortSignal(
    config.getModelProviderManager().select({
      purpose: 'suggestion',
      ...(turn.workdirs ? { workdirs: turn.workdirs } : {}),
      parentSelection: parent,
      overrideSelection: {
        model: parent.model,
        config: mergeModelConfig(parent.config, {
          context: { maxOutputTokens: outputTokens },
        }),
      },
    }),
    signal,
  );
  if (
    resolution.model.source !== parent.model.source ||
    resolution.model.key !== parent.model.key ||
    !resolution.config.context?.maxOutputTokens ||
    resolution.config.context.maxOutputTokens > outputTokens
  )
    return null;

  const result = await runForkedAgent({
    mode: 'singleRequest',
    querySource: 'prompt_suggestion',
    config,
    selection: resolution,
    parent: {
      ...snapshot,
      completedTurn: {
        ...turn,
        // 复用父回合的计费归因，使建议请求的用量并入父回合。
        businessInfo: turn.businessInfo ?? parentBusinessInfo,
        customContext: turn.customContext ?? source.customContext,
      },
    },
    // Fork 复用父工具声明以对齐缓存前缀且不传 toolChoice: 'none'，在末条 user 提示词末尾显式禁止调工具。
    prompt: `${prompt}\n\n${FORK_NO_TOOLS_CONSTRAINT}`,
    policyLabels: policy?.labels,
    signal,
  });
  return !signal.aborted ? result.textContent : null;
}
