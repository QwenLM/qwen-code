/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { WebShellLanguage } from '../../i18n';
import * as realModule from './managed-session-import-messages';
import * as stubModule from './managed-session-import-messages.transcript-stub';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = resolve(HERE, '../../../vite.lib.config.ts');
const MODULE = './client/components/managed/managed-session-import-messages.ts';
const STUB =
  './client/components/managed/managed-session-import-messages.transcript-stub.ts';

const LANGUAGES: readonly WebShellLanguage[] = [
  'en',
  'zh-CN',
  'zh-TW',
  'ru',
  'ar',
  'ja',
];

describe('managed-session-import-messages', () => {
  it('defines non-empty static labels, phase labels, error messages, and formatters across all six locales', () => {
    for (const language of LANGUAGES) {
      const copy = realModule.MANAGED_SESSION_IMPORT_MESSAGES[language];
      for (const [key, value] of Object.entries(copy)) {
        if (typeof value === 'string') {
          expect(value.trim().length, `${language}.${key}`).toBeGreaterThan(0);
        }
      }
      for (const [phase, label] of Object.entries(copy.phaseLabels)) {
        expect(
          label.trim().length,
          `${language}.phaseLabels.${phase}`,
        ).toBeGreaterThan(0);
      }
      for (const [code, message] of Object.entries(copy.errors)) {
        expect(
          message.trim().length,
          `${language}.errors.${code}`,
        ).toBeGreaterThan(0);
      }
      expect(copy.uploadPartsProgress(2, 4)).toContain('2');
      expect(copy.uploadPartsProgress(2, 4)).toContain('4');
      expect(copy.turnsProgress(3, 5)).toContain('3');
      expect(copy.turnsProgress(3, 5)).toContain('5');
      expect(copy.boundaryCompaction(10, 90)).toContain('10');
      expect(copy.boundaryCompaction(10, 90)).toContain('90');
      expect(copy.boundaryTailWindow(6, 14)).toContain('6');
      expect(copy.boundaryTailWindow(6, 14)).toContain('14');
      expect(copy.diagnosticsToggle(2)).toContain('2');
      expect(copy.diagnosticLine(12)).toContain('12');
    }
  });

  it('keeps transcript-stub export parity and registers the stub in vite.lib.config.ts', () => {
    expect(Object.keys(stubModule).sort()).toEqual(
      Object.keys(realModule).sort(),
    );
    expect(
      Object.keys(stubModule.MANAGED_SESSION_IMPORT_MESSAGES).sort(),
    ).toEqual(Object.keys(realModule.MANAGED_SESSION_IMPORT_MESSAGES).sort());
    expect(typeof stubModule.useManagedSessionImportMessages).toBe('function');

    const configSource = readFileSync(CONFIG_PATH, 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    expect(configSource).toContain(`'${MODULE}'`);
    expect(configSource).toContain(`'${STUB}'`);
  });
});
