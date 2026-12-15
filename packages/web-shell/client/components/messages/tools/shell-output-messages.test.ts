/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
