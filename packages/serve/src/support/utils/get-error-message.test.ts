/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getErrorMessage } from './get-error-message.js';

describe('getErrorMessage', () => {
  it('should return error message for Error instances', () => {
    const error = new Error('Test error message');
    expect(getErrorMessage(error)).toBe('Test error message');
  });

  it('should convert non-Error values to strings', () => {
    expect(getErrorMessage('string error')).toBe('string error');
    expect(getErrorMessage(123)).toBe('123');
    expect(getErrorMessage(null)).toBe('null');
    expect(getErrorMessage(undefined)).toBe('undefined');
  });

  it('should extract message from error-like objects', () => {
    const obj = { message: 'test error message' };
    expect(getErrorMessage(obj)).toBe('test error message');
  });

  it('should stringify plain objects without message property', () => {
    const obj = { code: 500, details: 'internal error' };
    expect(getErrorMessage(obj)).toBe(
      '{"code":500,"details":"internal error"}',
    );
  });

  it('should handle empty objects', () => {
    expect(getErrorMessage({})).toBe('{}');
  });

  it('should handle objects with non-string message property', () => {
    const obj = { message: 123 };
    expect(getErrorMessage(obj)).toBe('{"message":123}');
  });

  it('should fallback to String() when toJSON returns undefined', () => {
    const obj = {
      toJSON() {
        return undefined;
      },
    };
    expect(getErrorMessage(obj)).toBe('[object Object]');
  });
});
