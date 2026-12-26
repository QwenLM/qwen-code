/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, ReasoningEffort } from '@qwen-code/qwen-code-core';
import {
  getGenericEffortOverride,
  hasNestedReasoningOverride,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import {
  getReasoningForDisplay,
  getReasoningEffortsForConfig,
} from '../../acp-integration/model-configuration.js';
import { t } from '../../i18n/index.js';

export function getEffortDisplay(config: Config): {
  currentEffort?: ReasoningEffort;
  effortNote?: string;
  pinned?: boolean;
} {
  const generation = config.getContentGeneratorConfig?.();
  const requested = config.getReasoningEffort?.();
  const displayed = generation && getReasoningForDisplay(config, generation);
  const raw =
    generation &&
    getGenericEffortOverride(
      generation,
      resolveReasoningForModel(config, generation),
    );
  const pinned =
    raw !== undefined && !!generation && hasNestedReasoningOverride(generation);
  if (displayed === false) {
    return { effortNote: t('Thinking is off.'), pinned };
  }
  const tiers = getReasoningEffortsForConfig(config);
  const effective = generation ? displayed?.effort : requested;
  const currentEffort =
    effective && tiers.includes(effective) ? effective : undefined;
  if (raw !== undefined) {
    if (currentEffort)
      return {
        currentEffort,
        pinned,
        effortNote: t('Current reasoning effort: {{current}}', {
          current: currentEffort,
        }),
      };
    return {
      pinned,
      effortNote:
        raw === 'custom'
          ? t('The request uses a custom reasoning override.')
          : t(
              'The request uses {{effort}}, which is outside the declared tiers.',
              { effort: raw },
            ),
    };
  }
  if (requested && !tiers.includes(requested)) {
    return {
      currentEffort,
      effortNote: currentEffort
        ? t('{{effort}} is not available for this model — using {{current}}.', {
            effort: requested,
            current: currentEffort,
          })
        : t(
            '{{effort}} is not available for this model — using the model/provider default.',
            { effort: requested },
          ),
    };
  }
  if (
    !requested &&
    currentEffort &&
    ![generation?.extra_body, generation?.samplingParams].some(
      (source) => source?.['reasoning'] || source?.['reasoning_effort'],
    )
  ) {
    return {
      currentEffort,
      effortNote: t('Using the model default ({{effort}}).', {
        effort: currentEffort,
      }),
    };
  }
  return { currentEffort };
}

export function formatEffortPolicyLockedMessage(
  tier: ReasoningEffort,
  applied: boolean,
): string {
  if (!applied) {
    return t('Thinking is still off: the reasoning effort was not applied.');
  }
  return t(
    'Reasoning effort set to {{tier}} for this session, but system policy prevents saving it.',
    { tier },
  );
}

export function formatEffortChangeMessage(
  config: Config,
  tier: ReasoningEffort,
): string {
  if (config.getReasoningEffort() !== tier) {
    const override = config.getReasoningEffortOverride?.();
    if (override) {
      return t(
        'Reasoning effort set to {{tier}}, but thinking is currently disabled; after thinking is re-enabled, {{source}}.{{field}} will still have higher priority.',
        { tier, source: override.source, field: override.field },
      );
    }
    return t(
      'Reasoning effort set to {{tier}}, but thinking is currently disabled — it will take effect when thinking is re-enabled.',
      { tier },
    );
  }

  const override = config.getReasoningEffortOverride?.();
  if (override) {
    return t(
      'Reasoning effort: {{tier}} requested, but {{source}}.{{field}} has higher priority for the active DashScope Qwen model; that configured value will remain effective.',
      { tier, source: override.source, field: override.field },
    );
  }

  return t(
    'Reasoning effort: {{tier}} (requested; the effective tier depends on the active provider/model).',
    { tier },
  );
}
