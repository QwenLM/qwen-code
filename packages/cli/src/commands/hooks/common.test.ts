/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { commandArgument, sanitizeText, terminalSafeJson } from './common.js';

const keyOf = (value: string) => `v1:PreToolUse:${value}:0123456789abcdef`;

describe('hook command arguments', () => {
  it('uses octal UTF-8 escapes for C1 without taking other Bash escapes away', () => {
    expect(commandArgument(keyOf("C1\u009b'\\\x7f"), 'bash')).toBe(
      String.raw`$'v1:PreToolUse:C1\302\233\'\\\x7f:0123456789abcdef'`,
    );
  });

  it('escapes PowerShell interpolation, quotes and controls', () => {
    expect(commandArgument(keyOf('C1\u009b`$"\n\x7f'), 'powershell')).toBe(
      '"v1:PreToolUse:C1$([char]0x9b)```$`"$([char]0xa)$([char]0x7f):0123456789abcdef"',
    );
  });

  it('does not emit a false command for a control key in cmd', () => {
    expect(commandArgument(keyOf('C1\u009b\x1b\n'), 'cmd')).toBeNull();
  });

  it('does not suggest a NUL key that argv cannot represent', () => {
    expect(commandArgument(keyOf('C0\0'), 'bash')).toBeNull();
    expect(commandArgument(keyOf('C0\0'), 'powershell')).toBeNull();
  });

  it.each(['%USERNAME%', '!USERNAME!'])(
    'does not offer a cmd target subject to %s expansion',
    (marker) => {
      expect(commandArgument(keyOf(marker), 'cmd')).toBeNull();
    },
  );

  it('retains ordinary cmd quoting for printable keys', () => {
    expect(commandArgument(keyOf('Bash'), 'cmd')).toBe(
      '"v1:PreToolUse:Bash:0123456789abcdef"',
    );
  });

  it('keeps parsed identities while escaping JSON controls and separators', () => {
    const value = {
      hookKey: keyOf("C1\u009b'\\\x7f"),
      matcher: 'line\u2028next\u2029last',
    };
    const serialized = terminalSafeJson(value);
    expect(
      [...serialized].some((char) => {
        const code = char.codePointAt(0)!;
        return code < 0x20 || (code >= 0x7f && code <= 0x9f);
      }),
    ).toBe(false);
    expect(serialized).not.toContain('\u2028');
    expect(serialized).not.toContain('\u2029');
    expect(serialized).toContain('\\u009b');
    expect(JSON.parse(serialized)).toEqual(value);
  });

  it.each([0x2028, 0x2029])(
    'quotes Unicode line separator %s without discarding it',
    (separator) => {
      const character = String.fromCodePoint(separator);
      const key = keyOf(`left${character}right`);
      const bash = commandArgument(key, 'bash')!;
      expect(bash).toContain(
        separator === 0x2028 ? '\\342\\200\\250' : '\\342\\200\\251',
      );
      expect(bash).not.toContain(character);
      expect(commandArgument(key, 'powershell')).toContain(
        `$([char]0x${separator.toString(16)})`,
      );
      expect(commandArgument(key, 'cmd')).toBeNull();
      expect(sanitizeText(character)).toBe(' ');
    },
  );

  it('removes bidi spoofing in display while preserving reversible identities', () => {
    const key = keyOf('\u202ehook\u202c\u2066');
    expect(sanitizeText('\u202ehook\u202c')).toBe('hook');
    expect(sanitizeText('\x7f')).toBe('');
    expect(commandArgument(key, 'bash')).toContain('\\342\\200\\256');
    expect(commandArgument(key, 'powershell')).toContain('[char]0x202e');
    expect(commandArgument(key, 'cmd')).toBeNull();
    const json = terminalSafeJson(key);
    expect(json).not.toContain('\u202e');
    expect(json).not.toContain('\u2066');
    expect(JSON.parse(json)).toBe(key);
  });

  it('refuses isolated surrogates without rejecting valid supplementary code points', () => {
    expect(commandArgument(keyOf('\uD800'), 'bash')).toBeNull();
    expect(commandArgument(keyOf('\uDFFF'), 'powershell')).toBeNull();
    expect(commandArgument(keyOf('\u{1F600}'), 'bash')).not.toBeNull();
  });

  it('covers both boundaries of the C1 range', () => {
    const argument = commandArgument(keyOf('\u0080\u009f'), 'bash')!;
    expect(argument).toContain('\\302\\200');
    expect(argument).toContain('\\302\\237');
    expect([...argument].some((char) => char.codePointAt(0)! >= 0x7f)).toBe(
      false,
    );
  });

  it('treats invisible format controls as controls, not printable text', () => {
    for (const char of ['\u061c', '\u200c', '\u2060', '\ufeff', '\u{e0001}']) {
      const key = keyOf(`a${char}b`);
      const bash = commandArgument(key, 'bash')!;
      expect(bash).not.toContain(char);
      expect(bash.startsWith("$'")).toBe(true);
      expect(commandArgument(key, 'cmd')).toBeNull();
      const json = terminalSafeJson(key);
      expect(json).not.toContain(char);
      expect(JSON.parse(json)).toBe(key);
    }
    expect(terminalSafeJson(keyOf('\u{e0001}'))).toContain('\\udb40\\udc01');
    // [char] is 16-bit: an astral control must be emitted as both UTF-16 units.
    const ps = commandArgument(keyOf('\u{e0001}'), 'powershell')!;
    expect(ps).toContain('$([char]0xdb40)$([char]0xdc01)');
    expect(ps).not.toContain('0xe0001');
  });

  it('escapes Unicode smart quotes for PowerShell and fails closed on unsafe cmd quotes/backslashes', () => {
    const curlySingle = commandArgument(keyOf('\u2019; calc #'), 'powershell')!;
    expect(curlySingle).toContain('$([char]0x2019)');
    expect(curlySingle).not.toContain('\u2019');
    const curlyDouble = commandArgument(
      keyOf('\n\u201d; calc #'),
      'powershell',
    )!;
    expect(curlyDouble).toContain('$([char]0x201d)');
    expect(curlyDouble).not.toContain('\u201d');
    expect(commandArgument(keyOf('a\\" b'), 'cmd')).toBeNull();
    expect(commandArgument('my-hook\\', 'cmd')).toBeNull();
    expect(commandArgument('', 'bash')).toBeNull();
    expect(commandArgument('', 'powershell')).toBeNull();
  });
});
