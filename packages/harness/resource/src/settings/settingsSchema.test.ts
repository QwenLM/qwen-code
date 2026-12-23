/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  createSettingsSchema,
  createSettingsSchemaDefinitions,
  type Settings,
} from './settingsSchema.js';
import type { JudgmentSettings } from './judgmentSettings.js';

const schema = createSettingsSchema({
  DEFAULT_MAX_TURNS: 10,
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS: 3,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 1000,
  DEFAULT_CONTEXT_FILENAME: 'TEST.md',
  SHELL_TOOL_NAME: 'Bash',
  getCliName: () => 'test',
  BRAND_IGNORE_FILE: '.testignore',
  DEFAULT_MIN_RETENTION: '7d',
  REMOVED_PROVIDER_MODEL_FIELDS: [],
  REMOVED_MODEL_GENERATION_FIELDS: [],
});

describe('auto judgment schema data', () => {
  it('defines numeric partial JEV budgets with 60K/8 defaults', () => {
    const budget = schema.autoMode.properties.jevBudget;
    expect(budget.default).toEqual({});
    expect(budget.showInDialog).toBe(false);
    expect(Object.keys(budget.properties)).toEqual([
      'maxBytes',
      'targetBytes',
      'maxEstimatedTokens',
      'evidenceWindow',
    ]);
    for (const [name, property] of Object.entries(budget.properties)) {
      expect(property).toMatchObject({
        type: 'number',
        minimum: 1,
        default: name === 'evidenceWindow' ? 8 : 60000,
      });
    }
    const partial: Settings = {
      autoMode: { jevBudget: { evidenceWindow: 12 } },
    };
    expect(partial.autoMode?.jevBudget).toEqual({ evidenceWindow: 12 });
    expectTypeOf<
      NonNullable<NonNullable<Settings['autoMode']>['jevBudget']>['maxBytes']
    >().toEqualTypeOf<number | undefined>();
  });

  it('keeps classifier and multi question choices unchanged', () => {
    expect(schema.autoMode.properties.classifier.default).toBe('jev');
    expect(schema.autoMode.properties.jevQuestionMode).toMatchObject({
      default: 'single',
      options: [
        { value: 'single', label: 'Single' },
        { value: 'multi', label: 'Multi' },
      ],
    });
    expect(schema.judgment.default).toBeUndefined();
    expect(schema.judgment.ref).toBe('JudgmentSettings');
  });

  it('keeps the managed Bailian and TypeSafe definitions', () => {
    const definition = createSettingsSchemaDefinitions(() => 'test')[
      'JudgmentSettings'
    ];
    const branches = definition['anyOf'] as Array<Record<string, unknown>>;
    expect(branches).toHaveLength(2);
    expect(branches[0]).toMatchObject({
      properties: {
        backend: { enum: ['bailian'] },
        model: {
          description: 'JEV model ID. Defaults to pre-dashscope-jev-kev.',
        },
      },
      required: ['backend'],
      additionalProperties: false,
    });
    expect(branches[1]).toMatchObject({
      required: ['backend', 'model', 'baseUrl', 'apiKey'],
    });
    expectTypeOf<JudgmentSettings['backend']>().toEqualTypeOf<
      'bailian' | 'typesafe'
    >();
    const settings: JudgmentSettings = {
      backend: 'bailian',
      model: 'managed-test',
    };
    const configured: Settings = { judgment: settings };
    expect(configured.judgment).toBe(settings);
  });
});
