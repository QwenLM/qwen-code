/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Application, RequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initDaemonLogger, type DaemonLogger } from '../daemon-logger.js';
import { installAccessLogMiddleware } from './access-log.js';

// The seam the issue is about: the middleware wired to a real daemon logger.
// The logger-level suite proves the policy; this one proves the shipped
// emitter actually opts in, so a second emitter or a mis-bound sink cannot
// silently restore the unbounded external capture.
const openLoggers = new Set<DaemonLogger>();
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'access-mirror-'));
});

afterEach(async () => {
  await Promise.all([...openLoggers].map((logger) => logger.close()));
  openLoggers.clear();
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // cleanup best-effort
  }
});

async function realLogger(
  stderr: (line: string) => void,
  extra: Parameters<typeof initDaemonLogger>[0] = { boundWorkspace: '/w' },
): Promise<DaemonLogger> {
  const logger = await initDaemonLogger({
    ...extra,
    pid: 1,
    baseDir: tmp,
    stderr,
  });
  openLoggers.add(logger);
  return logger;
}

function wire(logger: DaemonLogger) {
  let middleware: RequestHandler | undefined;
  const app = {
    locals: {},
    use: (handler: RequestHandler) => {
      middleware = handler;
    },
  } as unknown as Application;
  const controller = installAccessLogMiddleware(app, logger);
  const request = (status: number, requestPath = '/daemon/status') => {
    if (!middleware) throw new Error('Access middleware was not installed');
    const response = new EventEmitter() as EventEmitter & {
      statusCode: number;
      locals: Record<string, unknown>;
    };
    response.statusCode = status;
    response.locals = {};
    middleware(
      { method: 'GET', path: requestPath, rawHeaders: [] } as never,
      response as never,
      () => {},
    );
    response.emit('finish');
  };
  return { request, controller };
}

const accessLines = (text: string) =>
  text.split('\n').filter((line) => line.includes('request completed'));

describe('access log wired to a real daemon logger', () => {
  it('keeps routine requests out of stderr while the file keeps them all', async () => {
    const stderr: string[] = [];
    const logger = await realLogger((line) => stderr.push(line));
    expect(logger.getStatus()).toMatchObject({ mode: 'stable', health: 'ok' });
    const { request } = wire(logger);

    for (let i = 0; i < 20; i += 1) request(200);
    request(404, '/missing');
    await logger.flush();

    const err = stderr.join('\n');
    expect(accessLines(err).filter((l) => l.includes('[INFO]'))).toHaveLength(
      0,
    );
    expect(accessLines(err).filter((l) => l.includes('[WARN]'))).toHaveLength(
      1,
    );
    const file = readFileSync(logger.getLogPath(), 'utf8');
    expect(accessLines(file)).toHaveLength(21);
  });

  it('mirrors every routine request when file logging is opted out', async () => {
    const original = process.env['QWEN_DAEMON_LOG_FILE'];
    process.env['QWEN_DAEMON_LOG_FILE'] = '0';
    try {
      const stderr: string[] = [];
      const logger = await realLogger((line) => stderr.push(line));
      expect(logger.getStatus().mode).toBe('stderr-only');
      const { request } = wire(logger);

      for (let i = 0; i < 3; i += 1) request(200);
      await logger.flush();

      expect(accessLines(stderr.join('\n'))).toHaveLength(3);
      expect(logger.getLogPath()).toBe('');
      expect(existsSync(path.join(tmp, 'daemon', 'daemon.log'))).toBe(false);
    } finally {
      if (original === undefined) delete process.env['QWEN_DAEMON_LOG_FILE'];
      else process.env['QWEN_DAEMON_LOG_FILE'] = original;
    }
  });

  it('mirrors routine requests from a fallback family', async () => {
    await realLogger(() => {}, {
      boundWorkspace: '/w',
      runId: '11111111111111111111111111111111',
      policy: { stableAcquireBudgetMs: 0 },
    });
    const stderr: string[] = [];
    const contender = await realLogger((line) => stderr.push(line), {
      boundWorkspace: '/w',
      runId: '22222222222222222222222222222222',
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(contender.getStatus().mode).toBe('fallback');
    const { request } = wire(contender);

    for (let i = 0; i < 3; i += 1) request(200);
    await contender.flush();

    expect(accessLines(stderr.join('\n'))).toHaveLength(3);
    expect(
      accessLines(readFileSync(contender.getLogPath(), 'utf8')),
    ).toHaveLength(3);
  });

  it('aggregates 304 polls into the file and keeps them off stderr', async () => {
    const stderr: string[] = [];
    const logger = await realLogger((line) => stderr.push(line));
    const { request, controller } = wire(logger);

    for (let i = 0; i < 12; i += 1) request(304, '/capabilities');
    await logger.flush();

    // No per-request record on either sink while the window is open.
    expect(accessLines(stderr.join('\n'))).toHaveLength(0);
    expect(accessLines(readFileSync(logger.getLogPath(), 'utf8'))).toHaveLength(
      0,
    );

    controller.sealAndFlushSuppressed();
    await logger.flush();

    const file = readFileSync(logger.getLogPath(), 'utf8');
    expect(file).toContain('access polls aggregated');
    expect(file).toContain('route=GET /capabilities');
    expect(file).toContain('polls=12');
    expect(file).toContain('status=304');
    expect(accessLines(file)).toHaveLength(0);
    expect(stderr.join('\n')).not.toContain('access polls aggregated');
  });
});
