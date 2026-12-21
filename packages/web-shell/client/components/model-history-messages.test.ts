// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../vite.lib.config';
import * as messages from './model-history-messages';
import * as stub from './model-history-messages.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './model-history-messages.ts'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './model-history-messages.transcript-stub.ts'),
);

describe('model history i18n catalog parity & transcript stub', () => {
  it('defines the exact same keys across all five locale packs', () => {
    const enKeys = Object.keys(messages.MODEL_HISTORY_MESSAGES_EN).sort();
    expect(enKeys).toEqual([
      'model.back',
      'model.backHint',
      'model.history',
      'model.historyUnavailable',
      'model.unknown',
    ]);
    for (const [name, pack] of [
      ['zh-CN', messages.MODEL_HISTORY_MESSAGES_ZH],
      ['zh-TW', messages.MODEL_HISTORY_MESSAGES_ZH_TW],
      ['ru', messages.MODEL_HISTORY_MESSAGES_RU],
      ['ar', messages.MODEL_HISTORY_MESSAGES_AR],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per catalog export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(stub).sort()).toEqual(Object.keys(messages).sort());
    for (const value of Object.values(stub)) {
      expect(value).toEqual({});
    }
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });
});
