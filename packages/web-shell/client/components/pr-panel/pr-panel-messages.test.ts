/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realMessages from './pr-panel-messages';
import * as stubMessages from './pr-panel-messages.transcript-stub';

const VARS: Record<string, string | number> = {
  number: 42,
  count: 3,
  name: 'Sandbox Verifier',
  path: 'src/index.ts',
  author: 'octocat',
  passing: 5,
  failing: 2,
  pending: 1,
  cachedSha: '1111111',
  headSha: '2222222',
  stops: 3,
  files: 7,
  current: 1,
  total: 3,
  title: 'Core schema',
  delivery: 'org/repo#42',
  upstream: 7,
};
const evalEntry = (
  e: string | ((v?: Record<string, string | number>) => string),
) => (typeof e === 'function' ? e(VARS) : e);

describe('pr-panel-messages i18n pack', () => {
  it('maintains 5-locale parity, zh-TW glyphs, and vite transcript stub registration', () => {
    const enKeys = Object.keys(realMessages.PR_PANEL_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [label, pack] of [
      ['ZH', realMessages.PR_PANEL_MESSAGES_ZH],
      ['ZH_TW', realMessages.PR_PANEL_MESSAGES_ZH_TW],
      ['RU', realMessages.PR_PANEL_MESSAGES_RU],
      ['AR', realMessages.PR_PANEL_MESSAGES_AR],
      ['JA', realMessages.PR_PANEL_MESSAGES_JA],
    ] as const) {
      expect(Object.keys(pack).sort()).toEqual(enKeys);
      for (const k of enKeys) {
        const val = evalEntry(pack[k]!);
        expect(val.trim().length).toBeGreaterThan(0);
        expect(val).not.toBe(evalEntry(realMessages.PR_PANEL_MESSAGES_EN[k]!));
        if (k === 'prPanel.dependency.candidate') {
          expect(val).toContain(String(VARS.delivery));
          expect(val).toContain(`#${VARS.upstream}`);
        }
        if (label === 'ZH_TW') {
          expect(val).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const v of Object.values(stubMessages)) expect(v).toEqual({});
    const cfg = readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../../vite.lib.config.ts',
      ),
      'utf8',
    );
    expect(cfg).toContain('./client/components/pr-panel/pr-panel-messages.ts');
    expect(cfg).toContain(
      './client/components/pr-panel/pr-panel-messages.transcript-stub.ts',
    );
  });
});
