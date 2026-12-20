/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  AUTOFIX_AUDIT_REASONING_EFFORT_VALUES,
  AUTOFIX_MAX_FALLBACK_MODELS,
  AUTOFIX_PR_SETTING_KEY,
  SERVE_AUTOFIX_PR_SETTING_KEY,
  createDefaultAutofixPrSettingsDraft,
  diffAutofixPrSettingsDraft,
  extractAutofixPrSettingsDraft,
  extractConfiguredModelSuggestions,
  hasAutofixPrSettingsDescriptors,
  moveFallbackModel,
  parseModelFallbackInput,
  removeFallbackModel,
  validateAutofixPrSettingsDraft,
} from './autofix-pr-settings-model';
import { getAutofixPrSettingsMessages } from './autofix-pr-settings-messages';

function makeDescriptor(
  key: string,
  user: unknown,
  effective: unknown = user,
): DaemonSettingDescriptor {
  return {
    key,
    type: 'object',
    label: key,
    category: key.startsWith('serve.') ? 'Daemon' : 'Advanced',
    requiresRestart: key.startsWith('serve.'),
    scopePolicy: 'user-only',
    default: {},
    values: {
      effective,
      ...(user !== undefined ? { user } : {}),
    },
  };
}

describe('autofix-pr-settings-model', () => {
  it('detects autofixPr descriptors and extracts operator-level values with safe defaults', () => {
    expect(hasAutofixPrSettingsDescriptors([])).toBe(false);

    const descriptors: DaemonSettingDescriptor[] = [
      makeDescriptor(SERVE_AUTOFIX_PR_SETTING_KEY, {
        centralDriver: true,
        maxConcurrentRounds: 6,
        onMerged: 'safe_closeout',
        deleteMergedBranch: true,
        repair: {
          modelServiceId: ' deepseek-v4.1-flash(idealab) ',
          fallbackModelServiceIds: ['m1(p1)', 'm1(p1)', 'm2(p2)'],
          escalationModelServiceId: 'claude-sonnet(anthropic)',
          escalateAfterConsecutiveFailures: 4,
        },
        audit: {
          enabled: true,
          modelServiceId: 'claude-opus(anthropic)',
          fallbackModelServiceIds: ['gpt-5(openai)'],
          reasoningEffort: 'xhigh',
          adversarial: false,
          maxAuditRounds: 5,
        },
      }),
      makeDescriptor(AUTOFIX_PR_SETTING_KEY, {
        defaultInstructions: 'Fix and verify',
        auditOnStart: true,
        maxPushes: 30,
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.72,
      }),
    ];

    expect(hasAutofixPrSettingsDescriptors(descriptors)).toBe(true);
    expect(extractAutofixPrSettingsDraft(descriptors)).toEqual({
      serve: {
        centralDriver: true,
        maxConcurrentRounds: 6,
        onMerged: 'safe_closeout',
        deleteMergedBranch: true,
        repair: {
          modelServiceId: 'deepseek-v4.1-flash(idealab)',
          fallbackModelServiceIds: ['m1(p1)', 'm2(p2)'],
          escalationModelServiceId: 'claude-sonnet(anthropic)',
          escalateAfterConsecutiveFailures: 4,
        },
        audit: {
          enabled: true,
          modelServiceId: 'claude-opus(anthropic)',
          fallbackModelServiceIds: ['gpt-5(openai)'],
          reasoningEffort: 'xhigh',
          adversarial: false,
        },
      },
      round: {
        defaultInstructions: 'Fix and verify',
        auditOnStart: true,
        maxPushes: 30,
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.72,
      },
    });
  });

  it('forces deleteMergedBranch to false when onMerged is notify_only', () => {
    const draft = extractAutofixPrSettingsDraft([
      makeDescriptor(SERVE_AUTOFIX_PR_SETTING_KEY, {
        onMerged: 'notify_only',
        deleteMergedBranch: true,
      }),
    ]);
    expect(draft.serve.onMerged).toBe('notify_only');
    expect(draft.serve.deleteMergedBranch).toBe(false);
  });

  it('parses, deduplicates, caps at 8, reorders, and removes fallback models', () => {
    const initial = ['m1(p1)', 'm2(p2)'];
    const parsed = parseModelFallbackInput(
      'm2(p2), m3(p3)，m4(p4)\nm5(p5), bad\u0007id',
      initial,
    );
    expect(parsed.next).toEqual([
      'm1(p1)',
      'm2(p2)',
      'm3(p3)',
      'm4(p4)',
      'm5(p5)',
    ]);
    expect(parsed.added).toEqual(['m3(p3)', 'm4(p4)', 'm5(p5)']);
    expect(parsed.invalid).toEqual(['bad\u0007id']);
    expect(parsed.truncated).toBe(false);

    const overflow = parseModelFallbackInput(
      'm6(p), m7(p), m8(p), m9(p), m10(p)',
      parsed.next,
    );
    expect(overflow.next).toHaveLength(AUTOFIX_MAX_FALLBACK_MODELS);
    expect(overflow.truncated).toBe(true);

    expect(moveFallbackModel(['a', 'b', 'c'], 1, 'up')).toEqual([
      'b',
      'a',
      'c',
    ]);
    expect(moveFallbackModel(['a', 'b', 'c'], 1, 'down')).toEqual([
      'a',
      'c',
      'b',
    ]);
    expect(moveFallbackModel(['a', 'b'], 0, 'up')).toEqual(['a', 'b']);
    expect(removeFallbackModel(['a', 'b', 'c'], 1)).toEqual(['a', 'c']);
  });

  it('rejects whitespace-padded fallbacks and model IDs over the raw length cap', () => {
    const padded = `${' '.repeat(300)}m(p)`;
    const draft = createDefaultAutofixPrSettingsDraft();
    draft.serve.repair.fallbackModelServiceIds = [padded];
    expect(validateAutofixPrSettingsDraft(draft)).toMatchObject({
      repairFallbackModelServiceIds: 'modelIdInvalid',
    });

    const auditDraft = createDefaultAutofixPrSettingsDraft();
    auditDraft.serve.audit.fallbackModelServiceIds = [padded];
    expect(validateAutofixPrSettingsDraft(auditDraft)).toMatchObject({
      auditFallbackModelServiceIds: 'modelIdInvalid',
    });

    const primaryDraft = createDefaultAutofixPrSettingsDraft();
    primaryDraft.serve.repair.modelServiceId = padded;
    expect(validateAutofixPrSettingsDraft(primaryDraft)).toMatchObject({
      repairModelServiceId: 'modelIdInvalid',
    });
  });

  it('validates all bounds, control characters, and max lengths', () => {
    const valid = createDefaultAutofixPrSettingsDraft();
    expect(validateAutofixPrSettingsDraft(valid)).toEqual({});

    const invalid = createDefaultAutofixPrSettingsDraft();
    invalid.serve.maxConcurrentRounds = 20;
    invalid.serve.repair.modelServiceId = 'bad\nmodel';
    invalid.serve.repair.escalationModelServiceId = `${' '.repeat(300)}m(p)`;
    invalid.serve.repair.escalateAfterConsecutiveFailures = 0;
    invalid.serve.audit.fallbackModelServiceIds = Array.from(
      { length: 9 },
      (_, i) => `m${i}(p)`,
    );
    invalid.round.defaultInstructions = 'a'.repeat(2001);
    invalid.round.maxPushes = 101;
    invalid.round.autoCompressContextRatio = 0.1;

    expect(validateAutofixPrSettingsDraft(invalid)).toEqual({
      maxConcurrentRounds: 'maxConcurrentRoundsRange',
      repairModelServiceId: 'modelIdInvalid',
      repairEscalationModelServiceId: 'modelIdInvalid',
      repairEscalateAfterConsecutiveFailures: 'escalateFailuresRange',
      auditFallbackModelServiceIds: 'fallbacksTooMany',
      defaultInstructions: 'instructionsTooLong',
      maxPushes: 'maxPushesRange',
      autoCompressContextRatio: 'autoCompressRatioRange',
    });
  });

  it('diffs serve and round sections independently and preserves untouched advanced audit/marker keys', () => {
    const descriptors: DaemonSettingDescriptor[] = [
      makeDescriptor(SERVE_AUTOFIX_PR_SETTING_KEY, {
        centralDriver: false,
        audit: {
          enabled: false,
          maxAuditRounds: 6,
          auditTimeoutMs: 120_000,
        },
      }),
      makeDescriptor(AUTOFIX_PR_SETTING_KEY, {
        maxPushes: 20,
        trustedBotReportMarkers: ['<!-- trusted-ci -->'],
      }),
    ];

    const initial = extractAutofixPrSettingsDraft(descriptors);
    expect(diffAutofixPrSettingsDraft(initial, initial, descriptors)).toEqual({
      hasChanges: false,
      serveChanged: false,
      roundChanged: false,
    });

    // Hot-reload round change only must NOT emit servePayload.
    const roundOnly = {
      ...initial,
      round: { ...initial.round, autoCompressBeforeRound: true },
    };
    const roundPlan = diffAutofixPrSettingsDraft(
      initial,
      roundOnly,
      descriptors,
    );
    expect(roundPlan.hasChanges).toBe(true);
    expect(roundPlan.serveChanged).toBe(false);
    expect(roundPlan.roundChanged).toBe(true);
    expect(roundPlan.servePayload).toBeUndefined();
    expect(roundPlan.roundPayload).toMatchObject({
      autoCompressBeforeRound: true,
      trustedBotReportMarkers: ['<!-- trusted-ci -->'],
    });

    // Serve change preserves untouched audit extras like maxAuditRounds
    // and repair extras like cooldownMs, and keeps default/none reasoningEffort.
    const descriptorsWithExtras: DaemonSettingDescriptor[] = [
      makeDescriptor(SERVE_AUTOFIX_PR_SETTING_KEY, {
        centralDriver: false,
        repair: { cooldownMs: 90_000 },
        audit: {
          enabled: false,
          reasoningEffort: 'none',
          maxAuditRounds: 6,
          auditTimeoutMs: 120_000,
        },
      }),
      makeDescriptor(AUTOFIX_PR_SETTING_KEY, {
        maxPushes: 20,
        trustedBotReportMarkers: ['<!-- trusted-ci -->'],
      }),
    ];
    const initialWithExtras = extractAutofixPrSettingsDraft(
      descriptorsWithExtras,
    );
    expect(initialWithExtras.serve.audit.reasoningEffort).toBe('none');
    expect(
      createDefaultAutofixPrSettingsDraft().serve.audit.reasoningEffort,
    ).toBe('max');
    expect([...AUTOFIX_AUDIT_REASONING_EFFORT_VALUES]).toEqual([
      'default',
      'none',
      'low',
      'medium',
      'high',
      'max',
      'xhigh',
    ]);

    const serveOnly = {
      ...initialWithExtras,
      serve: { ...initialWithExtras.serve, centralDriver: true },
    };
    const servePlan = diffAutofixPrSettingsDraft(
      initialWithExtras,
      serveOnly,
      descriptorsWithExtras,
    );
    expect(servePlan.serveChanged).toBe(true);
    expect(servePlan.roundChanged).toBe(false);
    expect(servePlan.servePayload).toMatchObject({
      centralDriver: true,
      repair: { cooldownMs: 90_000 },
      audit: {
        reasoningEffort: 'none',
        maxAuditRounds: 6,
        auditTimeoutMs: 120_000,
      },
    });
  });

  it('extracts canonical model(provider) suggestions and provides localized 3-step presets', () => {
    const suggestions = extractConfiguredModelSuggestions({
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'idealab',
          current: true,
          models: [
            {
              modelId: 'qwen-route:v1:opaque',
              baseModelId: 'deepseek-v4.1-flash',
              name: 'DeepSeek Flash',
              isCurrent: true,
              isRuntime: true,
            },
            {
              modelId: 'qwen-route:v1:skip-without-base',
              name: 'Opaque',
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
      configurations: [
        {
          key: 'anthropic:claude-sonnet',
          authType: 'anthropic',
          modelId: 'claude-sonnet',
          name: 'Claude Sonnet',
          source: 'user',
        },
      ],
    });
    expect(suggestions).toEqual([
      {
        value: 'deepseek-v4.1-flash(idealab)',
        label: 'DeepSeek Flash — deepseek-v4.1-flash(idealab)',
      },
      {
        value: 'claude-sonnet(anthropic)',
        label: 'Claude Sonnet — claude-sonnet(anthropic)',
      },
    ]);

    const zh = getAutofixPrSettingsMessages('zh-CN');
    expect(zh.triplePresetInstructions).toContain('评审评论');
    expect(zh.triplePresetInstructions).toContain('对抗审计');
    expect(zh.triplePresetInstructions).toContain('真实环境');

    const fallback = getAutofixPrSettingsMessages('unknown-locale');
    expect(fallback.title).toBe(getAutofixPrSettingsMessages('en').title);
  });

  it('translates the field tier for every locale whose settings-list keys are translated', () => {
    const en = getAutofixPrSettingsMessages('en');
    // Locales with translated autofixPr keys in client/settings/messages.ts must
    // not render a localized header over English controls.
    const fieldKeys = [
      'centralDriverLabel',
      'repairPrimaryModelLabel',
      'repairFallbacksLabel',
      'auditReasoningEffortLabel',
      'effortNone',
      'effortMax',
      'fallbackAddButton',
      'fallbackEmpty',
      'fallbackInvalidNotice',
      'defaultInstructionsLabel',
      'maxPushesLabel',
      'autoCompressBeforeRoundLabel',
      'saveErrorPrefix',
    ] as const;
    const errorKeys = Object.keys(en.validationErrors) as Array<
      keyof typeof en.validationErrors
    >;

    const untranslated: string[] = [];
    for (const locale of ['zh-CN', 'zh-TW', 'ru'] as const) {
      const messages = getAutofixPrSettingsMessages(locale);
      for (const key of fieldKeys) {
        if (messages[key] === en[key]) untranslated.push(`${locale}.${key}`);
      }
      for (const key of errorKeys) {
        if (messages.validationErrors[key] === en.validationErrors[key]) {
          untranslated.push(`${locale}.validationErrors.${key}`);
        }
      }
      if (
        messages.fallbackRemoveAria('m(p)') === en.fallbackRemoveAria('m(p)')
      ) {
        untranslated.push(`${locale}.fallbackRemoveAria`);
      }
      if (
        messages.fallbackTruncatedNotice(8) === en.fallbackTruncatedNotice(8)
      ) {
        untranslated.push(`${locale}.fallbackTruncatedNotice`);
      }
    }
    expect(untranslated).toEqual([]);
  });
});
