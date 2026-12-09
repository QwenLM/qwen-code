/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getSettingsZodSchema } from './settings-validation.js';
import { getSettingsSchema, mergeSettings } from './settings.js';

describe('skill override configuration contract', () => {
  it('accepts exactly the four string states', () => {
    const schema = getSettingsZodSchema();
    expect(
      schema.safeParse({
        skillOverrides: {
          a: 'on',
          b: 'name-only',
          c: 'user-invocable-only',
          d: 'off',
        },
      }).success,
    ).toBe(true);
    for (const value of [true, false, null, {}, [], 'inherit', 0])
      expect(
        schema.safeParse({ skillOverrides: { review: value } }).success,
      ).toBe(false);
  });
  it('retains deprecated disabled lists without exposing them in the settings dialog', () => {
    expect(getSettingsSchema().skills.properties.disabled).toMatchObject({
      deprecated: true,
      showInDialog: false,
      mergeStrategy: 'union',
    });
    expect(
      getSettingsZodSchema().safeParse({ skills: { disabled: ['review'] } })
        .success,
    ).toBe(true);
    expect(
      mergeSettings(
        { skills: { disabled: ['review'] } },
        { skills: { disabled: ['review', 'audit'] } },
        true,
      ).skills?.disabled,
    ).toEqual(['review', 'audit']);
  });
  it('keeps own constructor/prototype entries and merges exact keys by scope', () => {
    const merged = mergeSettings(
      {
        skillOverrides: {
          Review: 'off',
          constructor: 'off' as const,
          prototype: 'name-only',
        },
      },
      { skillOverrides: { Review: 'on', other: 'off' } },
      true,
    );
    expect(merged.skillOverrides).toEqual({
      Review: 'on',
      constructor: 'off',
      prototype: 'name-only',
      other: 'off',
    });
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});
