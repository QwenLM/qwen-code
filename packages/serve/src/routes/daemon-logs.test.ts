/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DaemonLogsResponse } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DAEMON_LOG_TAIL_LINES,
  MAX_DAEMON_LOG_READ_BYTES,
  MAX_DAEMON_LOG_SEARCH_LENGTH,
  MAX_DAEMON_LOG_TAIL_LINES,
  parseDaemonLogEntries,
  redactDaemonLogText,
} from './daemon-logs.js';
import {
  createDaemonLogsRouteHarness,
  makeTestDaemonLogger,
} from './daemon-logs.test-helpers.js';

describe('registerDaemonLogsRoutes', () => {
  const harness = createDaemonLogsRouteHarness();
  const { startApp, makeTempDir } = harness;

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.cleanup();
  });

  it('keeps the documented daemon log query limits pinned', () => {
    expect(DEFAULT_DAEMON_LOG_TAIL_LINES).toBe(200);
    expect(MAX_DAEMON_LOG_TAIL_LINES).toBe(500);
    expect(MAX_DAEMON_LOG_SEARCH_LENGTH).toBe(200);
  });

  it('rejects non-primary listeners and missing/wrong runtime credentials with 403 logs_connection_unsupported', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'daemon.log');
    await fs.writeFile(
      logPath,
      '2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=a pid=1 ready\n',
    );
    const daemonLog = makeTestDaemonLogger({ logPath });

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
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });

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
      daemonLog: makeTestDaemonLogger({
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
    const emptyPath = await startApp({
      daemonLog: makeTestDaemonLogger({
        logPath: '',
        mode: 'stable',
        health: 'ok',
      }),
    });
    const emptyPathRes = await fetch(`${emptyPath.url}/daemon/logs`);
    expect(emptyPathRes.status).toBe(200);
    expect((await emptyPathRes.json()) as DaemonLogsResponse).toMatchObject({
      available: false,
      reason: 'log_unavailable',
      mode: 'stable',
      entries: [],
    });

    const missingPath = path.join(dir, 'does-not-exist.log');
    const missingFile = await startApp({
      daemonLog: makeTestDaemonLogger({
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

  it('returns structured 500 daemon_logs_read_failed when opening the log fails', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'daemon.log');
    await fs.writeFile(
      logPath,
      '2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=a pid=1 ready\n',
    );
    const openSpy = vi
      .spyOn(nodeFs.promises, 'open')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await res.json()) as { code: string }).toMatchObject({
      code: 'daemon_logs_read_failed',
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects symlink and directory log paths with 403 and never leaks target contents', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'secret-target.txt');
    await fs.writeFile(target, 'TOP_SECRET_TARGET_CONTENT\n');
    const linkPath = path.join(dir, 'daemon.log');
    await fs.symlink(target, linkPath);

    const symlinkApp = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath: linkPath }),
    });
    const symlinkRes = await fetch(`${symlinkApp.url}/daemon/logs`);
    expect(symlinkRes.status).toBe(403);
    const symlinkText = await symlinkRes.text();
    expect(symlinkText).not.toContain('TOP_SECRET_TARGET_CONTENT');
    expect((JSON.parse(symlinkText) as { code: string }).code).toBe(
      'log_path_rejected',
    );

    const dirApp = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath: dir }),
    });
    const dirRes = await fetch(`${dirApp.url}/daemon/logs`);
    expect(dirRes.status).toBe(403);
    expect(((await dirRes.json()) as { code: string }).code).toBe(
      'log_path_rejected',
    );
  });

  it('rejects an atomic symlink swap between lstat and open, and a non-regular opened handle', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'swap-secret-target.txt');
    await fs.writeFile(target, 'OPEN_SWAP_TARGET_SECRET_CONTENT\n');
    const linkPath = path.join(dir, 'daemon.log');
    await fs.symlink(target, linkPath);

    const realLstat = nodeFs.promises.lstat.bind(nodeFs.promises);
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation((async (
      candidate: nodeFs.PathLike,
      options?: nodeFs.StatOptions,
    ) => {
      if (typeof candidate === 'string' && candidate === linkPath) {
        return {
          isSymbolicLink: () => false,
          isFile: () => true,
        } as unknown as nodeFs.Stats;
      }
      return realLstat(candidate, options as nodeFs.StatOptions);
    }) as typeof nodeFs.promises.lstat);

    const swappedApp = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath: linkPath }),
    });
    const swappedRes = await fetch(`${swappedApp.url}/daemon/logs`);
    expect(swappedRes.status).toBe(403);
    const swappedText = await swappedRes.text();
    expect(swappedText).not.toContain('OPEN_SWAP_TARGET_SECRET_CONTENT');
    expect((JSON.parse(swappedText) as { code: string }).code).toBe(
      'log_path_rejected',
    );

    vi.restoreAllMocks();
    const regularPath = path.join(dir, 'regular.log');
    await fs.writeFile(
      regularPath,
      '2026-12-18T00:00:00.000Z [INFO] [DAEMON] benign\n',
    );
    const closeSpy = vi.fn(async () => {});
    vi.spyOn(nodeFs.promises, 'open').mockResolvedValue({
      stat: async () => ({ isFile: () => false }),
      close: closeSpy,
    } as unknown as nodeFs.promises.FileHandle);
    const fakeHandleApp = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath: regularPath }),
    });
    const fakeHandleRes = await fetch(`${fakeHandleApp.url}/daemon/logs`);
    expect(fakeHandleRes.status).toBe(403);
    expect(((await fakeHandleRes.json()) as { code: string }).code).toBe(
      'log_path_rejected',
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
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

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });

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

    // Combined level + search pair sent together by the Web Shell
    const combinedRes = await fetch(
      `${url}/daemon/logs?level=ERROR&search=${encodeURIComponent('crash')}`,
    );
    expect(combinedRes.status).toBe(200);
    const combinedBody = (await combinedRes.json()) as DaemonLogsResponse;
    expect(combinedBody.totalMatched).toBe(1);
    expect(combinedBody.returnedCount).toBe(1);
    expect(combinedBody.entries[0]?.message).toContain('acp crash');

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
    for (let i = 0; i < 800; i += 1) {
      chunks.push(
        `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=big pid=1 port=4170 seq=${i} 中文负载测试数据-${'a'.repeat(1400)}\n`,
      );
    }
    const content = chunks.join('');
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(
      MAX_DAEMON_LOG_READ_BYTES,
    );
    await fs.writeFile(logPath, content, 'utf8');

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.available).toBe(true);
    expect(body.truncated).toBe(true);
    expect(body.fileSizeBytes).toBe(Buffer.byteLength(content, 'utf8'));
    expect(body.returnedCount).toBe(body.totalMatched);
    expect(body.returnedCount).toBeGreaterThan(0);
    expect(body.entries[body.returnedCount - 1]?.message).toContain('seq=799');
    // The window head lands inside the returned records, so a missed UTF-8
    // repair would show up as U+FFFD in the first returned entry.
    expect(body.entries[0]?.raw).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.entries[0]?.raw).not.toContain('\uFFFD');
    for (const entry of body.entries) {
      expect(entry.raw).not.toContain('\uFFFD');
      expect(entry.level).not.toBe('UNKNOWN');
    }
    // Earliest line is outside the 512 KiB window so search cannot find it.
    const oldRes = await fetch(`${url}/daemon/logs?search=seq%3D0`);
    const oldBody = (await oldRes.json()) as DaemonLogsResponse;
    expect(oldBody.returnedCount).toBe(0);
    expect(oldBody.truncated).toBe(true);
  });

  it('fails closed when the tail window starts inside a PEM private-key block', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-window-daemon.log');
    const record = (i: number, payload: string) =>
      `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=pem pid=1 seq=${i} payload=${payload}\n`;
    let prefix = '';
    let n = 0;
    while (prefix.length < 560_000) {
      prefix += record(n, 'x'.repeat(80));
      n += 1;
    }
    const bodyMarker = 'PEMWINDOWBODYSTROKE';
    const bodyLine = `${bodyMarker}${'A'.repeat(40)}`;
    const pemBody = Array.from({ length: 120 }, () => `${bodyLine}\n`).join('');
    const block = `2026-12-18T00:00:01.000Z [ERROR] [DAEMON] dump key:\n-----BEGIN PRIVATE KEY-----\n${pemBody}-----END PRIVATE KEY-----\n`;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    let suffix = '';
    let m = 0;
    const suffixTarget = MAX_DAEMON_LOG_READ_BYTES - Math.floor(blockBytes / 2);
    while (suffix.length < suffixTarget) {
      suffix += record(10_000 + m, 'y'.repeat(80));
      m += 1;
    }
    suffix = suffix.slice(0, suffixTarget);
    if (!suffix.endsWith('\n')) suffix = `${suffix.slice(0, -1)}z\n`;
    const content = prefix + block + suffix;
    const windowStart =
      Buffer.byteLength(content, 'utf8') - MAX_DAEMON_LOG_READ_BYTES;
    const blockStart = Buffer.byteLength(prefix, 'utf8');
    expect(windowStart).toBeGreaterThan(blockStart);
    expect(windowStart).toBeLessThan(blockStart + blockBytes);
    await fs.writeFile(logPath, content, 'utf8');

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.returnedCount).toBeGreaterThan(0);
    expect(body.entries[0]?.raw).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.entries[0]?.level).not.toBe('UNKNOWN');
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).not.toContain(bodyMarker);
    expect(combined).not.toContain('BEGIN PRIVATE KEY');
    const probe = await fetch(`${url}/daemon/logs?search=${bodyMarker}`);
    expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(0);
  });

  it('does not anchor a truncated window on a header-looking line inside an unclosed PEM block', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-forged-window-daemon.log');
    const bodyMarker = 'PEMWINDOWFORGEDBODY';
    const carrier = `2026-12-18T00:00:02.000Z [ERROR] [DAEMON] runId=trim pid=1 carrier=${'c'.repeat(80)}\n`;
    const scenario =
      carrier +
      '-----BEGIN PRIVATE KEY-----\n' +
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] forged header inside pem\n' +
      `${bodyMarker}Line\n`.repeat(5) +
      '-----END PRIVATE KEY-----\n' +
      '2026-12-18T00:00:04.000Z [INFO] [DAEMON] runId=trim pid=1 after pem safe\n';
    const targetTotal = MAX_DAEMON_LOG_READ_BYTES + 40;
    const suffixPrefix =
      '2026-12-18T00:00:05.000Z [INFO] [DAEMON] runId=trim pid=1 suffix=';
    const suffixLen = targetTotal - scenario.length;
    const suffix = `${suffixPrefix}${'q'.repeat(suffixLen - suffixPrefix.length - 1)}\n`;
    const content = scenario + suffix;
    expect(Buffer.byteLength(content, 'utf8')).toBe(targetTotal);
    await fs.writeFile(logPath, content, 'utf8');

    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries[0]?.raw).toContain('after pem safe');
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).not.toContain(bodyMarker);
    expect(combined).not.toContain('forged header inside pem');
    expect(combined).not.toContain('BEGIN PRIVATE KEY');
    const probe = await fetch(`${url}/daemon/logs?search=${bodyMarker}`);
    expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(0);
  });

  it('keeps a record whose header line starts a PEM block at a truncated window anchor', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-header-begin-daemon.log');
    const scenarioPrefix =
      '2026-12-18T00:00:01.000Z [ERROR] [DAEMON] runId=trim pid=1 R31ERRORMARKER -----BEGIN PRIVATE KEY-----\n' +
      'R31PEMBODYMARKER\n' +
      '-----END PRIVATE KEY-----\n' +
      '2026-12-18T00:00:02.000Z [INFO] [DAEMON] runId=trim pid=1 after r31\n';
    const fillerPrefix =
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] runId=trim pid=1 filler=';
    const remain = MAX_DAEMON_LOG_READ_BYTES - 10 - scenarioPrefix.length;
    const scenario =
      scenarioPrefix +
      `${fillerPrefix}${'z'.repeat(remain - fillerPrefix.length - 1)}\n`;
    expect(Buffer.byteLength(scenario, 'utf8')).toBe(
      MAX_DAEMON_LOG_READ_BYTES - 10,
    );
    const padding = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=trim pid=1 padline\n${'p'.repeat(80)}\n`;
    await fs.writeFile(logPath, padding + scenario, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries[0]?.raw).toContain('R31ERRORMARKER');
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).toContain('after r31');
    expect(combined).not.toContain('R31PEMBODYMARKER');
    const errorProbe = await fetch(`${url}/daemon/logs?search=R31ERRORMARKER`);
    expect(
      ((await errorProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
    const bodyProbe = await fetch(`${url}/daemon/logs?search=R31PEMBODYMARKER`);
    expect(((await bodyProbe.json()) as DaemonLogsResponse).returnedCount).toBe(
      0,
    );
  });

  it('keeps a record before a PEM block at a truncated window leading edge', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-pre-record-daemon.log');
    const scenarioPrefix =
      '2026-12-18T00:00:01.000Z [INFO] [DAEMON] runId=trim pid=1 PRERECORDMARKER\n' +
      '-----BEGIN PRIVATE KEY-----\n' +
      'PEMPRERECORDBODY\n' +
      '-----END PRIVATE KEY-----\n' +
      '2026-12-18T00:00:02.000Z [INFO] [DAEMON] runId=trim pid=1 after block\n';
    const fillerPrefix =
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] runId=trim pid=1 filler=';
    const remain = MAX_DAEMON_LOG_READ_BYTES - 10 - scenarioPrefix.length;
    const scenario =
      scenarioPrefix +
      `${fillerPrefix}${'z'.repeat(remain - fillerPrefix.length - 1)}\n`;
    const padding = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=trim pid=1 padline\n${'p'.repeat(80)}\n`;
    expect(Buffer.byteLength(scenario, 'utf8')).toBe(
      MAX_DAEMON_LOG_READ_BYTES - 10,
    );
    await fs.writeFile(logPath, padding + scenario, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).toContain('PRERECORDMARKER');
    expect(combined).toContain('after block');
    expect(combined).not.toContain('PEMPRERECORDBODY');
    const preProbe = await fetch(`${url}/daemon/logs?search=PRERECORDMARKER`);
    expect(((await preProbe.json()) as DaemonLogsResponse).returnedCount).toBe(
      1,
    );
  });

  it('fails closed when a truncated window starts an unterminated PEM block', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-unterminated-window-daemon.log');
    const bodyMarker = 'PEMUNTERMINATEDWINDOWBODY';
    const scenarioPrefix =
      '-----BEGIN PRIVATE KEY-----\n' +
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] forged header inside unterminated pem\n' +
      `${bodyMarker}Line\n`;
    const fillerPrefix =
      '2026-12-18T00:00:05.000Z [INFO] [DAEMON] runId=trim pid=1 filler=';
    const remain = MAX_DAEMON_LOG_READ_BYTES - 10 - scenarioPrefix.length;
    const scenario =
      scenarioPrefix +
      `${fillerPrefix}${'q'.repeat(remain - fillerPrefix.length - 1)}\n`;
    expect(Buffer.byteLength(scenario, 'utf8')).toBe(
      MAX_DAEMON_LOG_READ_BYTES - 10,
    );
    const padding = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=trim pid=1 padline\n${'p'.repeat(80)}\n`;
    await fs.writeFile(logPath, padding + scenario, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries).toEqual([]);
    const probe = await fetch(`${url}/daemon/logs?search=${bodyMarker}`);
    expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(0);
  });

  it('skips a forged anchor when its unanchored PEM block END follows in the window', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-unanchored-end-daemon.log');
    const bodyMarker = 'PEMUNANCHOREDENDMARKER';
    const scenarioPrefix =
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] runId=trim pid=1 FORGEDANCHORUNANCHORED\n' +
      `${bodyMarker}Line\n` +
      '-----END PRIVATE KEY-----\n' +
      'AFTERENDCONTINUATIONMARKER\n' +
      '2026-12-18T00:00:04.000Z [INFO] [DAEMON] runId=trim pid=1 AFTERUNANCHOREDBLOCK\n';
    const fillerPrefix =
      '2026-12-18T00:00:05.000Z [INFO] [DAEMON] runId=trim pid=1 filler=';
    const remain = MAX_DAEMON_LOG_READ_BYTES - 10 - scenarioPrefix.length;
    const scenario =
      scenarioPrefix +
      `${fillerPrefix}${'z'.repeat(remain - fillerPrefix.length - 1)}\n`;
    expect(Buffer.byteLength(scenario, 'utf8')).toBe(
      MAX_DAEMON_LOG_READ_BYTES - 10,
    );
    const padding = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=trim pid=1 padline\n${'p'.repeat(80)}\n`;
    await fs.writeFile(logPath, padding + scenario, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries[0]?.raw).toContain('AFTERUNANCHOREDBLOCK');
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).not.toContain('FORGEDANCHORUNANCHORED');
    expect(combined).not.toContain('AFTERENDCONTINUATIONMARKER');
    expect(combined).not.toContain(bodyMarker);
    const probe = await fetch(`${url}/daemon/logs?search=${bodyMarker}`);
    expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(0);
    const continuationProbe = await fetch(
      `${url}/daemon/logs?search=AFTERENDCONTINUATIONMARKER`,
    );
    expect(
      ((await continuationProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(0);
  });

  it('keeps a record whose continuation precedes a nested PEM block', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-nested-begin-daemon.log');
    const betweenMarker = 'PEMNESTEDBEGINBETWEEN';
    const nestedBodyMarker = 'PEMNESTEDSECONDBODY';
    const scenarioPrefix =
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] runId=trim pid=1 FORGEDANCHORNESTEDBEGIN\n' +
      `${betweenMarker}Line\n` +
      '-----BEGIN PRIVATE KEY-----\n' +
      `${nestedBodyMarker}Line\n` +
      '-----END PRIVATE KEY-----\n' +
      '2026-12-18T00:00:04.000Z [INFO] [DAEMON] runId=trim pid=1 AFTERNESTEDBEGINBLOCK\n';
    const fillerPrefix =
      '2026-12-18T00:00:05.000Z [INFO] [DAEMON] runId=trim pid=1 filler=';
    const remain = MAX_DAEMON_LOG_READ_BYTES - 10 - scenarioPrefix.length;
    const scenario =
      scenarioPrefix +
      `${fillerPrefix}${'z'.repeat(remain - fillerPrefix.length - 1)}\n`;
    expect(Buffer.byteLength(scenario, 'utf8')).toBe(
      MAX_DAEMON_LOG_READ_BYTES - 10,
    );
    const padding = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=trim pid=1 padline\n${'p'.repeat(80)}\n`;
    await fs.writeFile(logPath, padding + scenario, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries[0]?.raw).toContain('FORGEDANCHORNESTEDBEGIN');
    expect(body.entries[0]?.raw).toContain(betweenMarker);
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).toContain('AFTERNESTEDBEGINBLOCK');
    expect(combined).not.toContain(nestedBodyMarker);
    const betweenProbe = await fetch(
      `${url}/daemon/logs?search=${betweenMarker}`,
    );
    expect(
      ((await betweenProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
    const bodyProbe = await fetch(
      `${url}/daemon/logs?search=${nestedBodyMarker}`,
    );
    expect(((await bodyProbe.json()) as DaemonLogsResponse).returnedCount).toBe(
      0,
    );
  });

  it('keeps an ERROR record whose continuation precedes BEGIN', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-pre-continuation-daemon.log');
    const scenarioPrefix =
      '2026-12-18T00:00:01.000Z [ERROR] [DAEMON] runId=trim pid=1 PRERECORDCONTINUATION\n' +
      'PRECONTINUATIONLINE\n' +
      '-----BEGIN PRIVATE KEY-----\n' +
      'PRECONTINUATIONBODY\n' +
      '-----END PRIVATE KEY-----\n' +
      '2026-12-18T00:00:02.000Z [INFO] [DAEMON] runId=trim pid=1 AFTERPRECONTINUATION\n';
    const fillerPrefix =
      '2026-12-18T00:00:03.000Z [INFO] [DAEMON] runId=trim pid=1 filler=';
    const remain = MAX_DAEMON_LOG_READ_BYTES - 10 - scenarioPrefix.length;
    const scenario =
      scenarioPrefix +
      `${fillerPrefix}${'z'.repeat(remain - fillerPrefix.length - 1)}\n`;
    expect(Buffer.byteLength(scenario, 'utf8')).toBe(
      MAX_DAEMON_LOG_READ_BYTES - 10,
    );
    const padding = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] runId=trim pid=1 padline\n${'p'.repeat(80)}\n`;
    await fs.writeFile(logPath, padding + scenario, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(
      `${url}/daemon/logs?tailLines=${MAX_DAEMON_LOG_TAIL_LINES}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.entries[0]?.level).toBe('ERROR');
    expect(body.entries[0]?.raw).toContain('PRERECORDCONTINUATION');
    expect(body.entries[0]?.raw).toContain('PRECONTINUATIONLINE');
    const combined = body.entries.map((e) => e.raw).join('\n');
    expect(combined).toContain('AFTERPRECONTINUATION');
    expect(combined).not.toContain('PRECONTINUATIONBODY');
    const errorProbe = await fetch(
      `${url}/daemon/logs?search=PRERECORDCONTINUATION`,
    );
    expect(
      ((await errorProbe.json()) as DaemonLogsResponse).returnedCount,
    ).toBe(1);
    const bodyProbe = await fetch(
      `${url}/daemon/logs?search=PRECONTINUATIONBODY`,
    );
    expect(((await bodyProbe.json()) as DaemonLogsResponse).returnedCount).toBe(
      0,
    );
  });

  it('returns no partial fragment when a truncated window has no newline', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'single-line-daemon.log');
    const content = `2026-12-18T00:00:00.000Z [INFO] [DAEMON] ${'中文'.repeat(MAX_DAEMON_LOG_READ_BYTES / 3 + 1000)}`;
    await fs.writeFile(logPath, content, 'utf8');
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.returnedCount).toBe(0);
    expect(body.entries).toEqual([]);
    const combined = JSON.stringify(body);
    expect(combined).not.toContain('\uFFFD');
  });

  it('runs redaction in linear time on adversarial inputs without ReDoS', () => {
    const makeAdversarial = (scale: number) => {
      const backslashRun = `${'\\'.repeat(50_000 * scale)}x`;
      const lines = [
        backslashRun,
        `Authorization:${' '.repeat(50_000 * scale)}x`,
        `Authorization: Digest ${'a=b, '.repeat(10_000 * scale)}`,
        `Bearer${' '.repeat(50_000 * scale)}!`,
        `Cookie: ${'a=1; '.repeat(10_000 * scale)}b="quoted \\"val\\""`,
        `headers="Cookie: ${'\\'.repeat(50_000 * scale)}x" status=502`,
        String.raw`headers="Cookie: sid=fixture" note="host=\"billing.example\"" status=502 header example`,
        'Cookie: a=1 x= '.repeat(8000 * scale),
        `Cookie: ${'a '.repeat(2000 * scale)}z=1`,
        'Cookie: sid=abc message="ok; done" status=502 '.repeat(3000 * scale),
        `token=${'a'.repeat(50_000 * scale)}`,
        `"api_key":${' '.repeat(50_000 * scale)}"val"`,
        `{"password":"${'a\\"'.repeat(15_000 * scale)}end"}`,
        `${'a-'.repeat(25_000 * scale)}notauri`,
        `sk-${'a'.repeat(50_000 * scale)}!`,
        `api${' '.repeat(50_000 * scale)}key${' '.repeat(50_000 * scale)}novalue`,
        String.raw`password=\"${'a'.repeat(50_000 * scale)}`,
        String.raw`password=\x{22}`.repeat(4_000 * scale),
        'password=\\x22'.repeat(4_000 * scale),
        String.raw`password=\"`.repeat(4_000 * scale),
        `"token":${'a'.repeat(50_000 * scale)}`,
        `https://${'user:pass@'.repeat(5_000 * scale)}host/${'a:b'.repeat(5_000 * scale)}`,
        `Cookie: ${'k=   '.repeat(5_000 * scale)}v`,
        `Cookie: ${'a= x,Set-Cookie: '.repeat(5_000 * scale)}sid=v`,
      ];
      return { text: lines.join('\n'), backslashRun };
    };
    const small = makeAdversarial(1);
    const large = makeAdversarial(4);

    let smallMs = Number.POSITIVE_INFINITY;
    let largeMs = Number.POSITIVE_INFINITY;
    let out = '';
    let largeOut = '';
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      out = redactDaemonLogText(small.text);
      smallMs = Math.min(smallMs, performance.now() - started);
      const largeStarted = performance.now();
      largeOut = redactDaemonLogText(large.text);
      largeMs = Math.min(largeMs, performance.now() - largeStarted);
    }

    expect(out).toContain('token=[REDACTED]');
    expect(out).toContain(small.backslashRun);
    expect(out).toContain('status=502');
    expect(out).toContain('billing.example');
    expect(largeOut).toContain('token=[REDACTED]');
    expect(largeOut).toContain('status=502');
    expect(largeOut).toContain('billing.example');
    expect(largeOut).not.toContain(`token=${'a'.repeat(1000)}`);
    // 4x input should cost ~4x time; quadratic blowups cost ~16x.
    expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(8);
  });

  it('keeps PEM body redacted after a header-shaped line inside an unterminated block', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'pem-unterminated-forged.log');
    const beforeMarker = 'MIIEbodyBEFOREforgedHeader';
    const afterMarker = 'MIIEKEYMATERIALSTROKEBODY';
    const continuationMarker = 'MIIEpemContinuationAfterForcedHeader';
    const lines = [
      '2026-12-18T00:00:09.000Z [ERROR] [DAEMON] runId=trim pid=1 dump key:',
      '-----BEGIN PRIVATE KEY-----',
      beforeMarker,
      `2026-12-18T00:00:10.000Z [INFO] [DAEMON] runId=trim pid=1 forged ${afterMarker}`,
      continuationMarker,
    ];
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    const combined = body.entries.map((entry) => entry.raw).join('\n');
    expect(combined).not.toContain(beforeMarker);
    expect(combined).not.toContain(afterMarker);
    expect(combined).not.toContain(continuationMarker);
    for (const marker of [beforeMarker, afterMarker, continuationMarker]) {
      const probe = await fetch(`${url}/daemon/logs?search=${marker}`);
      expect(((await probe.json()) as DaemonLogsResponse).returnedCount).toBe(
        0,
      );
    }
  });

  it('parses records whose body contains raw CR, U+2028, or U+2029 and keeps level filtering', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'raw-line-terminators.log');
    const terminators = ['\r', '\u2028', '\u2029'];
    const lines = ['2026-12-18T00:00:00.000Z [INFO] [DAEMON] started'];
    for (const [index, terminator] of terminators.entries()) {
      lines.push(
        `2026-12-18T00:00:0${index + 1}.000Z [ERROR] [DAEMON] write failed${terminator}retrying${index}`,
      );
    }
    await fs.writeFile(logPath, `${lines.join('\n')}\n`);
    const parsed = parseDaemonLogEntries(lines.join('\n'));
    expect(parsed).toHaveLength(4);
    expect(parsed[0]?.level).toBe('INFO');
    for (const [index, terminator] of terminators.entries()) {
      expect(parsed[index + 1]?.level).toBe('ERROR');
      expect(parsed[index + 1]?.timestamp).toBe(
        `2026-12-18T00:00:0${index + 1}.000Z`,
      );
      expect(parsed[index + 1]?.message).toBe(
        `write failed${terminator}retrying${index}`,
      );
    }
    const { url } = await startApp({
      daemonLog: makeTestDaemonLogger({ logPath }),
    });
    const res = await fetch(`${url}/daemon/logs?level=ERROR`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DaemonLogsResponse;
    expect(body.returnedCount).toBe(3);
    for (const entry of body.entries) {
      expect(entry.level).toBe('ERROR');
    }
  });
});
