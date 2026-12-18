/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseAutofixPrCommand } from './autofix-pr-command';

describe('parseAutofixPrCommand', () => {
  it('recognizes start commands with numbers, URLs, flags and whitespace', () => {
    expect(parseAutofixPrCommand('/autofix-pr 42')).toEqual({
      action: 'start',
      pr: 42,
    });
    expect(parseAutofixPrCommand('  /autofix-pr   #42  ')).toEqual({
      action: 'start',
      pr: 42,
    });
    expect(
      parseAutofixPrCommand(
        '/autofix-pr https://github.com/acme/widgets/pull/42 --in-place --watch --every 5 --no-reply --no-resolve --yes',
      ),
    ).toEqual({ action: 'start', pr: 42 });
    expect(
      parseAutofixPrCommand(
        '/autofix-pr 7 --once --auto-workspace --autonomous --audit --audit-on-start',
      ),
    ).toEqual({ action: 'start', pr: 7 });
    expect(parseAutofixPrCommand('/autofix-pr')).toEqual({ action: 'start' });
    expect(parseAutofixPrCommand('/autofix-pr --once')).toEqual({
      action: 'start',
    });
  });

  it.each([
    ['/autofix-pr resume 42', { action: 'resume', pr: 42 }],
    ['/autofix-pr resume', { action: 'resume' }],
    ['/autofix-pr stop #42', { action: 'stop', pr: 42 }],
    ['/autofix-pr stop', { action: 'stop' }],
    [
      '/autofix-pr status https://github.com/acme/widgets/pull/42',
      { action: 'status', pr: 42 },
    ],
    ['/autofix-pr status', { action: 'status' }],
  ] as const)('recognizes subcommand %s', (content, expected) => {
    expect(parseAutofixPrCommand(content)).toEqual(expected);
  });

  it.each([
    'Run /autofix-pr tick acme/widgets#42 --task feedc0ffee12',
    'please run /autofix-pr 42',
    '/autofix-pr 42 keep the API stable',
    '/autofix-pr 42 --',
    '/autofix-pr 42 --every 7',
    '/autofix-pr 42 --every',
    '/autofix-pr 42 --every 5 --every 10',
    '/autofix-pr 42 --unknown',
    '/autofix-pr 42 --in-place --auto-workspace',
    '/autofix-pr 42 --once --watch',
    '/autofix-pr 42 --audit --watch',
    '/autofix-pr 42 --once --every 5',
    '/autofix-pr 42 --audit --every 5',
    '/autofix-pr 42 --in-place --once --every 5',
    '/autofix-pr resume 42 --yes',
    '/autofix-pr status acme/widgets#42',
    '/autofix-pr 0',
    '/autofix-pr2 42',
    '/Autofix-PR 42',
    '/autofix-pr 42\n/autofix-pr stop 42',
    '',
    '   ',
  ])('rejects non-exact or ordinary text: %s', (content) => {
    expect(parseAutofixPrCommand(content)).toBeNull();
  });
});
