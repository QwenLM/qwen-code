/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { escapeAnsiCtrlCodes } from './escape-ansi-ctrl-codes.js';

describe('escapeAnsiCtrlCodes', () => {
  it('escapes ANSI escape sequences in strings', () => {
    const text = '\u001b[31mHello\u001b[0m';
    expect(escapeAnsiCtrlCodes(text)).toBe('\\u001b[31mHello\\u001b[0m');
  });

  it('returns a clean string unchanged', () => {
    const text = 'Hello, world!';
    expect(escapeAnsiCtrlCodes(text)).toBe(text);
  });

  it('preserves inline image data while escaping surrounding text', () => {
    const imageData = 'payload\u001bwith-control-code';
    const sanitized = escapeAnsiCtrlCodes({
      text: '\u001b[31mcaption\u001b[0m',
      images: [{ data: imageData, mimeType: 'image/png' }],
    });

    expect(sanitized.text).toBe('\\u001b[31mcaption\\u001b[0m');
    expect(sanitized.images[0].data).toBe(imageData);
  });

  it('returns clean objects and arrays by reference (copy-on-write)', () => {
    const obj = { a: 'clean', b: 1 };
    const arr = ['clean', { c: 'clean' }];

    expect(escapeAnsiCtrlCodes(obj)).toBe(obj);
    expect(escapeAnsiCtrlCodes(arr)).toBe(arr);
  });

  it('copies objects and arrays instead of mutating them', () => {
    const obj = { a: '\u001b[31mred\u001b[0m', b: 'clean' };
    const arr = ['\u001b[32mgreen\u001b[0m', { c: '\u001b[33myellow\u001b[0m' }];

    const sanitizedObj = escapeAnsiCtrlCodes(obj);
    const sanitizedArr = escapeAnsiCtrlCodes(arr);

    expect(sanitizedObj).not.toBe(obj);
    expect(sanitizedObj.a).toBe('\\u001b[31mred\\u001b[0m');
    expect(sanitizedObj.b).toBe('clean');
    expect(obj.a).toBe('\u001b[31mred\u001b[0m');

    expect(sanitizedArr).not.toBe(arr);
    expect(sanitizedArr[0]).toBe('\\u001b[32mgreen\\u001b[0m');
    expect((sanitizedArr[1] as { c: string }).c).toBe(
      '\\u001b[33myellow\\u001b[0m',
    );
    expect(arr[0]).toBe('\u001b[32mgreen\u001b[0m');
  });
});
