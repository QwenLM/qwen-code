/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { classifyTranscriptLine } from './transcript-line-classifier.js';

describe('classifyTranscriptLine', () => {
  it.each([
    ['ordinary', '{"type":"user","message":"ok"}'],
    ['torn-user', '{"type":"user","message":"ok"'],
    ['torn-user', '{"type":"user","message":"ok",'],
    ['torn-user', '{"type":"user","text":"session_execution_engine","x":[1,'],
    ['owner', '{"type":"system","subtype":"session_execution_engine"}'],
    [
      'owner',
      '{"type":"user","subtype":"session_execution_engine","systemPayload":{"version":1,"engine":"managed"}}',
    ],
    [
      'unknown',
      '{"type":"user","z":"\\q","subtype":"session_execution_engine"}',
    ],
    ['unknown', '{"type":"user","x":[1,"subtype":"session_execution_engine"}'],
    ['unknown', '{"type":"user","text":"\\u001b","x":[1,,'],
    ['unknown', '{"type":"user","message":"raw\ttab'],
    ['unknown', '{"type":"user","message":"ok"\u00a0,'],
    ['unknown', '{"type":"user","message":"ok"\u2028,'],
    ['unknown', '{"type":"user","payload":'],
    [
      'unknown',
      '{"type":"user","payload":1,"type":"system","subtype":"session_execution_engine","systemPayload":{"version":1,"engine":"managed"}}',
    ],
    [
      'unknown',
      '{"type":"user","type":"system","subtype":"session_execution_engine",',
    ],
  ])('classifies %s: %s', (expected, line) => {
    expect(classifyTranscriptLine(line)).toBe(expected);
  });
});
