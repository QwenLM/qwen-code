/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initDaemonLogger } from '../daemon-logger.js';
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

describe('daemon log redaction escape boundaries', () => {
  const bs = (n: number) => '\\'.repeat(n);
  const rq = (run = 1, ch = '"') => `${bs(run)}${ch}`;
  const uq = (run = 1) => `${bs(run)}u0022`;
  const expectRedaction = (
    input: unknown,
    contains: string[],
    absent: string[],
  ): void => {
    const output = redactDaemonLogText(
      typeof input === 'string' ? input : JSON.stringify(input),
    );
    for (const value of contains) expect(output).toContain(value);
    for (const value of absent) expect(output).not.toContain(value);
  };
  it('redacts deeper-run inner quotes before structural tails and escaped header values', async () => {
    const boundaryShapes = [
      String.raw`{\"password\":\"prefix${rq(5)}}newBoundaryBraceSecret\",\"user\":\"BENIGN\"}`,
      String.raw`{\"password\":\"prefix${rq(5)}${rq()}newBoundaryQuoteSecret\",\"user\":\"BENIGN\"}`,
      String.raw`{\"password\":\"prefix${rq(5)};newBoundarySemiSecret\",\"user\":\"BENIGN\"}`,
      String.raw`{\"password\":\"prefix${rq(5)},\"host\":\"newBoundarySiblingSecret\",\"user\":\"BENIGN\"}`,
      String.raw`{\u0022password\u0022:\u0022prefix${uq(3)}}newBoundaryUnicodeSecret\u0022,\u0022user\u0022:\u0022BENIGN\u0022}`,
      String.raw`upstream password=\"prefix${rq(5)}}newBoundaryBareSecret\" status=503`,
      String.raw`upstream password=\u0022prefix${uq(3)}}newBoundaryBareUniSecret\u0022 status=503`,
      String.raw`{\"password\":\"prefix${rq(4)}${rq()}nonCongruentQuoteSecret\",\"user\":\"BENIGN\"}`,
      String.raw`{\"password\":\"prefix${rq(4)},\"host\":\"nonCongruentSiblingSecret\",\"user\":\"BENIGN\"}`,
      String.raw`{\"password\":\"prefix${rq(4)}} host=${rq()}nonCongruentFieldSecret\"`,
      String.raw`{\u0022password\u0022:\u0022prefix${uq(2)}${uq()}nonCongruentUniQuoteSecret\u0022,\u0022user\u0022:\u0022BENIGN\u0022}`,
      String.raw`{\u0022password\u0022:\u0022prefix${uq(4)},\u0022host\u0022:\u0022nonCongruentUniSiblingSecret\u0022,\u0022user\u0022:\u0022BENIGN\u0022}`,
      String.raw`{\"password\":\"prefix${rq(4, "'")},\"host\":\"mixedDeeperSiblingSecret\",\"user\":\"BENIGN\"}`,
    ];
    const headerShapes = [
      String.raw`Cookie: a=${rq()}newCookieEscSecret${rq()}; b=2`,
      String.raw`Set-Cookie: session=${rq()}newSetCookieEscSecret${rq()}; Path=/`,
      String.raw`Cookie: sid=1; b=${rq()}newCookieSecondEscSecret${rq()}`,
      String.raw`Set-Cookie: a=1; session=${rq()}newSetCookieSecondEscSecret${rq()}`,
      String.raw`authorization=${rq()}newAuthEscSecret${rq()}`,
      String.raw`authorization=${rq()}Token newAuthTokenSchemeSecret${rq()}`,
      String.raw`authorization=${rq()}Digest username=u response=newAuthDigestSecret${rq()}`,
      String.raw`proxy-authorization=${rq()}newProxyAuthEscSecret${rq()}`,
      String.raw`authorization: ${rq()}newAuthColonEscSecret${rq()}`,
      String.raw`authorization = ${rq()}newAuthSpacedEscSecret${rq()}`,
    ];
    const redacted = [...boundaryShapes, ...headerShapes]
      .map((line) => redactDaemonLogText(line))
      .join('\n');
    for (const secret of [
      'newBoundaryBraceSecret',
      'newBoundaryQuoteSecret',
      'newBoundarySemiSecret',
      'newBoundarySiblingSecret',
      'newBoundaryUnicodeSecret',
      'newBoundaryBareSecret',
      'newBoundaryBareUniSecret',
      'nonCongruentQuoteSecret',
      'nonCongruentSiblingSecret',
      'nonCongruentFieldSecret',
      'nonCongruentUniQuoteSecret',
      'nonCongruentUniSiblingSecret',
      'mixedDeeperSiblingSecret',
      'newCookieEscSecret',
      'newSetCookieEscSecret',
      'newCookieSecondEscSecret',
      'newSetCookieSecondEscSecret',
      'newAuthEscSecret',
      'newAuthTokenSchemeSecret',
      'newAuthDigestSecret',
      'newProxyAuthEscSecret',
      'newAuthColonEscSecret',
      'newAuthSpacedEscSecret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('Cookie: [REDACTED]');
    expect(redacted).toContain(String.raw`authorization=\"[REDACTED]\"`);
    const sameDepth = redactDaemonLogText(
      String.raw`upstream password=\"sameDepthSecret\" host=\"orders.example\" status=503`,
    );
    expect(sameDepth).not.toContain('sameDepthSecret');
    expect(sameDepth).toContain('status=503');
    const cookieWithNote = redactDaemonLogText(
      String.raw`headers="Cookie: sid=fixture" note="host=\"billing.example\"" status=502 header example`,
    );
    expect(cookieWithNote).not.toContain('fixture');
    expect(cookieWithNote).toContain('Cookie: [REDACTED]');
    expect(cookieWithNote).toContain('status=502');
    expect(cookieWithNote).toContain('billing.example');
    expect(cookieWithNote).toContain('header example');
    const escapedCookieWithNote = redactDaemonLogText(
      String.raw`headers="Cookie: a=\"cookieWithNoteSecret\"; b=2" note="host=\"orders.example\"" status=503`,
    );
    expect(escapedCookieWithNote).not.toContain('cookieWithNoteSecret');
    expect(escapedCookieWithNote).toContain('Cookie: [REDACTED]');
    expect(escapedCookieWithNote).toContain('status=503');
    expect(escapedCookieWithNote).toContain('orders.example');
    const unclosedCookieField = redactDaemonLogText(
      String.raw`headers="Cookie: a=\"unclosedFieldCookieSecret\" note=status`,
    );
    expect(unclosedCookieField).not.toContain('unclosedFieldCookieSecret');
    const directCookieNote = redactDaemonLogText(
      String.raw`Cookie: sid=abc note="say \"hi\""`,
    );
    expect(directCookieNote).not.toContain('sid=abc');
    expect(directCookieNote).toContain('note="say \\"hi\\""');
    const truncFieldShapes = [
      String.raw`{\"password\":\"prefix${rq(5)}}note=truncFieldBraceSecret`,
      String.raw`{\"password\":\"prefix${rq(5)}} status=truncFieldSpaceSecret`,
      String.raw`{\"password\":\"prefix${rq(5)};note=truncFieldSemiSecret`,
      String.raw`{\"password\":\"prefix${rq(5)}}a=1 note=truncFieldTwoSecret`,
      String.raw`{\u0022password\u0022:\u0022prefix${uq(3)}}note=truncFieldUnicodeSecret`,
      String.raw`upstream password=\"prefix${rq(5)}}note=truncFieldBareSecret`,
    ];
    const unknownSchemeShapes = [
      String.raw`authorization=Negotiate TlRMTVNTUAABAAAKRBEnNegotiateSecret`,
      String.raw`authorization: Negotiate TlRMTVNTUAABAAAKRBEnNegotiateColonSecret`,
      String.raw`authorization=AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261220/us-east-1/s3/aws4_request, Signature=aws4SignatureSecret`,
      String.raw`proxy-authorization=OAuth oauthTokenSecret`,
      String.raw`authorization=SCRAM-SHA-256 scramSecretValue`,
    ];
    const spaceCookieHeader =
      'Cookie: api key=spaceCookieApiKey; session=spaceCookieSessionSecret';
    const mixedQuoteRun3 = String.raw`{\"password\":\"prefix${rq(3, "'")},\"host\":\"mixedQuoteRun3Secret\",\"user\":\"BENIGN\"}`;
    const cookieTailShapes = [
      String.raw`Cookie: a=\"directCookieTail note=directTailNoteSecret\"`,
      String.raw`Set-Cookie: a=\"directSetCookieTail status=directTailStatusSecret\"`,
      String.raw`Cookie: a=\"directClosedTail note=directClosedSecret\" noteKept=ok`,
      'Cookie: a=\\"directTabTail\tx=directTabSecret\\"',
      String.raw`Cookie: a=\"foo x=y\"; session=directCookieSessionTailSecret`,
      String.raw`authorization: _Negotiate nonLetterSchemeUnderscoreSecret`,
      String.raw`authorization: -Negotiate nonLetterSchemeDashSecret`,
      String.raw`authorization: .Negotiate nonLetterSchemeDotSecret`,
      String.raw`authorization: 9Negotiate nonLetterSchemeDigitSecret`,
      String.raw`authorization: ~Negotiate nonLetterSchemeTildeSecret`,
      String.raw`authorization=Bearer "quotedBearerSchemeSecret"`,
      String.raw`authorization: Token "quotedTokenSchemeSecret"`,
      String.raw`proxy-authorization: Basic "quotedBasicSchemeSecret"`,
      'Cookie: a=foo bar=baz; session=unquotedSpaceCookieSessionSecret',
      'Cookie: a b c d e f=longSpaceCookieSecret; sid=longSpaceCookieSidSecret status=200',
      'Set-Cookie: a b c d e f g=longSpaceSetCookieSecret; path=/',
    ];
    const reviewShapesOut = [
      ...truncFieldShapes,
      ...unknownSchemeShapes,
      spaceCookieHeader,
      mixedQuoteRun3,
      ...cookieTailShapes,
    ]
      .map((line) => redactDaemonLogText(line))
      .join('\n');
    for (const secret of [
      'truncFieldBraceSecret',
      'truncFieldSpaceSecret',
      'truncFieldSemiSecret',
      'truncFieldTwoSecret',
      'truncFieldUnicodeSecret',
      'truncFieldBareSecret',
      'TlRMTVNTUAABAAAKRBEnNegotiateSecret',
      'TlRMTVNTUAABAAAKRBEnNegotiateColonSecret',
      'aws4SignatureSecret',
      'oauthTokenSecret',
      'scramSecretValue',
      'spaceCookieApiKey',
      'spaceCookieSessionSecret',
      'mixedQuoteRun3Secret',
      'directTailNoteSecret',
      'directTailStatusSecret',
      'directClosedSecret',
      'directTabSecret',
      'longSpaceCookieSecret',
      'longSpaceCookieSidSecret',
      'longSpaceSetCookieSecret',
      'directCookieSessionTailSecret',
      'nonLetterSchemeUnderscoreSecret',
      'nonLetterSchemeDashSecret',
      'nonLetterSchemeDotSecret',
      'nonLetterSchemeDigitSecret',
      'nonLetterSchemeTildeSecret',
      'quotedBearerSchemeSecret',
      'quotedTokenSchemeSecret',
      'quotedBasicSchemeSecret',
      'unquotedSpaceCookieSessionSecret',
    ]) {
      expect(reviewShapesOut).not.toContain(secret);
    }
    expect(reviewShapesOut).toContain('Cookie: [REDACTED]');
    expect(reviewShapesOut).toContain('noteKept=ok');
    expect(reviewShapesOut).toContain('status=200');
    expect(reviewShapesOut).toContain('Bearer "[REDACTED]"');
    expect(reviewShapesOut).toContain('Token "[REDACTED]"');
    expect(reviewShapesOut).toContain('Basic "[REDACTED]"');
    const preservedSemicolonOut = [
      String.raw`Cookie: sid=cookieSemicolonSecret status=502 message="upstream failed; retrying"`,
      String.raw`Cookie: a=1; b=2 status=200 message="ok; done"`,
      String.raw`Cookie: sid=cookieNoteSemicolonSecret note="x; y" status=502`,
      String.raw`Cookie: sid=cookieFailedSemicolonSecret status=502 failed; retrying`,
    ]
      .map((line) => redactDaemonLogText(line))
      .join('\n');
    for (const secret of [
      'cookieSemicolonSecret',
      'cookieNoteSemicolonSecret',
      'cookieFailedSemicolonSecret',
    ]) {
      expect(preservedSemicolonOut).not.toContain(secret);
    }
    expect(preservedSemicolonOut).toContain(
      'status=502 message="upstream failed; retrying"',
    );
    expect(preservedSemicolonOut).toContain('status=200 message="ok; done"');
    expect(preservedSemicolonOut).toContain('note="x; y" status=502');
    expect(preservedSemicolonOut).toContain('failed; retrying');
    const spaceBeforeEqCookie = redactDaemonLogText(
      'Cookie: sid =spaceBeforeEqCookieValue; session=spaceBeforeEqSessionSecret',
    );
    expect(spaceBeforeEqCookie).not.toContain('spaceBeforeEqCookieValue');
    expect(spaceBeforeEqCookie).not.toContain('spaceBeforeEqSessionSecret');
    expect(spaceBeforeEqCookie).toContain('Cookie: [REDACTED]');
    const authExtraTokenQuoted = redactDaemonLogText(
      String.raw`authorization: Bearer extraAuthToken "quotedAfterTokenAuthSecret"`,
    );
    expect(authExtraTokenQuoted).not.toContain('quotedAfterTokenAuthSecret');
    expect(authExtraTokenQuoted).toContain('"[REDACTED]"');
    const authMultiQuoted = redactDaemonLogText(
      [
        String.raw`authorization: Bearer abc "multiAuthSecret1" def "multiAuthSecret2"`,
        String.raw`proxy-authorization=Basic "multiProxySecret1" more "multiProxySecret2" status=200`,
        String.raw`authorization: Bearer abc \"multiEscapedSecret1\" def \"multiEscapedSecret2\"`,
        String.raw`authorization: Bearer abc "multiTailSecret1" status=200 message="multiTailMessage" "multiTailSecret2"`,
      ].join('\n'),
    );
    for (const secret of [
      'multiAuthSecret1',
      'multiAuthSecret2',
      'multiProxySecret1',
      'multiProxySecret2',
      'multiEscapedSecret1',
      'multiEscapedSecret2',
      'multiTailSecret1',
      'multiTailSecret2',
    ]) {
      expect(authMultiQuoted).not.toContain(secret);
    }
    expect(authMultiQuoted).toContain('status=200 message="multiTailMessage"');
    const benignAuthMention = redactDaemonLogText(
      'note="mentions authorization: Bearer x" status=200',
    );
    expect(benignAuthMention).toContain('status=200');
    expect(benignAuthMention).toContain('note="mentions authorization:');
    const authInsideQuotedNote = redactDaemonLogText(
      [
        String.raw`note="authorization: Bearer \"noteEscapedSecret\"" status=200`,
        String.raw`note="authorization: Bearer "noteNestedSecret"" status=200`,
        String.raw`error="upstream authorization: Basic \"noteBasicSecret\" refused" status=502`,
      ].join('\n'),
    );
    for (const secret of [
      'noteEscapedSecret',
      'noteNestedSecret',
      'noteBasicSecret',
    ]) {
      expect(authInsideQuotedNote).not.toContain(secret);
    }
    expect(authInsideQuotedNote).toContain('status=200');
    expect(authInsideQuotedNote).toContain('status=502');
    const benignMentionThenRealHeader = redactDaemonLogText(
      'note="authorization: x" authorization: Bearer "btrSecret1" def "btrSecret2" status=200',
    );
    expect(benignMentionThenRealHeader).not.toContain('btrSecret1');
    expect(benignMentionThenRealHeader).not.toContain('btrSecret2');
    expect(benignMentionThenRealHeader).toContain('status=200');
    const nestedWriterMultiAuth = redactDaemonLogText(
      String.raw`headers="authorization: Bearer \"nwSecret1\" def \"nwSecret2\"" status=200`,
    );
    expect(nestedWriterMultiAuth).not.toContain('nwSecret1');
    expect(nestedWriterMultiAuth).not.toContain('nwSecret2');
    expect(nestedWriterMultiAuth).toContain('status=200');
    const oppositeQuoteAuth = redactDaemonLogText(
      [
        String.raw`note="authorization: Bearer x data='oppDoubleSecret'" status=200`,
        String.raw`note='authorization: Bearer x data="oppSingleSecret"' status=200`,
      ].join('\n'),
    );
    expect(oppositeQuoteAuth).not.toContain('oppDoubleSecret');
    expect(oppositeQuoteAuth).not.toContain('oppSingleSecret');
    expect(oppositeQuoteAuth).toContain('status=200');
    const gluedNestedAuth = redactDaemonLogText(
      [
        String.raw`note="authorization: x"gluedNestedSecret"" status=200`,
        String.raw`note="authorization: Bearer \"esc\" and "gluedNestedSecret2"" status=200`,
      ].join('\n'),
    );
    expect(gluedNestedAuth).not.toContain('gluedNestedSecret');
    expect(gluedNestedAuth).not.toContain('gluedNestedSecret2');
    expect(gluedNestedAuth).toContain('status=200');
    const gluedPlainChunks = redactDaemonLogText(
      [
        String.raw`note="authorization: x"gluedPlainShort status=200`,
        String.raw`note="authorization: OAuth sec"gluedPlainUnknown status=200`,
        String.raw`note="authorization: Negotiate sec"gluedPlainNeg status=200`,
        String.raw`message="authorization: Bearer abcdef"gluedPlainBearer status=200`,
        String.raw`note='authorization: OAuth sec'gluedPlainSingle status=200`,
        String.raw`headers="Cookie: sid=cookieGluedSecret"gluedCookieTail status=200`,
        String.raw`headers="Cookie: a=1"gluedBenignCookieTail status=200`,
        String.raw`headers="Set-Cookie: sid=x"gluedSetCookieTail status=200`,
        String.raw`note='cookie: sid=secret'gluedSingleCookieTail status=200`,
        String.raw`Cookie: sid=secret"rawQuoteTail status=200`,
        String.raw`Cookie: sid=secret'rawSingleTail status=200`,
        String.raw`Cookie: sid="secret"quotedTail status=200`,
        String.raw`note="authorization: x" status=200 marker=keepMe`,
        String.raw`note="Cookie: sid=x" status=200 marker=keepMe`,
      ].join('\n'),
    );
    for (const secret of [
      'gluedPlainShort',
      'gluedPlainUnknown',
      'gluedPlainNeg',
      'gluedPlainBearer',
      'gluedPlainSingle',
      'cookieGluedSecret',
      'gluedCookieTail',
      'gluedBenignCookieTail',
      'gluedSetCookieTail',
      'gluedSingleCookieTail',
      'rawQuoteTail',
      'rawSingleTail',
      'quotedTail',
    ]) {
      expect(gluedPlainChunks).not.toContain(secret);
    }
    expect(gluedPlainChunks).toContain('status=200 marker=keepMe');
    expect(gluedPlainChunks).toContain('[REDACTED]');
    expect(
      (gluedPlainChunks.match(/\[REDACTED\]/g) ?? []).length,
    ).toBeGreaterThanOrEqual(5);
    const quotedCookieTailStatus = redactDaemonLogText(
      String.raw`Cookie: sid="secret"tailHere status=200`,
    );
    expect(quotedCookieTailStatus).not.toContain('tailHere');
    expect(quotedCookieTailStatus).toContain('status=200');
    const cookieFieldPunctuation = redactDaemonLogText(
      [
        String.raw`note: "Cookie: sid=colonCookieSecret" status=200`,
        String.raw`note: 'Cookie: sid=singleColonCookieSecret' status=200`,
        String.raw`ctx=["Cookie: sid=bracketCookieSecret"] status=200 marker=keepMe`,
        String.raw`ctx=('Cookie: sid=parenCookieSecret') status=200`,
        String.raw`word "Cookie: sid=proseCookieSecret" status=200 marker=keepMe`,
        String.raw`word 'Cookie: sid=proseSingleCookieSecret' status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'colonCookieSecret',
      'singleColonCookieSecret',
      'bracketCookieSecret',
      'parenCookieSecret',
      'proseCookieSecret',
      'proseSingleCookieSecret',
    ]) {
      expect(cookieFieldPunctuation).not.toContain(secret);
    }
    expect(cookieFieldPunctuation).toContain('status=200 marker=keepMe');
    expect(cookieFieldPunctuation).toContain('"Cookie: [REDACTED]" status=200');
    const escapedWriterAndGluedValues = redactDaemonLogText(
      [
        String.raw`message="users' msg=\"authorization: OAuth writerM3Secret\" marker=writerTrail status=200"`,
        String.raw`message="can't parse 'msg=\"authorization: OAuth writerM3Parse\" status=200 marker=keepMe"`,
        String.raw`message="note=\"authorization: OAuth writerM3Glue\"gluedWriterTail status=200"`,
        String.raw`authorization: Bearer "quotedCredSecret"gluedBearerTail status=200`,
        String.raw`authorization="quotedAssignedSecret"gluedAssignedTail status=200`,
        String.raw`password="pwGluedSecret"gluedPasswordTail status=200`,
        String.raw`{\"password\":\"escapedGluedSecret\"gluedEscapedTail}`,
        String.raw`users' msg="authorization: OAuth proseKeepSecret" failed; retrying status=200`,
        String.raw`headers="Cookie: api key=spacedCookieSecret"gluedSpacedCookieTail status=200`,
        String.raw`note='Cookie: sid=singleCookieRegSecret' status=200`,
        String.raw`note="Cookie: sid=oppositeQuoteCookieSecret it's" status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'writerM3Secret',
      'writerM3Parse',
      'writerM3Glue',
      'gluedWriterTail',
      'quotedCredSecret',
      'gluedBearerTail',
      'quotedAssignedSecret',
      'gluedAssignedTail',
      'pwGluedSecret',
      'gluedPasswordTail',
      'escapedGluedSecret',
      'gluedEscapedTail',
      'proseKeepSecret',
      'spacedCookieSecret',
      'gluedSpacedCookieTail',
      'singleCookieRegSecret',
      'oppositeQuoteCookieSecret',
    ]) {
      expect(escapedWriterAndGluedValues).not.toContain(secret);
    }
    expect(escapedWriterAndGluedValues).toContain(
      'marker=writerTrail status=200"',
    );
    expect(escapedWriterAndGluedValues).toContain('status=200 marker=keepMe"');
    expect(escapedWriterAndGluedValues).toContain(
      ' failed; retrying status=200',
    );
    expect(escapedWriterAndGluedValues).toContain(
      String.raw`note='Cookie: [REDACTED]' status=200`,
    );
    expect(escapedWriterAndGluedValues).toContain(
      String.raw`note="Cookie: [REDACTED] it's" status=200`,
    );
    const verifyRound33Fixtures = redactDaemonLogText(
      [
        String.raw`Cookie: ;sid=rawSemiCookieSecret' status=200`,
        String.raw`Cookie: sid=1; rawNoEqCookieSecret' status=200`,
        String.raw`Cookie: sid=,rawCommaCookieSecret" status=200`,
        String.raw`{\"msg\":\"authorization: OAuth jsonEscStatusSecret\",\"status\":200}`,
        String.raw`{\"msg\":\"authorization: OAuth jsonEscNoteSecret\",\"note\":\"keepMe\"}`,
        String.raw`error="{\"msg\":\"authorization: OAuth jsonEscWriterSecret\",\"status\":200}" request failed`,
        String.raw`password="gluePeriodSecret".`,
        String.raw`authorization: Bearer "glueColonSecret":status=200`,
        String.raw`password="glueDashSecret"-status=200`,
        String.raw`authorization="glueUrlSecret"http://example.com status=200`,
        String.raw`{\"password\":\\\"run3GluedSecret\\\"gluedRun3Tail}`,
        String.raw`x ' k="1" k="2" !! k="authorization: OAuth m04Secret" !! end status=200`,
        String.raw`message="authorization: OAuth m09Secret \"inner\"" status=200`,
        String.raw`note='Cookie: sid=m14Secret'it status=200`,
        String.raw`note: "Cookie: sid=m01Secret"gluedTail status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'rawSemiCookieSecret',
      'rawNoEqCookieSecret',
      'rawCommaCookieSecret',
      'jsonEscStatusSecret',
      'jsonEscNoteSecret',
      'jsonEscWriterSecret',
      'gluePeriodSecret',
      'glueColonSecret',
      'glueDashSecret',
      'glueUrlSecret',
      'run3GluedSecret',
      'gluedRun3Tail',
      'm04Secret',
      'm09Secret',
      'm14Secret',
      'm01Secret',
    ]) {
      expect(verifyRound33Fixtures).not.toContain(secret);
    }
    expect(verifyRound33Fixtures).toContain(String.raw`\"status\":200`);
    expect(verifyRound33Fixtures).toContain(String.raw`\"note\":\"keepMe\"`);
    expect(verifyRound33Fixtures).toContain('request failed');
    expect(verifyRound33Fixtures).toContain('password="[REDACTED]".');
    expect(verifyRound33Fixtures).toContain('Bearer "[REDACTED]":status=200');
    expect(verifyRound33Fixtures).toContain('password="[REDACTED]"-status=200');
    expect(verifyRound33Fixtures).toContain(
      'authorization="[REDACTED]"http://example.com status=200',
    );
    expect(verifyRound33Fixtures).not.toContain('!! end status=200');
  });

  it('redacts round-33 fixtures and nested auth quote edges', async () => {
    const m10Fixture = redactDaemonLogText(
      String.raw`message="x \"y\\\"authorization: OAuth m10Secret\" tail status=200"`,
    );
    expect(m10Fixture).not.toContain('m10Secret');
    expect(m10Fixture.endsWith('"')).toBe(true);
    const m14Fixture = redactDaemonLogText(
      String.raw`note='Cookie: sid=m14Secret'it status=200`,
    );
    expect(m14Fixture).not.toContain('m14Secret');
    expect(m14Fixture).toContain("'");
    expect(m14Fixture).toContain('status=200');
    const m01Fixture = redactDaemonLogText(
      String.raw`note: "Cookie: sid=m01Secret"gluedTail status=200`,
    );
    expect(m01Fixture).not.toContain('m01Secret');
    expect(m01Fixture).toContain('status=200');
    const m04Fixture = redactDaemonLogText(
      String.raw`x ' k="1" k="2" !! k="authorization: OAuth m04Secret" !! end status=200`,
    );
    expect(m04Fixture).not.toContain('m04Secret');
    expect(m04Fixture).not.toContain('end status=200');
    const m09Fixture = redactDaemonLogText(
      String.raw`message="authorization: OAuth m09Secret \"inner\"" status=200`,
    );
    expect(m09Fixture).not.toContain('m09Secret');
    expect(m09Fixture).toContain('" status=200');
    const nestedQuoteSpanFixture = redactDaemonLogText(
      String.raw`note="outer msg="Cookie: sid=nestedSpanSecret" status=200`,
    );
    expect(nestedQuoteSpanFixture).not.toContain('nestedSpanSecret');
    expect(nestedQuoteSpanFixture).toContain('status=200');
    const r35Regressions = redactDaemonLogText(
      [
        String.raw`error="{\"msg\":\"authorization: OAuth r35OauthSecret\",\"hdr\":\"Bearer \\\"r35BearerSecret\\\"\"}"`,
        String.raw`error="{\"msg\":\"authorization: OAuth r35OauthSecret2\",\"hdr\":\"Basic \\\"r35BasicSecret\\\"\"}"`,
        String.raw`error="{\"msg\":\"authorization: OAuth r35OauthSecret3\",\"hdr\":\"Token \\\"r35TokenSecret\\\"\"}"`,
        String.raw`error="{\"msg\":\"authorization: OAuth r35OauthSecret4\",\"hdr\":\"Digest \\\"r35DigestSecret\\\"\"}"`,
        String.raw`error="{\"msg\":\"authorization: OAuth r35OauthSecret5\",\"hdr\":\"Bearer extra \\\"r35BearerExtraSecret\\\"\"}"`,
        String.raw`password="r35ColonSecret"r35ColonTail:status=200`,
        String.raw`password="r35PeriodSecret"r35PeriodTail.`,
        String.raw`password="r35SlashSecret"r35SlashTail/foo`,
        String.raw`authorization: Bearer "r35QuoteSecret"r35QuoteTail"status=200`,
        String.raw`password="r35DashSecret"r35DashTail-x:y`,
      ].join('\n'),
    );
    for (const secret of [
      'r35OauthSecret',
      'r35BearerSecret',
      'r35BasicSecret',
      'r35TokenSecret',
      'r35DigestSecret',
      'r35BearerExtraSecret',
      'r35ColonTail',
      'r35PeriodTail',
      'r35SlashTail',
      'r35QuoteTail',
      'r35DashTail',
    ]) {
      expect(r35Regressions).not.toContain(secret);
    }
    expect(r35Regressions).toContain(String.raw`Bearer \\\"[REDACTED]\\\"`);
    expect(r35Regressions).toContain(':status=200');
    expect(r35Regressions).toContain('[REDACTED].');
    expect(r35Regressions).toContain(':y');
    const m05Fixture = redactDaemonLogText(
      String.raw`note="hi" Cookie: sid=probeM05 status=200`,
    );
    expect(m05Fixture).not.toContain('probeM05');
    expect(m05Fixture).toContain('Cookie: [REDACTED] status=200');
    const m08Fixture = redactDaemonLogText(
      String.raw`word "Cookie: sid=probeM08" status=200 marker=keepMe`,
    );
    expect(m08Fixture).not.toContain('probeM08');
    expect(m08Fixture).toContain(
      String.raw`"Cookie: [REDACTED]" status=200 marker=keepMe`,
    );
    const m09GlueFixture = redactDaemonLogText(
      String.raw`password="probeM09"gluedTail`,
    );
    expect(m09GlueFixture).not.toContain('probeM09');
    expect(m09GlueFixture).not.toContain('gluedTail');
    expect(m09GlueFixture).toContain('[REDACTED]');
    expect(r35Regressions).not.toContain('/foo');
    const cookieWhitespaceOut = expectLinearRedaction(
      (repeat) => 'Cookie: sid=fixture' + ' '.repeat(repeat) + 'prose words',
      512000,
      2048000,
    );
    expect(cookieWhitespaceOut).toContain('prose words');
    expect(cookieWhitespaceOut).toContain('Cookie: [REDACTED]');
    expect(cookieWhitespaceOut).not.toContain('sid=fixture');
    const paddedCookieFields = redactDaemonLogText(
      [
        String.raw`headers="Cookie: sid=base64PadSecret==" note="host=\"checkout.example\"" status=504 padded example`,
        String.raw`headers="Cookie: sid=base64PadNoNote==" status=504`,
        String.raw`headers="Cookie: sid=triplePadSecret===" note="host=\"checkout.example\"" status=504`,
        String.raw`headers="Cookie: sid=" note="host=\"checkout.example\"" status=504 empty value`,
        String.raw`Cookie: sid=directPadSecret== note="host=\"checkout.example\"" status=504`,
      ].join('\n'),
    );
    for (const secret of [
      'base64PadSecret',
      'triplePadSecret',
      'directPadSecret',
    ]) {
      expect(paddedCookieFields).not.toContain(secret);
    }
    expect(paddedCookieFields).toContain(
      String.raw`headers="Cookie: [REDACTED]" note="host=\"checkout.example\"" status=504 padded example`,
    );
    expect(paddedCookieFields).toContain(
      String.raw`headers="Cookie: [REDACTED]" status=504`,
    );
    expect(paddedCookieFields).toContain(
      String.raw`headers="Cookie: [REDACTED]" note="host=\"checkout.example\"" status=504 empty value`,
    );
    expect(paddedCookieFields).toContain(
      String.raw`Cookie: [REDACTED] note="host=\"checkout.example\"" status=504`,
    );
    const slotBoundaryFixtures = redactDaemonLogText(
      [
        String.raw`{\"msg\":\"authorization: OAuth fiveOauth\",\"hdr\":\"Bearer a b c d e \\\"slotFiveSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth commaOauth\",\"hdr\":\"Bearer a,b \\\"slotCommaSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth longOauth\",\"hdr\":\"Bearer ` +
          'a '.repeat(200) +
          String.raw`\\\"slotLongSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth lowerOauth\",\"hdr\":\"bearer \\\"slotLowerSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer a;b \\\"Zq9SemiSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer a}b \\\"Zq9BraceSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"xBearer \\\"Zq9NoBoundarySecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\\\"Zq9NoSpaceSecret\\\"\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\t\"Zq9EscTabSecret\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Basic\t\"Zq9EscTabBasicSecret\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\t\\\"Zq9EscTabRun3Secret\\\"\"}`,
        String.raw`raw="{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\\t\\\"Zq9DoubleEscTabSecret\\\"\"}" upstream rejected`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\n\"Zq9EscNSecret\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\r\"Zq9EscRSecret\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\f\"Zq9EscFSecret\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\t\t\"Zq9TwoEscSecret\"}`,
        String.raw`{\"msg\":\"authorization: OAuth o\",\"hdr\":\"Bearer\\t\\t\\\"Zq9DblTwoEscSecret\\\"\"}`,
      ].join('\n'),
    );
    for (const secret of [
      'slotFiveSecret',
      'slotCommaSecret',
      'slotLongSecret',
      'slotLowerSecret',
      'Zq9SemiSecret',
      'Zq9BraceSecret',
      'Zq9NoBoundarySecret',
      'Zq9NoSpaceSecret',
      'Zq9EscTabSecret',
      'Zq9EscTabBasicSecret',
      'Zq9EscTabRun3Secret',
      'Zq9DoubleEscTabSecret',
      'Zq9EscNSecret',
      'Zq9EscRSecret',
      'Zq9EscFSecret',
      'Zq9TwoEscSecret',
      'Zq9DblTwoEscSecret',
    ]) {
      expect(slotBoundaryFixtures).not.toContain(secret);
    }
    const literalBackslash = '\\';
    const literalBackslashLine =
      '{\\"msg\\":\\"authorization: OAuth o\\",\\"hdr\\":\\"Bearer' +
      literalBackslash +
      literalBackslash +
      't \\"' +
      'Zq9LiteralSecret' +
      '\\"\\"}';
    const literalBackslashOut = redactDaemonLogText(literalBackslashLine);
    expect(literalBackslashOut).not.toContain('Zq9LiteralSecret');
    const jsonLiteralTokenFixture = redactDaemonLogText(
      [
        String.raw`error="{\"msg\":\"authorization: OAuth fixture\",\"note\":\"invalid token\"}" status=401 upstream rejected`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\",\"note\":\"Bearer\",\"status\":401}" upstream rejected`,
      ].join('\n'),
    );
    expect(jsonLiteralTokenFixture).not.toContain('fixture');
    expect(jsonLiteralTokenFixture).toContain(
      String.raw`\"note\":\"invalid token\"}" status=401 upstream rejected`,
    );
    expect(jsonLiteralTokenFixture).toContain(
      String.raw`\"note\":\"Bearer\",\"status\":401}" upstream rejected`,
    );
    const jsonPaddedCookieFixture = redactDaemonLogText(
      String.raw`{"headers":"Cookie: sid=jsonPadSecret==","status":502,"host":"billing.example"}`,
    );
    expect(jsonPaddedCookieFixture).not.toContain('jsonPadSecret');
    expect(jsonPaddedCookieFixture).toContain(
      String.raw`"headers":"Cookie: [REDACTED]"`,
    );
    expect(jsonPaddedCookieFixture).toContain('"status":502');
    expect(jsonPaddedCookieFixture).toContain('"host":"billing.example"');
    const jsonSiblingCredentialFixture = redactDaemonLogText(
      [
        String.raw`error="upstream rejected {\"msg\":\"authorization: OAuth o\"} sent Bearer \"Zq9LeakWriterSecret\""`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\",\"note\":\"x\"}" Bearer\\\"Zq9LeakBearerSecret\\\"" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\",\"note\":\"x\"}" Basic\\\"Zq9LeakBasicSecret\\\"" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\",\"note\":\"x\"}" Token\\\"Zq9LeakTokenSecret\\\"" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\",\"note\":\"x\"}" Digest\\\"Zq9LeakDigestSecret\\\"" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\",\"note\":\"x\"}" Bearer \"Zq9LeakSpacedSecret\"" tail`,
      ].join('\n'),
    );
    for (const secret of [
      'Zq9LeakWriterSecret',
      'Zq9LeakBearerSecret',
      'Zq9LeakBasicSecret',
      'Zq9LeakTokenSecret',
      'Zq9LeakDigestSecret',
      'Zq9LeakSpacedSecret',
    ]) {
      expect(jsonSiblingCredentialFixture).not.toContain(secret);
    }
    expect(jsonSiblingCredentialFixture).toContain(
      String.raw`upstream rejected {\"msg\":\"authorization: [REDACTED]\"} sent Bearer \"[REDACTED]\"`,
    );
    expect(jsonSiblingCredentialFixture).toContain(
      String.raw`Bearer\\\"[REDACTED]\\\"`,
    );
    expect(jsonSiblingCredentialFixture).toContain(
      String.raw`Bearer \"[REDACTED]\"`,
    );
  });

  it('redacts escaped JSON sibling credentials and structural boundaries', async () => {
    const jsonStructuralBoundaryFixture = redactDaemonLogText(
      [
        String.raw`{"headers":"Cookie: sid=bracePadSecret=="}"status":502}`,
        String.raw`{"headers":"Cookie: sid=bracketPadSecret=="]"status":502}`,
        String.raw`[{"headers":"Cookie: sid=arrayPadSecret=="},{"host":"a.example"}]`,
        String.raw`{"headers":"Cookie: sid=parenPadSecret==")"tail":777}`,
      ].join('\n'),
    );
    for (const secret of [
      'bracePadSecret',
      'bracketPadSecret',
      'arrayPadSecret',
      'parenPadSecret',
    ]) {
      expect(jsonStructuralBoundaryFixture).not.toContain(secret);
    }
    expect(jsonStructuralBoundaryFixture).toContain(
      String.raw`{"headers":"Cookie: [REDACTED]"}"status":502}`,
    );
    expect(jsonStructuralBoundaryFixture).toContain(
      String.raw`{"headers":"Cookie: [REDACTED]"]"status":502}`,
    );
    expect(jsonStructuralBoundaryFixture).toContain(
      String.raw`[{"headers":"Cookie: [REDACTED]"},{"host":"a.example"}]`,
    );
    expect(jsonStructuralBoundaryFixture).not.toContain('"tail":777');
    const jsonKeyAuthorizationFixtures = redactDaemonLogText(
      [
        String.raw`error="{\"authorization\":\"OAuth o\"} Bearer \"Zq9JsonKeyBearerSecret\""`,
        String.raw`error="{\"authorization\":\"OAuth o\"}" Basic \"Zq9JsonKeyBasicSecret\" status=401`,
        String.raw`error="{\"authorization\":\"OAuth o\",\"note\":\"keepme\"}" Token \"Zq9JsonKeyTokenSecret\" tail=1`,
        String.raw`error="{\"authorization\":\"OAuth o\"} Digest \\\"Zq9JsonKeyDigestSecret\\\" tail=1`,
        String.raw`{"authorization":"OAuth o","status":502,"note":"keepme"} Bearer "Zq9PlainKeyBearerSecret" tail=1`,
        String.raw`{"authorization":"OAuth o"} Basic "Zq9PlainKeyBasicSecret" status=502`,
        String.raw`error="\u0022authorization\u0022:\u0022OAuth o\u0022,\u0022note\u0022:\u0022keepme\u0022} Bearer \u0022Zq9UniKeySecret\u0022"`,
        String.raw`{"x_authorization":"OAuth o"} Bearer "Zq9PrefixedKeySecret"`,
        String.raw`{"myauthorization":"OAuth o"} Bearer "Zq9SuffixKeySecret"`,
      ].join('\n'),
    );
    for (const secret of [
      'Zq9JsonKeyBearerSecret',
      'Zq9JsonKeyBasicSecret',
      'Zq9JsonKeyTokenSecret',
      'Zq9JsonKeyDigestSecret',
      'Zq9PlainKeyBearerSecret',
      'Zq9PlainKeyBasicSecret',
      'Zq9UniKeySecret',
      'Zq9PrefixedKeySecret',
      'Zq9SuffixKeySecret',
    ]) {
      expect(jsonKeyAuthorizationFixtures).not.toContain(secret);
    }
    expect(jsonKeyAuthorizationFixtures).toContain(
      String.raw`error="{\"authorization\":\"[REDACTED]\"} Bearer \"[REDACTED]\""`,
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      String.raw`\"note\":\"keepme\"}" Token \"[REDACTED]\" tail=1`,
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      String.raw`error="{\"authorization\":\"[REDACTED]\"} Digest \\\"[REDACTED]\\\" tail=1`,
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      String.raw`{"authorization":"[REDACTED]","status":502,"note":"keepme"} Bearer "[REDACTED]" tail=1`,
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      'Basic "[REDACTED]" status=502',
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      String.raw`\u0022note\u0022:\u0022keepme\u0022} Bearer \u0022[REDACTED]\u0022"`,
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      '{"x_authorization":"[REDACTED]"} Bearer "[REDACTED]"',
    );
    expect(jsonKeyAuthorizationFixtures).toContain(
      '{"myauthorization":"[REDACTED]"} Bearer "[REDACTED]"',
    );
    const nonPreservedJsonSiblingFixture = redactDaemonLogText(
      String.raw`authorization: Bearer abcdef123 {"note":"keepme","x":"Bearer \"Zq9NonPreservedKeySecret\""}`,
    );
    expect(nonPreservedJsonSiblingFixture).not.toContain(
      'Zq9NonPreservedKeySecret',
    );
    expect(nonPreservedJsonSiblingFixture).not.toContain('"x":"Bearer');
    const quotedAuthHeaderSpacedSlotFixtures = redactDaemonLogText(
      [
        String.raw`{"authorization": OAuth status= "Zq9QuotedAuthSlotSecret"`,
        String.raw`{"x_authorization": OAuth status= "Zq9QuotedAuthXSlotSecret"`,
      ].join('\n'),
    );
    expect(quotedAuthHeaderSpacedSlotFixtures).not.toContain(
      'Zq9QuotedAuthSlotSecret',
    );
    expect(quotedAuthHeaderSpacedSlotFixtures).not.toContain(
      'Zq9QuotedAuthXSlotSecret',
    );
    const escapedWhitespaceSpaceFixtures = redactDaemonLogText(
      [
        String.raw`error="{\"msg\":\"authorization: OAuth o\"}" Bearer\t \t\"Zq9SpaceBetweenBearerSecret\" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\"}" Basic\t \t\"Zq9SpaceBetweenBasicSecret\" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\"}" Token\\t \\t\\\"Zq9SpaceBetweenTokenSecret\\\" tail`,
        String.raw`error="{\"msg\":\"authorization: OAuth o\"}" Digest\\\t \\\t\\\"Zq9SpaceBetweenDigestSecret\\\" tail`,
      ].join('\n'),
    );
    for (const secret of [
      'Zq9SpaceBetweenBearerSecret',
      'Zq9SpaceBetweenBasicSecret',
      'Zq9SpaceBetweenTokenSecret',
      'Zq9SpaceBetweenDigestSecret',
    ]) {
      expect(escapedWhitespaceSpaceFixtures).not.toContain(secret);
    }
    expect(escapedWhitespaceSpaceFixtures).toContain(
      String.raw`Bearer\t \t\"[REDACTED]\" tail`,
    );
    expect(escapedWhitespaceSpaceFixtures).toContain(
      String.raw`Digest\\\t \\\t\\\"[REDACTED]\\\" tail`,
    );
    const manyAuthMentionsOut = expectLinearRedaction(
      (repeat) => 'authorization: Bearer x '.repeat(repeat),
      4000,
      16000,
    );
    expect(manyAuthMentionsOut).toContain('authorization: [REDACTED]');
    const manyProxyAuthMentionsOut = expectLinearRedaction(
      (repeat) => 'proxy-authorization: Bearer x '.repeat(repeat),
      4000,
      16000,
    );
    expect(manyProxyAuthMentionsOut).toContain(
      'proxy-authorization: [REDACTED]',
    );
    const cookieWhitespaceSemiOut = expectLinearRedaction(
      (repeat) => 'Cookie: sid=fixture' + ' '.repeat(repeat) + 'x=1; y=2',
      524288,
      2097152,
    );
    expect(cookieWhitespaceSemiOut).toContain('Cookie: [REDACTED]');
    const cookieWhitespaceSemiTabsOut = expectLinearRedaction(
      (repeat) => 'Cookie: sid=fixture' + '\t'.repeat(repeat) + 'x=1; y=2',
      524288,
      2097152,
    );
    expect(cookieWhitespaceSemiTabsOut).toContain('Cookie: [REDACTED]');
    const cookieWhitespaceTabsOut = expectLinearRedaction(
      (repeat) => 'Cookie: sid=fixture' + '\t'.repeat(repeat) + 'prose words',
      512000,
      2048000,
    );
    expect(cookieWhitespaceTabsOut).toContain('prose words');
    const boundaryGuardFixtures = redactDaemonLogText(
      [
        String.raw`note="x[ " Cookie: sid=m05SecretB" status=200`,
        String.raw`msg="obj{ " Cookie: sid=m05SecretE" status=200`,
      ].join('\n'),
    );
    expect(boundaryGuardFixtures).not.toContain('m05SecretB');
    expect(boundaryGuardFixtures).not.toContain('m05SecretE');
    expect(boundaryGuardFixtures).toContain('status=200');
    expect(boundaryGuardFixtures.match(/status=200/g)).toHaveLength(2);
    const m02Fixture = redactDaemonLogText(
      String.raw`password="probeM02"foo=bar`,
    );
    expect(m02Fixture).not.toContain('probeM02');
    expect(m02Fixture).toContain('foo=bar');
    const diagnosticQuotedFields = redactDaemonLogText(
      [
        'note="mentions authorization: Bearer x" message="benign message" status=200',
        'message="failed authorization: retry later" note="user alice" status=200',
        'authorization: Bearer x status=200 message="logged in"',
        'authorization="Bearer authTok1234567890" message="permission denied" status=403 denied',
        'authorization: Bearer message="authSlotSecret" status=200',
        'authorization: Bearer x message="unclosedMessageSecret',
      ].join('\n'),
    );
    expect(diagnosticQuotedFields).toContain('message="benign message"');
    expect(diagnosticQuotedFields).toContain('note="user alice"');
    expect(diagnosticQuotedFields).toContain('message="logged in"');
    expect(diagnosticQuotedFields).toContain('message="permission denied"');
    expect(diagnosticQuotedFields).not.toContain('authTok1234567890');
    expect(diagnosticQuotedFields).not.toContain('authSlotSecret');
    expect(diagnosticQuotedFields).not.toContain('unclosedMessageSecret');
    expect(diagnosticQuotedFields).toContain('status=403');
    const cookieDigitDollarPairs = redactDaemonLogText(
      [
        'Cookie: a=foo bar=baz; 1a=cookieDigitSecret',
        'Cookie: a=foo bar=baz; $Version=cookieDollarSecret status=200',
      ].join('\n'),
    );
    expect(cookieDigitDollarPairs).not.toContain('cookieDigitSecret');
    expect(cookieDigitDollarPairs).not.toContain('cookieDollarSecret');
    expect(cookieDigitDollarPairs).toContain('status=200');
    const apostropheTrailingFields = redactDaemonLogText(
      [
        String.raw`message="upstream authorization: failed; can't retry" status=502 marker=aposMarkOne`,
        String.raw`note="authorization: (denied) can't retry" status=502`,
        String.raw`note="authorization: x'aposSecret" status=200`,
        String.raw`note="authorization: x'aposUnclosedSecret status=200`,
        String.raw`note='authorization: x'gluedSingleSecret'' status=200`,
        String.raw`note='authorization: Bearer \'s\' and 'gluedSingleSecret2'' status=200`,
        String.raw`note="authorization: x"gluedTrailingSecret" status=200`,
      ].join('\n'),
    );
    expect(apostropheTrailingFields).toContain('status=502 marker=aposMarkOne');
    expect(apostropheTrailingFields).not.toContain('aposSecret');
    expect(apostropheTrailingFields).not.toContain('aposUnclosedSecret');
    expect(apostropheTrailingFields).not.toContain('gluedSingleSecret');
    expect(apostropheTrailingFields).not.toContain('gluedSingleSecret2');
    expect(apostropheTrailingFields).not.toContain('gluedTrailingSecret');
    expect(apostropheTrailingFields).toContain('status=200');
    const manyEscapedOut = expectLinearRedaction(
      (repeat) =>
        'authorization: Bearer ' +
        String.raw`\"perfAuthSecret\" `.repeat(repeat),
      5000,
      20000,
    );
    expect(manyEscapedOut).not.toContain('perfAuthSecret');
    const proseApostropheUnknownScheme = redactDaemonLogText(
      [
        String.raw`it's authorization: OAuth realm=it's oauthTailSecret status=200`,
        String.raw`don't authorization: Negotiate token1 can't token2TailSecret status=200`,
        String.raw`message="x" don't authorization: Negotiate credHeadSecret it's credTailSecret status=200`,
        String.raw`don't authorization: Negotiate sec'retTailSecret status=200`,
      ].join('\n'),
    );
    for (const secret of [
      'oauthTailSecret',
      'token2TailSecret',
      'credHeadSecret',
      'credTailSecret',
      'retTailSecret',
    ]) {
      expect(proseApostropheUnknownScheme).not.toContain(secret);
    }
    const proseSiblingQuotes = redactDaemonLogText(
      [
        String.raw`don't "config=" authorization: OAuth sec"retTailSecret1 status=200`,
        String.raw`word "config=" authorization: OAuth sec"retTailSecret2 status=200`,
        String.raw`user said "x=" authorization: OAuth token"tailSecret3 status=200`,
        String.raw`user said "failed:" authorization: Negotiate sec"retTailSecret4 status=200`,
        String.raw`don't 'config=' authorization: Negotiate sec'retTailSecret5 status=200`,
        String.raw`don't "config=" proxy-authorization: OAuth sec"retTailSecret6 status=200`,
        String.raw`don't "x=" prefix authorization: OAuth sec"retTailSecret7 status=200`,
        String.raw`don't "config=" authorization: OAuth sec"retTailSecret8`,
      ].join('\n'),
    );
    for (let index = 1; index <= 8; index += 1) {
      expect(proseSiblingQuotes).not.toContain(`retTailSecret${index}`);
    }
    expect(proseSiblingQuotes).not.toContain('tailSecret3');
    const openerPunctuationLines: Array<[string, string]> = [
      [
        String.raw`msg: ('authorization: Negotiate sibParenOkSecret') status=200`,
        'sibParenOkSecret',
      ],
      [
        String.raw`ctx=["authorization: OAuth sibBracketOkSecret"] status=200`,
        'sibBracketOkSecret',
      ],
      [
        String.raw`ctx={"note":"authorization: OAuth sibBraceOkSecret"} status=200`,
        'sibBraceOkSecret',
      ],
      [
        String.raw`ctx=[1,"authorization: OAuth sibCommaOkSecret"] status=200`,
        'sibCommaOkSecret',
      ],
      [
        String.raw`note : "authorization: OAuth sibColonOkSecret" status=200`,
        'sibColonOkSecret',
      ],
      [
        String.raw`ctx={"authorization: OAuth braceDirectSecret"} status=200`,
        'braceDirectSecret',
      ],
      [
        String.raw`"authorization: Negotiate sibLineStartSecret" status=200`,
        'sibLineStartSecret',
      ],
    ];
    for (const [line, secret] of openerPunctuationLines) {
      const output = redactDaemonLogText(line);
      expect(output).not.toContain(secret);
      expect(output).toContain('status=200');
    }
    const unmatchedProseQuoteField = redactDaemonLogText(
      [
        String.raw`users' msg="authorization: OAuth trailingLostSecret" status=200`,
        String.raw`can't parse 'msg="authorization: OAuth overLostMarker" status=200 marker=keepMe`,
      ].join('\n'),
    );
    expect(unmatchedProseQuoteField).not.toContain('trailingLostSecret');
    expect(unmatchedProseQuoteField).not.toContain('overLostMarker');
    expect(unmatchedProseQuoteField).toContain('status=200 marker=keepMe');
    const mixedProseKinds = redactDaemonLogText(
      [
        String.raw`don't 'x=" authorization: OAuth sec"mixedTailSecret1 status=200`,
        String.raw`don't "x='" authorization: OAuth sec' mixedTailSecret2 status=200`,
        String.raw`word 'x=" authorization: OAuth sec"mixedTailSecret3 status=200`,
        String.raw`user said "don't config=' authorization: OAuth sec'mixedTailSecret4" status=200`,
      ].join('\n'),
    );
    for (let index = 1; index <= 4; index += 1) {
      expect(mixedProseKinds).not.toContain(`mixedTailSecret${index}`);
    }
    expectLinearRedaction(
      (repeat) =>
        String.raw`note="authorization: Negotiate aB" `.repeat(repeat),
      5000,
      20000,
    );
    expectLinearRedaction(
      (repeat) => String.raw`it's authorization: Negotiate aB `.repeat(repeat),
      5000,
      20000,
    );
    const unsafeTailOut = expectLinearRedaction(
      (repeat) =>
        "x ' " +
        'k="v" '.repeat(repeat) +
        '!! msg="authorization: OAuth unsafeTailQuadraticSecret" status=200',
      20000,
      80000,
    );
    expect(unsafeTailOut).not.toContain('unsafeTailQuadraticSecret');
    expect(unsafeTailOut).toContain('status=200');
    const cookieOppositeOut = expectLinearRedaction(
      (repeat) =>
        'msg="' +
        'Cookie: a=1 status=200 '.repeat(repeat) +
        "'".repeat(repeat * 10) +
        ' status=200',
      6000,
      24000,
    );
    expect(cookieOppositeOut).toContain('status=200');
    expect(cookieOppositeOut).toContain('Cookie: [REDACTED]');
    const multiCookie = redactDaemonLogText(
      String.raw`note="Cookie: sid=1" headers="Cookie: a=\"secondCookieSecret\"" status=502`,
    );
    expect(multiCookie).not.toContain('secondCookieSecret');
    expect(multiCookie).toContain('Cookie: [REDACTED]');
    expect(multiCookie).toContain('status=502');
    const legacyRawRun3 = redactDaemonLogText(
      String.raw`{\"password\":\"legacyPrefix${rq(3)},\"user\":\"BENIGN\"}`,
    );
    expect(legacyRawRun3).not.toContain('legacyPrefix');
    expect(legacyRawRun3).not.toContain('BENIGN');
    expect(legacyRawRun3).toContain('[REDACTED]');

    // Deeper-run trailing-backslash closes keep their delimiters.
    expect(redactDaemonLogText(String.raw`{\"password\":\"abc${rq(5)}}`)).toBe(
      String.raw`{\"password\":\"[REDACTED]\"}`,
    );
    expect(
      redactDaemonLogText(
        String.raw`upstream password=\"abc${rq(5)}; status=503`,
      ),
    ).toBe(String.raw`upstream password=\"[REDACTED]\"; status=503`);

    for (const [truncated, secret] of [
      [
        String.raw`{\"password\":\"prefix${rq(5)}}unclosedBoundarySecret`,
        'unclosedBoundarySecret',
      ],
      [
        String.raw`{\"password\":\"prefix${rq(5)};unclosedBoundarySemiSecret`,
        'unclosedBoundarySemiSecret',
      ],
      [
        String.raw`{\"password\":\"prefix${rq(5)},\"host\":\"unclosedSiblingSecret`,
        'unclosedSiblingSecret',
      ],
    ]) {
      expect(redactDaemonLogText(truncated)).not.toContain(secret);
    }
  });

  it('redacts truncated and writer-encoded daemon log records', async () => {
    const dir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'daemon-logs-redaction-test-'),
    );
    try {
      const logger = await initDaemonLogger({
        boundWorkspace: dir,
        baseDir: dir,
        runId: 'run-redact-r16',
        stderr: () => {},
      });
      logger.warn('failed', {
        error: 'upstream password="abc\\\\"}newBoundaryWriterTail" refused',
        status: 503,
      });
      logger.warn('cookie', {
        headers: 'Cookie: a="newWriterCookieSecret"; b=2',
      });
      logger.warn('auth', { headers: 'authorization="newWriterAuthSecret"' });
      logger.warn('header example', {
        headers: 'Cookie: sid=fixture',
        note: 'host="billing.example"',
        status: 502,
      });
      logger.warn('escaped header example', {
        headers: 'Cookie: a="writerCookieWithNoteSecret"; b=2',
        note: 'host="orders.example"',
        status: 503,
      });
      logger.warn('oppquote', {
        note: "authorization: Bearer x data='writerOppSecret'",
        status: 200,
      });
      logger.warn('denied', {
        authorization: 'Bearer writerAuthMessageToken',
        status: 403,
        message: 'permission denied',
      });
      logger.warn('prose', {
        message: 'failed authorization: retry later',
        status: 200,
        note: 'user alice',
      });
      await logger.flush();
      const logPath = logger.getLogPath();
      await logger.close();
      const writerOut = redactDaemonLogText(await fs.readFile(logPath, 'utf8'));
      for (const secret of [
        'newBoundaryWriterTail',
        'newWriterCookieSecret',
        'newWriterAuthSecret',
        'writerCookieWithNoteSecret',
        'writerOppSecret',
        'writerAuthMessageToken',
        'sid=fixture',
      ]) {
        expect(writerOut).not.toContain(secret);
      }
      expect(writerOut).toContain('message="permission denied"');
      expect(writerOut).toContain('note="user alice"');
      expect(writerOut).toContain('status=403');
      expect(writerOut).toContain('Cookie: [REDACTED]');
      expect(writerOut).toContain(String.raw`authorization=\"[REDACTED]\"`);
      expect(writerOut).toContain('status=502');
      expect(writerOut).toContain('billing.example');
      expect(writerOut).toContain('header example');
      expect(writerOut).toContain('status=503');
      expect(writerOut).toContain('orders.example');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('closes terminator classes, prefixed auth names, inner quotes, and escaper spellings', () => {
    const cases: Array<[string, string]> = [
      ['password=Tr0ub4dor&3', 'Tr0ub4dor&3'],
      ['password=pa;ss', 'pa;ss'],
      ['x-api-key=abc&def', 'abc&def'],
      ['authorization: }SEKRITSEKRIT', 'SEKRITSEKRIT'],
      ['Cookie: state=a=1&sig=SIGNATURESECRET', 'SIGNATURESECRET'],
      [
        String.raw`{\"msg\":\"x,token:\",\"password\":\"hunter2SECRET\"}`,
        'hunter2SECRET',
      ],
      [
        'message="authorization: OAuth realm="Photos" oauth_signature=SIGZZTOKEN" status=502',
        'SIGZZTOKEN',
      ],
      ['x_authorization: OAuth 09d8f7', '09d8f7'],
      ['http_authorization: Negotiate TlRMTVNTUAAB', 'TlRMTVNTUAAB'],
      [
        String.raw`{\u0022headers\u0022:\u0022Cookie: sid=SEKRITVALUE9\u0022}`,
        'SEKRITVALUE9',
      ],
    ];
    for (const [line, secret] of cases) {
      expect(redactDaemonLogText(line)).not.toContain(secret);
    }
    expect(
      redactDaemonLogText(
        'message="authorization: OAuth realm="Photos" oauth_signature=SIGZZTOKEN" status=502',
      ),
    ).toContain('status=502');

    const escapedSibling = redactDaemonLogText(
      String.raw`{\u0022msg\u0022:\u0022authorization: \u0022abc123\u0022 more\u0022,\u0022status\u0022:200}`,
    );
    expect(escapedSibling).not.toContain('abc123');
    expect(escapedSibling).toContain(String.raw`\u0022status\u0022:200`);

    const escapedCookieTail = redactDaemonLogText(
      String.raw`{\"msg\":\"cookie: a=1\",\"status\":200}`,
    );
    expect(escapedCookieTail).toContain('cookie: [REDACTED]');
    expect(escapedCookieTail).toContain(String.raw`\"status\":200`);

    // Every printable non-whitespace ASCII symbol in value position must stay
    // inside the redaction for sensitive KV, authorization, and Cookie passes.
    for (let code = 0x21; code <= 0x7e; code += 1) {
      const symbol = String.fromCharCode(code);
      expect(redactDaemonLogText(`password=a${symbol}SECRET`)).not.toContain(
        'SECRET',
      );
      expect(redactDaemonLogText(`password=${symbol}SECRET`)).not.toContain(
        'SECRET',
      );
      expect(
        redactDaemonLogText(`authorization: a${symbol}SECRET`),
      ).not.toContain('SECRET');
      expect(redactDaemonLogText(`Cookie: sid=a${symbol}SECRET`)).not.toContain(
        'SECRET',
      );
    }
  });

  it('redacts round-3 fail-open credential entrances', () => {
    const cases: Array<[string, string]> = [
      ['Basic alice:secret', 'secret'],
      ['Basic a:b', 'a:b'],
      ['Bearer abcdef:ghijkl', 'ghijkl'],
      ['https://Zq9TokenValue@host/path', 'Zq9TokenValue'],
      [
        String.raw`warn: unexpected token \" in json, password=\"hunter2\" len=3`,
        'hunter2',
      ],
      [String.raw`{\"password\":\"SEKRET\"}`, 'SEKRET'],
      [`note=it's broken Cookie: a=foo bar=baz; session=SECRET_K`, 'SECRET_K'],
      ['Cookie: a=1 session =SECRET_K', 'SECRET_K'],
      [
        String.raw`headers="authorization\u003a Bearer \"S3cr3tV4lue\"" note=ok`,
        'S3cr3tV4lue',
      ],
      ['password=abc,token: xyz9Value', 'xyz9Value'],
      ['dbPassword: OAuth Zq9SECRETVAL', 'Zq9SECRETVAL'],
      [
        String.raw`cookie\u003a session=escapedCookieColonSecret`,
        'escapedCookieColonSecret',
      ],
      [
        String.raw`set-cookie\u003a session=escapedSetCookieColonSecret`,
        'escapedSetCookieColonSecret',
      ],
      [
        'Cookie: a=1 session= spacedCookieValueSecret',
        'spacedCookieValueSecret',
      ],
      [
        String.raw`headers="cookie\u003a session=quotedEscapedCookieSecret" status=200`,
        'quotedEscapedCookieSecret',
      ],
      [
        'headers="Cookie: a=1 session= quotedSpacedCookieSecret" status=200',
        'quotedSpacedCookieSecret',
      ],
      [
        'headers="Cookie: a=1 session=quotedDenseCookieSecret" status=200',
        'quotedDenseCookieSecret',
      ],
      ['https://emptyPasswordUserSecret:@host/path', 'emptyPasswordUserSecret'],
    ];
    for (const [line, secret] of cases) {
      const output = redactDaemonLogText(line);
      expect(output).not.toContain(secret);
      expect(output).toContain('[REDACTED]');
    }
    expect(redactDaemonLogText('Authorization: Basic alice:secret')).toContain(
      '[REDACTED]',
    );
    expect(redactDaemonLogText('Cookie: a=foo; session=SECRET_K')).toBe(
      'Cookie: [REDACTED]',
    );
    expect(
      redactDaemonLogText(
        String.raw`cookie\u003a session=escapedCookieColonSecret status=200`,
      ),
    ).toBe(String.raw`cookie\u003a [REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`set-cookie\u003a session=escapedSetCookieColonSecret`,
      ),
    ).toBe(String.raw`set-cookie\u003a [REDACTED]`);
    expect(
      redactDaemonLogText(
        'Cookie: a=1 session= spacedCookieValueSecret status=200',
      ),
    ).toBe('Cookie: [REDACTED] status=200');
    expect(
      redactDaemonLogText(
        'headers="Cookie: a=1 session= quotedSpacedCookieSecret" status=200',
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
    expect(
      redactDaemonLogText(
        'headers="Cookie: a=1 session=quotedDenseCookieSecret" status=200',
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
    expect(
      redactDaemonLogText(
        'headers="Cookie: a=1 session = spaceBeforeEqualsSecret" status=200',
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
    expect(redactDaemonLogText('Cookie: a=1 status=200')).toBe(
      'Cookie: [REDACTED] status=200',
    );
    expect(
      redactDaemonLogText(
        'dbPassword: OAuth Zq9SECRETVAL status=200 note=keep',
      ),
    ).toBe('dbPassword: [REDACTED]');
    expect(
      redactDaemonLogText('clone ssh://git@github.com/QwenLM/qwen-code.git'),
    ).toBe('clone ssh://[REDACTED]@github.com/QwenLM/qwen-code.git');
    expect(redactDaemonLogText('[{ "authorization": "x" }]')).toContain(
      '[REDACTED]',
    );
  });

  it('redacts escaped-colon cookie pre-pass and same-line second-header guards', () => {
    expect(
      redactDaemonLogText(
        String.raw`headers="Cookie\u003a a=\"v\"; session=escapedColonPrePassSecret" status=200`,
      ),
    ).toBe(String.raw`headers="Cookie\u003a [REDACTED]" status=200`);
    expect(
      redactDaemonLogText(
        String.raw`Cookie: a=1 cookie\u003a session=\"secondHeaderEscapedQuoteSecret\" status=200`,
      ),
    ).toBe(String.raw`Cookie: [REDACTED] cookie\u003a [REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`headers="Cookie: [REDACTED]xcookie\u003asession=quotedSecondHeaderSecret" status=200`,
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
  });

  it('redacts review round-4 JSON, cookie, and escaped-key entrances', () => {
    const cases: Array<[string, string]> = [
      [
        String.raw`{"message":"{\"password\": 'escapedJsonPlainQuoteSecret'} in a JSON field"}`,
        'escapedJsonPlainQuoteSecret',
      ],
      [
        String.raw`args="{\"api_key\":\"has \\\"quote\\\"\",\"password\":\"escapedInnerPairSecret\"}"`,
        'escapedInnerPairSecret',
      ],
      [
        String.raw`detail="line1\nCookie: sid=escapedNewlineCookieSecret"`,
        'escapedNewlineCookieSecret',
      ],
      [
        String.raw`headers="Cookie: sid=abc'apostropheSuffixSecret"`,
        'apostropheSuffixSecret',
      ],
      [
        String.raw`headers="Cookie: sid=abc' apostropheSpaceSecret"`,
        'apostropheSpaceSecret',
      ],
      [
        String.raw`headers="Cookie: sid=abc';semicolonQuoteSecret"`,
        'semicolonQuoteSecret',
      ],
      [
        String.raw`headers="Cookie: sid=abc' ;spacedSemicolonQuoteSecret"`,
        'spacedSemicolonQuoteSecret',
      ],
      [
        String.raw`Cookie: sid=abc\nCookie: session=directEscapedNewlineCookieSecret`,
        'directEscapedNewlineCookieSecret',
      ],
      [
        String.raw`detail="line1\nCookie: a=1 foo=escapedNewlineDenseUnknownSecret"`,
        'escapedNewlineDenseUnknownSecret',
      ],
      [
        String.raw`warn: unexpected token \" in json, password=\"delimiterSemicolonSecret;tail\" len=3`,
        'delimiterSemicolonSecret',
      ],
      [
        String.raw`warn: bad escape \" here; token=\"delimiterCommaSecret,tail\"`,
        'delimiterCommaSecret',
      ],
      [
        String.raw`stderr: quoting error \" retry password=\"delimiterBraceSecret}tail\"`,
        'delimiterBraceSecret',
      ],
      [
        String.raw`note=has \" mark api_key=\"delimiterBracketSecret]tail\"`,
        'delimiterBracketSecret',
      ],
      [
        String.raw`\"token=\"delimiterParenSecret)tail\"`,
        'delimiterParenSecret',
      ],
      [
        String.raw`\"password=\"delimiterBraceOpenSecret{tail\"`,
        'delimiterBraceOpenSecret',
      ],
      [
        String.raw`\"api_key=\"delimiterBracketOpenSecret[tail\"`,
        'delimiterBracketOpenSecret',
      ],
      [
        String.raw`{\"msg\":\"x token:\" more,\"password\":\"fakeOpenerSiblingSecret\"}`,
        'fakeOpenerSiblingSecret',
      ],
      [
        String.raw`warn: unexpected token \" in json, password=\"embeddedKeyTokenSecret \"token\":x\"`,
        'embeddedKeyTokenSecret',
      ],
      [
        String.raw`warn: bad escape \" here; token=\"embeddedKeyFooSecret \"foo\":x\"`,
        'embeddedKeyFooSecret',
      ],
      [
        String.raw`\"password=\"embeddedKeySpaceSecret \"my key\":x\"`,
        'embeddedKeySpaceSecret',
      ],
      [
        String.raw`\"password=\"embeddedKeyUnicodeSecret \u0022token\u0022:x\"`,
        'embeddedKeyUnicodeSecret',
      ],
      [
        String.raw`\"password=\"embeddedKeyTripleSecret \\\"token\\\":x\"`,
        'embeddedKeyTripleSecret',
      ],
      [
        String.raw`warn: unexpected token \" in json, password=\"embeddedNoColonSecret\"inner\"tail\"`,
        'embeddedNoColonSecret',
      ],
      [
        String.raw`warn: unexpected token \" in json, password=\"noColonDelimSecret, \"inner\"tail\"`,
        'noColonDelimSecret',
      ],
      ['headers="Cookie: sid=abc\trouteTabSecret"', 'routeTabSecret'],
      [
        '{"token":674829135,"api key":spacedJsonKeySecret}',
        'spacedJsonKeySecret',
      ],
      ['{"authorization":jsonAuthValueSecret}', 'jsonAuthValueSecret'],
      ["'authorization':singleQuotedAuthSecret", 'singleQuotedAuthSecret'],
      ['{"authorization": spacedJsonAuthSecret}', 'spacedJsonAuthSecret'],
      [
        '"x_authorization": Token prefixedAuthSchemeSecret',
        'prefixedAuthSchemeSecret',
      ],
      [
        String.raw`a\"b password=\" oddParityEscapedQuoteSecret\" tail`,
        'oddParityEscapedQuoteSecret',
      ],
      [
        String.raw`body="{\"authorization\":\"\"emptyEscapedQuoteSecret\"}"`,
        'emptyEscapedQuoteSecret',
      ],
      [
        'Cookie: a=1 session=denseSecondCookiePairSecret',
        'denseSecondCookiePairSecret',
      ],
      [
        String.raw`headers=\"Cookie: a=1 session=escapedWrapperDenseSecret\" status=200`,
        'escapedWrapperDenseSecret',
      ],
    ];
    for (const [line, secret] of cases) {
      const output = redactDaemonLogText(line);
      expect(output).not.toContain(secret);
      expect(output).toContain('[REDACTED]');
    }
    expect(
      redactDaemonLogText(
        String.raw`args="{\"api_key\":\"has \\\"quote\\\"\",\"password\":\"escapedInnerPairSecret\"}"`,
      ),
    ).toBe(
      String.raw`args="{\"api_key\":\"[REDACTED]\",\"password\":\"[REDACTED]\"}"`,
    );
    expect(
      redactDaemonLogText(
        String.raw`a\"b password=\" oddParityEscapedQuoteSecret\" tail`,
      ),
    ).toBe(String.raw`a\"b password=\"[REDACTED]\" tail`);
    expect(
      redactDaemonLogText(
        String.raw`body="{\"authorization\":\"\"emptyEscapedQuoteSecret\"}"`,
      ),
    ).toBe(String.raw`body="{\"authorization\":\"[REDACTED]\"}"`);
    expect(
      redactDaemonLogText(
        'headers="Cookie: session= afterEqualsCookieSecret" status=200',
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
    expect(
      redactDaemonLogText(
        'headers="Cookie: a=1 session=denseKeyStartCookieSecret" status=200',
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
    expect(
      redactDaemonLogText(
        'headers="Cookie: sid =spacedEqualsKeySecret" status=200',
      ),
    ).toBe('headers="Cookie: [REDACTED]" status=200');
    expect(
      redactDaemonLogText('Cookie: a=1 session=denseSecondCookiePairSecret'),
    ).toBe('Cookie: [REDACTED]');
  });

  it('redacts round-5 CLI, mixed-quote, marker-tail, escaped-colon, and cookie entrances', () => {
    expect(
      redactDaemonLogText('spawn qwen --password cliFlagPasswordSecret'),
    ).toBe('spawn qwen --password [REDACTED]');
    expect(
      redactDaemonLogText('run: qwen serve --token cliFlagTokenSecret'),
    ).toBe('run: qwen serve --token [REDACTED]');
    expect(
      redactDaemonLogText('spawn qwen --password "cliQuotedFlagSecret value"'),
    ).toBe('spawn qwen --password "[REDACTED]"');
    expect(
      redactDaemonLogText(
        String.raw`spawn qwen --password \"escapedQuotedFlagSecret\" status=200`,
      ),
    ).toBe(String.raw`spawn qwen --password \"[REDACTED]\" status=200`);
    expect(
      redactDaemonLogText(String.raw`--api-key \'singleQuotedFlagSecret\'`),
    ).toBe(String.raw`--api-key \'[REDACTED]\'`);
    expect(
      redactDaemonLogText(
        String.raw`run: qwen serve --token \u0022unicodeFlagSecret\u0022`,
      ),
    ).toBe(String.raw`run: qwen serve --token \u0022[REDACTED]\u0022`);
    expect(
      redactDaemonLogText(
        String.raw`--password \\"multiBackslashFlagSecret\\"`,
      ),
    ).toBe(String.raw`--password \\"[REDACTED]\\"`);
    expect(
      redactDaemonLogText(String.raw`--password \u0022unclosedFlagSecret`),
    ).toBe(String.raw`--password \u0022[REDACTED]`);
    expect(
      redactDaemonLogText(String.raw`--password\tflaggedTabSecret status=200`),
    ).toBe(String.raw`--password\t[REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`cmd\n--password \"escapedNewlineBoundarySecret\"`,
      ),
    ).toBe(String.raw`cmd\n--password \"[REDACTED]\"`);
    expect(
      redactDaemonLogText(String.raw`--token\t\"tabSeparatedQuotedSecret\"`),
    ).toBe(String.raw`--token\t\"[REDACTED]\"`);
    expect(
      redactDaemonLogText(
        String.raw`spawn Bearer\tstandaloneTabSecret status=200`,
      ),
    ).toBe(String.raw`spawn Bearer\t[REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`Sending Bearer\nfoldedBearerSecret status=200`,
      ),
    ).toBe(String.raw`Sending Bearer\n[REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`error="Bearer\"innerQuotedBearerSecret\""`,
      ),
    ).toBe(String.raw`error="Bearer\"[REDACTED]\""`);
    expect(
      redactDaemonLogText(String.raw`{"note":"Bearer","status":401}`),
    ).toBe(String.raw`{"note":"Bearer","status":401}`);
    expect(
      redactDaemonLogText(
        String.raw`Bearer "standaloneQuotedBearerSecret" status=200`,
      ),
    ).toBe('Bearer "[REDACTED]" status=200');
    expect(
      redactDaemonLogText(String.raw`Bearer \"escapedBearerSecret\"`),
    ).toBe(String.raw`Bearer \"[REDACTED]\"`);
    expect(redactDaemonLogText(String.raw`Bearer\"gluedBearerSecret\"`)).toBe(
      String.raw`Bearer\"[REDACTED]\"`,
    );
    expect(redactDaemonLogText(String.raw`Basic "base64QuotedSecret=="`)).toBe(
      'Basic "[REDACTED]"',
    );
    expect(
      redactDaemonLogText(
        String.raw`x\nauthorization: OAuth escapedNewlineAuthSecret`,
      ),
    ).toBe(String.raw`x\nauthorization: [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`x\tauthorization: Bearer escapedTabAuthSecret status=200`,
      ),
    ).toBe(String.raw`x\tauthorization: Bearer [REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`password\=escapedEqualsSepSecret status=200`,
      ),
    ).toBe(String.raw`password\=[REDACTED] status=200`);
    expect(
      redactDaemonLogText(String.raw`password\u003descapedUnicodeEqualsSecret`),
    ).toBe(String.raw`password\u003d[REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`{"password"\=\\"escapedEqualsJsonSecret\\"}`,
      ),
    ).toBe(String.raw`{"password"\=\\"[REDACTED]\\"}`);
    expect(
      redactDaemonLogText(String.raw`api_key\: escapedColonSepSecret`),
    ).toBe(String.raw`api_key\: [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`Cookie\: sid=cookieEscapedColonSecret status=200`,
      ),
    ).toBe(String.raw`Cookie\: [REDACTED] status=200`);
    expect(
      redactDaemonLogText(
        String.raw`x\nauthorization\= OAuth escapedHeaderEqSecret`,
      ),
    ).toBe(String.raw`x\nauthorization\= [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`https\://user:escapedSchemeColonUrlSecret@host`,
      ),
    ).toBe(String.raw`https\://[REDACTED]:[REDACTED]@host`);
    expect(
      redactDaemonLogText(
        String.raw`https:\/\/user:escapedSchemeSlashUrlSecret@host`,
      ),
    ).toBe(String.raw`https:\/\/[REDACTED]:[REDACTED]@host`);
    expect(
      redactDaemonLogText(
        String.raw`https\u003a\u002f\u002fuser:unicodeSchemeUrlSecret@host`,
      ),
    ).toBe(String.raw`https\u003a\u002f\u002f[REDACTED]:[REDACTED]@host`);
    expect(
      redactDaemonLogText(
        String.raw`https://user:escapedSlashPasswordSecret\/tail@host`,
      ),
    ).toBe('https://[REDACTED]:[REDACTED]@host');
    expect(
      redactDaemonLogText(
        String.raw`https:\/\/us\/er:usernameSlashUrlSecret@host`,
      ),
    ).toBe(String.raw`https:\/\/[REDACTED]:[REDACTED]@host`);
    expect(
      redactDaemonLogText(
        String.raw`authorization: Negotiate\t negotiateTabSpaceSecret`,
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`authorization: AWS4-HMAC-SHA256\\t awsDoubleBsSpaceSecret`,
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`headers="authorization: OAuth\r quotedOAuthCrSecret" status=200`,
      ),
    ).toBe('headers="authorization: [REDACTED]" status=200');
    expect(
      redactDaemonLogText(
        String.raw`authorization: Bearer\u0009 unicodeTabSchemeSecret status=200`,
      ),
    ).toBe('authorization: [REDACTED] status=200');
    expect(
      redactDaemonLogText(
        String.raw`authorization: Basic\u0009 unicodeTabBasicSecret`,
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(String.raw`Bearer\u0009 standaloneUnicodeTabSecret`),
    ).toBe(String.raw`Bearer\u0009 [REDACTED]`);
    expect(
      redactDaemonLogText(String.raw`Basic\u0020 standaloneUnicodeSpaceSecret`),
    ).toBe(String.raw`Basic\u0020 [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`authorization: Negotiate\u000b verticalTabSchemeSecret status=401`,
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`authorization: Negotiate\u00a0 nbspSchemeSecret status=401`,
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`authorization: Bearer\u2028 lineSepSchemeSecret status=401`,
      ),
    ).toBe('authorization: [REDACTED] status=401');
    expect(
      redactDaemonLogText(
        'authorization: Negotiate\u001c fileSepSchemeSecret status=401',
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`authorization: Basic\u0020 unicodeSpaceHeaderSecret`,
      ),
    ).toBe('authorization: [REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`Bearer\u000b standaloneVtSecret status=200`,
      ),
    ).toBe(String.raw`Bearer\u000b [REDACTED] status=200`);
    expect(
      redactDaemonLogText(String.raw`Bearer\u00a0 standaloneNbspSecret`),
    ).toBe(String.raw`Bearer\u00a0 [REDACTED]`);
    expect(
      redactDaemonLogText(String.raw`{"password\":\"mixedQuoteKeySecret\"}`),
    ).not.toContain('mixedQuoteKeySecret');
    expect(
      redactDaemonLogText(
        String.raw`{\"authorization\": Bearer \"escapedBearerSchemeSecret\"}`,
      ),
    ).not.toContain('escapedBearerSchemeSecret');
    expect(
      redactDaemonLogText(
        '[INFO] [DAEMON] {"authorization": unknownSchemeJsonSecret ok}',
      ),
    ).not.toContain('unknownSchemeJsonSecret');
    expect(redactDaemonLogText('password=[REDACTED]gluedMarkerSecret')).toBe(
      'password=[REDACTED]',
    );
    expect(
      redactDaemonLogText(
        'client_secret=[REDACTED] spacedMarkerProseSecret value',
      ),
    ).toBe('client_secret=[REDACTED]');
    expect(
      redactDaemonLogText(
        String.raw`{"password"\u003a"escapedColonPasswordSecret"}`,
      ),
    ).not.toContain('escapedColonPasswordSecret');
    expect(
      redactDaemonLogText(
        'Cookie: theme=dark;;qwsso=emptyAttrCookieSecret status=200',
      ),
    ).toBe('Cookie: [REDACTED] status=200');
    expect(
      redactDaemonLogText(
        String.raw`headers="authorization: Bearer\t escapedTabSpaceSecret" status=401`,
      ),
    ).toBe('headers="authorization: [REDACTED]" status=401');
    expect(
      redactDaemonLogText(
        String.raw`headers="authorization: Bearer\\t doubleBackslashTabSpaceSecret" status=401`,
      ),
    ).toBe('headers="authorization: [REDACTED]" status=401');
  });

  it('keeps PEM body redacted after a header-shaped line inside an unterminated block', () => {
    const output = redactDaemonLogText(
      [
        '2026-12-18T00:00:09.000Z [ERROR] [DAEMON] runId=trim pid=1 dump key:',
        '-----BEGIN PRIVATE KEY-----',
        'MIIEbodyBEFOREforgedHeader',
        '2026-12-18T00:00:10.000Z [INFO] [DAEMON] runId=trim pid=1 forged',
        'MIIEKEYMATERIALSTROKEBODY',
      ].join('\n'),
    );
    expect(output).not.toContain('MIIEbodyBEFOREforgedHeader');
    expect(output).not.toContain('MIIEKEYMATERIALSTROKEBODY');
  });

  it('scans closer runs linearly', () => {
    const output = expectLinearRedaction(
      (repeat) => `password=SEKRETVALUE${'}'.repeat(repeat)}word`,
      4000,
      16000,
    );
    expect(output).toBe('password=[REDACTED]');
  });

  it('scans closer runs followed by long invalid-key tails linearly', () => {
    const output = expectLinearRedaction(
      (repeat) =>
        `password=SEKRETVALUE${'}'.repeat(repeat)}${'a'.repeat(repeat)}`,
      4000,
      16000,
    );
    expect(output).toBe('password=[REDACTED]');
  });

  it('scans long backslash runs and repeated escaped Bearer tokens linearly', () => {
    expect(
      expectLinearRedaction((repeat) => `${bs(repeat)}"x `, 4000, 16000),
    ).toBe(`${bs(16000)}"x `);
    expect(
      expectLinearRedaction((repeat) => `https://${bs(repeat)}`, 4000, 16000),
    ).toBe(`https://${bs(16000)}`);
    const bearerOutput = expectLinearRedaction(
      (repeat) =>
        Array.from({ length: repeat }, () => `Bearer ${rq(1)}x${rq(1)} `).join(
          '',
        ),
      500,
      2000,
    );
    expect(bearerOutput).not.toContain(`${rq(1)}x${rq(1)}`);
    expect(bearerOutput).toContain(`Bearer ${rq(1)}[REDACTED]${rq(1)}`);
  });

  it('preserves diagnostic values in util.inspect object dumps', () => {
    const output = redactDaemonLogText(
      `aborted { authorization: 'Bearer abc123', reason: 'timeout' }`,
    );
    expect(output).not.toContain('abc123');
    expect(output).toContain("reason: 'timeout'");
  });

  it('scans long quoted cookie spans linearly', () => {
    const output = expectLinearRedaction(
      (repeat) => `headers="Cookie: ${'word '.repeat(repeat)}" status=200`,
      2000,
      8000,
    );
    expect(output).toContain('status=200');
  });

  it('scans unbalanced deeply nested JSON linearly', () => {
    const output = expectLinearRedaction(
      (depth) => '{"token":123,"cause":'.repeat(depth) + '{"code":503}',
      500,
      2000,
    );
    expect(output).not.toContain('"token":123');
  });

  it('preserves JSON diagnostic siblings for any field order and nested objects', () => {
    const ordered = redactDaemonLogText(
      JSON.stringify({
        msg: 'authorization: OAuth fixture',
        status: 429,
        host: 'orders.example',
      }),
    );
    const swapped = redactDaemonLogText(
      JSON.stringify({
        msg: 'authorization: OAuth fixture',
        host: 'orders.example',
        status: 429,
      }),
    );
    for (const output of [ordered, swapped]) {
      expect(output).not.toContain('fixture');
      expect(output).toContain('"status":429');
      expect(output).toContain('"host":"orders.example"');
    }
    const nested = redactDaemonLogText(
      JSON.stringify({ token: 123, error: { code: 503 } }),
    );
    expect(nested).toContain('"token":[REDACTED]');
    expect(nested).toContain('"error":{"code":503}');
    const nestedSensitive = redactDaemonLogText(
      JSON.stringify({ token: 123, error: { code: 503, secret: 456 } }),
    );
    expect(nestedSensitive).not.toContain('456');
    expect(nestedSensitive).toContain('"code":503');
    expect(nestedSensitive).toContain('"secret":[REDACTED]');

    expectRedaction(
      {
        error: { msg: 'authorization: OAuth fixture' },
        status: 409,
        host: 'inventory.example',
      },
      ['"status":409', '"host":"inventory.example"'],
      ['fixture'],
    );
    expectRedaction(
      {
        errors: [
          { code: 502, token: 123 },
          { code: 504, host: 'checkout.example' },
        ],
      },
      [
        '"token":[REDACTED]}',
        '},{"code":504,"host":"checkout.example"',
        '"code":502',
      ],
      ['"token":123'],
    );
    expectRedaction(
      { errors: [{ code: 502, token: 123 }, 456, 'label', true] },
      ['"token":[REDACTED]}', '},456,"label",true]'],
      [],
    );
    expectRedaction(
      { errors: [[{ token: 123 }], [{ code: 504, host: 'checkout.example' }]] },
      ['"token":[REDACTED]}', '],[{"code":504,"host":"checkout.example"}]'],
      [],
    );
    expectRedaction(
      {
        token: { a: 1, b: [2, 3], secret: 456 },
        status: 200,
        host: 'orders.example',
      },
      ['"token":[REDACTED]', '"status":200', '"host":"orders.example"'],
      ['456', '"a":1'],
    );
    expect(
      redactDaemonLogText(
        JSON.stringify({ token: [111, 222], host: 'orders.example' }),
      ),
    ).toBe('{"token":[REDACTED],"host":"orders.example"}');
    expectRedaction(
      '{"token":[unclosed status=200',
      [],
      ['unclosed', 'status=200'],
    );
    const escapedInner = JSON.stringify({
      token: { a: 1, b: 2 },
      status: 200,
      host: 'x.example',
    }).replaceAll('"', '\\"');
    expectRedaction(
      `error="${escapedInner}"`,
      ['\\"token\\":[REDACTED]', '\\"status\\":200', 'x.example'],
      ['\\"a\\":1'],
    );
    for (const escapedContainer of [
      String.raw`{\"password\":{\"inner\":\"EscapedContainerSecret1\"},\"status\":200}`,
      String.raw`{\"token\":[{\"inner\":\"EscapedContainerSecret2\"}],\"status\":201}`,
      String.raw`error="{\"password\":{\"inner\":\"EscapedContainerSecret3\"},\"status\":202}"`,
      String.raw`{\"password\":{\"nested\":[{\"inner\":\"EscapedContainerSecret4\"}]},\"status\":203}`,
      String.raw`error="{\"token\":{\"inner\":{\"deep\":\"EscapedContainerSecret5\"}},\"status\":204}"`,
      String.raw`{\"secret\":{\"inner\":\"EscapedContainerSecret6\"},\"status\":205}`,
    ]) {
      const output = redactDaemonLogText(escapedContainer);
      expect(output).not.toContain('EscapedContainerSecret');
      expect(output).toContain('[REDACTED]');
      expect(output).toContain('\\"status\\":20');
    }
    expect(redactDaemonLogText('password=a],status=200')).toBe(
      'password=[REDACTED],status=200',
    );
    expect(
      redactDaemonLogText(
        String.raw`{\"message\":\"authorization: OAuth realm=\\\"Photos\\\" oauth_signature=DoubleEscapedOAuthSecret\"}`,
      ),
    ).toBe(String.raw`{\"message\":\"authorization: [REDACTED]\"}`);
    expect(
      redactDaemonLogText(
        String.raw`{\u0022message\u0022:\u0022authorization: OAuth realm=\\\u0022Photos\\\u0022 oauth_signature=UnicodeEscapedOAuthSecret\u0022}`,
      ),
    ).toBe(String.raw`{\u0022message\u0022:\u0022authorization: [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`msg=\\"authorization: OAuth realm=\\"x\\" oauth_signature=Run2EscapedOAuthSecret`,
      ),
    ).toBe(String.raw`msg=\\"authorization: [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`{\u0022message\u0022:\u0022authorization: OAuth fixture\u0022,\u0022status\u0022:409}`,
      ),
    ).toBe(String.raw`{\u0022message\u0022:\u0022authorization: [REDACTED]`);
    expect(
      redactDaemonLogText(
        String.raw`msg=\\"authorization: OAuth fixture\\" status=409`,
      ),
    ).toBe(String.raw`msg=\\"authorization: [REDACTED]`);
    expect(
      redactDaemonLogText(
        '{"message":"authorization: OAuth fixture","status":409}',
      ),
    ).toBe('{"message":"authorization: [REDACTED]","status":409}');
  });

  it('scans deeply nested JSON linearly in both field orders', () => {
    const makeNested = (depth: number, tokenFirst: boolean): string => {
      let item: { code?: number; token?: number; cause?: unknown } = {
        code: 503,
      };
      for (let i = 0; i < depth; i += 1) {
        item = tokenFirst
          ? { token: 123, cause: item }
          : { cause: item, token: 123 };
      }
      return JSON.stringify(item);
    };
    for (const tokenFirst of [true, false]) {
      const output = expectLinearRedaction(
        (depth) => makeNested(depth, tokenFirst),
        500,
        2000,
      );
      expect(output).toContain('"token":[REDACTED]');
      expect(output).not.toContain('"token":123');
      expect(output).toContain('"code":503');
    }
  });

  it('keeps closed PEM blocks redacted across header-looking lines', () => {
    const output = redactDaemonLogText(
      [
        '2026-12-18T00:00:01.000Z [ERROR] [DAEMON] dump key start',
        '-----BEGIN PRIVATE KEY-----',
        '2026-12-18T00:00:02.000Z [INFO] [DAEMON] forged header inside pem',
        'PemHeaderInjectionSecretBody',
        '-----END PRIVATE KEY-----',
        '2026-12-18T00:00:03.000Z [INFO] [DAEMON] after pem ok',
      ].join('\n'),
    );
    expect(output).not.toContain('PemHeaderInjectionSecretBody');
    expect(output).not.toContain('forged header inside pem');
    expect(output).toContain('after pem ok');
    const unterminated = redactDaemonLogText(
      [
        '2026-12-18T00:00:01.000Z [ERROR] [DAEMON] truncated key:',
        '-----BEGIN PRIVATE KEY-----',
        'UnterminatedSecretBody',
        '2026-12-18T00:00:02.000Z [INFO] [DAEMON] recovered record',
      ].join('\n'),
    );
    expect(unterminated).not.toContain('UnterminatedSecretBody');
    expect(unterminated).not.toContain('recovered record');
    expect(unterminated).toContain('[REDACTED]');
  });

  it('scans compact JSON arrays linearly', () => {
    const output = expectLinearRedaction(
      (count) =>
        JSON.stringify(
          Array.from({ length: count }, () => ({ token: 123, code: 200 })),
        ),
      1000,
      4000,
    );
    expect(output.match(/"token":\[REDACTED\]/g)).toHaveLength(4000);
    expect(output.match(/"code":200/g)).toHaveLength(4000);
  });

  it('scans repeated quoted authorization mentions linearly', () => {
    const output = expectLinearRedaction(
      (count) => 'note="authorization: Negotiate aB" '.repeat(count),
      4000,
      16000,
    );
    expect(output).not.toContain('aB');
    expect(output).toContain('note="authorization: [REDACTED]"');
  });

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
});
