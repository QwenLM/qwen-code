/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createDebugLogger,
  isDebugLoggingDegraded,
  resetDebugLoggingState,
  runWithDebugLogSession,
  runWithoutDebugLogSession,
  setDebugLogSession,
  type DebugLogSession,
} from './debugLogger.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Storage } from '../config/storage.js';
import { getTraceContext } from '../telemetry/trace-context.js';
import { sessionIdContext } from './sessionIdContext.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: vi.fn().mockResolvedValue(undefined),
      appendFile: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      symlink: vi.fn().mockResolvedValue(undefined),
      readlink: vi.fn().mockResolvedValue(''),
      copyFile: vi.fn().mockResolvedValue(undefined),
    },
  };
});

vi.mock('../telemetry/trace-context.js', () => ({
  getTraceContext: vi.fn().mockReturnValue(null),
}));

describe('debugLogger', () => {
  const mockSession: DebugLogSession = {
    getSessionId: () => 'test-session-123',
  };

  const previousDebugLogFileEnv = process.env['QWEN_DEBUG_LOG_FILE'];

  beforeEach(async () => {
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    Storage.setRuntimeBaseDir(null);
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:30:00.000Z'));
    resetDebugLoggingState();
    setDebugLogSession(mockSession);
    await vi.runAllTimersAsync();
    resetDebugLoggingState();
    vi.clearAllMocks();
    vi.mocked(fs.readlink).mockImplementation(async () => {
      const target = vi.mocked(fs.symlink).mock.calls.at(-1)?.[0];
      if (typeof target !== 'string') {
        throw new Error('symlink target unavailable');
      }
      return target;
    });
    vi.mocked(getTraceContext).mockReturnValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    setDebugLogSession(null);
    Storage.setRuntimeBaseDir(null);
    if (previousDebugLogFileEnv === undefined) {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
    } else {
      process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFileEnv;
    }
  });

  describe('createDebugLogger', () => {
    it('returns no-op logger when session is unset', () => {
      setDebugLogSession(null);
      const logger = createDebugLogger();
      logger.debug('test');
      logger.info('test');
      logger.warn('test');
      logger.error('test');
      expect(fs.appendFile).not.toHaveBeenCalled();
    });

    it('reports delivery for disabled, successful and failed writes', async () => {
      const deliveries: boolean[] = [];
      const logger = createDebugLogger('DELIVERY_TEST');
      const submit = (message: string) => {
        logger.warnWithDelivery?.(
          (delivered) => deliveries.push(delivered),
          message,
        );
      };

      setDebugLogSession(null);
      submit('no session');
      expect(deliveries).toEqual([false]);
      expect(fs.appendFile).not.toHaveBeenCalled();

      setDebugLogSession(mockSession);
      process.env['QWEN_DEBUG_LOG_FILE'] = '0';
      submit('file output disabled');
      expect(deliveries).toEqual([false, false]);
      expect(fs.appendFile).not.toHaveBeenCalled();

      process.env['QWEN_DEBUG_LOG_FILE'] = '1';
      submit('delivered');
      await vi.runAllTimersAsync();
      expect(deliveries).toEqual([false, false, true]);
      expect(fs.appendFile).toHaveBeenCalledOnce();

      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));
      submit('not delivered');
      await vi.runAllTimersAsync();
      expect(deliveries).toEqual([false, false, true, false]);
      expect(fs.appendFile).toHaveBeenCalledTimes(2);
    });

    it('suppresses the global debug session within an async context', async () => {
      const logger = createDebugLogger('READ_ONLY');

      await runWithoutDebugLogSession(async () => {
        logger.warn('hidden before await');
        await Promise.resolve();
        logger.error('hidden after await');
      });
      await vi.runAllTimersAsync();

      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.appendFile).not.toHaveBeenCalled();

      logger.info('visible outside context');
      await vi.runAllTimersAsync();
      expect(fs.appendFile).toHaveBeenCalledOnce();
    });

    it('writes debug log without trace context when telemetry context is unset', async () => {
      const logger = createDebugLogger();
      logger.debug('Hello world');

      await vi.runAllTimersAsync();

      expect(fs.mkdir).toHaveBeenCalledWith(Storage.getGlobalDebugDir(), {
        recursive: true,
      });
      expect(fs.appendFile).toHaveBeenCalledWith(
        Storage.getDebugLogPath('test-session-123'),
        '2026-01-24T10:30:00.000Z [DEBUG] Hello world\n',
        'utf8',
      );
    });

    it('does not write debug log by default when QWEN_DEBUG_LOG_FILE is unset', async () => {
      delete process.env['QWEN_DEBUG_LOG_FILE'];

      const logger = createDebugLogger();
      logger.info('default log');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).not.toHaveBeenCalled();
    });

    it.each(['', ' ', '0', 'false', 'off', 'no'])(
      'does not write debug log when QWEN_DEBUG_LOG_FILE is %j',
      async (value) => {
        process.env['QWEN_DEBUG_LOG_FILE'] = value;

        const logger = createDebugLogger();
        logger.info('disabled log');

        await vi.runAllTimersAsync();

        expect(fs.appendFile).not.toHaveBeenCalled();
      },
    );

    it('writes log with tag when provided', async () => {
      const logger = createDebugLogger('STARTUP');
      logger.info('Server started');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        Storage.getDebugLogPath('test-session-123'),
        '2026-01-24T10:30:00.000Z [INFO] [STARTUP] Server started\n',
        'utf8',
      );
    });

    it('writes different log levels correctly', async () => {
      const logger = createDebugLogger();

      logger.debug('debug message');
      logger.info('info message');
      logger.warn('warn message');
      logger.error('error message');

      await vi.runAllTimersAsync();

      const calls = vi.mocked(fs.appendFile).mock.calls;
      expect(calls[0]?.[1]).toContain('[DEBUG]');
      expect(calls[1]?.[1]).toContain('[INFO]');
      expect(calls[2]?.[1]).toContain('[WARN]');
      expect(calls[3]?.[1]).toContain('[ERROR]');
    });

    it('uses trace context when getTraceContext returns a context', async () => {
      vi.mocked(getTraceContext).mockReturnValue({
        traceId: 'realtraceidddddddddddddddddddddd',
        spanId: 'realspanid111111',
        traceFlags: 1,
      });

      const logger = createDebugLogger();
      logger.debug('with real span');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(
          '[trace_id=realtraceidddddddddddddddddddddd span_id=realspanid111111]',
        ),
        'utf8',
      );
    });

    it('omits trace context when getTraceContext returns null', async () => {
      vi.mocked(getTraceContext).mockReturnValue(null);

      const logger = createDebugLogger();
      logger.debug('no trace context');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.not.stringContaining('trace_id='),
        'utf8',
      );
    });

    it('does not synthesize span ids when telemetry context is unset', async () => {
      const logger = createDebugLogger();
      logger.debug('first line');
      logger.debug('second line');

      await vi.runAllTimersAsync();

      const calls = vi.mocked(fs.appendFile).mock.calls;
      expect(calls).toHaveLength(2);

      expect(calls[0]?.[1]).not.toContain('span_id=');
      expect(calls[1]?.[1]).not.toContain('span_id=');
    });

    it('uses the session root span context for fallback trace context', async () => {
      vi.mocked(getTraceContext).mockReturnValue({
        traceId: 'cccccccccccccccccccccccccccccccc',
        spanId: 'dddddddddddddddd',
        traceFlags: 1,
      });

      const logger = createDebugLogger();
      logger.debug('session root fallback');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(
          '[trace_id=cccccccccccccccccccccccccccccccc span_id=dddddddddddddddd]',
        ),
        'utf8',
      );
    });

    it('creates a new debug directory after the runtime base dir changes', async () => {
      Storage.setRuntimeBaseDir(path.resolve('runtime-a'));
      const logger = createDebugLogger();
      logger.debug('first');
      await vi.runAllTimersAsync();

      Storage.setRuntimeBaseDir(path.resolve('runtime-b'));
      logger.debug('second');
      await vi.runAllTimersAsync();

      const mkdirCalls = vi.mocked(fs.mkdir).mock.calls;
      expect(mkdirCalls).toContainEqual([
        path.join(path.resolve('runtime-a'), 'debug'),
        { recursive: true },
      ]);
      expect(mkdirCalls).toContainEqual([
        path.join(path.resolve('runtime-b'), 'debug'),
        { recursive: true },
      ]);
    });

    it('formats multiple arguments', async () => {
      const logger = createDebugLogger();
      logger.debug('Count:', 42, 'items');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('Count: 42 items'),
        'utf8',
      );
    });

    it('formats Error objects with stack trace', async () => {
      const logger = createDebugLogger();
      const error = new Error('Something went wrong');
      logger.error('Failed:', error);

      await vi.runAllTimersAsync();

      const call = vi.mocked(fs.appendFile).mock.calls[0];
      expect(call?.[1]).toContain('Failed:');
      expect(call?.[1]).toContain('Error: Something went wrong');
    });

    it('formats objects using util.inspect', async () => {
      const logger = createDebugLogger();
      logger.debug('Data:', { foo: 'bar', count: 123 });

      await vi.runAllTimersAsync();

      const call = vi.mocked(fs.appendFile).mock.calls[0];
      expect(call?.[1]).toContain('foo');
      expect(call?.[1]).toContain('bar');
    });

    it('prefers sessionIdContext over the global debug session', async () => {
      // Simulate daemon mode: a Config for session-B was created last and
      // overwrote the process-wide debug session, but this code is running
      // inside session-A's async context.
      setDebugLogSession({ getSessionId: () => 'session-B' });
      const logger = createDebugLogger('DAEMON');

      sessionIdContext.run('session-A', () => {
        logger.info('message from A');
      });

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledWith(
        Storage.getDebugLogPath('session-A'),
        expect.stringContaining('[DAEMON] message from A'),
        'utf8',
      );
      expect(fs.appendFile).not.toHaveBeenCalledWith(
        Storage.getDebugLogPath('session-B'),
        expect.stringContaining('message from A'),
        'utf8',
      );
    });

    it('preserves runWithDebugLogSession override above sessionIdContext', async () => {
      setDebugLogSession({ getSessionId: () => 'session-B' });
      const logger = createDebugLogger('OVERRIDE');

      sessionIdContext.run('session-A', () => {
        runWithDebugLogSession({ getSessionId: () => 'session-C' }, () => {
          logger.info('message from C');
        });
      });

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledExactlyOnceWith(
        Storage.getDebugLogPath('session-C'),
        expect.stringContaining('[OVERRIDE] message from C'),
        'utf8',
      );
    });

    it('honors runWithoutDebugLogSession suppression inside sessionIdContext', async () => {
      setDebugLogSession({ getSessionId: () => 'session-B' });
      const logger = createDebugLogger('SUPPRESSED');

      sessionIdContext.run('session-A', () => {
        runWithoutDebugLogSession(() => {
          logger.info('this must not be logged');
        });
      });

      await vi.runAllTimersAsync();

      expect(fs.appendFile).not.toHaveBeenCalled();
    });
  });

  describe('isDebugLoggingDegraded', () => {
    it('returns false when no failures have occurred', () => {
      expect(isDebugLoggingDegraded()).toBe(false);
    });

    it('returns true when mkdir fails', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.mkdir).mockRejectedValueOnce(new Error('Permission denied'));

      const logger = createDebugLogger();
      logger.debug('test');

      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);
    });

    it('returns true when appendFile fails', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));

      const logger = createDebugLogger();
      logger.debug('test');

      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);
    });

    // An unusable `$HOME` makes the log path itself unresolvable: past the
    // platform path limit `uv_os_homedir` fails with ENOBUFS instead of
    // returning ''. Diagnostics are best-effort, so a warning about a broken
    // environment must not become the crash it was reporting -- callers that
    // degrade on bad input (the output-style catalog, for one) warn from
    // inside their own catch blocks.
    it('does not throw when the log path cannot be resolved', async () => {
      resetDebugLoggingState();
      const spy = vi
        .spyOn(Storage, 'getDebugLogPath')
        .mockImplementation(() => {
          throw new Error(
            'A system error occurred: uv_os_homedir returned ENOBUFS (no buffer space available)',
          );
        });

      try {
        const logger = createDebugLogger();
        const deliveries: boolean[] = [];
        expect(() =>
          logger.warnWithDelivery?.(
            (delivered) => deliveries.push(delivered),
            'test',
          ),
        ).not.toThrow();

        await vi.runAllTimersAsync();

        expect(deliveries).toEqual([false]);
        expect(isDebugLoggingDegraded()).toBe(true);
        expect(fs.appendFile).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('does not blame a successful append for a throwing observer', async () => {
      const logger = createDebugLogger();
      logger.warnWithDelivery?.(() => {
        throw new Error('observer failed');
      }, 'successful append');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledOnce();
      expect(isDebugLoggingDegraded()).toBe(false);
    });

    it('keeps degraded state when a failed append also has a throwing observer', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));
      const deliveries: boolean[] = [];
      const logger = createDebugLogger();
      logger.warnWithDelivery?.((delivered) => {
        deliveries.push(delivered);
        throw new Error('observer failed');
      }, 'failed append');

      await vi.runAllTimersAsync();

      expect(fs.appendFile).toHaveBeenCalledOnce();
      // The observer's exception neither escapes nor repeats the receipt, and
      // the real append failure is still recorded.
      expect(deliveries).toEqual([false]);
      expect(isDebugLoggingDegraded()).toBe(true);
    });

    it('stays true after failure even if subsequent writes succeed', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(
        new Error('Temporary error'),
      );

      const logger = createDebugLogger();
      logger.debug('first write fails');
      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);

      vi.mocked(fs.appendFile).mockResolvedValue(undefined);
      logger.debug('second write succeeds');
      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);
    });
  });

  describe('latest debug log symlink', () => {
    const expectedLatestPath = path.join(Storage.getGlobalDebugDir(), 'latest');
    const uuidSession: DebugLogSession = {
      getSessionId: () => '92ec0176-d354-4147-848b-5cd2d80609c4',
    };

    it('creates a symlink to the current session log file', async () => {
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.unlink).toHaveBeenCalledWith(expectedLatestPath);
      expect(fs.symlink).toHaveBeenCalledWith(
        '92ec0176-d354-4147-848b-5cd2d80609c4.txt',
        expectedLatestPath,
      );
    });

    it('does not create latest symlink when QWEN_DEBUG_LOG_FILE is unset', async () => {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
      vi.clearAllMocks();
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
    });

    it('does not point latest at non-session debug logs', async () => {
      resetDebugLoggingState();
      setDebugLogSession({ getSessionId: () => 'log-to-span-sink-test' });

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
      expect(fs.appendFile).not.toHaveBeenCalled();
    });

    it('does not create symlink when session is cleared', async () => {
      vi.clearAllMocks();
      resetDebugLoggingState();
      setDebugLogSession(null);

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
    });

    it('does not fall back to copy when symlink fails', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.symlink).mockRejectedValueOnce(new Error('EPERM'));
      vi.mocked(fs.readlink).mockRejectedValueOnce(new Error('ENOENT'));

      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.copyFile).not.toHaveBeenCalled();
    });

    it('retries the latest alias after a failed update', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.symlink)
        .mockRejectedValueOnce(new Error('EPERM'))
        .mockResolvedValue(undefined);
      vi.mocked(fs.readlink)
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValue('92ec0176-d354-4147-848b-5cd2d80609c4.txt');

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledOnce();

      createDebugLogger().info('retry alias update');
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);
      expect(fs.symlink).toHaveBeenLastCalledWith(
        '92ec0176-d354-4147-848b-5cd2d80609c4.txt',
        expectedLatestPath,
      );

      // A successful (re)try must leave the dedup marker in place: another
      // write for the same session may not re-run the alias update.
      createDebugLogger().info('same session again');
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);
    });

    it('resets the failure streak on a successful alias update', async () => {
      resetDebugLoggingState();
      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink)
        // A's first attempt fails, its retry verifies successfully.
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce('92ec0176-d354-4147-848b-5cd2d80609c4.txt')
        // B's first attempt "succeeds" at the fs level but points at the
        // wrong target — the mismatch branch must count as a failure.
        .mockResolvedValueOnce('92ec0176-d354-4147-848b-5cd2d80609c4.txt')
        .mockRejectedValue(new Error('ENOENT'));

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();

      const logger = createDebugLogger();
      logger.info('A retries');
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(2);

      // A's success reset the streak, so B's two failures land at streak 1
      // and 2 — below the cap — and B still gets a third attempt. Without
      // the reset, A's initial failure would push B's second failure to the
      // cap and the marker would go sticky one failure early.
      sessionIdContext.run(otherSession, () => {
        logger.info('B first failure');
      });
      await vi.runAllTimersAsync();
      sessionIdContext.run(otherSession, () => {
        logger.info('B second failure');
      });
      await vi.runAllTimersAsync();
      sessionIdContext.run(otherSession, () => {
        logger.info('B third attempt');
      });
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(5);

      // Restore the factory defaults for later tests.
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    it('stops retrying the alias after consecutive persistent failures', async () => {
      resetDebugLoggingState();
      vi.mocked(fs.symlink).mockRejectedValue(new Error('EPERM'));
      vi.mocked(fs.readlink).mockRejectedValue(new Error('ENOENT'));

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();

      const logger = createDebugLogger();
      for (let i = 0; i < 5; i += 1) {
        logger.info(`doomed alias attempt ${i}`);
        await vi.runAllTimersAsync();
      }

      // Attempts 1-3 retry; at the streak cap the marker stays sticky, so
      // the remaining writes must not re-run the doomed unlink/symlink.
      expect(fs.symlink).toHaveBeenCalledTimes(3);

      // Restore the factory defaults for later tests.
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    it('recovers from the streak cap when a later alias update succeeds', async () => {
      // The cap must behave like a circuit breaker, not a latch: a capped
      // streak still attempts on a session CHANGE (different dedup key), and
      // one success re-opens retries for subsequent transient failures.
      resetDebugLoggingState();
      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink)
        // A's three failures reach the cap.
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockRejectedValueOnce(new Error('ENOENT'))
        // B's attempt succeeds and resets the streak.
        .mockResolvedValueOnce('6ba7b810-9dad-11d1-80b4-00c04fd430c8.txt')
        // A's post-recovery failure must retry again.
        .mockRejectedValue(new Error('ENOENT'));

      setDebugLogSession(uuidSession);
      await vi.runAllTimersAsync();
      const logger = createDebugLogger();
      logger.info('A failure 2');
      await vi.runAllTimersAsync();
      logger.info('A failure 3');
      await vi.runAllTimersAsync();
      logger.info('A at cap — sticky');
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(3);

      // Session change: the capped streak must not block B's attempt.
      sessionIdContext.run(otherSession, () => {
        logger.info('B succeeds');
      });
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(4);

      // B's success re-opened the breaker: A's next failure retries again.
      logger.info('A fails after recovery');
      await vi.runAllTimersAsync();
      logger.info('A retries');
      await vi.runAllTimersAsync();
      expect(fs.symlink).toHaveBeenCalledTimes(6);

      // Restore the factory defaults for later tests.
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    it('does not let a stale failed update clear a newer session marker', async () => {
      resetDebugLoggingState();
      vi.clearAllMocks();

      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const deferreds: Array<{
        resolve: () => void;
        reject: (err: Error) => void;
      }> = [];
      vi.mocked(fs.symlink).mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            deferreds.push({ resolve: () => resolve(), reject });
          }),
      );
      vi.mocked(fs.unlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue(`${otherSession}.txt`);

      const logger = createDebugLogger();
      sessionIdContext.run('92ec0176-d354-4147-848b-5cd2d80609c4', () => {
        logger.info('message from A');
      });
      sessionIdContext.run(otherSession, () => {
        logger.info('message from B');
      });
      await vi.runAllTimersAsync();

      // A's update fails only after B's was scheduled (B owns the marker).
      deferreds[0]!.reject(new Error('EPERM'));
      await vi.runAllTimersAsync();
      deferreds[1]!.resolve();
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);

      // B's marker must have survived A's stale failure: another write from
      // B may not re-run the alias update.
      sessionIdContext.run(otherSession, () => {
        logger.info('B again');
      });
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);

      // Restore the factory defaults for later tests.
      vi.mocked(fs.symlink).mockResolvedValue(undefined);
      vi.mocked(fs.readlink).mockResolvedValue('');
    });

    it('does not create symlink when debug logging is disabled', async () => {
      process.env['QWEN_DEBUG_LOG_FILE'] = '0';
      vi.clearAllMocks();
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);

      await vi.runAllTimersAsync();

      expect(fs.symlink).not.toHaveBeenCalled();
    });

    it('updates latest alias when the active session changes mid-process', async () => {
      resetDebugLoggingState();
      setDebugLogSession(uuidSession);
      const otherSession = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

      vi.clearAllMocks();
      const logger = createDebugLogger();

      sessionIdContext.run(otherSession, () => {
        logger.info('message from other session');
      });

      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledWith(
        '6ba7b810-9dad-11d1-80b4-00c04fd430c8.txt',
        expectedLatestPath,
      );
    });

    it('serializes alias updates so two sessions do not race unlink/symlink', async () => {
      resetDebugLoggingState();
      vi.clearAllMocks();

      // Each symlink call returns a deferred promise so we can control when
      // the serialized update finishes and observe the next one waiting.
      const deferreds: Array<{ resolve: () => void }> = [];
      vi.mocked(fs.symlink).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            deferreds.push({ resolve });
          }),
      );
      vi.mocked(fs.unlink).mockResolvedValue(undefined);

      const sessionA = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const sessionB = '7ba7b810-9dad-11d1-80b4-00c04fd430c8';
      const logger = createDebugLogger();

      sessionIdContext.run(sessionA, () => {
        logger.info('message from A');
      });
      sessionIdContext.run(sessionB, () => {
        logger.info('message from B');
      });

      // Let the first serialized alias update reach fs.symlink.
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledOnce();
      expect(fs.symlink).toHaveBeenLastCalledWith(
        `${sessionA}.txt`,
        expectedLatestPath,
      );

      // Finish the first update; the second should now start.
      deferreds[0]!.resolve();
      await vi.runAllTimersAsync();

      expect(fs.symlink).toHaveBeenCalledTimes(2);
      expect(fs.symlink).toHaveBeenLastCalledWith(
        `${sessionB}.txt`,
        expectedLatestPath,
      );
    });
  });

  describe('resetDebugLoggingState', () => {
    it('resets the degraded state', async () => {
      vi.mocked(fs.appendFile).mockRejectedValueOnce(new Error('Disk full'));

      const logger = createDebugLogger();
      logger.debug('test');
      await vi.runAllTimersAsync();

      expect(isDebugLoggingDegraded()).toBe(true);

      resetDebugLoggingState();

      expect(isDebugLoggingDegraded()).toBe(false);
    });
  });
});
