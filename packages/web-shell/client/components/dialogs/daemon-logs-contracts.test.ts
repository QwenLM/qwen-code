/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as real from './daemon-logs-messages';
import * as stub from './daemon-logs-messages.transcript-stub';

const CONFIG_PATH = fileURLToPath(
  new URL('../../../vite.lib.config.ts', import.meta.url),
);
const LOGS_MODULE = './client/components/dialogs/daemon-logs-messages.ts';
const LOGS_STUB =
  './client/components/dialogs/daemon-logs-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  return Array.from(
    body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g),
    (match) => [match[1]!, match[2]!],
  );
}

describe('daemon logs catalog parity', () => {
  it('maps the logs catalog to its empty stub for transcript builds', () => {
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === LOGS_MODULE)).toEqual([
      [LOGS_MODULE, LOGS_STUB],
    ]);
  });

  it('keeps one empty transcript stub per real catalog export', () => {
    expect(Object.keys(stub).sort()).toEqual(Object.keys(real).sort());
    for (const value of Object.values(stub)) {
      expect(value).toEqual({});
    }
  });

  it('defines every logs viewer key directly in each locale pack', () => {
    const enKeys = Object.keys(real.DAEMON_LOGS_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [name, pack] of [
      ['ZH', real.DAEMON_LOGS_MESSAGES_ZH],
      ['ZH_TW', real.DAEMON_LOGS_MESSAGES_ZH_TW],
      ['RU', real.DAEMON_LOGS_MESSAGES_RU],
      ['AR', real.DAEMON_LOGS_MESSAGES_AR],
      ['JA', real.DAEMON_LOGS_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('translates every logs viewer key away from English and keeps zh-TW traditional', () => {
    const vars = {
      returned: 20,
      matched: 45,
      size: '128 KB',
      error: 'boom',
    };
    for (const key of Object.keys(real.DAEMON_LOGS_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
