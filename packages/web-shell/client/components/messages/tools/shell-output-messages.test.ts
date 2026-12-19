/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../../test/zh-tw-glyphs';
import * as previewStub from './ShellOutputPreview.transcript-stub';
import { ShellToolOutput } from './ShellToolOutput';
import * as shellOutputReal from './shell-output-messages';
import * as shellOutputStub from './shell-output-messages.transcript-stub';

const CONFIG_PATH = resolve(
  import.meta.dirname,
  '../../../../vite.lib.config.ts',
);
const MODULE = './client/components/messages/tools/shell-output-messages.ts';
const STUB =
  './client/components/messages/tools/shell-output-messages.transcript-stub.ts';
const PREVIEW_MODULE =
  './client/components/messages/tools/ShellOutputPreview.tsx';
const PREVIEW_STUB =
  './client/components/messages/tools/ShellOutputPreview.transcript-stub.tsx';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

const EN_KEYS = [
  'runningCommands.output.hide',
  'runningCommands.output.show',
  'runningCommands.output.unavailable',
];

describe('shell output message catalog parity', () => {
  it('defines the exact same keys across all five locale packs directly', () => {
    expect(Object.keys(shellOutputReal.SHELL_OUTPUT_EN).sort()).toEqual(
      EN_KEYS,
    );
    for (const [name, pack] of [
      ['zh-CN', shellOutputReal.SHELL_OUTPUT_ZH],
      ['zh-TW', shellOutputReal.SHELL_OUTPUT_ZH_TW],
      ['ru', shellOutputReal.SHELL_OUTPUT_RU],
      ['ar', shellOutputReal.SHELL_OUTPUT_AR],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${EN_KEYS.join(',')}`,
      );
    }
  });

  it('translates every key away from English and keeps zh-TW traditional', () => {
    for (const key of EN_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
    for (const key of Object.keys(shellOutputReal.SHELL_OUTPUT_ZH_TW)) {
      const rendered = getTranslator('zh-TW')(key);
      expect(
        SIMPLIFIED_ONLY_GLYPHS.test(rendered),
        `zh-TW:${key} simplified glyphs in "${rendered}"`,
      ).toBe(false);
    }
  });
});

describe('shell output message catalog transcript stub', () => {
  it('keeps an empty stub per real export and wires both transcript replacements', () => {
    expect(Object.keys(shellOutputStub).sort()).toEqual(
      Object.keys(shellOutputReal).sort(),
    );
    for (const value of Object.values(shellOutputStub)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs).toContainEqual([MODULE, STUB]);
    expect(pairs).toContainEqual([PREVIEW_MODULE, PREVIEW_STUB]);
  });

  it('exports ShellOutputPreview from the preview stub as ShellToolOutput', () => {
    expect(Object.keys(previewStub)).toEqual(['ShellOutputPreview']);
    expect(previewStub.ShellOutputPreview).toBe(ShellToolOutput);
  });
});
