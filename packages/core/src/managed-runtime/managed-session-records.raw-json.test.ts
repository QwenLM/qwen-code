/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseManagedSessionRecordJson } from './managed-session-records.js';

const parse = (text: string) => () => parseManagedSessionRecordJson(text, 4096);

describe('managed session raw record keys', () => {
  it.each([
    '{"a\\\\":1,"a\\\\":2}',
    '{"a\\"":1,"a\\"":2}',
    '{"a" :1,"a"\n\t:2}',
    '{"x":"\\"a\\":","a":1,"y":{},"a":2}',
    '{"list":[[{"b":[{"c":1,"c":2}]}]]}',
  ])('finds the duplicate key in %s', (text) => {
    expect(parse(text)).toThrow(/duplicate JSON key/);
  });

  it('accepts key-like text inside string values', () => {
    expect(parse('{"a":"\\":","b":"x\\\\","c":"\\"a\\":1"}')()).toEqual({
      a: '":',
      b: 'x\\',
      c: '"a":1',
    });
  });

  it('reports a duplicate key ahead of an overflowing number', () => {
    expect(parse('{"a":1e400,"a":2}')).toThrow(/duplicate JSON key "a"/);
  });

  it('reports what the key scan finds ahead of a parse failure', () => {
    expect(parse('{"a":1,"a":2')).toThrow(/duplicate JSON key "a"/);
    expect(parse('{"a":"\\x"}')).toThrow(/invalid JSON string escape/);
    expect(parse('{"a":"\\u12G4"}')).toThrow(/invalid JSON unicode escape/);
    expect(parse('"abc')).toThrow(/unterminated JSON string/);
  });
});
