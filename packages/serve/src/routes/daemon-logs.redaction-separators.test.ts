/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { redactDaemonLogText } from './daemon-logs.js';

function expectLinearRedaction(
  makeLine: (repeat: number) => string,
  smallRepeat: number,
  largeRepeat: number,
): string {
  const small = makeLine(smallRepeat);
  const large = makeLine(largeRepeat);
  let largeOutput = '';
  let smallMs = 0;
  let largeMs = 0;
  let bound = 0;
  // Linear growth over a 4x input is ~4x time; quadratic blowups are ~16x.
  // Retry a failed attempt so a transient scheduler spike does not flake the
  // suite, while a real quadratic keeps failing every attempt.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const smallTimes: number[] = [];
    const largeTimes: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const smallStart = performance.now();
      redactDaemonLogText(small);
      smallTimes.push(performance.now() - smallStart);
      const largeStart = performance.now();
      largeOutput = redactDaemonLogText(large);
      largeTimes.push(performance.now() - largeStart);
    }
    smallMs = Math.max(Math.min(...smallTimes), 0.05);
    largeMs = Math.min(...largeTimes);
    bound = Math.max(smallMs * 8, 50);
    if (largeMs < bound) return largeOutput;
  }
  expect(largeMs).toBeLessThan(bound);
  return largeOutput;
}

describe('daemon log redaction separator rounds', () => {
  it('scans repeated escaped separator tokens linearly', () => {
    for (const token of [
      String.raw`\x{3a}`,
      String.raw`\072`,
      String.raw`\u{3a}`,
      String.raw`\u003a`,
      String.raw`\u00253a`,
      String.raw`\x253a`,
    ]) {
      const output = expectLinearRedaction(
        (count) => `authorization${token.repeat(count)}!`,
        4000,
        16000,
      );
      expect(output).toContain(`authorization${token}[REDACTED]`);
    }
  });

  it('scans repeated named whitespace and interleaved percent tokens linearly', () => {
    for (const token of [
      String.raw`\N{U+0020}`,
      String.raw`\N{SPACE}`,
      String.raw`\x25\x20`,
      String.raw`\x25\x20\x25\x20`,
    ]) {
      const output = expectLinearRedaction(
        (count) => `authorization${token.repeat(count)}!`,
        2000,
        8000,
      );
      expect(output).toContain('!');
    }
  });

  it('scans repeated quoted diagnostic tails after a nested auth quote linearly', () => {
    const output = expectLinearRedaction(
      (count) =>
        'message="authorization: OAuth realm="x" ' +
        'status="ok" '.repeat(count) +
        '!!',
      500,
      2000,
    );
    expect(output).toContain('[REDACTED]');
    expect(output).not.toContain('status=');
  });

  it('redacts round-82 review and verify entrance shapes', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`log: authorization:\u0020Bearer authEscWsSecret`,
        String.raw`log: authorization:\tBearer authEscTabSecret`,
        String.raw`log: Bearer\x0b bearerHexSecret`,
        'Set-Cookie: a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; cf_clearance=setCookieExpiresSecret',
        String.raw`{\"authorization\":\"Bearer abc\",\"connectionString\":\"escapedJsonSiblingSecret\"}`,
        String.raw`{\"authorization\":\"Bearer abc\",\"note\":\"keepMe\"}`,
        String.raw`authorization: Basic abc path="/cb?code=preservedPathSecret"`,
        String.raw`Cookie: a=foo path=/cookiePathSecret`,
        String.raw`Set-Cookie: sid=x; Path=/; HttpOnly status=200`,
        String.raw`{\"password\":\"x\" innerQuoteTailSecret\"}`,
        String.raw`authorization: [REDACTED]markerGluedAuthSecret`,
        String.raw`Cookie: [REDACTED]markerGluedCookieSecret`,
        String.raw`authorization: Negotiate\x0b hexEscapeSepSecret status=401`,
        String.raw`authorization: Negotiate\013 octalEscapeSepSecret status=401`,
        String.raw`authorization: Negotiate\u{000b} braceEscapeSepSecret status=401`,
        String.raw`authorization: Negotiate\v verticalLetterSepSecret status=401`,
        String.raw`authorization: Negotiate\b backspaceLetterSepSecret status=401`,
        'LTAI5tQmZzYyXxWwVvUuTtRrSs',
        'AIzaSyA123456789012345678901234567890123',
        'xoxb-123456789012-123456789012-abcdefABCDEF',
        String.raw`https://example.com/object?X-Amz-Signature=awsQuerySigSecret`,
        String.raw`AccountKey=azureAccountKeySecret=`,
        String.raw`payload={"secretValue":"secretValueMarker"}`,
      ].join('\n'),
    );
    for (const secret of [
      'authEscWsSecret',
      'authEscTabSecret',
      'bearerHexSecret',
      'setCookieExpiresSecret',
      'escapedJsonSiblingSecret',
      'preservedPathSecret',
      'cookiePathSecret',
      'innerQuoteTailSecret',
      'markerGluedAuthSecret',
      'markerGluedCookieSecret',
      'hexEscapeSepSecret',
      'octalEscapeSepSecret',
      'braceEscapeSepSecret',
      'verticalLetterSepSecret',
      'backspaceLetterSepSecret',
      'LTAI5tQmZzYyXxWwVvUuTtRrSs',
      'AIzaSyA123456789012345678901234567890123',
      'xoxb-123456789012-123456789012-abcdefABCDEF',
      'awsQuerySigSecret',
      'azureAccountKeySecret',
      'secretValueMarker',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(String.raw`authorization:\u0020[REDACTED]`);
    expect(redacted).toContain(String.raw`Bearer\x0b [REDACTED]`);
    expect(redacted).toContain('Set-Cookie: [REDACTED]');
    expect(redacted).toContain(String.raw`\"note\":\"keepMe\"`);
    expect(redacted).toContain('path="[REDACTED]"');
    expect(redacted).toContain('Set-Cookie: [REDACTED] status=200');
    expect(redacted).toContain('X-Amz-Signature=[REDACTED]');
    expect(redacted).toContain('AccountKey=[REDACTED]');
    expect(redacted).toContain('"secretValue":"[REDACTED]"');
    for (const ch of ['\u001c', '\u0001', '\u007f', '\u0085']) {
      const out = redactDaemonLogText(
        `note=Bearer${ch}controlStandaloneSecret tail=1`,
      );
      expect(out).not.toContain('controlStandaloneSecret');
      expect(out).toContain(`note=Bearer${ch}[REDACTED] tail=1`);
    }
    for (let code = 0x20; code <= 0x7e; code += 1) {
      const out = redactDaemonLogText(
        `password=a${String.fromCharCode(code)}SECRET`,
      );
      expect(out).not.toContain('SECRET');
    }
  });

  it('redacts round-83 separator spellings, unlisted JSON siblings, and scanner-only shapes', () => {
    const entered = redactDaemonLogText(
      [
        String.raw`authorization\x3a Negotiate hdrHexUnknownSecret status=401`,
        String.raw`authorization\u{003a} Negotiate hdrBraceUnknownSecret status=401`,
        String.raw`authorization\x{3a} Negotiate hdrBraceHexUnknownSecret status=401`,
        String.raw`authorization\072 Negotiate hdrOctalUnknownSecret status=401`,
        String.raw`cookie\x3a a=1; b=cookieHexSecret`,
        String.raw`set-cookie\x3a sid=x; cf_clearance=setCookieHexSecret; Path=/`,
        String.raw`authorization: Negotiate\e escESchemeSecret status=401`,
        String.raw`note=Bearer\e bearerEscESecret tail=1`,
        String.raw`authorization: Negotiate\x{0b} braceHexSchemeSecret status=401`,
        String.raw`authorization: Negotiate\a escASchemeSecret status=401`,
        String.raw`{\"authorization\":\"Bearer abc\",\"x\":\"unlistedJsonSiblingSecret\"}`,
      ].join('\n'),
    );
    for (const secret of [
      'hdrHexUnknownSecret',
      'hdrBraceUnknownSecret',
      'hdrBraceHexUnknownSecret',
      'hdrOctalUnknownSecret',
      'cookieHexSecret',
      'setCookieHexSecret',
      'escESchemeSecret',
      'bearerEscESecret',
      'braceHexSchemeSecret',
      'escASchemeSecret',
      'unlistedJsonSiblingSecret',
    ]) {
      expect(entered).not.toContain(secret);
    }
    expect(entered).toContain(String.raw`authorization\x3a [REDACTED]`);
    expect(entered).toContain(String.raw`authorization\x{3a} [REDACTED]`);
    expect(entered).toContain(String.raw`cookie\x3a [REDACTED]`);
    expect(entered).toContain(
      String.raw`{\"authorization\":\"[REDACTED]\",\"x\":\"[REDACTED]\"}`,
    );

    const scannerOnlyDop = `dop_v1_${'0123456789abcdef'.repeat(4)}`;
    expect(redactDaemonLogText(`note=${scannerOnlyDop}`)).toBe('[REDACTED]');
    const scannerOnlyGocspx = 'GOCSPX' + '-abcdefghijklmnopqrstuvwx';
    expect(redactDaemonLogText(`note=${scannerOnlyGocspx}`)).toBe('[REDACTED]');
    expect(
      redactDaemonLogText('note=AIzaSyA123456789012345678901234567890123'),
    ).toBe('note=[REDACTED]');
  });

  it('redacts round-84 cookie, nested-message, NBSP scheme, and marker-tail entrances', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`cookie: a=1; =alphaBravo1`,
        String.raw`cookie: =alphaBravo1`,
        String.raw`rejected header 'cookie: 8f2b1c9d4e5a' status=400`,
        String.raw`word "cookie: 8f2b1c9d4e5a" status=200`,
        String.raw`word "Cookie: bareCookieBodyToken" status=200`,
        String.raw`word "Cookie: =emptyQuotedCookieName" status=200`,
        String.raw`word "Cookie: sid=1; bareTrailingCookieToken" status=200`,
        String.raw`message="failed authorization: OAuth realm="Photos" oauth_signature=9f8c1b2d for request 42"`,
        String.raw`message="failed authorization: OAuth realm="Photos" oauth_signature=truncatedNestedOAuthSecret status=200`,
        `session_token:\u00a0Negotiate\u00a0Zq7Xk2LakeSecret`,
        'password=[REDACTED]\u000bSECRETTAIL',
        String.raw`cookie\x{3a} a=1; b=cookieBraceHexSecret`,
        String.raw`set-cookie\x{3a} sid=x; cf_clearance=setCookieBraceHexSecret; Path=/`,
      ].join('\n'),
    );
    for (const secret of [
      'alphaBravo1',
      '8f2b1c9d4e5a',
      'bareCookieBodyToken',
      'emptyQuotedCookieName',
      'bareTrailingCookieToken',
      '9f8c1b2d',
      'truncatedNestedOAuthSecret',
      'Zq7Xk2LakeSecret',
      'SECRETTAIL',
      'cookieBraceHexSecret',
      'setCookieBraceHexSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('cookie: [REDACTED]\n');
    expect(redacted).toContain(
      "rejected header 'cookie: [REDACTED]' status=400",
    );
    expect(redacted).toContain('word "cookie: [REDACTED]" status=200');
    expect(redacted).toContain('word "Cookie: [REDACTED]" status=200');
    expect(redacted).toContain('message="failed authorization: [REDACTED]"');
    expect(redacted).toContain('session_token:\u00a0[REDACTED]');
    expect(redacted).toContain('password=[REDACTED]\n');
    expect(redacted).toContain(String.raw`cookie\x{3a} [REDACTED]`);
    expect(redacted).toContain(String.raw`set-cookie\x{3a} [REDACTED]`);
    for (const ch of [
      '\u000b',
      '\f',
      '\u00a0',
      '\u1680',
      '\u2000',
      '\u2028',
      '\u2029',
      '\u202f',
      '\u205f',
      '\u3000',
    ]) {
      const out = redactDaemonLogText(`password=[REDACTED]${ch}SECRETTAIL`);
      expect(out).not.toContain('SECRETTAIL');
    }
  });

  it('redacts round-85 extended separator spellings', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`password\U0000003d pyEqSecret status=200`,
        String.raw`password\U0000003a pyColonSecret status=200`,
        String.raw`password\N{U+003D} perlEqSecret status=200`,
        String.raw`password\N{U+003A} perlColonSecret status=200`,
        String.raw`password\x{000003d} sevenHexEqSecret status=200`,
        String.raw`password\x{000003a} sevenHexColonSecret status=200`,
        String.raw`password%3d urlEqSecret status=200`,
        String.raw`password%3a urlColonSecret status=200`,
        String.raw`password\cK=ctrlGapSecret status=200`,
        String.raw`authorization\U0000003a Bearer pyHeaderSecret status=401`,
        String.raw`cookie%3a a=1; b=urlCookieSecret`,
        String.raw`set-cookie\N{U+003A} sid=x; cf_clearance=perlCookieSecret; Path=/`,
      ].join('\n'),
    );
    for (const secret of [
      'pyEqSecret',
      'pyColonSecret',
      'perlEqSecret',
      'perlColonSecret',
      'sevenHexEqSecret',
      'sevenHexColonSecret',
      'urlEqSecret',
      'urlColonSecret',
      'ctrlGapSecret',
      'pyHeaderSecret',
      'urlCookieSecret',
      'perlCookieSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(
      String.raw`password\U0000003d [REDACTED] status=200`,
    );
    expect(redacted).toContain(
      String.raw`password\N{U+003D} [REDACTED] status=200`,
    );
    expect(redacted).toContain(
      String.raw`password\x{000003d} [REDACTED] status=200`,
    );
    expect(redacted).toContain('password%3d [REDACTED] status=200');
    expect(redacted).toContain(String.raw`password\cK=[REDACTED] status=200`);
    expect(redacted).toContain('cookie%3a [REDACTED]');
    expect(redacted).toContain(String.raw`set-cookie\N{U+003A} [REDACTED]`);
  });

  it('redacts round-86 HTML entity and multi-layer percent separators', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`password&#61;htmlDecimalSecret status=200`,
        String.raw`password&#x3D;htmlHexSecret status=200`,
        String.raw`password&equals;htmlNamedSecret status=200`,
        String.raw`password%253d doublePctSecret status=200`,
        String.raw`password\u00253d escapedPctSecret status=200`,
        String.raw`password\x253d hexPercentSecret status=200`,
        String.raw`password&#58;htmlColonSecret status=200`,
        String.raw`password&colon;namedColonSecret status=200`,
        String.raw`password%25253d triplePctSecret status=200`,
        String.raw`cookie&#58; a=1; b=htmlCookieSecret`,
        String.raw`cookie&colon; a=1; b=namedCookieSecret`,
        String.raw`cookie%253a a=1; b=doublePctCookieSecret`,
        String.raw`set-cookie&#x3a; sid=x; cf_clearance=htmlHexCookieSecret; Path=/`,
        String.raw`authorization&#58; htmlAuthSecret status=401`,
      ].join('\n'),
    );
    for (const secret of [
      'htmlDecimalSecret',
      'htmlHexSecret',
      'htmlNamedSecret',
      'doublePctSecret',
      'escapedPctSecret',
      'hexPercentSecret',
      'htmlColonSecret',
      'namedColonSecret',
      'triplePctSecret',
      'htmlCookieSecret',
      'namedCookieSecret',
      'doublePctCookieSecret',
      'htmlHexCookieSecret',
      'htmlAuthSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('password&#61;[REDACTED] status=200');
    expect(redacted).toContain('password&#x3D;[REDACTED] status=200');
    expect(redacted).toContain('password&equals;[REDACTED] status=200');
    expect(redacted).toContain('password%253d [REDACTED] status=200');
    expect(redacted).toContain(
      String.raw`password\u00253d [REDACTED] status=200`,
    );
    expect(redacted).toContain(
      String.raw`password\x253d [REDACTED] status=200`,
    );
    expect(redacted).toContain('password%25253d [REDACTED] status=200');
  });

  it('redacts round-87 percent-entity and mixed percent-separator spellings', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`password&#37;3d pctEntitySecret status=200`,
        String.raw`password&percnt;3d namedPctEntitySecret status=200`,
        String.raw`password&equals noSemiEntitySecret status=200`,
        String.raw`password%25\u003d pctThenEscSecret status=200`,
        String.raw`password%25&#61; pctThenEntitySecret status=200`,
        String.raw`password&#x25;3d hexPctEntitySecret status=200`,
        String.raw`password&#037;3d zeroPctEntitySecret status=200`,
        String.raw`cookie&#37;3a a=1; b=htmlPctCookieSecret`,
        String.raw`cookie&percnt;3a a=1; b=namedPctCookieSecret`,
        String.raw`cookie&#x25;3a a=1; b=hexPctCookieSecret`,
        String.raw`set-cookie%25&#58; sid=x; cf_clearance=mixedPctCookieSecret; Path=/`,
      ].join('\n'),
    );
    for (const secret of [
      'pctEntitySecret',
      'namedPctEntitySecret',
      'noSemiEntitySecret',
      'pctThenEscSecret',
      'pctThenEntitySecret',
      'hexPctEntitySecret',
      'zeroPctEntitySecret',
      'htmlPctCookieSecret',
      'namedPctCookieSecret',
      'hexPctCookieSecret',
      'mixedPctCookieSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('password&#37;3d [REDACTED] status=200');
    expect(redacted).toContain('password&percnt;3d [REDACTED] status=200');
    expect(redacted).toContain('password&equals [REDACTED] status=200');
    expect(redacted).toContain(
      String.raw`password%25\u003d [REDACTED] status=200`,
    );
    expect(redacted).toContain('password%25&#61; [REDACTED] status=200');
  });

  it('redacts round-88 escaped-percent headers and deep percent-layer chains', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`authorization\x25: authBackslashPctSecret status=401`,
        String.raw`authorization\u0025: authUnicodePctSecret status=401`,
        String.raw`authorization\x25 : authSpacedPctSecret status=401`,
        String.raw`cookie\x25: a=1; b=cookieBackslashPctSecret status=200`,
        String.raw`cookie\u0025: a=1; b=cookieUnicodePctSecret status=200`,
        String.raw`proxy-authorization\x25: proxyBackslashPctSecret status=401`,
        String.raw`password%25&#37;3d mixedEntityPctSecret status=200`,
        String.raw`password%25&percnt;3d mixedNamedPctSecret status=200`,
        String.raw`password&#37;&#x25;3d mixedDoubleEntitySecret status=200`,
        String.raw`password\u0025&#37;3d mixedEscEntitySecret status=200`,
        String.raw`password\x25&percnt;3d mixedHexEntityPctSecret status=200`,
        String.raw`cookie%25&#37;3a a=1; b=mixedCookieSecret status=200`,
        String.raw`authorization%25&#37;3d mixedAuthSecret status=401`,
        String.raw`password&#x25;3d hexPctEntityHttpSecret status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'authBackslashPctSecret',
      'authUnicodePctSecret',
      'authSpacedPctSecret',
      'cookieBackslashPctSecret',
      'cookieUnicodePctSecret',
      'proxyBackslashPctSecret',
      'mixedEntityPctSecret',
      'mixedNamedPctSecret',
      'mixedDoubleEntitySecret',
      'mixedEscEntitySecret',
      'mixedHexEntityPctSecret',
      'mixedCookieSecret',
      'mixedAuthSecret',
      'hexPctEntityHttpSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(String.raw`authorization\x25: [REDACTED]`);
    expect(redacted).toContain(String.raw`authorization\u0025: [REDACTED]`);
    expect(redacted).toContain(String.raw`authorization\x25 : [REDACTED]`);
    expect(redacted).toContain(String.raw`cookie\x25: [REDACTED] status=200`);
    expect(redacted).toContain(String.raw`cookie\u0025: [REDACTED] status=200`);
    expect(redacted).toContain(
      String.raw`password%25&#37;3d [REDACTED] status=200`,
    );
    expect(redacted).toContain('password&#x25;3d [REDACTED] status=200');
  });

  it('redacts round-89 escaped-whitespace percent bands and backslash-prefixed URL userinfo', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`authorization\x25\x20: bandAuthEscSpaceSecret status=401`,
        String.raw`authorization\x25\040: bandAuthOctalSpaceSecret status=401`,
        String.raw`authorization\x25\u0020: bandAuthUnicodeSpaceSecret status=401`,
        String.raw`authorization\x25\t: bandAuthTabSecret status=401`,
        String.raw`cookie\x25\x20: a=1; b=bandCookieEscSpaceSecret status=200`,
        String.raw`proxy-authorization\x25\040: bandProxyOctalSpaceSecret status=401`,
        String.raw`authorization\x25 \x3a bandAuthEscColonSecret status=401`,
        String.raw`authorization%25\x20: bandLiteralPctSecret status=401`,
        String.raw`authorization\x25\x09: bandAuthHexTabSecret status=401`,
        String.raw`authorization\x25\011: bandAuthOctalTabSecret status=401`,
        String.raw`authorization\x25\u{20}: bandAuthBraceSpaceSecret status=401`,
        String.raw`authorization\x25\x20\x20: bandAuthDoubleSpaceSecret status=401`,
        String.raw`password\x25\x20= bandPasswordEscSpaceSecret status=200`,
        String.raw`authorization\u0025\t: bandAuthUnicodePctTabSecret status=401`,
        String.raw`authorization&#37;\x20: bandAuthEntityPctSpaceSecret status=401`,
        String.raw`note=see \https://user:backslashUrlSecret@example.com/p status=200`,
        String.raw`note=see \\https://user:doubleBackslashUrlSecret@example.com/p status=200`,
        String.raw`note=see \https\u003a//user:escapedColonBackslashUrlSecret@example.com/p status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'bandAuthEscSpaceSecret',
      'bandAuthOctalSpaceSecret',
      'bandAuthUnicodeSpaceSecret',
      'bandAuthTabSecret',
      'bandCookieEscSpaceSecret',
      'bandProxyOctalSpaceSecret',
      'bandAuthEscColonSecret',
      'bandLiteralPctSecret',
      'bandAuthHexTabSecret',
      'bandAuthOctalTabSecret',
      'bandAuthBraceSpaceSecret',
      'bandAuthDoubleSpaceSecret',
      'bandPasswordEscSpaceSecret',
      'bandAuthUnicodePctTabSecret',
      'bandAuthEntityPctSpaceSecret',
      'backslashUrlSecret',
      'doubleBackslashUrlSecret',
      'escapedColonBackslashUrlSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(String.raw`authorization\x25\x20: [REDACTED]`);
    expect(redacted).toContain(
      String.raw`cookie\x25\x20: [REDACTED] status=200`,
    );
    expect(redacted).toContain(
      String.raw`password\x25\x20= [REDACTED] status=200`,
    );
    expect(redacted).toContain(
      String.raw`note=see \https://[REDACTED]:[REDACTED]@example.com/p status=200`,
    );
    expect(redacted).toContain(
      String.raw`note=see \\https://[REDACTED]:[REDACTED]@example.com/p status=200`,
    );
    expect(redacted).toContain(
      String.raw`note=see \https\u003a//[REDACTED]:[REDACTED]@example.com/p status=200`,
    );
  });

  it('redacts round-90 percent tails, authorization marker tails, cookie empty pairs, named whitespace, and URL escapes', () => {
    const redacted = redactDaemonLogText(
      [
        String.raw`authorization\x25\N{U+003a} layerTailSecret1 status=401`,
        String.raw`authorization\x25\u{3a} layerTailSecret2 status=401`,
        String.raw`authorization\x25\x{3a} layerTailSecret3 status=401`,
        String.raw`authorization\x25\U0000003a layerTailSecret4 status=401`,
        String.raw`authorization\x25\x20\x25\x20: layerTailSecret5 status=401`,
        String.raw`authorization%25\N{U+003d} layerTailSecret6 status=401`,
        String.raw`password%25\N{U+003d}layerTailSecret7 status=200`,
        String.raw`authorization: [REDACTED]\u000bmarkerAuthSecret1 status=401`,
        String.raw`authorization= [REDACTED]\u00a0markerAuthSecret2 status=401`,
        String.raw`proxy-authorization: [REDACTED]\u2003markerAuthSecret3 status=401`,
        String.raw`password: [REDACTED]\u000bmarkerPasswordOk status=200`,
        String.raw`Cookie: ; b=cookieEmptySecret1 status=200`,
        String.raw`Cookie: a=1; ; b=cookieEmptySecret2 status=200`,
        String.raw`Cookie: =cookieEmptySecret3 status=200`,
        String.raw`note="cookie: ; b=quotedCookieEmptySecret" status=200`,
        String.raw`note="cookie: a=1; ; b=quotedCookieMidSecret" status=200`,
        String.raw`authorization\N{U+0020}: spaceNameSecret1 status=401`,
        String.raw`authorization\x25\N{U+0020}: spaceNameSecret2 status=401`,
        String.raw`authorization\x25\N{SPACE}: spaceNameSecret3 status=401`,
        String.raw`cookie\x25\N{TAB}: a=1; b=spaceNameSecret4 status=200`,
        String.raw`authorization\x25\N{U+0009}: spaceNameSecret5 status=401`,
        String.raw`authorization\N{TAB}: spaceNameSecret6 status=401`,
        String.raw`authorization\x25\N{U+00A0}: spaceNameSecret7 status=401`,
        String.raw`note=\xhttps://user:urlSchemeSecret1@example.com/p status=200`,
        String.raw`note=\uhttps://user:urlSchemeSecret2@example.com/p status=200`,
        String.raw`note=\\xhttps://user:urlSchemeSecret3@example.com/p status=200`,
        String.raw`note=\xms://user:urlSchemeSecret4@example.com/p status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'layerTailSecret1',
      'layerTailSecret2',
      'layerTailSecret3',
      'layerTailSecret4',
      'layerTailSecret5',
      'layerTailSecret6',
      'layerTailSecret7',
      'markerAuthSecret1',
      'markerAuthSecret2',
      'markerAuthSecret3',
      'markerPasswordOk',
      'cookieEmptySecret1',
      'cookieEmptySecret2',
      'cookieEmptySecret3',
      'quotedCookieEmptySecret',
      'quotedCookieMidSecret',
      'spaceNameSecret1',
      'spaceNameSecret2',
      'spaceNameSecret3',
      'spaceNameSecret4',
      'spaceNameSecret5',
      'spaceNameSecret6',
      'spaceNameSecret7',
      'urlSchemeSecret1',
      'urlSchemeSecret2',
      'urlSchemeSecret3',
      'urlSchemeSecret4',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(
      String.raw`authorization\x25\N{U+003a} [REDACTED]`,
    );
    expect(redacted).toContain(
      String.raw`authorization\x25\x20\x25\x20: [REDACTED]`,
    );
    expect(redacted).toContain('authorization: [REDACTED] status=401');
    expect(redacted).toContain('password: [REDACTED] status=200');
    expect(redacted).toContain('Cookie: [REDACTED] status=200');
    expect(redacted).toContain('note="cookie: [REDACTED]" status=200');
    expect(redacted).toContain(String.raw`authorization\N{U+0020}: [REDACTED]`);
    expect(redacted).toContain(
      String.raw`note=\xhttps://[REDACTED]:[REDACTED]@example.com/p status=200`,
    );
  });

  it('redacts round-91 cookie and set-cookie marker tails while preserving ASCII prose', () => {
    const redacted = redactDaemonLogText(
      [
        `cookie: [REDACTED]\u000bcookieMarkerTailSecret1 status=200`,
        `set-cookie: [REDACTED]\u2003cookieMarkerTailSecret2 status=200`,
        `cookie: [REDACTED]\u00a0 cookieMarkerTailSecret3 status=200`,
        String.raw`set-cookie: [REDACTED]\u000b cookieMarkerTailSecret4 status=200`,
        String.raw`note="Cookie: [REDACTED] it's" status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'cookieMarkerTailSecret1',
      'cookieMarkerTailSecret2',
      'cookieMarkerTailSecret3',
      'cookieMarkerTailSecret4',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(
      String.raw`note="Cookie: [REDACTED] it's" status=200`,
    );
    expect(redacted).toContain('cookie: [REDACTED]');
    expect(redacted).toContain('set-cookie: [REDACTED]');
  });

  it('redacts round-92 single-quote and TAB marker tails without over-redacting closing quotes', () => {
    const redacted = redactDaemonLogText(
      [
        `password: [REDACTED]'squotePasswordSecret`,
        `password: [REDACTED]''squoteTwicePasswordSecret`,
        `password: [REDACTED]'squoteQuotedPasswordSecret' status=200`,
        `passwd: [REDACTED]'squotePasswdSecret`,
        `secret: [REDACTED]'squoteSecretSecret`,
        `token: [REDACTED]'squoteTokenSecret`,
        `apiKey: [REDACTED]'squoteApiKeySecret`,
        `x-api-key: [REDACTED]'squoteXApiKeySecret`,
        `client_secret: [REDACTED]'squoteClientSecretSecret`,
        `authorization: [REDACTED]\ttabAuthorizationMarkerSecret`,
        `proxy-authorization: [REDACTED]\ttabProxyAuthorizationMarkerSecret`,
        `cookie: [REDACTED]\u000bbareCookieMarkerSecret`,
        `set-cookie: [REDACTED]\u2003bareSetCookieMarkerSecret`,
        String.raw`rejected header 'cookie: [REDACTED]' status=400`,
        String.raw`note='Cookie: [REDACTED]' status=200`,
        String.raw`password: [REDACTED]\u000b backslashedMarkerSecret`,
        `password: [REDACTED] 'wsQuoteMarkerSecret`,
        `password: [REDACTED]\t'wsTabQuoteMarkerSecret`,
        `authorization: [REDACTED] status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'squotePasswordSecret',
      'squoteTwicePasswordSecret',
      'squoteQuotedPasswordSecret',
      'squotePasswdSecret',
      'squoteSecretSecret',
      'squoteTokenSecret',
      'squoteApiKeySecret',
      'squoteXApiKeySecret',
      'squoteClientSecretSecret',
      'tabAuthorizationMarkerSecret',
      'tabProxyAuthorizationMarkerSecret',
      'bareCookieMarkerSecret',
      'bareSetCookieMarkerSecret',
      'backslashedMarkerSecret',
      'wsQuoteMarkerSecret',
      'wsTabQuoteMarkerSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(
      String.raw`rejected header 'cookie: [REDACTED]' status=400`,
    );
    expect(redacted).toContain(
      String.raw`note='Cookie: [REDACTED]' status=200`,
    );
    expect(redacted).toContain('authorization: [REDACTED] status=200');
    expect(redacted).toContain('password: [REDACTED]');
    expect(redacted).toContain('cookie: [REDACTED]');
    expect(redacted).toContain('set-cookie: [REDACTED]');
  });

  it('redacts round-93 double-quote marker tails while preserving closing quotes', () => {
    const redacted = redactDaemonLogText(
      [
        `password: [REDACTED]"dquotePasswordSecret`,
        `password: [REDACTED]""dquoteTwicePasswordSecret`,
        `password: [REDACTED]"dquoteQuotedPasswordSecret" status=200`,
        `password: [REDACTED] "dquoteSpaceQuotedSecret`,
        `passwd: [REDACTED]"dquotePasswdSecret`,
        `pwd: [REDACTED]"dquotePwdSecret`,
        `secret: [REDACTED]"dquoteSecretSecret`,
        `token: [REDACTED]"dquoteTokenSecret`,
        `apiKey: [REDACTED]"dquoteApiKeySecret`,
        `api_key: [REDACTED]"dquoteSnakeApiKeySecret`,
        `x-api-key: [REDACTED]"dquoteXApiKeySecret`,
        `client_secret: [REDACTED]"dquoteClientSecretSecret`,
        `access_token: [REDACTED]"dquoteAccessTokenSecret`,
        `authorization: [REDACTED]"dquoteAuthorizationSecret`,
        String.raw`{"headers":"Cookie: [REDACTED]"}`,
        String.raw`{"headers":"Cookie: [REDACTED]"}"status":502}`,
        String.raw`{"headers":"Cookie: [REDACTED]"]"status":502}`,
        String.raw`[{"headers":"Cookie: [REDACTED]"},{"host":"a.example"}]`,
        String.raw`authorization="[REDACTED]"http://example.com status=200`,
        String.raw`message="failed authorization: [REDACTED]" status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'dquotePasswordSecret',
      'dquoteTwicePasswordSecret',
      'dquoteQuotedPasswordSecret',
      'dquoteSpaceQuotedSecret',
      'dquotePasswdSecret',
      'dquotePwdSecret',
      'dquoteSecretSecret',
      'dquoteTokenSecret',
      'dquoteApiKeySecret',
      'dquoteSnakeApiKeySecret',
      'dquoteXApiKeySecret',
      'dquoteClientSecretSecret',
      'dquoteAccessTokenSecret',
      'dquoteAuthorizationSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(String.raw`{"headers":"Cookie: [REDACTED]"}`);
    expect(redacted).toContain(
      String.raw`{"headers":"Cookie: [REDACTED]"}"status":502}`,
    );
    expect(redacted).toContain(
      String.raw`{"headers":"Cookie: [REDACTED]"]"status":502}`,
    );
    expect(redacted).toContain(
      String.raw`[{"headers":"Cookie: [REDACTED]"},{"host":"a.example"}]`,
    );
    expect(redacted).toContain(
      String.raw`authorization="[REDACTED]"http://example.com status=200`,
    );
    expect(redacted).toContain(
      String.raw`message="failed authorization: [REDACTED]" status=200`,
    );
    expect(redacted).toContain('password: [REDACTED]');
  });

  it('redacts round-94 whitespace-quote tails and preserves pinned punctuation boundaries', () => {
    const redacted = redactDaemonLogText(
      [
        `password: [REDACTED] " wsDquoteWhitespaceSecret`,
        `password: [REDACTED] ' wsSquoteWhitespaceSecret`,
        `password: [REDACTED] " " wsDoubleQuoteSecret`,
        `token: [REDACTED]\t" wsTabQuoteSecret`,
        String.raw`password: [REDACTED]": keepColonTail"`,
        String.raw`password: [REDACTED]". keepDotTail`,
        String.raw`password: [REDACTED]"[keepBracketTail`,
        String.raw`password: [REDACTED] " status=200`,
        String.raw`password: [REDACTED] "quoted value" status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'wsDquoteWhitespaceSecret',
      'wsSquoteWhitespaceSecret',
      'wsDoubleQuoteSecret',
      'wsTabQuoteSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(
      String.raw`password: [REDACTED]": keepColonTail"`,
    );
    expect(redacted).toContain(String.raw`password: [REDACTED]". keepDotTail`);
    expect(redacted).toContain(
      String.raw`password: [REDACTED]"[keepBracketTail`,
    );
    expect(redacted).toContain('password: [REDACTED] " status=200');
    expect(redacted).not.toContain('quoted value');
    expect(redactDaemonLogText('password: [REDACTED] "')).toBe(
      'password: [REDACTED] "',
    );
  });

  it('preserves round-95 spaced closing-quote punctuation boundaries', () => {
    const cases = [
      String.raw`password: [REDACTED] ": keepSpaceColonTail"`,
      String.raw`password: [REDACTED] ". keepSpaceDotTail`,
      String.raw`password: [REDACTED] "! keepSpaceBangTail`,
      String.raw`password: [REDACTED] "? keepSpaceQuestionTail`,
      String.raw`password: [REDACTED] "[keepSpaceBracketTail`,
      String.raw`password: [REDACTED] " : keepSpaceSpacedColonTail`,
      String.raw`password: [REDACTED] ' : keepSpaceSquoteColonTail`,
    ];
    for (const line of cases) {
      expect(redactDaemonLogText(line)).toBe(line);
    }
  });

  it('keeps the no-quote punctuation guard and closes bare cookie equals tails', () => {
    for (const line of [
      `password: [REDACTED] :keepMeOut`,
      `password: [REDACTED] .keepMeOut`,
      `password: [REDACTED] !keepMeOut`,
      `password: [REDACTED] ?keepMeOut`,
      `password: [REDACTED] [keepMeOut`,
      `token: [REDACTED] :keepMeOut status=200`,
    ]) {
      const out = redactDaemonLogText(line);
      expect(out).not.toContain('keepMeOut');
      expect(out).toContain('[REDACTED]');
    }
    const cookieEq = redactDaemonLogText(
      [
        `cookie=[REDACTED] " cookieEqSpaceSecret`,
        `set-cookie=[REDACTED] " setCookieEqSpaceSecret`,
        `cookie=[REDACTED] cookieEqPlainSecret`,
        String.raw`cookie\u003d[REDACTED] " cookieEscapedEqSecret`,
        String.raw`cookie\x3d[REDACTED] " cookieHexEqSecret`,
        String.raw`cookie&#61;[REDACTED] " cookieEntityEqSecret`,
        `cookie%3d[REDACTED] " cookiePercentEqSecret`,
        String.raw`note="Cookie: [REDACTED] it's" status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'cookieEqSpaceSecret',
      'setCookieEqSpaceSecret',
      'cookieEqPlainSecret',
      'cookieEscapedEqSecret',
      'cookieHexEqSecret',
      'cookieEntityEqSecret',
      'cookiePercentEqSecret',
    ]) {
      expect(cookieEq).not.toContain(secret);
    }
    expect(cookieEq).toContain(
      String.raw`note="Cookie: [REDACTED] it's" status=200`,
    );
  });

  it('closes round-97 key, escaped-quote, entity, cookie, and escaped-JSON authorization witnesses', () => {
    const redacted = redactDaemonLogText(
      [
        'db connect failed db_pass=ZqDbPassSecret host=db1',
        String.raw`{\x22password\x22:\x22ZqHexQuoteSecret\x22}`,
        String.raw`{\u{22}password\u{22}:\u{22}ZqBraceQuoteSecret\u{22}}`,
        String.raw`authorization: \x22user=admin ZqHexAuthSecret\x22`,
        `authorization: %22user=admin ZqPercentAuthSecret%22`,
        String.raw`authorization: &quot;user=admin ZqEntityAuthSecret&quot;`,
        'headers="Cookie: a=1 ZqCookieBareToken" status=200',
        'headers="Cookie: [REDACTED] ZqCookieMarkerBareToken" status=200',
        'Cookie: a=1 ,b=ZqCookieCommaSecret',
        String.raw`{\"authorization\": Bearer extra \"ZqExtraBearerSecret\"}`,
        String.raw`{\"authorization\": Digest username=\"u\", response=\"ZqDigestResponseSecret\"}`,
        String.raw`{\"authorization\": Bearer \"abc\"ZqGluedBearerSecret\"}`,
        String.raw`{\"password\":\"ab\" ZqGluedTailSecret}`,
        'authorization=[REDACTED] ZqAuthEqualsBareTail',
        'proxy-authorization=[REDACTED] ZqProxyAuthEqualsBareTail',
        'cookie=[REDACTED]\tZqCookieTabSecret',
        String.raw`note="Cookie: [REDACTED] it's" status=200`,
        'authorization: [REDACTED] ZqAuthColonTailKept',
      ].join('\n'),
    );
    for (const secret of [
      'ZqDbPassSecret',
      'ZqHexQuoteSecret',
      'ZqBraceQuoteSecret',
      'ZqHexAuthSecret',
      'ZqPercentAuthSecret',
      'ZqEntityAuthSecret',
      'ZqCookieBareToken',
      'ZqCookieMarkerBareToken',
      'ZqCookieCommaSecret',
      'ZqExtraBearerSecret',
      'ZqDigestResponseSecret',
      'ZqGluedBearerSecret',
      'ZqGluedTailSecret',
      'ZqAuthEqualsBareTail',
      'ZqProxyAuthEqualsBareTail',
      'ZqCookieTabSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('db_pass=[REDACTED] host=db1');
    expect(redacted).toContain('headers="Cookie: [REDACTED]" status=200');
    expect(redacted).toContain(
      String.raw`note="Cookie: [REDACTED] it's" status=200`,
    );
    expect(redacted).toContain('authorization: [REDACTED] ZqAuthColonTailKept');
    expect(redactDaemonLogText('cookie=[REDACTED]\tkeepMeOut')).toBe(
      'cookie=[REDACTED]',
    );
  });

  it('redacts Azure SAS sig queries and brace-hex escaped authorization values', () => {
    const redacted = redactDaemonLogText(
      [
        'GET https://acct.blob.core.windows.net/c?sv=2020-08-04&sig=ZqAzureSignatureSecret&sr=b',
        String.raw`authorization: \x{22}user=admin ZqBraceDxAuthSecret\x{22}`,
        String.raw`authorization: \x{27}user=admin ZqBraceSxAuthSecret\x{27}`,
        String.raw`{\x{22}password\x{22}:\x{22}ZqBraceXJsonSecret\x{22}}`,
      ].join('\n'),
    );
    for (const secret of [
      'ZqAzureSignatureSecret',
      'ZqBraceDxAuthSecret',
      'ZqBraceSxAuthSecret',
      'ZqBraceXJsonSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(
      'https://acct.blob.core.windows.net/c?sv=2020-08-04&sig=[REDACTED]&sr=b',
    );
    expect(redacted).toContain('authorization: [REDACTED]');
    expect(redacted).toContain(
      String.raw`{\x{22}password\x{22}:\x{22}[REDACTED]\x{22}}`,
    );
  });

  it('redacts round-99 Azure SAS variants, zero-padded brace hex, and cookie colon escapes', () => {
    const redacted = redactDaemonLogText(
      [
        'https://acct.blob.core.windows.net/c?sv=1&amp;sig=ZqAmpSigSecret&amp;sr=b',
        'https://acct.blob.core.windows.net/c?sv=1&#38;sig=ZqEntityAmpSigSecret&#38;sr=b',
        'https://acct.blob.core.windows.net/c?sv=1%26sig=ZqPctAmpSigSecret%26sr=b',
        String.raw`https://acct.blob.core.windows.net/c?sv=1\u0026sig=ZqUniAmpSigSecret\u0026sr=b`,
        'GET /redirect?url=https%3A%2F%2Facct.blob.core.windows.net%2Fc%3Fsv%3D1%26sig%3DZqEncodedSigSecret%26sr%3Db',
        'https://acct.blob.core.windows.net/c?sig=ZqFirstSigSecret&sr=b',
        String.raw`authorization: \x{0022}user=admin ZqZeroPadDqSecret\x{0022}`,
        String.raw`authorization: \u{0022}user=admin ZqZeroPadUDqSecret\u{0022}`,
        String.raw`{\x{0022}password\x{0022}:\x{0022}ZqZeroPadJsonSecret\x{0022}}`,
        String.raw`cookie: \x{22}a=1 ZqCookieColonBraceSecret\x{22}`,
        String.raw`cookie: \x22a=1 ZqCookieColonHexSecret\x22`,
        String.raw`set-cookie: \x22a=1 ZqSetCookieColonHexSecret\x22 status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'ZqAmpSigSecret',
      'ZqEntityAmpSigSecret',
      'ZqPctAmpSigSecret',
      'ZqUniAmpSigSecret',
      'ZqEncodedSigSecret',
      'ZqFirstSigSecret',
      'ZqZeroPadDqSecret',
      'ZqZeroPadUDqSecret',
      'ZqZeroPadJsonSecret',
      'ZqCookieColonBraceSecret',
      'ZqCookieColonHexSecret',
      'ZqSetCookieColonHexSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('sv=1&amp;sig=[REDACTED]&amp;sr=b');
    expect(redacted).toContain('c%3Fsv%3D1%26sig%3D[REDACTED]%26sr%3Db');
    expect(redacted).toContain(
      'https://acct.blob.core.windows.net/c?sig=[REDACTED]&sr=b',
    );
    expect(redacted).toContain(
      String.raw`{\x{0022}password\x{0022}:\x{0022}[REDACTED]\x{0022}}`,
    );
    expect(redacted).toContain('cookie: [REDACTED]');
    expect(redacted).toContain('set-cookie: [REDACTED] status=200');
    const azureUrl =
      'https://acct.blob.core.windows.net/c?sv=2020-08-04&sig=ZqIdempotentSig&sr=b';
    const once = redactDaemonLogText(azureUrl);
    expect(once).toBe(
      'https://acct.blob.core.windows.net/c?sv=2020-08-04&sig=[REDACTED]&sr=b',
    );
    expect(redactDaemonLogText(once)).toBe(once);
  });
});
