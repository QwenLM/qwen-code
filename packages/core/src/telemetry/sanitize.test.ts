/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveHookCallAttribution, sanitizeHookName } from './sanitize.js';

describe('sanitizeHookName', () => {
  it('should return "unknown-command" for empty string', () => {
    expect(sanitizeHookName('')).toBe('unknown-command');
  });

  it('should return "unknown-command" for whitespace-only string', () => {
    expect(sanitizeHookName('   ')).toBe('unknown-command');
    expect(sanitizeHookName('\t\n\r')).toBe('unknown-command');
  });

  it('should extract command name from full path on Unix systems', () => {
    expect(sanitizeHookName('/usr/bin/git')).toBe('git');
    expect(sanitizeHookName('/path/to/.gemini/hooks/check-secrets.sh')).toBe(
      'check-secrets.sh',
    );
    expect(sanitizeHookName('/home/user/script.py --arg=value')).toBe(
      'script.py',
    );
  });

  it('should extract command name from full path on Windows systems', () => {
    expect(sanitizeHookName('C:\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitizeHookName('C:\\Users\\User\\Documents\\test.bat /c')).toBe(
      'test.bat',
    );
  });

  it('should return the command name without arguments for simple commands', () => {
    expect(sanitizeHookName('git status')).toBe('git');
    expect(sanitizeHookName('node index.js')).toBe('node');
    expect(sanitizeHookName('python script.py --api-key=abc123')).toBe(
      'python',
    );
  });

  it('should handle relative paths correctly', () => {
    expect(sanitizeHookName('./my-script.sh')).toBe('my-script.sh');
    expect(sanitizeHookName('../tools/tool.exe')).toBe('tool.exe');
  });

  it('should handle complex command lines', () => {
    expect(
      sanitizeHookName(
        '/path/to/.gemini/hooks/check-secrets.sh --api-key=abc123',
      ),
    ).toBe('check-secrets.sh');
    expect(
      sanitizeHookName('python /home/user/script.py --token=xyz --verbose'),
    ).toBe('python');
  });

  it('should handle edge cases', () => {
    expect(sanitizeHookName('simple-command')).toBe('simple-command');
    expect(sanitizeHookName('one-word')).toBe('one-word');
  });

  it('should return "unknown-command" for malformed paths', () => {
    expect(sanitizeHookName('/')).toBe('unknown-command');
    expect(sanitizeHookName('\\')).toBe('unknown-command');
  });
});

describe('resolveHookCallAttribution', () => {
  it.each(['success', 'blocked', 'error', 'timeout', 'cancelled'] as const)(
    'accepts the %s outcome',
    (outcome) => {
      expect(
        resolveHookCallAttribution({ success: true, outcome }),
      ).toMatchObject({ outcome });
    },
  );

  it.each([
    'url_validation',
    'resolved_host_blocked',
    'http_status',
    'invalid_response',
    'transport_error',
    'timeout',
    'cancelled',
    'model_error',
    'callback_error',
    'execution_error',
    'unknown',
  ])('retains explicit %s ahead of fallback', (errorType) => {
    expect(
      resolveHookCallAttribution({
        success: true,
        outcome: 'timeout',
        errorType,
      }),
    ).toStrictEqual({ outcome: 'timeout', error_type: errorType });
  });

  it.each([
    [
      { success: true, outcome: 'timeout', errorType: null },
      { outcome: 'timeout', error_type: 'unknown' },
    ],
    [
      { success: true, outcome: 'timeout' },
      { outcome: 'timeout', error_type: 'timeout' },
    ],
    [
      { success: true, outcome: 'cancelled' },
      { outcome: 'cancelled', error_type: 'cancelled' },
    ],
    [
      { success: true, outcome: 'error' },
      { outcome: 'error', error_type: 'unknown' },
    ],
    [{ success: true, outcome: 'secret' }, {}],
    [{ success: true, errorType: 'secret' }, { error_type: 'unknown' }],
    [{ success: false }, { error_type: 'unknown' }],
    [{ success: true }, {}],
    [{ success: false, outcome: 'blocked' }, { outcome: 'blocked' }],
    [{ success: false, outcome: 'success' }, { outcome: 'success' }],
    [
      { success: false, outcome: 'non_blocking_error' },
      { error_type: 'unknown' },
    ],
    [
      { success: true, outcome: ['error'], errorType: ['timeout'] },
      { error_type: 'unknown' },
    ],
  ] as const)('resolves %j', (input, expected) => {
    expect(resolveHookCallAttribution(input)).toStrictEqual(expected);
  });

  it('reads each untrusted value only once', () => {
    let outcomes = 0;
    let errors = 0;
    expect(
      resolveHookCallAttribution({
        success: true,
        get outcome() {
          return ++outcomes === 1 ? 'error' : 'secret';
        },
        get errorType() {
          return ++errors === 1 ? 'http_status' : 'secret';
        },
      }),
    ).toStrictEqual({ outcome: 'error', error_type: 'http_status' });
    expect([outcomes, errors]).toEqual([1, 1]);
  });
});
