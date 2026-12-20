/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
  INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
  INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
  SERVE_INBOX_AUTOPILOT_SETTING,
} from './serve-inbox-autopilot-schema.js';
import { getSettingsSchema } from './settingsSchema.js';
import { WORKSPACE_RESTRICTED_SETTINGS } from './settingsUtils.js';

describe('serve.inboxAutopilot setting schema', () => {
  it('registers serve.inboxAutopilot with opt-in default false and safe bounds', () => {
    const schema = getSettingsSchema();
    expect(schema.serve.properties.inboxAutopilot).toBe(
      SERVE_INBOX_AUTOPILOT_SETTING,
    );
    expect(SERVE_INBOX_AUTOPILOT_SETTING.properties.enabled.default).toBe(
      false,
    );
    expect(SERVE_INBOX_AUTOPILOT_SETTING.properties.intervalMs).toMatchObject({
      default: INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
      minimum: 15_000,
      maximum: 3_600_000,
    });
    expect(SERVE_INBOX_AUTOPILOT_SETTING.properties.settleMs).toMatchObject({
      default: INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
      minimum: 0,
      maximum: 86_400_000,
    });
    expect(
      SERVE_INBOX_AUTOPILOT_SETTING.properties.maxActionsPerTick,
    ).toMatchObject({
      default: INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
      minimum: 1,
      maximum: 50,
    });
  });

  it('restricts serve.inboxAutopilot from repository workspace overrides', () => {
    expect(WORKSPACE_RESTRICTED_SETTINGS).toContainEqual({
      section: 'serve',
      key: 'inboxAutopilot',
    });
  });
});
