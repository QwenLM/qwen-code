/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { MessageType } from '../types.js';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';
import {
  persistSubscriptionModel,
  prepareSubscriptionModelPersistence,
} from '../../config/subscription-model-persistence.js';
import {
  buildModelIdContext,
  resolveModelId,
} from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  checkAdvisorModelAvailability,
  isAdvisorModelEligible,
} from '../../config/advisor-model.js';
import { buildAdvisorAllowlistHint } from '../../config/config.js';
import { findUnregisteredAllowlistDrop } from '../../utils/aux-model-selector.js';
import { runForkedAgent } from '@qwen-code/qwen-code-core/agents/forkedAgent.js';
import {
  BTW_MAX_INPUT_LENGTH,
  buildBtwCacheSafeParams,
} from '@qwen-code/qwen-code-core/utils/btwUtils.js';

const ADVISOR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', minLength: 1 },
    risks: { type: 'string', minLength: 1 },
    missingEvidence: { type: 'string', minLength: 1 },
    recommendation: { type: 'string', minLength: 1 },
  },
  required: ['verdict', 'risks', 'missingEvidence', 'recommendation'],
} as const;

interface AdvisorReview {
  verdict: string;
  risks: string;
  missingEvidence: string;
  recommendation: string;
}

function buildAdvisorPrompt(focus: string): string {
  return [
    '<system-reminder>',
    'You are acting as an ADVISOR — an independent senior reviewer giving a second opinion on the conversation so far. The transcript above may be truncated to the most recent turns; treat what is shown as the evidence available to you.',
    '',
    'CRITICAL CONSTRAINTS:',
    '- You have NO tools. Base every claim strictly on evidence present in the transcript; never claim to have verified something you could not observe.',
    '- Do not perform the task or write the implementation. Review only.',
    '- Be direct about problems: flawed assumptions, premature conclusions, unverified claims, risky next steps.',
    '- The main conversation is NOT interrupted; your review is shown to the user only.',
    '',
    'Return exactly one JSON object with these string fields and no markdown fence, preamble, extra key, or commentary:',
    '- verdict: one short paragraph stating whether the current approach or conclusion is sound.',
    '- risks: concrete risks or flawed assumptions, each citing transcript evidence. Write "None found" if none.',
    '- missingEvidence: claims asserted but not verified in the visible transcript (earlier verification may exist outside the shown window).',
    '- recommendation: the single most valuable next action.',
    '</system-reminder>',
    '',
    focus || 'Review the conversation above.',
  ].join('\n');
}

function formatAdvisorReview(
  value: Record<string, unknown> | undefined,
): string {
  const fields = ['verdict', 'risks', 'missingEvidence', 'recommendation'];
  if (
    !value ||
    Object.keys(value).length !== fields.length ||
    fields.some((field) => {
      const fieldValue = value[field];
      return typeof fieldValue !== 'string' || fieldValue.trim().length === 0;
    })
  ) {
    throw new Error('Advisor returned invalid structured output.');
  }

  const review = value as unknown as AdvisorReview;

  return [
    '## Verdict',
    review.verdict.trim(),
    '## Risks',
    review.risks.trim(),
    '## Missing evidence',
    review.missingEvidence.trim(),
    '## Recommendation',
    review.recommendation.trim(),
  ].join('\n\n');
}

function parseJsonObjectText(
  text: string | null | undefined,
): Record<string, unknown> | undefined {
  const value = text?.trim();
  if (!value) return undefined;

  const firstStructuredChar = value.search(/[[{]/);
  if (firstStructuredChar !== -1 && value[firstStructuredChar] === '[') {
    return undefined;
  }
  const first = value.indexOf('{');
  const last = value.lastIndexOf('}');
  if (first === -1 || last <= first) return undefined;

  try {
    const parsed = JSON.parse(value.slice(first, last + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function formatAdvisorError(error: unknown): string {
  return t('Advisor review failed: {{error}}', {
    error:
      error instanceof Error ? error.message : String(error || 'Unknown error'),
  });
}

function unavailableModelMessage(
  modelName: string,
  availableModelIds: string[],
  allowlistHint?: string,
): string {
  const configured =
    availableModelIds.length > 0
      ? t('Configured models: {{models}}.', {
          models: availableModelIds.join(', '),
        })
      : t('No models are configured.');
  const lines = [`Advisor model '${modelName}' is not configured.`, configured];
  // The managed allowlist is the actual cause when it dropped the model —
  // name it here, like the startup validation path does (issue #12805),
  // instead of pointing at modelProviders/env for a policy exclusion.
  if (allowlistHint) {
    lines.push(allowlistHint);
  }
  lines.push(
    'Configure models in settings.modelProviders, or run /advisor without arguments to choose a model.',
  );
  return lines.join('\n');
}

async function setAdvisorModel(
  context: CommandContext,
  model: string | undefined,
): Promise<SlashCommandActionReturn> {
  if (context.executionPolicy?.persistModelSelection === false) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('This model selection is not available in this session.'),
    };
  }

  const { config, settings } = context.services;
  if (!config) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Advisor configuration is unavailable.'),
    };
  }

  if (model) {
    const availability = checkAdvisorModelAvailability(config, model);
    // Same drop-precedence rule as the startup check (issue #12805): the
    // availability escape hatch re-admits a dropped model that is the
    // current runtime model, but enabling and persisting it would make every
    // later launch refuse to start. The escape hatch stays display-only.
    // The fastModel context keeps the `fast` alias resolved the same way
    // the runtime resolves it.
    const dropped = findUnregisteredAllowlistDrop(config, model, {
      fastModel: config.getFastModel?.(),
    });
    if (dropped || !availability.available) {
      return {
        type: 'message',
        messageType: 'error',
        content: unavailableModelMessage(
          model,
          dropped
            ? availability.availableModelIds.filter((id) => id !== dropped.id)
            : availability.availableModelIds,
          buildAdvisorAllowlistHint(config, model),
        ),
      };
    }
  }

  const selected = model
    ? resolveModelId(model, buildModelIdContext(config))
    : undefined;
  const endpoint = model?.indexOf('\0') ?? -1;
  const persistenceSelector = selected?.authType
    ? `${selected.authType}:${selected.modelId}${endpoint < 0 ? '' : model!.slice(endpoint)}`
    : model;
  if (persistenceSelector)
    prepareSubscriptionModelPersistence(
      settings,
      config,
      persistenceSelector,
      SettingScope.User,
    );
  const previousModel = config.getAdvisorModel();
  const applied = await config.setAdvisorModel(model);
  if (applied === false) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Advisor configuration is unavailable.'),
    };
  }
  try {
    if (persistenceSelector)
      persistSubscriptionModel(
        settings,
        config,
        persistenceSelector,
        SettingScope.User,
      );
  } catch (error) {
    await config.setAdvisorModel(previousModel);
    throw error;
  }
  settings.setValue(SettingScope.User, 'advisorModel', model ?? '');
  return {
    type: 'message',
    messageType: 'info',
    content: model
      ? t('Advisor set to {{model}}', { model })
      : t('Advisor disabled'),
  };
}

async function askAdvisor(
  context: CommandContext,
  focus: string,
  abortSignal: AbortSignal,
): Promise<{ text: string; model: string }> {
  const { config } = context.services;
  if (!config) throw new Error(t('Config not loaded.'));

  const cacheSafeParams = buildBtwCacheSafeParams(config);
  if (
    !cacheSafeParams ||
    config.getLlmClient().getHistoryForForkWindow().length === 0
  ) {
    throw new Error(t('No conversation context available for /advisor'));
  }

  const advisorModel = config.getAdvisorModel();

  // Tools are always stripped (NO_TOOLS), matching /btw and the "You have NO
  // tools" framing of the advisor prompt. This accepts a cache-prefix miss in
  // exchange for guaranteeing the reviewer cannot answer with tool calls that
  // would be discarded and surface as an empty review.
  const result = await runForkedAgent({
    config,
    userMessage: buildAdvisorPrompt(focus),
    cacheSafeParams,
    jsonSchema: ADVISOR_SCHEMA,
    ...(advisorModel ? { model: advisorModel } : {}),
    abortSignal,
    disableModelFallbacks: true,
  });

  return {
    text: formatAdvisorReview(
      result.jsonResult ?? parseJsonObjectText(result.text),
    ),
    model: result.model,
  };
}

export const advisorCommand: SlashCommand = {
  name: 'advisor',
  get description() {
    return t('Configure the Advisor model');
  },
  argumentHint: '[<model-id>|off|review [focus]]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  completion: async (context, partialArg) => {
    const prefix = partialArg.trim();
    const fixed = [
      { value: 'off', description: t('Disable Advisor') },
      {
        value: 'review',
        description: t(
          'Get a second opinion on the current conversation from a reviewer model',
        ),
      },
    ].filter(({ value }) => value.startsWith(prefix));
    if (!context.services.config || prefix.startsWith('review ')) return fixed;
    return [
      ...fixed,
      ...context.services.config
        .getAllConfiguredModels()
        .filter((model) => isAdvisorModelEligible(model))
        .map((model) => model.id)
        .filter((id) => id.startsWith(prefix)),
    ];
  },
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<void | SlashCommandActionReturn> => {
    const value = context.invocation?.args?.trim() || args.trim();
    const [subcommand = '', ...rest] = value.split(/\s+/);
    const isReview = subcommand === 'review';

    if (!isReview) {
      if (!value) {
        if (context.executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'info',
            content: [
              `Advisor: ${context.services.config?.getAdvisorModel()?.split('\0')[0] ?? 'off'}`,
              `Session calls: ${context.services.config?.getAdvisorUseCount() ?? 0} / ${context.services.config?.getAdvisorMaxUses() || 'unlimited'}`,
              'Each consultation sends the conversation to the selected provider and consumes additional tokens.',
              'Use /advisor <model-id> or /advisor off.',
            ].join('\n'),
          };
        }
        return { type: 'dialog', dialog: 'advisor-model' };
      }
      return setAdvisorModel(
        context,
        value.toLowerCase() === 'off' ? undefined : value,
      );
    }

    const focus = rest.join(' ').trim();

    if (focus.length > BTW_MAX_INPUT_LENGTH) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Focus too long (max {{max}} chars)', {
          max: String(BTW_MAX_INPUT_LENGTH),
        }),
      };
    }

    const { config } = context.services;
    const { ui } = context;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    if (!config.getModel()) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('No model configured.'),
      };
    }

    const abortSignal = context.abortSignal ?? new AbortController().signal;
    const executionMode = context.executionMode ?? 'interactive';

    if (executionMode !== 'interactive') {
      try {
        const review = await askAdvisor(context, focus, abortSignal);
        return { type: 'message', messageType: 'info', content: review.text };
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatAdvisorError(error),
        };
      }
    }

    // Mirror /recap's guard: pendingItem alone misses an in-flight main turn,
    // which isIdleRef covers. Without it the advisor would review a stale
    // snapshot and park a blocking pendingItem on top of a live turn.
    const turnInFlight = !ui.isIdleRef.current || ui.pendingItem !== null;
    if (turnInFlight) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Another operation is in progress, wait for it to complete before running /advisor',
        ),
      };
    }

    try {
      ui.setPendingItem({
        type: MessageType.INFO,
        text: t('Consulting advisor...'),
      });

      const review = await askAdvisor(context, focus, abortSignal);

      if (abortSignal.aborted) return;

      ui.addItem(
        { type: MessageType.ADVISOR, text: review.text, model: review.model },
        Date.now(),
      );
    } catch (error) {
      if (abortSignal.aborted) return;

      ui.addItem(
        { type: MessageType.ERROR, text: formatAdvisorError(error) },
        Date.now(),
      );
    } finally {
      if (!abortSignal.aborted) ui.setPendingItem(null);
    }
  },
};
