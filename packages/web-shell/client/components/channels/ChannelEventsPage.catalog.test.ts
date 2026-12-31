/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n';
import { CHANNEL_EVENT_HINT_IDS } from './ChannelEventsPage';
import { CHANNEL_EVENTS_MESSAGES_EN } from './channel-events-messages';

describe('Channel events message catalogs', () => {
  it('carries every channelEvents key and limit interpolation in each shipped catalog', async () => {
    const { lazyCatalogs } = await vi.importActual<
      typeof import('../../i18n-catalogs.js')
    >('../../i18n-catalogs.js');
    const enKeys = Object.keys(CHANNEL_EVENTS_MESSAGES_EN)
      .filter((key) => key.startsWith('channelEvents.'))
      .sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const hint of CHANNEL_EVENT_HINT_IDS) {
      expect(enKeys).toContain(`channelEvents.hint.${hint}`);
    }
    for (const language of WEB_SHELL_LANGUAGES) {
      const catalog =
        language === 'en'
          ? CHANNEL_EVENTS_MESSAGES_EN
          : await lazyCatalogs.get(language)?.();
      if (!catalog) throw new Error(`Missing ${language} catalog`);
      const keys = Object.keys(catalog)
        .filter((key) => key.startsWith('channelEvents.'))
        .sort();
      expect(keys).toEqual(enKeys);
      for (const key of enKeys) {
        expect(typeof catalog[key]).toBe(
          typeof CHANNEL_EVENTS_MESSAGES_EN[key],
        );
      }
      for (const hint of CHANNEL_EVENT_HINT_IDS) {
        expect(typeof catalog[`channelEvents.hint.${hint}`]).toBe('string');
      }
      const windowMessage = catalog['channelEvents.window'];
      expect(typeof windowMessage).toBe('function');
      expect(
        typeof windowMessage === 'function'
          ? windowMessage({ limit: 321 })
          : '',
      ).toContain('321');
    }
  });
});
