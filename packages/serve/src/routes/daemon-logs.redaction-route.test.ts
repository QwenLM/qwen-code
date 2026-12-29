/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DaemonLogsResponse } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactDaemonLogText } from './daemon-logs.js';
import {
  createDaemonLogsRouteHarness,
  makeTestDaemonLogger,
} from './daemon-logs.test-helpers.js';

describe('daemon log route redaction matrix', () => {
  const harness = createDaemonLogsRouteHarness();
  const { startApp, makeTempDir } = harness;

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.cleanup();
  });

  it('redacts credentials before search filtering and preserves non-sensitive log fields', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'secrets.log');
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const secretLines = [
      `2026-12-18T00:00:01.000Z [INFO] [DAEMON] runId=s1 pid=9 port=4170 Authorization: Bearer superSecretBearer123456`,
      `2026-12-18T00:00:02.000Z [WARN] [DAEMON] runId=s1 pid=9 port=4170 api_key=myApiKey999 token=rt_secret_val password=hunter2 secret=top_secret_val Cookie: sid=sid_98765; secondary=second_cookie_val status=200`,
      `2026-12-18T00:00:03.000Z [ERROR] [DAEMON] runId=s1 pid=9 port=4170 payload={"client_secret":"jsonSecretVal","x-api-key":"hdrKeyVal"} sk-proj-AbCdEfGhIjKlMnOpQrSt ghp_1234567890abcdefghij123456 AKIAIOSFODNN7EXAMPLE ${jwt} https://alice:myPass99@example.com/path`,
      `2026-12-18T00:00:04.000Z [INFO] [DAEMON] runId=s1 pid=9 port=4170 route=/daemon/status tokens=1500 max_tokens=4096 durationMs=12 ok`,
    ];
    await fs.writeFile(logPath, `${secretLines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    for (const leaked of [
      'superSecretBearer123456',
      'myApiKey999',
      'rt_secret_val',
      'hunter2',
      'top_secret_val',
      'sid_98765',
      'second_cookie_val',
      'jsonSecretVal',
      'hdrKeyVal',
      'sk-proj-AbCdEfGhIjKlMnOpQrSt',
      'ghp_1234567890abcdefghij123456',
      'AKIAIOSFODNN7EXAMPLE',
      jwt,
      'myPass99',
    ]) {
      expect(combined).not.toContain(leaked);
    }

    // Non-sensitive fields remain untouched, including trailing fields after Cookie headers
    expect(body.entries[1]?.raw).toContain('status=200');
    const normalEntry = body.entries[3]!;
    expect(normalEntry.raw).toContain('route=/daemon/status');
    expect(normalEntry.raw).toContain('tokens=1500');
    expect(normalEntry.raw).toContain('max_tokens=4096');
    expect(normalEntry.raw).toContain('durationMs=12 ok');

    // Secret values cannot be probed via ?search= because redaction runs first
    const probeRes = await fetch(
      `${url}/daemon/logs?search=superSecretBearer123456`,
    );
    const probeBody = (await probeRes.json()) as DaemonLogsResponse;
    expect(probeBody.returnedCount).toBe(0);
  });

  it('redacts escaped JSON secrets, non-HTTP URI passwords, AWS secret keys, quoted cookies, Digest headers, and multiline PEM private keys', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'edge-secrets.log');
    const lines = [
      '2026-12-18T00:00:01.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 payload={"password":"p\\"ssw0rdSecret","authorization":"Bearer tok\\"tailSecret"}',
      '2026-12-18T00:00:02.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 db=postgres://admin:s3cretPassPg@db.internal:5432/app mysql://root:mysqlUniqPw@localhost/db redis://:redisOnlyPass@cache:6379',
      '2026-12-18T00:00:03.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY aws_secret_access_key=lowerAwsSecretKeyVal secretAccessKey="camelAwsSecretVal"',
      '2026-12-18T00:00:04.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 Cookie: a=1; b="quoted secret val" status=200',
      '2026-12-18T00:00:05.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 Authorization: Digest username="u", response="deadbeefDigestSecret"',
      '2026-12-18T00:00:06.000Z [ERROR] [DAEMON] runId=e1 pid=9 port=4170 key dump:',
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7PemSecretBodyLine1',
      'SecondPemSecretBodyLine2',
      '-----END PRIVATE KEY-----',
      '2026-12-18T00:00:07.000Z [INFO] [DAEMON] runId=e1 pid=9 port=4170 post-pem benign record ok',
      '2026-12-18T00:00:08.000Z [ERROR] [DAEMON] runId=e1 pid=9 port=4170 unterminated key:',
      '-----BEGIN RSA PRIVATE KEY-----',
      'UnterminatedPemSecretLine',
      '2026-12-18T00:00:09.000Z [INFO] [DAEMON] runId=e1 pid=9 port=4170 recovered after unterminated pem',
      '2026-12-18T00:00:10.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 truncated={"password":"unclosedJsonSecret999',
      '2026-12-18T00:00:11.000Z [WARN] [DAEMON] runId=e1 pid=9 port=4170 Cookie: sid="unclosedCookieSecret888',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    for (const leaked of [
      'ssw0rdSecret',
      'tailSecret',
      's3cretPassPg',
      'mysqlUniqPw',
      'redisOnlyPass',
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'lowerAwsSecretKeyVal',
      'camelAwsSecretVal',
      'quoted secret val',
      'deadbeefDigestSecret',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7PemSecretBodyLine1',
      'SecondPemSecretBodyLine2',
      'UnterminatedPemSecretLine',
      'unclosedJsonSecret999',
      'unclosedCookieSecret888',
    ]) {
      expect(combined).not.toContain(leaked);
    }

    // Trailing non-sensitive fields and subsequent records remain intact
    expect(body.entries[3]?.raw).toContain('status=200');
    expect(body.entries[5]?.raw).toContain('-----BEGIN PRIVATE KEY-----');
    expect(body.entries[5]?.raw).toContain('-----END PRIVATE KEY-----');
    expect(body.entries[6]?.raw).toContain('post-pem benign record ok');
    expect(body.entries[8]?.raw).toBe(
      '2026-12-18T00:00:09.000Z [INFO] [DAEMON] [REDACTED]',
    );

    // Search anti-probe must return 0 for every edge secret shape
    for (const probe of [
      'ssw0rdSecret',
      's3cretPassPg',
      'wJalrXUtnFEMI',
      'quoted secret val',
      'deadbeefDigestSecret',
      'PemSecretBodyLine1',
    ]) {
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(probe)}`,
      );
      const probeBody = (await probeRes.json()) as DaemonLogsResponse;
      expect(probeBody.returnedCount).toBe(0);
    }

    // Direct multi-line call to redactDaemonLogText also redacts PEM bodies
    const directPem = redactDaemonLogText(
      '-----BEGIN PRIVATE KEY-----\nDirectPemSecretLine\n-----END PRIVATE KEY-----',
    );
    expect(directPem).not.toContain('DirectPemSecretLine');
    expect(directPem).toContain('[REDACTED]');
  });

  it('redacts URL userinfo with embedded @ and Cookie values after space-after-equals', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'userinfo-cookie-space.log');
    const lines = [
      '2026-12-18T00:00:01.000Z [WARN] [DAEMON] db=postgres://appuser:PgAtSecretA1b2@ssw0rdZ9@db.internal:5432/prod',
      '2026-12-18T00:00:02.000Z [WARN] [DAEMON] uri=https://user@corp:S3cr3tAtHostSecret9@example.com path=/x',
      '2026-12-18T00:00:03.000Z [WARN] [DAEMON] Cookie: session= sessCookieSecretAaBb12 status=200',
      '2026-12-18T00:00:04.000Z [WARN] [DAEMON] Set-Cookie: sid= setCookieSecretCcDd34; Path=/; HttpOnly',
      '2026-12-18T00:00:05.000Z [WARN] [DAEMON] headers="Cookie: session= quotedCookieSecretEeFf56" status=503',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');
    for (const secret of [
      'PgAtSecretA1b2',
      'ssw0rdZ9',
      'user@corp',
      'S3cr3tAtHostSecret9',
      'sessCookieSecretAaBb12',
      'setCookieSecretCcDd34',
      'quotedCookieSecretEeFf56',
    ]) {
      expect(combined).not.toContain(secret);
      const probe = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
    expect(body.entries[0]?.raw).toContain(
      'postgres://[REDACTED]:[REDACTED]@db.internal:5432/prod',
    );
    expect(body.entries[1]?.raw).toContain(
      'https://[REDACTED]:[REDACTED]@example.com path=/x',
    );
    expect(body.entries[2]?.raw).toContain('Cookie: [REDACTED] status=200');
    expect(body.entries[3]?.raw).toContain('Set-Cookie: [REDACTED]');
    expect(body.entries[4]?.raw).toContain(
      'headers="Cookie: [REDACTED]" status=503',
    );
  });

  it('redacts escaped-colon and whitespace-separated Cookie header pairs', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'cookie-colon-space.log');
    const lines = [
      String.raw`2026-12-18T00:00:01.000Z [WARN] [DAEMON] cookie\u003a session=routeCookieColonSecret status=200`,
      String.raw`2026-12-18T00:00:02.000Z [WARN] [DAEMON] set-cookie\u003a session=routeSetCookieColonSecret status=200`,
      '2026-12-18T00:00:03.000Z [WARN] [DAEMON] Cookie: a=1 session= routeCookieSpacedSecret status=200',
      '2026-12-18T00:00:04.000Z [WARN] [DAEMON] Cookie: a=1 status=200',
      '2026-12-18T00:00:05.000Z [WARN] [DAEMON] headers="Cookie: a=1 session= routeQuotedSpacedCookieSecret" status=200',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');
    for (const secret of [
      'routeCookieColonSecret',
      'routeSetCookieColonSecret',
      'routeCookieSpacedSecret',
      'routeQuotedSpacedCookieSecret',
    ]) {
      expect(combined).not.toContain(secret);
      const probe = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
    expect(body.entries[0]?.raw).toContain(
      String.raw`cookie\u003a [REDACTED] status=200`,
    );
    expect(body.entries[1]?.raw).toContain(
      String.raw`set-cookie\u003a [REDACTED] status=200`,
    );
    expect(body.entries[2]?.raw).toContain('Cookie: [REDACTED] status=200');
    expect(body.entries[3]?.raw).toContain('Cookie: [REDACTED] status=200');
    expect(body.entries[4]?.raw).toContain(
      'headers="Cookie: [REDACTED]" status=200',
    );
  });

  it('keeps a second cookie header on the same line redacted across whitespace, comma and quote boundaries', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'double-cookie-header.log');
    const shapes = [
      ['Cookie: a= x Set-Cookie: sid=', 'twoHdrSecretAa1'],
      ['Cookie: a= x Cookie: sid=', 'twoHdrSecretBb2'],
      ['Set-Cookie: a= x Cookie: sid=', 'twoHdrSecretCc3'],
      ['Cookie: a= x, Set-Cookie: sid=', 'twoHdrSecretDd4'],
      ['Cookie: api key=x Set-Cookie: sid=', 'twoHdrSecretEe5'],
      ['Cookie: a= x,Set-Cookie: sid=', 'twoHdrSecretFf6'],
      ['Cookie: a= x ,Set-Cookie: sid=', 'twoHdrSecretGg7'],
      ['Cookie: a= x,Cookie: sid=', 'twoHdrSecretHh8'],
      ['Cookie: a= Set-Cookie: sid=', 'twoHdrSecretIi9'],
      ['Cookie: a= Cookie: sid=', 'twoHdrSecretJj10'],
      ['Cookie: a= x Set-Cookie : sid=', 'twoHdrSecretKk11'],
      ['Cookie: a="v" Set-Cookie: sid=', 'twoHdrSecretLl12'],
      ['Cookie: a = x,Set-Cookie: sid=', 'twoHdrSecretMm13'],
      ['Cookie: a= x\u00a0Set-Cookie: sid=', 'twoHdrSecretNn14'],
      ['Cookie: a= x.Set-Cookie: sid=', 'twoHdrSecretOo15'],
      ['Cookie: a= x:Set-Cookie: sid=', 'twoHdrSecretPp16'],
      ['Cookie: a="v"Set-Cookie: sid=', 'twoHdrSecretQq17'],
      ['Cookie: a= x;Set-Cookie: sid=', 'twoHdrSecretRr18'],
      ['Cookie: a=1 Set-Cookie: sid=', 'twoHdrSecretSs19'],
      ['Cookie: a=1\u00a0Set-Cookie: sid=', 'twoHdrSecretTt20'],
      ['Cookie: a=1.Set-Cookie: sid=', 'twoHdrSecretUu21'],
      ['Cookie: a=x_Cookie: sid=', 'twoHdrSecretVv22'],
      ['Cookie: a= x_Set-Cookie: sid=', 'twoHdrSecretWw23'],
    ] as const;
    await fs.writeFile(
      logPath,
      shapes
        .map(
          ([prefix, secret], idx) =>
            `2026-12-18T00:00:${String(idx + 1).padStart(2, '0')}.000Z [WARN] [DAEMON] ${prefix}${secret} status=200`,
        )
        .join('\n') + '\n',
    );
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries).toHaveLength(shapes.length);
    for (const e of body.entries) {
      expect(e.raw.endsWith(' status=200')).toBe(true);
    }
    const combined = body.entries.map((e) => e.raw).join('\n');
    for (const [, secret] of shapes) {
      expect(combined).not.toContain(secret);
      const probe = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
    expect(combined).toContain('Set-Cookie:');
    expect(combined).toContain('Cookie: [REDACTED]');
  });

  it('redacts a second cookie header inside a quoted writer field', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'quoted-double-cookie-header.log');
    const shapes = [
      ['headers="Cookie: a=x_Cookie: sid=', 'quotedHdrSecretAa1'],
      ['headers="Cookie: a= x_Set-Cookie: sid=', 'quotedHdrSecretBb2'],
      ['headers="Cookie: a=x.Set-Cookie: sid=', 'quotedHdrSecretCc3'],
      ['headers="Set-Cookie: a=\\"v\\" Cookie: sid=', 'quotedHdrSecretDd4'],
      ['headers="Cookie: a=x0Cookie: sid=', 'quotedHdrSecretEe5'],
      ['headers="Cookie: a=xaCookie: sid=', 'quotedHdrSecretFf6'],
    ] as const;
    await fs.writeFile(
      logPath,
      shapes
        .map(
          ([prefix, secret], idx) =>
            `2026-12-18T00:01:${String(idx + 1).padStart(2, '0')}.000Z [WARN] [DAEMON] ${prefix}${secret}" note="host=\\"checkout.example\\"" status=500`,
        )
        .join('\n') + '\n',
    );
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries).toHaveLength(shapes.length);
    for (const e of body.entries) {
      expect(e.raw).toContain('note="host=\\"checkout.example\\"" status=500');
    }
    const combined = body.entries.map((e) => e.raw).join('\n');
    for (const [, secret] of shapes) {
      expect(combined).not.toContain(secret);
      const probe = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
  });

  it('redacts trailing-backslash unclosed quotes, secret_key aliases, PGP blocks, and second same-line PEM blocks', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'more-secrets.log');
    const lines = [
      '2026-12-18T00:00:01.000Z [WARN] [DAEMON] runId=e2 pid=9 port=4170 payload={"password":"abcTrailSecret\\',
      "2026-12-18T00:00:02.000Z [WARN] [DAEMON] runId=e2 pid=9 port=4170 password='abcTrailSingleSecret\\",
      '2026-12-18T00:00:03.000Z [WARN] [DAEMON] runId=e2 pid=9 port=4170 Cookie: sid="abcTrailCookieSecret\\',
      '2026-12-18T00:00:04.000Z [WARN] [DAEMON] runId=e2 pid=9 port=4170 secret_key=secretKeyVal aws_secret_key=awsSecretKeyVal secretKey=camelSecretKeyVal',
      '2026-12-18T00:00:05.000Z [ERROR] [DAEMON] runId=e2 pid=9 port=4170 pgp dump:',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'PgpSecretBodyLine',
      '-----END PGP PRIVATE KEY BLOCK-----',
      '2026-12-18T00:00:06.000Z [INFO] [DAEMON] runId=e2 pid=9 port=4170 post-pgp benign record ok',
      '2026-12-18T00:00:07.000Z [ERROR] [DAEMON] runId=e2 pid=9 port=4170 inline=-----BEGIN PRIVATE KEY----- FirstInlineSecret -----END PRIVATE KEY----- -----BEGIN PRIVATE KEY----- SecondInlineSecret -----END PRIVATE KEY----- tail',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    for (const leaked of [
      'abcTrailSecret',
      'abcTrailSingleSecret',
      'abcTrailCookieSecret',
      'secretKeyVal',
      'awsSecretKeyVal',
      'camelSecretKeyVal',
      'PgpSecretBodyLine',
      'FirstInlineSecret',
      'SecondInlineSecret',
    ]) {
      expect(combined).not.toContain(leaked);
    }

    expect(body.entries[4]?.raw).toContain(
      '-----END PGP PRIVATE KEY BLOCK-----',
    );
    expect(body.entries[5]?.raw).toContain('post-pgp benign record ok');
    expect(body.entries[6]?.raw).toContain('-----END PRIVATE KEY-----');
    expect(body.entries[6]?.raw).toContain('tail');

    for (const probe of [
      'abcTrailSecret',
      'secretKeyVal',
      'PgpSecretBodyLine',
      'SecondInlineSecret',
    ]) {
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(probe)}`,
      );
      const probeBody = (await probeRes.json()) as DaemonLogsResponse;
      expect(probeBody.returnedCount).toBe(0);
    }
  });

  it('redacts prefixed camelCase and *_base secret-key aliases while keeping lookalike benign keys', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'secret-key-aliases.log');
    const header = '2026-12-19T00:00:0';
    const lines = [
      `${header}1.000Z [WARN] [DAEMON] awsSecretKey=awsCamelSecretVal secret_key_base=railsSecretBaseVal secretKeyBase=camelRailsBaseVal awsSecretKeyBase=awsCamelBaseVal aws_secret_key_base=awsSnakeBaseVal`,
      `${header}2.000Z [WARN] [DAEMON] payload={"secret_key_base":"quotedRailsBaseVal","awsSecretKey":"quotedAwsCamelVal"}`,
      `${header}3.000Z [INFO] [DAEMON] secret_keyboard=keyboardLayout secret_key_base_count=7 awsSecretKeyId=keyIdOnly client_secret_id=clientIdOnly`,
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    const secrets = [
      'awsCamelSecretVal',
      'railsSecretBaseVal',
      'camelRailsBaseVal',
      'awsCamelBaseVal',
      'awsSnakeBaseVal',
      'quotedRailsBaseVal',
      'quotedAwsCamelVal',
    ];
    for (const secret of secrets) {
      expect(combined).not.toContain(secret);
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      const probeBody = (await probeRes.json()) as DaemonLogsResponse;
      expect(probeBody.returnedCount).toBe(0);
    }

    expect(combined).toContain('secret_keyboard=keyboardLayout');
    expect(combined).toContain('secret_key_base_count=7');
    expect(combined).toContain('awsSecretKeyId=keyIdOnly');
    expect(combined).toContain('client_secret_id=clientIdOnly');
  });

  it('redacts SSH2 armored private-key blocks in multiline, inline, and CRLF form while keeping public keys', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'ssh2-armor.log');
    const header = '2026-12-19T00:00:1';
    const lines = [
      `${header}0.000Z [ERROR] [DAEMON] ssh2 dump:`,
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----',
      'SSH2SecretBodyLine',
      '---- END SSH2 ENCRYPTED PRIVATE KEY ----',
      `${header}1.000Z [ERROR] [DAEMON] inlineSsh2=---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ---- SSH2InlineSecret ---- END SSH2 ENCRYPTED PRIVATE KEY ---- ssh2Tail`,
      `${header}2.000Z [INFO] [DAEMON] public=---- BEGIN SSH2 PUBLIC KEY ---- ssh2PublicKeyBody ---- END SSH2 PUBLIC KEY ---- pgp=-----BEGIN PGP PUBLIC KEY BLOCK----- pgpPublicKeyBody -----END PGP PUBLIC KEY BLOCK-----`,
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    for (const secret of ['SSH2SecretBodyLine', 'SSH2InlineSecret']) {
      expect(combined).not.toContain(secret);
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      const probeBody = (await probeRes.json()) as DaemonLogsResponse;
      expect(probeBody.returnedCount).toBe(0);
    }
    expect(combined).toContain('ssh2Tail');
    expect(combined).toContain('ssh2PublicKeyBody');
    expect(combined).toContain('pgpPublicKeyBody');

    const crlf = [
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----',
      'SSH2CrlfSecretBody',
      '---- END SSH2 ENCRYPTED PRIVATE KEY ----',
    ].join('\r\n');
    expect(redactDaemonLogText(crlf)).not.toContain('SSH2CrlfSecretBody');
    const unencrypted = [
      '---- BEGIN SSH2 PRIVATE KEY ----',
      'SSH2PlainSecretBody',
      '---- END SSH2 PRIVATE KEY ----',
    ].join('\n');
    expect(redactDaemonLogText(unencrypted)).not.toContain(
      'SSH2PlainSecretBody',
    );
  });

  it('rescans the suffix after an in-block END marker so a new same-line block stays redacted', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'end-then-begin.log');
    const lines = [
      '2026-12-19T00:00:20.000Z [ERROR] [DAEMON] pem dump:',
      '-----BEGIN PRIVATE KEY-----',
      'FirstBodyLine',
      '-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY----- AfterEndSecret',
      '2026-12-19T00:00:21.000Z [INFO] [DAEMON] after-block benign ok',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    expect(combined).not.toContain('FirstBodyLine');
    expect(combined).not.toContain('AfterEndSecret');
    expect(combined).not.toContain('after-block benign ok');
    expect(combined).toContain(
      '2026-12-19T00:00:21.000Z [INFO] [DAEMON] [REDACTED]',
    );
    const probeRes = await fetch(
      `${url}/daemon/logs?search=${encodeURIComponent('AfterEndSecret')}`,
    );
    expect(((await probeRes.json()) as DaemonLogsResponse).returnedCount).toBe(
      0,
    );
  });

  it('redacts composite prefixed sensitive keys and passphrase while keeping lookalike benign keys', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'composite-keys.log');
    const longPrefix = 'supercalifragilisticexpialidocious';
    const lines = [
      '2026-12-19T00:00:30.000Z [WARN] [DAEMON] dbPassword=dbPassVal userPassword=userPassVal adminPassword=adminPassVal dbPwd=dbPwdVal',
      '2026-12-19T00:00:31.000Z [WARN] [DAEMON] apiToken=apiTokenVal myToken=myTokenVal xAuthToken=xAuthTokenVal webhookSecret=webhookSecretVal signingSecret=signingSecretVal',
      '2026-12-19T00:00:32.000Z [WARN] [DAEMON] jwtSecret=jwtSecretVal jwtSecretKey=jwtSecretKeyVal appSecretKey=appSecretKeyVal accessKeySecret=accessKeySecretVal authSecret=authSecretVal',
      '2026-12-19T00:00:33.000Z [WARN] [DAEMON] passphrase=passphraseVal dbPassphrase=dbPassphraseVal privateKeyPassphrase=privateKeyPassphraseVal',
      `2026-12-19T00:00:34.000Z [WARN] [DAEMON] ${longPrefix}Password=longPrefixPassVal`,
      '2026-12-19T00:00:35.000Z [WARN] [DAEMON] payload={"dbPassword":"jsonDbPassVal","webhookSecret":"jsonWebhookVal","passphrase":"jsonPassphraseVal"}',
      '2026-12-19T00:00:36.000Z [INFO] [DAEMON] maxTokens=4096 tokens=1500 token_type=opaque my_password_expiry=30 password_policy=strict passphrase_policy=strict secretSauce=recipe secretValue=plain secret_key_base_count=7 tokenizer=cl100k',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    const secrets = [
      'dbPassVal',
      'userPassVal',
      'adminPassVal',
      'dbPwdVal',
      'apiTokenVal',
      'myTokenVal',
      'xAuthTokenVal',
      'webhookSecretVal',
      'signingSecretVal',
      'jwtSecretVal',
      'jwtSecretKeyVal',
      'appSecretKeyVal',
      'accessKeySecretVal',
      'authSecretVal',
      'passphraseVal',
      'dbPassphraseVal',
      'privateKeyPassphraseVal',
      'longPrefixPassVal',
      'jsonDbPassVal',
      'jsonWebhookVal',
      'jsonPassphraseVal',
    ];
    for (const secret of secrets) {
      expect(combined).not.toContain(secret);
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(
        ((await probeRes.json()) as DaemonLogsResponse).returnedCount,
      ).toBe(0);
    }

    for (const benign of [
      'maxTokens=4096',
      'tokens=1500',
      'token_type=opaque',
      'my_password_expiry=30',
      'password_policy=strict',
      'passphrase_policy=strict',
      'secretSauce=recipe',
      'secret_key_base_count=7',
      'tokenizer=cl100k',
    ]) {
      expect(combined).toContain(benign);
    }
    expect(combined).toContain('secretValue=[REDACTED]');
  });

  it('redacts review round-4 credential entrances before search', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'review-round4.log');
    const ts = '2026-12-18T00:00:01.000Z [WARN] [DAEMON] ';
    const messages = [
      String.raw`{"message":"{\"password\": 'routeEscapedJsonPlainQuoteSecret'} in a JSON field"}`,
      String.raw`args="{\"api_key\":\"has \\\"quote\\\"\",\"password\":\"routeEscapedInnerPairSecret\"}"`,
      String.raw`detail="line1\nCookie: sid=routeEscapedNewlineCookieSecret"`,
      String.raw`headers="Cookie: sid=abc'routeApostropheSuffixSecret"`,
      String.raw`headers="Cookie: sid=abc' routeApostropheSpaceSecret"`,
      'headers="Cookie: sid=abc\trouteTabCookieSecret"',
      '{"token":674829135,"api key":routeSpacedJsonKeySecret}',
      '{"authorization":routeJsonAuthValueSecret}',
      "'authorization':routeSingleQuotedAuthSecret",
      '{"authorization": routeSpacedJsonAuthSecret}',
      '"x_authorization": Token routePrefixedAuthSchemeSecret',
      String.raw`a\"b password=\" routeOddParityEscapedQuoteSecret\" tail`,
      String.raw`body="{\"authorization\":\"\"routeEmptyEscapedQuoteSecret\"}"`,
      'Cookie: a=1 session=routeDenseSecondCookiePairSecret',
      'Cookie: a=1 status=200 session=routeAfterStatusSessionSecret',
      String.raw`headers=\"Cookie: a=1 session=routeEscapedWrapperDenseSecret\" status=200`,
      String.raw`detail="line1\nCookie: a=1 foo=routeEscapedNewlineDenseUnknownSecret"`,
      String.raw`warn: unexpected token \" in json, password=\"routeDelimiterPasswordSecret,tail\" len=3`,
      String.raw`warn: unexpected token \" in json, password=\"routeEmbeddedKeySecret \"token\":x\"`,
    ];
    await fs.writeFile(
      logPath,
      `${messages.map((message) => `${ts}${message}`).join('\n')}\n`,
    );
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs?tailLines=100`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');
    for (const secret of [
      'routeEscapedJsonPlainQuoteSecret',
      'routeEscapedInnerPairSecret',
      'routeEscapedNewlineCookieSecret',
      'routeApostropheSuffixSecret',
      'routeApostropheSpaceSecret',
      'routeTabCookieSecret',
      'routeSpacedJsonKeySecret',
      'routeJsonAuthValueSecret',
      'routeSingleQuotedAuthSecret',
      'routeSpacedJsonAuthSecret',
      'routePrefixedAuthSchemeSecret',
      'routeOddParityEscapedQuoteSecret',
      'routeEmptyEscapedQuoteSecret',
      'routeDenseSecondCookiePairSecret',
      'routeAfterStatusSessionSecret',
      'routeEscapedWrapperDenseSecret',
      'routeEscapedNewlineDenseUnknownSecret',
      'routeDelimiterPasswordSecret',
      'routeEmbeddedKeySecret',
    ]) {
      expect(combined).not.toContain(secret);
      const probe = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
    expect(combined).toContain('in a JSON field');
    expect(combined).toContain('status=200');
    expect(combined).toContain('tail');
  });

  it('redacts review round-5 CLI, mixed-quote, marker-tail, and cookie entrances', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'review-round5.log');
    const ts = '2026-12-18T00:00:01.000Z [WARN] [DAEMON] ';
    const messages = [
      'spawn qwen --password routeCliFlagPasswordSecret',
      'run: qwen serve --token routeCliFlagTokenSecret',
      String.raw`spawn qwen --password \"routeEscapedCliFlagSecret\" status=200`,
      String.raw`run: qwen serve --token \u0022routeUnicodeCliFlagSecret\u0022`,
      String.raw`spawn qwen --password\trouteTabSeparatedCliFlagSecret status=200`,
      String.raw`cmd\n--token \"routeNewlineBoundaryCliSecret\"`,
      String.raw`spawn call Bearer\trouteStandaloneBearerTabSecret status=200`,
      String.raw`upstream Bearer \"routeStandaloneBearerEscapedSecret\" status=200`,
      String.raw`upstream Bearer "routeStandaloneBearerQuotedSecret" status=200`,
      String.raw`x\nauthorization: OAuth routeEscapedNewlineAuthSecret`,
      String.raw`{"password\":\"routeMixedQuoteKeySecret\"}`,
      String.raw`{\"authorization\": Bearer \"routeEscapedBearerSchemeSecret\"}`,
      '[INFO] [DAEMON] {"authorization": routeUnknownSchemeJsonSecret ok}',
      'password=[REDACTED]routeGluedMarkerSecret',
      'client_secret=[REDACTED] routeSpacedMarkerProseSecret value',
      String.raw`{"password"\u003a"routeEscapedColonPasswordSecret"}`,
      'Cookie: theme=dark;;qwsso=routeEmptyAttrCookieSecret status=200',
      String.raw`headers="authorization: Bearer\t routeEscapedTabSpaceSecret" status=401`,
      String.raw`password\=routeEscapedEqualsSepSecret status=200`,
      String.raw`api_key\: routeEscapedColonSepSecret`,
      String.raw`{"password"\=\\"routeEscapedEqualsJsonSecret\\"}`,
      String.raw`x\nauthorization\= OAuth routeEscapedHeaderEqSecret`,
      String.raw`Cookie\: sid=routeCookieEscapedColonSecret status=200`,
      String.raw`url https\://user:routeEscapedSchemeUrlSecret@host`,
      String.raw`url https:\/\/user:routeEscapedSlashUrlSecret@host`,
      String.raw`url https:\/\/us\/er:routeUsernameSlashUrlSecret@host`,
      String.raw`authorization: Negotiate\t routeNegotiateTabSpaceSecret status=200`,
      String.raw`authorization: AWS4-HMAC-SHA256\\t routeAwsDoubleBsSpaceSecret`,
      String.raw`authorization: Bearer\u0009 routeBearerUnicodeTabSpaceSecret status=200`,
      String.raw`headers="authorization: OAuth\r routeQuotedOAuthCrSecret" status=200`,
      String.raw`Bearer\u0009 routeStandaloneUnicodeTabSecret`,
      String.raw`Basic\u0020 routeStandaloneUnicodeSpaceSecret`,
      String.raw`authorization: Negotiate\u000b routeVerticalTabSchemeSecret status=401`,
      String.raw`authorization: Negotiate\u00a0 routeNbspSchemeSecret status=401`,
      String.raw`authorization: Bearer\u2028 routeLineSepSchemeSecret status=401`,
      'authorization: Negotiate\u001c routeFileSepSchemeSecret status=401',
      String.raw`authorization: Basic\u0020 routeUnicodeSpaceHeaderSecret`,
      String.raw`Bearer\u000b routeStandaloneVtSecret status=200`,
      String.raw`Bearer\u00a0 routeStandaloneNbspSecret`,
      String.raw`log: authorization:\u0020Bearer routeAuthEscWsSecret`,
      String.raw`log: Bearer\x0b routeBearerHexSecret`,
      'Set-Cookie: a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; cf_clearance=routeSetCookieExpiresSecret',
      String.raw`{\"authorization\":\"Bearer abc\",\"connectionString\":\"routeEscapedJsonSiblingSecret\"}`,
      String.raw`authorization: Basic abc path="/cb?code=routePreservedPathSecret"`,
      String.raw`Cookie: a=foo path=/routeCookiePathSecret`,
      String.raw`Set-Cookie: sid=x; Path=/; HttpOnly status=200`,
      'note=Bearer\u001crouteControlStandaloneSecret tail=1',
      String.raw`authorization: Negotiate\x0b routeHexEscapeSepSecret status=401`,
      String.raw`authorization: Negotiate\013 routeOctalEscapeSepSecret status=401`,
      String.raw`authorization: Negotiate\u{000b} routeBraceEscapeSepSecret status=401`,
      String.raw`authorization: Negotiate\b routeBackspaceLetterSepSecret status=401`,
      'LTAI5tRouteAlibabaSecret123456789',
      'AIzaSyRouteGcpApiKey123456789012345678901',
      'xoxb-routeSlackTokenSecret-123456',
      String.raw`https://example.com/object?X-Amz-Signature=routeAwsQuerySigSecret`,
      String.raw`AccountKey=routeAccountKeySecret=`,
      String.raw`payload={"secretValue":"routeSecretValueSecret"}`,
      String.raw`authorization\x3a Negotiate routeHdrHexUnknownSecret status=401`,
      String.raw`authorization\u{003a} Negotiate routeHdrBraceUnknownSecret status=401`,
      String.raw`authorization\x{3a} Negotiate routeHdrBraceHexUnknownSecret status=401`,
      String.raw`authorization\072 Negotiate routeHdrOctalUnknownSecret status=401`,
      String.raw`cookie\x3a a=1; b=routeCookieHexSecret`,
      String.raw`set-cookie\x3a sid=x; cf_clearance=routeSetCookieHexSecret; Path=/`,
      String.raw`authorization: Negotiate\e routeEscESecret status=401`,
      String.raw`note=Bearer\e routeBearerEscESecret tail=1`,
      String.raw`authorization: Negotiate\x{0b} routeBraceHexSchemeSecret status=401`,
      String.raw`{\"authorization\":\"Bearer abc\",\"x\":\"routeUnlistedJsonSiblingSecret\"}`,
      `note=${'dop_v1_' + '0123456789abcdef'.repeat(4)}`,
      String.raw`cookie: a=1; =routeCookieEmptyNameSecret`,
      String.raw`cookie: =routeCookieNoNameSecret`,
      String.raw`rejected header 'cookie: routeQuotedCookieBareSecret' status=400`,
      String.raw`word "cookie: routeQuotedCookieBareSecret2" status=200`,
      String.raw`message="failed authorization: OAuth realm="Photos" oauth_signature=routeNestedOAuthMessageSecret for request 42"`,
      `session_token:\u00a0Negotiate\u00a0routeNbspSchemeValueSecret`,
      'password=[REDACTED]\u000brouteMarkerVtTailSecret',
      String.raw`cookie\x{3a} a=1; b=routeCookieBraceHexSecret`,
      String.raw`set-cookie\x{3a} sid=x; cf_clearance=routeSetCookieBraceHexSecret; Path=/`,
      String.raw`password\U0000003d routeResiduePyEqSecret status=200`,
      String.raw`password\U0000003a routeResiduePyColonSecret status=200`,
      String.raw`password\N{U+003D} routeResiduePerlEqSecret status=200`,
      String.raw`password\N{U+003A} routeResiduePerlColonSecret status=200`,
      String.raw`password\x{000003d} routeResidueSevenHexSecret status=200`,
      String.raw`password%3d routeResidueUrlEqSecret status=200`,
      String.raw`password%3a routeResidueUrlColonSecret status=200`,
      String.raw`password\cK=routeResidueCtrlGapSecret status=200`,
      String.raw`cookie%3a a=1; b=routeResidueUrlCookieSecret`,
      String.raw`set-cookie\N{U+003A} sid=x; cf_clearance=routeResiduePerlCookieSecret; Path=/`,
      String.raw`password&#61;routeHtmlDecimalSecret status=200`,
      String.raw`password&#x3D;routeHtmlHexSecret status=200`,
      String.raw`password&equals;routeHtmlNamedSecret status=200`,
      String.raw`password%253d routeDoublePctSecret status=200`,
      String.raw`password\u00253d routeEscPctSecret status=200`,
      String.raw`password&#58; routeHtmlColonSecret status=200`,
      String.raw`cookie&#58; a=1; b=routeHtmlCookieSecret`,
      String.raw`cookie%253a a=1; b=routeDoublePctCookieSecret`,
      String.raw`set-cookie&colon; sid=x; cf_clearance=routeNamedCookieSecret; Path=/`,
      String.raw`password&#37;3d routeHtmlPctSecret status=200`,
      String.raw`password&percnt;3d routeNamedPctSecret status=200`,
      String.raw`password&equals routeNoSemiEntitySecret status=200`,
      String.raw`password%25\u003d routePctThenEscSecret status=200`,
      String.raw`password%25&#61; routePctThenEntitySecret status=200`,
      String.raw`cookie&#37;3a a=1; b=routeHtmlPctCookieSecret`,
      String.raw`cookie&percnt;3a a=1; b=routeNamedPctCookieSecret`,
      String.raw`authorization&#58; routeNoSchemeAuthSecret status=401`,
      String.raw`authorization\x25: routeAuthBackslashPctSecret status=401`,
      String.raw`authorization\u0025: routeAuthUnicodePctSecret status=401`,
      String.raw`authorization\x25 : routeAuthSpacedPctSecret status=401`,
      String.raw`cookie\x25: a=1; b=routeCookieBackslashPctSecret status=200`,
      String.raw`cookie\u0025: a=1; b=routeCookieUnicodePctSecret status=200`,
      String.raw`proxy-authorization\x25: routeProxyBackslashPctSecret status=401`,
      String.raw`password%25&#37;3d routeMixedEntityPctSecret status=200`,
      String.raw`password%25&percnt;3d routeMixedNamedPctSecret status=200`,
      String.raw`password&#37;&#x25;3d routeMixedDoubleEntitySecret status=200`,
      String.raw`password\u0025&#37;3d routeMixedEscEntitySecret status=200`,
      String.raw`password\x25&percnt;3d routeMixedHexEntityPctSecret status=200`,
      String.raw`cookie%25&#37;3a a=1; b=routeMixedCookieSecret status=200`,
      String.raw`authorization%25&#37;3d routeMixedAuthSecret status=401`,
      String.raw`password&#x25;3d routeHexPctEntityHttpSecret status=200`,
      String.raw`authorization\x25\x20: routeBandAuthEscSpaceSecret status=401`,
      String.raw`authorization\x25\040: routeBandAuthOctalSpaceSecret status=401`,
      String.raw`authorization\x25\u0020: routeBandAuthUnicodeSpaceSecret status=401`,
      String.raw`authorization\x25\t: routeBandAuthTabSecret status=401`,
      String.raw`cookie\x25\x20: a=1; b=routeBandCookieEscSpaceSecret status=200`,
      String.raw`proxy-authorization\x25\040: routeBandProxyOctalSpaceSecret status=401`,
      String.raw`authorization\x25 \x3a routeBandAuthEscColonSecret status=401`,
      String.raw`authorization%25\x20: routeBandLiteralPctSecret status=401`,
      String.raw`authorization\x25\x09: routeBandAuthHexTabSecret status=401`,
      String.raw`authorization\x25\011: routeBandAuthOctalTabSecret status=401`,
      String.raw`authorization\x25\u{20}: routeBandAuthBraceSpaceSecret status=401`,
      String.raw`authorization\x25\x20\x20: routeBandAuthDoubleSpaceSecret status=401`,
      String.raw`password\x25\x20= routeBandPasswordEscSpaceSecret status=200`,
      String.raw`authorization\u0025\t: routeBandAuthUnicodePctTabSecret status=401`,
      String.raw`authorization&#37;\x20: routeBandAuthEntityPctSpaceSecret status=401`,
      String.raw`note=see \https://user:routeBackslashUrlSecret@example.com/p status=200`,
      String.raw`note=see \\https://user:routeDoubleBackslashUrlSecret@example.com/p status=200`,
      String.raw`authorization\x25\N{U+003a} routeLayerTailSecret1 status=401`,
      String.raw`authorization\x25\u{3a} routeLayerTailSecret2 status=401`,
      String.raw`authorization\x25\x{3a} routeLayerTailSecret3 status=401`,
      String.raw`authorization\x25\U0000003a routeLayerTailSecret4 status=401`,
      String.raw`authorization\x25\x20\x25\x20: routeLayerTailSecret5 status=401`,
      String.raw`authorization%25\N{U+003d} routeLayerTailSecret6 status=401`,
      String.raw`password%25\N{U+003d}routeLayerTailSecret7 status=200`,
      String.raw`authorization: [REDACTED]\u000brouteMarkerAuthSecret1 status=401`,
      String.raw`authorization= [REDACTED]\u00a0routeMarkerAuthSecret2 status=401`,
      String.raw`proxy-authorization: [REDACTED]\u2003routeMarkerAuthSecret3 status=401`,
      String.raw`Cookie: ; b=routeCookieEmptySecret1 status=200`,
      String.raw`Cookie: a=1; ; b=routeCookieEmptySecret2 status=200`,
      String.raw`note="cookie: ; b=routeQuotedCookieEmptySecret" status=200`,
      String.raw`authorization\N{U+0020}: routeSpaceNameSecret1 status=401`,
      String.raw`authorization\x25\N{U+0020}: routeSpaceNameSecret2 status=401`,
      String.raw`authorization\x25\N{SPACE}: routeSpaceNameSecret3 status=401`,
      String.raw`cookie\x25\N{TAB}: a=1; b=routeSpaceNameSecret4 status=200`,
      String.raw`authorization\x25\N{U+0009}: routeSpaceNameSecret5 status=401`,
      String.raw`authorization\N{TAB}: routeSpaceNameSecret6 status=401`,
      String.raw`authorization\x25\N{U+00A0}: routeSpaceNameSecret7 status=401`,
      String.raw`note=\xhttps://user:routeUrlSchemeSecret1@example.com/p status=200`,
      String.raw`note=\uhttps://user:routeUrlSchemeSecret2@example.com/p status=200`,
      String.raw`note=\\xhttps://user:routeUrlSchemeSecret3@example.com/p status=200`,
      String.raw`note=\xms://user:routeUrlSchemeSecret4@example.com/p status=200`,
      `cookie: [REDACTED]\u000brouteCookieMarkerTailSecret1 status=200`,
      `set-cookie: [REDACTED]\u2003routeCookieMarkerTailSecret2 status=200`,
      `cookie: [REDACTED]\u00a0 routeCookieMarkerTailSecret3 status=200`,
      String.raw`set-cookie: [REDACTED]\u000b routeCookieMarkerTailSecret4 status=200`,
      `password: [REDACTED]'routeSquotePasswordMarkerSecret`,
      `password: [REDACTED]''routeTwiceSquotePasswordMarkerSecret`,
      `authorization: [REDACTED]\trouteTabAuthorizationMarkerSecret`,
      `proxy-authorization: [REDACTED]\trouteTabProxyAuthorizationMarkerSecret`,
      `cookie: [REDACTED]\u000brouteBareCookieMarkerSecret`,
      `set-cookie: [REDACTED]\u2003routeBareSetCookieMarkerSecret`,
      `password: [REDACTED]"routeDquotePasswordMarkerSecret`,
      `token: [REDACTED]"routeDquoteTokenMarkerSecret`,
      `password: [REDACTED]""routeTwiceDquotePasswordMarkerSecret`,
      `authorization: [REDACTED]"routeDquoteAuthMarkerSecret`,
      `password: [REDACTED] " routeWsDquoteWhitespaceSecret`,
      `password: [REDACTED] ' routeWsSquoteWhitespaceSecret`,
      `token: [REDACTED] " " routeWsDoubleQuoteSecret`,
      `password: [REDACTED] :routeNoQuoteColonSecret`,
      `cookie=[REDACTED] " routeCookieEqSpaceSecret`,
      `set-cookie=[REDACTED] " routeSetCookieEqSpaceSecret`,
      String.raw`cookie\u003d[REDACTED] " routeCookieEscapedEqSecret`,
      `GET https://acct.blob.core.windows.net/c?sv=2020-08-04&sig=routeAzureSigSecret&sr=b`,
      String.raw`authorization: \x{22}user=admin routeBraceHexAuthSecret\x{22}`,
      String.raw`{\x{22}password\x{22}:\x{22}routeBraceHexJsonSecret\x{22}}`,
    ];
    await fs.writeFile(
      logPath,
      `${messages.map((message) => `${ts}${message}`).join('\n')}\n`,
    );
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs?tailLines=200`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');
    for (const secret of [
      'routeCliFlagPasswordSecret',
      'routeCliFlagTokenSecret',
      'routeEscapedCliFlagSecret',
      'routeUnicodeCliFlagSecret',
      'routeTabSeparatedCliFlagSecret',
      'routeNewlineBoundaryCliSecret',
      'routeStandaloneBearerTabSecret',
      'routeStandaloneBearerEscapedSecret',
      'routeStandaloneBearerQuotedSecret',
      'routeEscapedNewlineAuthSecret',
      'routeMixedQuoteKeySecret',
      'routeEscapedBearerSchemeSecret',
      'routeUnknownSchemeJsonSecret',
      'routeGluedMarkerSecret',
      'routeSpacedMarkerProseSecret',
      'routeEscapedColonPasswordSecret',
      'routeEmptyAttrCookieSecret',
      'routeEscapedTabSpaceSecret',
      'routeEscapedEqualsSepSecret',
      'routeEscapedColonSepSecret',
      'routeEscapedEqualsJsonSecret',
      'routeEscapedHeaderEqSecret',
      'routeCookieEscapedColonSecret',
      'routeEscapedSchemeUrlSecret',
      'routeEscapedSlashUrlSecret',
      'routeUsernameSlashUrlSecret',
      'routeNegotiateTabSpaceSecret',
      'routeAwsDoubleBsSpaceSecret',
      'routeBearerUnicodeTabSpaceSecret',
      'routeQuotedOAuthCrSecret',
      'routeStandaloneUnicodeTabSecret',
      'routeStandaloneUnicodeSpaceSecret',
      'routeVerticalTabSchemeSecret',
      'routeNbspSchemeSecret',
      'routeLineSepSchemeSecret',
      'routeFileSepSchemeSecret',
      'routeUnicodeSpaceHeaderSecret',
      'routeStandaloneVtSecret',
      'routeStandaloneNbspSecret',
      'routeAuthEscWsSecret',
      'routeBearerHexSecret',
      'routeSetCookieExpiresSecret',
      'routeEscapedJsonSiblingSecret',
      'routePreservedPathSecret',
      'routeCookiePathSecret',
      'routeControlStandaloneSecret',
      'routeHexEscapeSepSecret',
      'routeOctalEscapeSepSecret',
      'routeBraceEscapeSepSecret',
      'routeBackspaceLetterSepSecret',
      'LTAI5tRouteAlibabaSecret123456789',
      'AIzaSyRouteGcpApiKey123456789012345678901',
      'xoxb-routeSlackTokenSecret-123456',
      'routeAwsQuerySigSecret',
      'routeAccountKeySecret',
      'routeSecretValueSecret',
      'routeHdrHexUnknownSecret',
      'routeHdrBraceUnknownSecret',
      'routeHdrBraceHexUnknownSecret',
      'routeHdrOctalUnknownSecret',
      'routeCookieHexSecret',
      'routeSetCookieHexSecret',
      'routeEscESecret',
      'routeBearerEscESecret',
      'routeBraceHexSchemeSecret',
      'routeUnlistedJsonSiblingSecret',
      'routeCookieEmptyNameSecret',
      'routeCookieNoNameSecret',
      'routeQuotedCookieBareSecret',
      'routeQuotedCookieBareSecret2',
      'routeNestedOAuthMessageSecret',
      'routeNbspSchemeValueSecret',
      'routeMarkerVtTailSecret',
      'routeCookieBraceHexSecret',
      'routeSetCookieBraceHexSecret',
      'routeResiduePyEqSecret',
      'routeResiduePyColonSecret',
      'routeResiduePerlEqSecret',
      'routeResiduePerlColonSecret',
      'routeResidueSevenHexSecret',
      'routeResidueUrlEqSecret',
      'routeResidueUrlColonSecret',
      'routeResidueCtrlGapSecret',
      'routeResidueUrlCookieSecret',
      'routeResiduePerlCookieSecret',
      'routeHtmlDecimalSecret',
      'routeHtmlHexSecret',
      'routeHtmlNamedSecret',
      'routeDoublePctSecret',
      'routeEscPctSecret',
      'routeHtmlColonSecret',
      'routeHtmlCookieSecret',
      'routeDoublePctCookieSecret',
      'routeNamedCookieSecret',
      'routeHtmlPctSecret',
      'routeNamedPctSecret',
      'routeNoSemiEntitySecret',
      'routePctThenEscSecret',
      'routePctThenEntitySecret',
      'routeHtmlPctCookieSecret',
      'routeNamedPctCookieSecret',
      'routeNoSchemeAuthSecret',
      'routeAuthBackslashPctSecret',
      'routeAuthUnicodePctSecret',
      'routeAuthSpacedPctSecret',
      'routeCookieBackslashPctSecret',
      'routeCookieUnicodePctSecret',
      'routeProxyBackslashPctSecret',
      'routeMixedEntityPctSecret',
      'routeMixedNamedPctSecret',
      'routeMixedDoubleEntitySecret',
      'routeMixedEscEntitySecret',
      'routeMixedHexEntityPctSecret',
      'routeMixedCookieSecret',
      'routeMixedAuthSecret',
      'routeHexPctEntityHttpSecret',
      'routeBandAuthEscSpaceSecret',
      'routeBandAuthOctalSpaceSecret',
      'routeBandAuthUnicodeSpaceSecret',
      'routeBandAuthTabSecret',
      'routeBandCookieEscSpaceSecret',
      'routeBandProxyOctalSpaceSecret',
      'routeBandAuthEscColonSecret',
      'routeBandLiteralPctSecret',
      'routeBandAuthHexTabSecret',
      'routeBandAuthOctalTabSecret',
      'routeBandAuthBraceSpaceSecret',
      'routeBandAuthDoubleSpaceSecret',
      'routeBandPasswordEscSpaceSecret',
      'routeBandAuthUnicodePctTabSecret',
      'routeBandAuthEntityPctSpaceSecret',
      'routeBackslashUrlSecret',
      'routeDoubleBackslashUrlSecret',
      'routeLayerTailSecret1',
      'routeLayerTailSecret2',
      'routeLayerTailSecret3',
      'routeLayerTailSecret4',
      'routeLayerTailSecret5',
      'routeLayerTailSecret6',
      'routeLayerTailSecret7',
      'routeMarkerAuthSecret1',
      'routeMarkerAuthSecret2',
      'routeMarkerAuthSecret3',
      'routeCookieEmptySecret1',
      'routeCookieEmptySecret2',
      'routeQuotedCookieEmptySecret',
      'routeSpaceNameSecret1',
      'routeSpaceNameSecret2',
      'routeSpaceNameSecret3',
      'routeSpaceNameSecret4',
      'routeSpaceNameSecret5',
      'routeSpaceNameSecret6',
      'routeSpaceNameSecret7',
      'routeUrlSchemeSecret1',
      'routeUrlSchemeSecret2',
      'routeUrlSchemeSecret3',
      'routeUrlSchemeSecret4',
      'routeCookieMarkerTailSecret1',
      'routeCookieMarkerTailSecret2',
      'routeCookieMarkerTailSecret3',
      'routeCookieMarkerTailSecret4',
      'routeSquotePasswordMarkerSecret',
      'routeTwiceSquotePasswordMarkerSecret',
      'routeTabAuthorizationMarkerSecret',
      'routeTabProxyAuthorizationMarkerSecret',
      'routeBareCookieMarkerSecret',
      'routeBareSetCookieMarkerSecret',
      'routeDquotePasswordMarkerSecret',
      'routeDquoteTokenMarkerSecret',
      'routeTwiceDquotePasswordMarkerSecret',
      'routeDquoteAuthMarkerSecret',
      'routeWsDquoteWhitespaceSecret',
      'routeWsSquoteWhitespaceSecret',
      'routeWsDoubleQuoteSecret',
      'routeNoQuoteColonSecret',
      'routeCookieEqSpaceSecret',
      'routeSetCookieEqSpaceSecret',
      'routeCookieEscapedEqSecret',
      'routeAzureSigSecret',
      'routeBraceHexAuthSecret',
      'routeBraceHexJsonSecret',
      'dop_v1_' + '0123456789abcdef'.repeat(4),
    ]) {
      expect(combined).not.toContain(secret);
      const probe = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
    expect(combined).toContain('status=200');
    expect(combined).toContain('password=[REDACTED]');
  });
});
