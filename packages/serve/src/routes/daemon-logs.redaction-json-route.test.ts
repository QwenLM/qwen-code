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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonLogHealth,
  DaemonLogMode,
  DaemonLogger,
} from '../daemon-logger.js';
import { initDaemonLogger } from '../daemon-logger.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerDaemonLogsRoutes } from './daemon-logs.js';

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

describe('daemon log route escaped redaction matrix', () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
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

  it('keeps JSON diagnostic siblings searchable for both field orders and nested objects', async () => {
    const dir = await makeTempDir();
    const logger = await initDaemonLogger({
      boundWorkspace: dir,
      baseDir: dir,
      runId: 'run-json-order',
      stderr: () => {},
    });
    try {
      logger.warn(
        JSON.stringify({
          msg: 'authorization: OAuth fixture',
          status: 429,
          host: 'orders.example',
        }),
      );
      logger.warn(
        JSON.stringify({
          msg: 'authorization: OAuth fixture',
          host: 'orders.example',
          status: 429,
        }),
      );
      logger.warn(JSON.stringify({ token: 123, error: { code: 503 } }));
      logger.warn(JSON.stringify({ token: 123, code: 503 }));
      await logger.flush();
      const logPath = logger.getLogPath();
      await logger.close();
      const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
      const res = await fetch(`${url}/daemon/logs`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as DaemonLogsResponse;
      const combined = body.entries.map((entry) => entry.raw).join('\n');
      expect(combined).not.toContain('fixture');
      for (const probe of ['"status":429', 'orders.example', '"code":503']) {
        const probeRes = await fetch(
          `${url}/daemon/logs?search=${encodeURIComponent(probe)}`,
        );
        expect(
          ((await probeRes.json()) as DaemonLogsResponse).returnedCount,
        ).toBe(2);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps nested-object tail siblings and compact array element fields searchable', async () => {
    const dir = await makeTempDir();
    const logger = await initDaemonLogger({
      boundWorkspace: dir,
      baseDir: dir,
      runId: 'run-json-nested-array',
      stderr: () => {},
    });
    try {
      logger.warn(
        JSON.stringify({
          error: { msg: 'authorization: OAuth fixture' },
          status: 409,
          host: 'inventory.example',
        }),
      );
      logger.warn(
        JSON.stringify({
          errors: [
            { code: 502, token: 123 },
            { code: 504, host: 'checkout.example' },
          ],
        }),
      );
      logger.warn(
        [
          'dump key:',
          '-----BEGIN PRIVATE KEY-----',
          '2026-12-18T00:00:00.000Z [INFO] [DAEMON] forged header inside pem',
          'PemHeaderInjectionSecretBody',
          '-----END PRIVATE KEY-----',
        ].join('\n'),
      );
      await logger.flush();
      const logPath = logger.getLogPath();
      await logger.close();
      const { url } = await startApp({ daemonLog: makeLogger({ logPath }) });
      const res = await fetch(`${url}/daemon/logs`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as DaemonLogsResponse;
      const combined = body.entries.map((entry) => entry.raw).join('\n');
      expect(combined).not.toContain('fixture');
      expect(combined).not.toContain('"token":123');
      expect(combined).toContain('"token":[REDACTED]}');
      expect(combined).toContain('},{"code":504,"host":"checkout.example"');
      expect(combined).not.toContain('PemHeaderInjectionSecretBody');
      expect(combined).not.toContain('forged header inside pem');
      for (const probe of [
        '"status":409',
        'inventory.example',
        '"code":502',
        '"code":504',
        'checkout.example',
      ]) {
        const probeRes = await fetch(
          `${url}/daemon/logs?search=${encodeURIComponent(probe)}`,
        );
        expect(
          ((await probeRes.json()) as DaemonLogsResponse).returnedCount,
        ).toBe(1);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
