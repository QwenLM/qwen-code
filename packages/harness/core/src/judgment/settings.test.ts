/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseJudgmentSettings } from './settings.js';

const settings = {
  backend: 'typesafe',
  baseUrl: 'http://localhost:9000/root',
  model: ' typesafe-model ',
  apiKey: ' fixture-key ',
} as const;

describe('judgment settings backend boundary', () => {
  it('retains TypeSafe API roots and parsing', () => {
    expect(parseJudgmentSettings(settings)).toEqual({
      ...settings,
      model: 'typesafe-model',
      apiKey: 'fixture-key',
    });
  });

  it('keeps Bailian host-only and leaves undefined unconfigured', () => {
    expect(parseJudgmentSettings(undefined)).toBeUndefined();
    expect(() =>
      parseJudgmentSettings({ backend: 'bailian', model: 'model' }),
    ).toThrow('Invalid judgment configuration');
  });

  it('does not echo invalid configuration values', () => {
    let message = '';
    try {
      parseJudgmentSettings({
        ...settings,
        baseUrl: 'https://secret@host',
        apiKey: 'sensitive-key',
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('Invalid judgment configuration');
    expect(message).not.toContain('secret@host');
    expect(message).not.toContain('sensitive-key');
  });
});
