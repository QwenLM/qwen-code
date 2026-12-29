/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  CommandContext,
  MessageActionReturn,
  OpenDialogActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { applyModelReasoningEffort } from '../../config/model-preferences.js';
import {
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  formatEffortChangeMessage,
  formatEffortPolicyLockedMessage,
  getEffortDisplay,
} from './effort-utils.js';
import { getReasoningEffortsForConfig } from '../../acp-integration/model-configuration.js';
import { RequestError } from '@agentclientprotocol/sdk';

const TIER_LIST = REASONING_EFFORT_TIERS.join(', ');

export const effortCommand: SlashCommand = {
  name: 'effort',
  get description() {
    return t('Set the reasoning effort for the current model.');
  },
  // Keep tiers as a hint so Enter opens the picker instead of choosing a tier.
  argumentHint: `[${REASONING_EFFORT_TIERS.join('|')}]`,
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    actionArgs: string,
  ): Promise<MessageActionReturn | OpenDialogActionReturn> => {
    const { services } = context;
    const { config, settings } = services;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration not available.'),
      };
    }

    const args = context.invocation?.args?.trim() || actionArgs.trim();
    const availableTiers = getReasoningEffortsForConfig(config);
    const setSessionEffort = context.session.setReasoningEffort;

    if (availableTiers.length === 0 && (!args || !setSessionEffort)) {
      return {
        type: 'message',
        messageType: 'info',
        content: t('The current model does not expose reasoning effort tiers.'),
      };
    }

    const availableTierList = availableTiers.join(', ');

    const {
      currentEffort: current,
      effortNote,
      pinned,
    } = getEffortDisplay(config);
    if (pinned) {
      const hint = t(
        'Remove the reasoning override in extra_body or samplingParams before selecting an effort.',
      );
      return {
        type: 'message',
        messageType: args ? 'error' : 'info',
        content: args ? hint : [effortNote, hint].join('\n'),
      };
    }
    // No argument: open the interactive picker, or (non-interactive/ACP) report
    // the current tier and the available options.
    if (!args) {
      if (context.executionMode === 'interactive') {
        return { type: 'dialog', dialog: 'effort' };
      }
      return {
        type: 'message',
        messageType: 'info',
        content: effortNote
          ? [
              effortNote,
              t('Available: {{tiers}}', { tiers: availableTierList }),
            ].join('\n')
          : current
            ? t(
                'Current reasoning effort: {{current}}\nAvailable: {{tiers}}\nUse "/effort <tier>" to change it.',
                { current, tiers: availableTierList },
              )
            : t(
                'Reasoning effort: not set (using the model/provider default).\nAvailable: {{tiers}}\nUse "/effort <tier>" to set it.',
                { tiers: availableTierList },
              ),
      };
    }

    const tier = normalizeReasoningEffort(args);
    if (!tier || (!setSessionEffort && !availableTiers.includes(tier))) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Unknown reasoning effort "{{value}}". Choose one of: {{tiers}}.',
          { value: args, tiers: availableTierList || TIER_LIST },
        ),
      };
    }

    if (setSessionEffort) {
      try {
        await setSessionEffort(tier);
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        return {
          type: 'message',
          messageType: 'error',
          content: error.message,
        };
      }
    } else if (!settings) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Settings service not available.'),
      };
    } else {
      const { policyLocked, applied } = applyModelReasoningEffort(
        config,
        settings,
        tier,
        context.executionPolicy?.persistModelSelection !== false,
      );
      if (policyLocked) {
        return {
          type: 'message',
          messageType: 'info',
          content: formatEffortPolicyLockedMessage(tier, applied),
        };
      }
    }

    return {
      type: 'message',
      messageType: 'info',
      content: formatEffortChangeMessage(config, tier),
    };
  },
};
