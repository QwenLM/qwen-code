/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getSettingsSchema } from './settingsSchema.js';

describe('diffRemember settings', () => {
  it('is opt-in and defaults to false', () => {
    const schema = getSettingsSchema();
    expect(schema.diffRemember.properties.enabled).toMatchObject({
      type: 'boolean',
      default: false,
      requiresRestart: true,
    });
  });
});
