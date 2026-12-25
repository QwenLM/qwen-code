/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DaemonLogsResponse } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DaemonLogHealth,
  DaemonLogMode,
  DaemonLogger,
} from '../daemon-logger.js';
import { initDaemonLogger } from '../daemon-logger.js';
import { tagListener } from '../local-control/listener-identity.js';
import {
  MAX_DAEMON_LOG_READ_BYTES,
  MAX_DAEMON_LOG_SEARCH_LENGTH,
  MAX_DAEMON_LOG_TAIL_LINES,
  redactDaemonLogText,
  registerDaemonLogsRoutes,
} from './daemon-logs.js';

function makeLogger(opts: {
  logPath: string;
  mode?: DaemonLogMode;
  health?: DaemonLogHealth;
}): DaemonLogger {
  const mode = opts.mode ?? 'stable';
  const health = opts.health ?? 'ok';
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    raw: () => {},
    setPort: () => {},
    getLogPath: () => opts.logPath,
    getDaemonId: () => 'daemon:1',
    getStatus: () => ({
      runId: 'run-test',
      mode,
      health,
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    flush: async () => {},
    close: async () => {},
  };
}

describe('registerDaemonLogsRoutes', () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-logs-test-'));
    tempDirs.push(dir);
    return dir;
  }

  async function startApp(opts: {
    daemonLog?: DaemonLogger;
    runtimeToken?: string;
    listenerKind?: 'primary' | 'local-control' | 'remote-access';
  }) {
    const app = express();
    registerDaemonLogsRoutes(app, {
      daemonLog: opts.daemonLog,
      runtimeToken: opts.runtimeToken,
    });
    const server = http.createServer(app);
    if (opts.listenerKind) {
      tagListener(server, { kind: opts.listenerKind });
    }
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}` };
  }

  it('rejects non-primary listeners and missing/wrong runtime credentials with 403 logs_connection_unsupported', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'daemon.log');
    await fs.writeFile(
      logPath,
      '2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=a pid=1 ready\n',
    );
    const daemonLog = makeLogger({ logPath });

    for (const listenerKind of ['remote-access', 'local-control'] as const) {
      const { url } = await startApp({ daemonLog, listenerKind });
      const res = await fetch(`${url}/daemon/logs`);
      expect(res.status).toBe(403);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(((await res.json()) as { code: string }).code).toBe(
        'logs_connection_unsupported',
      );
    }

    const { url } = await startApp({ daemonLog, runtimeToken: 'secret-token' });
    const noAuth = await fetch(`${url}/daemon/logs`);
    expect(noAuth.status).toBe(403);
    expect(((await noAuth.json()) as { code: string }).code).toBe(
      'logs_connection_unsupported',
    );

    const wrongAuth = await fetch(`${url}/daemon/logs`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongAuth.status).toBe(403);
    expect(((await wrongAuth.json()) as { code: string }).code).toBe(
      'logs_connection_unsupported',
    );

    const okAuth = await fetch(`${url}/daemon/logs`, {
      headers: { Authorization: 'Bearer secret-token' },
    });
    expect(okAuth.status).toBe(200);
    expect(okAuth.headers.get('cache-control')).toBe('no-store');
    const body = (await okAuth.json()) as DaemonLogsResponse;
    expect(body.available).toBe(true);
    expect(body.returnedCount).toBe(1);
  });

  it('rejects invalid tailLines, level, and search parameters with 400 and explicit error codes', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'daemon.log');
    await fs.writeFile(logPath, '');
    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });

    for (const query of [
      'tailLines=0',
      'tailLines=-5',
      'tailLines=1.5',
      `tailLines=${MAX_DAEMON_LOG_TAIL_LINES + 1}`,
      'tailLines=abc',
      'tailLines=1e2',
      'tailLines=10&tailLines=20',
    ]) {
      const res = await fetch(`${url}/daemon/logs?${query}`);
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
      expect(((await res.json()) as { code: string }).code).toBe(
        'invalid_tail_lines',
      );
    }

    for (const query of [
      'level=',
      'level=DEBUG',
      'level=TRACE',
      'level=INFO&level=WARN',
    ]) {
      const res = await fetch(`${url}/daemon/logs?${query}`);
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
      expect(((await res.json()) as { code: string }).code).toBe(
        'invalid_log_level',
      );
    }

    const tooLong = 'x'.repeat(MAX_DAEMON_LOG_SEARCH_LENGTH + 1);
    for (const query of [
      `search=${tooLong}`,
      'search=line1%0Aline2',
      'search=null%00byte',
      'search=esc%1Bseq',
      'search=a&search=b',
    ]) {
      const res = await fetch(`${url}/daemon/logs?${query}`);
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
      expect(((await res.json()) as { code: string }).code).toBe(
        'invalid_log_search',
      );
    }
  });

  it('returns structured 200 responses for stderr-only, missing logger, and missing log file', async () => {
    const noLogger = await startApp({});
    const noLoggerRes = await fetch(`${noLogger.url}/daemon/logs`);
    expect(noLoggerRes.status).toBe(200);
    expect((await noLoggerRes.json()) as DaemonLogsResponse).toMatchObject({
      available: false,
      reason: 'log_unavailable',
      entries: [],
    });

    const stderrOnly = await startApp({
      daemonLog: makeLogger({
        logPath: '',
        mode: 'stderr-only',
        health: 'ok',
      }),
    });
    const stderrRes = await fetch(`${stderrOnly.url}/daemon/logs`);
    expect(stderrRes.status).toBe(200);
    expect((await stderrRes.json()) as DaemonLogsResponse).toMatchObject({
      available: false,
      reason: 'stderr_only',
      mode: 'stderr-only',
      health: 'ok',
      entries: [],
    });

    const dir = await makeTempDir();
    const missingPath = path.join(dir, 'does-not-exist.log');
    const missingFile = await startApp({
      daemonLog: makeLogger({
        logPath: missingPath,
        mode: 'fallback',
        health: 'degraded',
      }),
    });
    const missingRes = await fetch(`${missingFile.url}/daemon/logs`);
    expect(missingRes.status).toBe(200);
    expect((await missingRes.json()) as DaemonLogsResponse).toMatchObject({
      available: false,
      reason: 'log_unavailable',
      mode: 'fallback',
      health: 'degraded',
      entries: [],
    });
  });

  it('rejects symlink and directory log paths with 403 and never leaks target contents', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'secret-target.txt');
    await fs.writeFile(target, 'TOP_SECRET_TARGET_CONTENT\n');
    const linkPath = path.join(dir, 'daemon.log');
    await fs.symlink(target, linkPath);

    const symlinkApp = await startApp({
      daemonLog: makeLogger({ logPath: linkPath }),
    });
    const symlinkRes = await fetch(`${symlinkApp.url}/daemon/logs`);
    expect(symlinkRes.status).toBe(403);
    const symlinkText = await symlinkRes.text();
    expect(symlinkText).not.toContain('TOP_SECRET_TARGET_CONTENT');
    expect((JSON.parse(symlinkText) as { code: string }).code).toBe(
      'log_path_rejected',
    );

    const dirApp = await startApp({
      daemonLog: makeLogger({ logPath: dir }),
    });
    const dirRes = await fetch(`${dirApp.url}/daemon/logs`);
    expect(dirRes.status).toBe(403);
    expect(((await dirRes.json()) as { code: string }).code).toBe(
      'log_path_rejected',
    );
  });

  it('parses multiline stack traces, filters by level and literal search, and slices to tailLines', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'daemon.log');
    const lines = [
      '2026-12-18T00:00:01.000Z [INFO] [DAEMON] runId=r1 pid=10 port=4170 route=/health ok',
      '2026-12-18T00:00:02.000Z [WARN] [DAEMON] runId=r1 pid=10 port=4170 slow route=([a-z]+)*$',
      '2026-12-18T00:00:03.000Z [ERROR] [DAEMON] runId=r1 pid=10 port=4170 acp crash',
      '  Error: boom in worker',
      '    at handleCrash (/app/worker.js:42:5)',
      '2026-12-18T00:00:04.000Z [ERROR] [DAEMON] runId=r1 pid=10 port=4170 second error',
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });

    // Case-insensitive level filter preserves multiline stack trace on ERROR
    const errRes = await fetch(`${url}/daemon/logs?level=error`);
    expect(errRes.status).toBe(200);
    const errBody = (await errRes.json()) as DaemonLogsResponse;
    expect(errBody.totalMatched).toBe(2);
    expect(errBody.returnedCount).toBe(2);
    expect(errBody.truncated).toBe(false);
    expect(errBody.entries[0]?.message).toContain('handleCrash');
    expect(errBody.entries[0]?.level).toBe('ERROR');

    // Literal search with regex metacharacters matches verbatim without RegExp
    const literalRes = await fetch(
      `${url}/daemon/logs?search=${encodeURIComponent('([a-z]+)*$')}`,
    );
    expect(literalRes.status).toBe(200);
    const literalBody = (await literalRes.json()) as DaemonLogsResponse;
    expect(literalBody.returnedCount).toBe(1);
    expect(literalBody.entries[0]?.level).toBe('WARN');

    // Search inside stack trace continuation line (case-insensitive)
    const stackRes = await fetch(`${url}/daemon/logs?search=HANDLECRASH`);
    const stackBody = (await stackRes.json()) as DaemonLogsResponse;
    expect(stackBody.returnedCount).toBe(1);
    expect(stackBody.entries[0]?.message).toContain('boom in worker');

    // tailLines slices from the end and sets truncated=true
    const slicedRes = await fetch(`${url}/daemon/logs?tailLines=2`);
    const slicedBody = (await slicedRes.json()) as DaemonLogsResponse;
    expect(slicedBody.totalMatched).toBe(4);
    expect(slicedBody.returnedCount).toBe(2);
    expect(slicedBody.truncated).toBe(true);
    expect(slicedBody.entries[0]?.message).toContain('acp crash');
    expect(slicedBody.entries[1]?.message).toContain('second error');
  });

  it('bounds reads to the trailing byte window on large files without corrupting UTF-8 lines', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'large-daemon.log');
    const chunks: string[] = [];
    for (let i = 0; i < 6500; i += 1) {
      chunks.push(
        `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=big pid=1 port=4170 seq=${i} 中文负载测试数据-${'a'.repeat(40)}\n`,
      );
    }
    const content = chunks.join('');
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(
      MAX_DAEMON_LOG_READ_BYTES,
    );
    await fs.writeFile(logPath, content, 'utf8');

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs?tailLines=5`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.available).toBe(true);
    expect(body.truncated).toBe(true);
    expect(body.fileSizeBytes).toBe(Buffer.byteLength(content, 'utf8'));
    expect(body.returnedCount).toBe(5);
    expect(body.entries[4]?.message).toContain('seq=6499');
    // Earliest line is outside the 512 KiB window so search cannot find it.
    const oldRes = await fetch(`${url}/daemon/logs?search=seq%3D0`);
    const oldBody = (await oldRes.json()) as DaemonLogsResponse;
    expect(oldBody.returnedCount).toBe(0);
    expect(oldBody.truncated).toBe(true);
    // No replacement characters from mid-codepoint slicing
    for (const entry of body.entries) {
      expect(entry.raw).not.toContain('\uFFFD');
    }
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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
    expect(body.entries[8]?.raw).toContain('recovered after unterminated pem');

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
    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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
    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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
    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    expect(combined).not.toContain('FirstBodyLine');
    expect(combined).not.toContain('AfterEndSecret');
    expect(combined).toContain('after-block benign ok');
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

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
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
      'secretValue=plain',
      'secret_key_base_count=7',
      'tokenizer=cl100k',
    ]) {
      expect(combined).toContain(benign);
    }
  });

  it('redacts JSON-escaped sensitive keys, keeps escape style and trailing benign fields', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'escaped-json-keys.log');
    const header = '2026-12-19T00:00:4';
    const lines = [
      String.raw`${header}0.000Z [WARN] [DAEMON] payload={\"password\":\"escSecretOne\"}`,
      String.raw`${header}1.000Z [WARN] [DAEMON] payload={\"dbPassword\":\"escDbPass\",\"webhookSecret\":\"escWebhook\",\"jwtSecretKey\":\"escJwtKey\",\"passphrase\":\"escPassphrase\"}`,
      String.raw`${header}2.000Z [WARN] [DAEMON] headers={\"x-api-key\":\"escApiKey\",\"authorization\":\"escAuthValue\"}`,
      String.raw`${header}3.000Z [WARN] [DAEMON] payload="{\"password\":\"p\\\"ssw0rdSecret\"}"`,
      String.raw`${header}4.000Z [WARN] [DAEMON] \"password\":\"escTrailSecret\" status=200 route=/daemon/logs`,
      String.raw`${header}5.000Z [WARN] [DAEMON] payload={\"password\":\"escUnclosedSecret${'\\'}`,
      String.raw`${header}6.000Z [INFO] [DAEMON] benign={\"token_type\":\"opaque\",\"tokens\":1500}`,
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    const secrets = [
      'escSecretOne',
      'escDbPass',
      'escWebhook',
      'escJwtKey',
      'escPassphrase',
      'escApiKey',
      'escAuthValue',
      'ssw0rdSecret',
      'escTrailSecret',
      'escUnclosedSecret',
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

    expect(combined).toContain(String.raw`\"[REDACTED]\"`);
    expect(combined).toContain('status=200');
    expect(combined).toContain('route=/daemon/logs');
    expect(combined).toContain(String.raw`\"token_type\":\"opaque\"`);
    expect(combined).toContain(String.raw`\"tokens\":1500`);
  });

  it('redacts escaped pairs at any depth and prefix while keeping sibling and trailing fields', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'escaped-siblings.log');
    const header = '2026-12-19T00:00:5';
    const doubleEscaped = JSON.stringify(
      JSON.stringify(
        JSON.stringify({ password: 'doubleEscSecret', user: 'alice' }),
      ),
    );
    const lines = [
      String.raw`${header}0.000Z [WARN] [DAEMON] payload={\"password\":\"sibSecretOne\",\"user\":\"BENIGN_AFTER_ESCAPED_ALICE\"}`,
      String.raw`${header}1.000Z [WARN] [DAEMON] \"password\":\"sibSecretTwo\"status=200`,
      String.raw`${header}2.000Z [WARN] [DAEMON] payload={\"password\":\"abc \\\"def ghij\"}`,
      `${header}3.000Z [WARN] [DAEMON] payload=${doubleEscaped}`,
      String.raw`${header}4.000Z [WARN] [DAEMON] {\"auth/api_key\":\"sibSlash\",\"api key\":\"sibSpace\",\"user@password\":\"sibAt\",\"用户password\":\"sibUnicode\",\"$password\":\"sibDollar\"}`,
      String.raw`${header}5.000Z [WARN] [DAEMON] {\u0022password\u0022:\u0022sibUnicodeQuote\u0022}`,
      String.raw`${header}6.000Z [WARN] [DAEMON] {\"password\"\u003a\"sibUnicodeColon\"}`,
      String.raw`${header}7.000Z [INFO] [DAEMON] benign={\"token_type\":\"opaque\",\"tokens\":1500,\"password_policy\":\"strict\"}`,
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    for (const secret of [
      'sibSecretOne',
      'sibSecretTwo',
      'doubleEscSecret',
      'sibSlash',
      'sibSpace',
      'sibAt',
      'sibUnicode',
      'sibDollar',
      'sibUnicodeQuote',
      'sibUnicodeColon',
      'def ghij',
    ]) {
      expect(combined).not.toContain(secret);
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(
        ((await probeRes.json()) as DaemonLogsResponse).returnedCount,
      ).toBe(0);
    }

    // Sibling and trailing fields survive redaction and stay searchable.
    for (const benign of [
      'BENIGN_AFTER_ESCAPED_ALICE',
      'status=200',
      String.raw`\"token_type\":\"opaque\"`,
      String.raw`\"tokens\":1500`,
      String.raw`\"password_policy\":\"strict\"`,
    ]) {
      expect(combined).toContain(benign);
    }
    const benignProbe = await fetch(
      `${url}/daemon/logs?search=BENIGN_AFTER_ESCAPED_ALICE`,
    );
    expect(
      ((await benignProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
  });

  it('redacts backslash-terminated, unquoted and double-escaped unicode pairs while keeping siblings', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'escaped-edge-shapes.log');
    const header = '2026-12-19T00:01:0';
    const backslashChain = JSON.stringify(
      JSON.stringify({
        password: 'bsTailSecret\\',
        api_key: 'bsChainNextSecret',
        user: 'BENIGN_BS_ALICE',
      }),
    );
    const unicodePayload = JSON.stringify(
      '{\\u0022password\\u0022:\\u0022bsStringifiedUniSecret\\u0022}',
    );
    const lines = [
      `${header}0.000Z [WARN] [DAEMON] payload=${backslashChain}`,
      String.raw`${header}1.000Z [WARN] [DAEMON] payload={\"password\":\"bsRawTail\\\",\"user\":\"BENIGN_BS_RAW\"}`,
      String.raw`${header}2.000Z [WARN] [DAEMON] {\"password\":bsUnquotedSolo}`,
      String.raw`${header}3.000Z [WARN] [DAEMON] \"password\"=bsUnquotedEq`,
      String.raw`${header}4.000Z [WARN] [DAEMON] {\"authorization\":bsUnquotedBearer}`,
      String.raw`${header}5.000Z [WARN] [DAEMON] {\"token\":987654321}`,
      String.raw`${header}6.000Z [WARN] [DAEMON] {\"password\":bsUnquotedSib,\"user\":\"BENIGN_BS_SIB\"}`,
      String.raw`${header}7.000Z [WARN] [DAEMON] {\\u0022password\\u0022:\\u0022bsDoubleUniSecret\\u0022}`,
      String.raw`${header}8.000Z [WARN] [DAEMON] {\"password\"\\u003a\"bsDoubleColonSecret\"}`,
      `${header}9.000Z [WARN] [DAEMON] payload=${unicodePayload}`,
      String.raw`2026-12-19T00:01:10.000Z [WARN] [DAEMON] {\\u0027password\\u0027:\\u0027bsDoubleSingleSecret\\u0027}`,
      String.raw`2026-12-19T00:01:11.000Z [INFO] [DAEMON] benign={\"token_type\":\"opaque\",\"tokens\":1500}`,
      `2026-12-19T00:01:12.000Z [WARN] [DAEMON] payload={"api key":"spaceKeySecret","user":"BENIGN_SPACE_ALICE"}`,
      `2026-12-19T00:01:13.000Z [WARN] [DAEMON] x api key=spaceHeaderSecret status=200`,
      String.raw`2026-12-19T00:01:14.000Z [WARN] [DAEMON] {\"password\":C:\dir\bsPathSecret}`,
      String.raw`2026-12-19T00:01:15.000Z [WARN] [DAEMON] {\"password\\\":\"keyBsSecret\"}`,
      String.raw`2026-12-19T00:01:16.000Z [WARN] [DAEMON] {\u0022password\u0022:\u0022prefix\\\u0022bsF1UniTail\u0022,\u0022user\u0022:\u0022BENIGN_F1_UNI\u0022}`,
      String.raw`2026-12-19T00:01:17.000Z [WARN] [DAEMON] {\"password\":\"prefix${'\\'.repeat(4)}\"bsF1RawTail\",\"user\":\"BENIGN_F1_RAW\"}`,
      `2026-12-19T00:01:18.000Z [WARN] [DAEMON] payload=${JSON.stringify('{\\u0022password\\u0022:\\u0022prefix\\\\\\u0022bsF1UniDouble\\u0022,\\u0022user\\u0022:\\u0022BENIGN_F1_D\\u0022}')}`,
      `2026-12-19T00:01:19.000Z [WARN] [DAEMON] Cookie: api key=bsF2CookieApiSecret; z=1`,
      `2026-12-19T00:01:20.000Z [WARN] [DAEMON] Cookie: private key=bsF2CookiePrivateSecret`,
      `2026-12-19T00:01:21.000Z [WARN] [DAEMON] Cookie: api key="bsF2CookieQuotedSecret"`,
      String.raw`2026-12-19T00:01:22.000Z [WARN] [DAEMON] {\"password\\u0022:\"bsF3MixedSecret\"}`,
      String.raw`2026-12-19T00:01:23.000Z [WARN] [DAEMON] upstream password=\"multiFieldSecret\" host=\"orders.example\" status=503`,
      String.raw`2026-12-19T00:01:24.000Z [WARN] [DAEMON] upstream password=\"truncLineSecret tail`,
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs?tailLines=500`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');

    for (const secret of [
      'bsTailSecret',
      'bsChainNextSecret',
      'bsRawTail',
      'bsUnquotedSolo',
      'bsUnquotedEq',
      'bsUnquotedBearer',
      '987654321',
      'bsUnquotedSib',
      'bsDoubleUniSecret',
      'bsDoubleColonSecret',
      'bsStringifiedUniSecret',
      'bsDoubleSingleSecret',
      'spaceKeySecret',
      'spaceHeaderSecret',
      'bsPathSecret',
      'keyBsSecret',
      'bsF1UniTail',
      'bsF1RawTail',
      'bsF1UniDouble',
      'bsF2CookieApiSecret',
      'bsF2CookiePrivateSecret',
      'bsF2CookieQuotedSecret',
      'bsF3MixedSecret',
      'multiFieldSecret',
      'truncLineSecret',
    ]) {
      expect(combined).not.toContain(secret);
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(
        ((await probeRes.json()) as DaemonLogsResponse).returnedCount,
      ).toBe(0);
    }

    // The close of a backslash-terminated value keeps its delimiter, so the
    // next field stays a recognizable, searchable sibling.
    for (const benign of [
      'BENIGN_BS_ALICE',
      'BENIGN_BS_SIB',
      'BENIGN_SPACE_ALICE',
      'status=200',
      String.raw`[REDACTED]\",\"api_key\"`,
      String.raw`\"user\":\"BENIGN_BS_SIB\"`,
      String.raw`benign={\"token_type\":\"opaque\",\"tokens\":1500}`,
      'BENIGN_F1_UNI',
      'BENIGN_F1_RAW',
      'BENIGN_F1_D',
      'Cookie: [REDACTED]',
      String.raw`host=\"orders.example\"`,
      String.raw`password=\"[REDACTED]`,
    ]) {
      expect(combined).toContain(benign);
    }
    const benignProbe = await fetch(
      `${url}/daemon/logs?search=BENIGN_BS_ALICE`,
    );
    expect(
      ((await benignProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
    const siblingProbe = await fetch(
      `${url}/daemon/logs?search=orders.example`,
    );
    expect(
      ((await siblingProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
  });

  it('redacts writer-encoded error quotes and numeric tokens before the route serves them', async () => {
    const dir = await makeTempDir();
    const logger = await initDaemonLogger({
      boundWorkspace: dir,
      baseDir: dir,
      runId: 'run-redact-writer',
      stderr: () => {},
    });
    logger.warn('failed', {
      error: 'upstream password="writerCtxSecret" refused',
      status: 403,
    });
    logger.warn('numeric', { token: 674829135, code: 401 });
    logger.warn('numeric-json', { raw: '{"token":674829136,"code":401}' });
    logger.warn('benign', { user: 'writerBenignAlice' });
    await logger.flush();
    const logPath = logger.getLogPath();
    await logger.close();

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs?tailLines=50`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries
      .map((entry) => `${entry.message}\n${entry.raw}`)
      .join('\n');

    for (const secret of ['writerCtxSecret', '674829135', '674829136']) {
      expect(combined).not.toContain(secret);
      const probeRes = await fetch(
        `${url}/daemon/logs?search=${encodeURIComponent(secret)}`,
      );
      expect(
        ((await probeRes.json()) as DaemonLogsResponse).returnedCount,
      ).toBe(0);
    }
    expect(combined).toContain('password=\\"[REDACTED]\\"');
    expect(combined).toContain('status=403');
    expect(combined).toContain('"token":[REDACTED]');
    expect(combined).toContain('"code":401');

    const benignProbe = await fetch(
      `${url}/daemon/logs?search=writerBenignAlice`,
    );
    expect(
      ((await benignProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
  });

  it('redacts a record-cap truncation that cuts the secret before its closing quote', async () => {
    const maxRecordBytes = 256 * 1024;
    const secret = 'truncCapSecret';
    const probeDir = await makeTempDir();
    const probeLogger = await initDaemonLogger({
      boundWorkspace: probeDir,
      baseDir: probeDir,
      runId: 'run-redact-cap',
      stderr: () => {},
      policy: { maxRecordBytes: 500_000 },
    });
    const baseError = `${'P'.repeat(1000)} password="${secret}" ${'Q'.repeat(200)}`;
    probeLogger.warn('msg', { error: baseError });
    await probeLogger.flush();
    const baseRecord = (await fs.readFile(probeLogger.getLogPath(), 'utf8'))
      .split('\n')
      .find((line) => line.includes(secret))!;
    await probeLogger.close();
    const baseLayoutBytes = Buffer.byteLength(baseRecord);
    const secretStart =
      Buffer.byteLength(baseRecord.slice(0, baseRecord.indexOf(secret))) - 1000;
    const markerBytes = (originalBytes: number) =>
      Buffer.byteLength(`\n[truncated originalBytes=${originalBytes}]\n`);
    let padding = -1;
    for (let extra = 1000; extra < maxRecordBytes; extra += 1) {
      const recordBytes = baseLayoutBytes - 1000 + extra;
      if (recordBytes <= maxRecordBytes) continue;
      const cut = maxRecordBytes - markerBytes(recordBytes);
      const start = secretStart + extra;
      if (cut >= start + secret.length && cut <= start + secret.length + 1) {
        padding = extra;
        break;
      }
    }
    expect(padding).toBeGreaterThan(0);

    const dir = await makeTempDir();
    const logger = await initDaemonLogger({
      boundWorkspace: dir,
      baseDir: dir,
      runId: 'run-redact-cap',
      stderr: () => {},
    });
    logger.warn('msg', {
      error: `${'P'.repeat(padding)} password="${secret}" ${'Q'.repeat(200)}`,
    });
    logger.warn('after', { user: 'afterTruncAlice' });
    await logger.flush();
    const logPath = logger.getLogPath();
    await logger.close();

    const rawLog = await fs.readFile(logPath, 'utf8');
    // Fixture premise: the cap keeps the whole secret and cuts its closing
    // escaped quote, leaving an unterminated value on the record line.
    expect(rawLog).toContain('[truncated originalBytes=');
    expect(rawLog).toContain(secret);
    expect(rawLog).not.toContain(`${secret}\\"`);

    const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
    const res = await fetch(`${url}/daemon/logs?tailLines=50`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries
      .map((entry) => `${entry.message}\n${entry.raw}`)
      .join('\n');
    expect(combined).not.toContain(secret);
    expect(combined).toContain(String.raw`password=\"[REDACTED]`);
    const secretProbe = await fetch(`${url}/daemon/logs?search=${secret}`);
    expect(
      ((await secretProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(0);
    // The next record after the truncated one stays intact and searchable.
    const afterProbe = await fetch(`${url}/daemon/logs?search=afterTruncAlice`);
    expect(
      ((await afterProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
  });

  it('runs redaction in linear time on adversarial inputs without ReDoS', () => {
    const backslashRun = `${'\\'.repeat(50_000)}x`;
    const adversarial = [
      backslashRun,
      `Authorization:${' '.repeat(50_000)}x`,
      `Authorization: Digest ${'a=b, '.repeat(10_000)}`,
      `Bearer${' '.repeat(50_000)}!`,
      `Cookie: ${'a=1; '.repeat(10_000)}b="quoted \\"val\\""`,
      `headers="Cookie: ${'\\'.repeat(50_000)}x" status=502`,
      String.raw`headers="Cookie: sid=fixture" note="host=\"billing.example\"" status=502 header example`,
      'Cookie: a=1 x= '.repeat(8000),
      `Cookie: ${'a '.repeat(2000)}z=1`,
      'Cookie: sid=abc message="ok; done" status=502 '.repeat(3000),
      `token=${'a'.repeat(50_000)}`,
      `"api_key":${' '.repeat(50_000)}"val"`,
      `{"password":"${'a\\"'.repeat(15_000)}end"}`,
      `${'a-'.repeat(25_000)}notauri`,
      `sk-${'a'.repeat(50_000)}!`,
      `api${' '.repeat(50_000)}key${' '.repeat(50_000)}novalue`,
      String.raw`password=\"${'a'.repeat(50_000)}`,
      `"token":${'a'.repeat(50_000)}`,
      `https://${'user:pass@'.repeat(5_000)}host/${'a:b'.repeat(5_000)}`,
      `Cookie: ${'k=   '.repeat(5_000)}v`,
      `Cookie: ${'a= x,Set-Cookie: '.repeat(5_000)}sid=v`,
    ].join('\n');

    const started = performance.now();
    const out = redactDaemonLogText(adversarial);
    const elapsedMs = performance.now() - started;

    expect(out).toContain('token=[REDACTED]');
    expect(out).toContain(backslashRun);
    expect(out).toContain('status=502');
    expect(out).toContain('billing.example');
    expect(elapsedMs).toBeLessThan(500);
  });
});
