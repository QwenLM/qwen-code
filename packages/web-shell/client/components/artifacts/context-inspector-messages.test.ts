/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { inspectorMessages } from './context-inspector-messages';
import { inspectorMessages as inspectorMessagesStub } from './context-inspector-messages.transcript-stub';

function flattenStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap(flattenStrings);
  }
  return [];
}

describe('context-inspector-messages', () => {
  it('keeps the same key set across all six locales', () => {
    const enKeys = Object.keys(inspectorMessages.en).sort();
    const enFormatKeys = Object.keys(inspectorMessages.en.formats).sort();
    for (const language of WEB_SHELL_LANGUAGES) {
      const pack = inspectorMessages[language];
      expect(Object.keys(pack).sort()).toEqual(enKeys);
      expect(Object.keys(pack.formats).sort()).toEqual(enFormatKeys);
      expect(flattenStrings(pack).every((text) => text.length > 0)).toBe(true);
    }
  });

  it('keeps zh-TW free of Simplified-only glyphs', () => {
    for (const text of flattenStrings(inspectorMessages['zh-TW'])) {
      expect(text).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('registers an empty transcript stub for the export bundle', () => {
    expect(inspectorMessagesStub).toEqual({});
    const viteConfig = readFileSync(
      resolve(import.meta.dirname, '../../../vite.lib.config.ts'),
      'utf8',
    );
    expect(viteConfig).toContain(
      "'./client/components/artifacts/context-inspector-messages.ts'",
    );
    expect(viteConfig).toContain(
      "'./client/components/artifacts/context-inspector-messages.transcript-stub.ts'",
    );
  });
});
