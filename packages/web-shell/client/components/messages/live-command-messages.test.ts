// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import * as liveCommandReal from './live-command-messages';
import * as liveCommandStub from './live-command-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../../vite.lib.config.ts');
const MODULE = './client/components/messages/live-command-messages.ts';
const STUB =
  './client/components/messages/live-command-messages.transcript-stub.ts';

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

describe('live-command i18n catalog parity & transcript stub', () => {
  it('defines the exact same keys across all five locale packs directly', () => {
    const enKeys = Object.keys(liveCommandReal.LIVE_COMMAND_MESSAGES.en).sort();
    expect(enKeys).toEqual([
      'runningCommands.live.remaining',
      'runningCommands.live.running',
      'runningCommands.live.waiting',
    ]);
    for (const [name, pack] of [
      ['zh-CN', liveCommandReal.LIVE_COMMAND_MESSAGES['zh-CN']],
      ['zh-TW', liveCommandReal.LIVE_COMMAND_MESSAGES['zh-TW']],
      ['ru', liveCommandReal.LIVE_COMMAND_MESSAGES.ru],
      ['ar', liveCommandReal.LIVE_COMMAND_MESSAGES.ar],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(liveCommandStub).sort()).toEqual(
      Object.keys(liveCommandReal).sort(),
    );
    expect(Object.keys(liveCommandStub.LIVE_COMMAND_MESSAGES).sort()).toEqual([
      'ar',
      'en',
      'ru',
      'zh-CN',
      'zh-TW',
    ]);
    for (const value of Object.values(liveCommandStub.LIVE_COMMAND_MESSAGES)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });

  it('keeps the transcript-build guard on the live summary path', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, './ToolGroup.tsx'),
      'utf8',
    );
    const start = source.indexOf('const commands =');
    const end = source.indexOf('? liveCommands(tools)', start);
    if (start < 0 || end < 0) throw new Error('live summary gate not found');
    const gate = source.slice(start, end);
    expect(gate).toContain("import.meta.env.MODE !== 'transcript'");
    expect(gate).toContain("transcriptRenderMode === 'interactive'");
  });

  it('translates every key away from English', () => {
    const vars = { time: '1:47' };
    for (const key of Object.keys(liveCommandReal.LIVE_COMMAND_MESSAGES.en)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      expect(en).not.toContain('undefined');
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        expect(translated).not.toContain('undefined');
      }
    }
  });
});
