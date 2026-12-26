/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as realMessages from './skill-editor-messages';
import * as stubMessages from './skill-editor-messages.transcript-stub';

describe('skill-editor-messages contract', () => {
  it('defines matching keys across all 6 languages', () => {
    const enKeys = Object.keys(realMessages.SKILL_EDITOR_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const catalog of [
      realMessages.SKILL_EDITOR_MESSAGES_ZH,
      realMessages.SKILL_EDITOR_MESSAGES_ZH_TW,
      realMessages.SKILL_EDITOR_MESSAGES_RU,
      realMessages.SKILL_EDITOR_MESSAGES_AR,
      realMessages.SKILL_EDITOR_MESSAGES_JA,
    ]) {
      expect(Object.keys(catalog).sort()).toEqual(enKeys);
    }
  });

  it('matches transcript-stub exports and registers in vite.lib.config.ts', () => {
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }
    const viteConfig = readFileSync(
      new URL('../../../vite.lib.config.ts', import.meta.url),
      'utf8',
    );
    expect(viteConfig).toContain(
      "'./client/components/skills/skill-editor-messages.ts'",
    );
    expect(viteConfig).toContain(
      "'./client/components/skills/skill-editor-messages.transcript-stub.ts'",
    );
  });
});
