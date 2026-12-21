/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StartupProfiler } from './startupProfiler.js';
import { runLogger } from '../utils/runLogger.js';

// Mock active event reporters

// Mock fs module
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    existsSync: vi.fn(() => false),
    createWriteStream: vi.fn(() => ({
      write: vi.fn(),
      on: vi.fn(),
    })),
  };
});

describe('StartupProfiler', () => {
  let profiler: StartupProfiler;

  beforeEach(async () => {
    vi.resetAllMocks();

    // Create a fresh profiler instance
    profiler = StartupProfiler.getInstance();

    // Clear any existing phases and performance entries
    profiler['phases'].clear();
    performance.clearMarks();
    performance.clearMeasures();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getInstance', () => {
    it('should return a singleton instance', () => {
      const instance1 = StartupProfiler.getInstance();
      const instance2 = StartupProfiler.getInstance();
      expect(instance1).toBe(instance2);
    });
  });

  describe('traceAsync', () => {
    it('buffers nested phases and flushes them once with status and mode', async () => {
      const original = Promise.resolve('ready');
      const action = vi.fn(() => original);
      const result = profiler.traceAsync(
        'builtin_plugins.initialize',
        () =>
          profiler.traceAsync('builtin_plugin.sites.initialize', action, {
            mode: 'headless',
          }),
        { mode: 'headless' },
      );
      expect(result).toBe(original);
      expect(await result).toBe('ready');
      expect(action).toHaveBeenCalledTimes(1);

      profiler.flush();

      expect(profiler['phases'].size).toBe(0);
      expect(performance.getEntriesByType('measure')).toHaveLength(0);
      profiler.flush();
    });

    it.each([false, true])(
      'preserves rejection and reports failure (sync=%s)',
      async (sync) => {
        const error = new Error('resource failed');
        const action = () => {
          if (sync) throw error;
          return Promise.reject(error);
        };
        if (sync) {
          expect(() =>
            profiler.traceAsync('sites.resources.root', action),
          ).toThrow(error);
        } else {
          await expect(
            profiler.traceAsync('sites.resources.root', action),
          ).rejects.toBe(error);
        }
        profiler.flush();
      },
    );

    it.each(['start', 'end'])(
      'ignores telemetry %s failures',
      async (stage) => {
        const error = new Error('telemetry failed');
        if (stage === 'start') {
          vi.spyOn(profiler, 'start').mockImplementation(() => {
            throw error;
          });
        } else {
          vi.spyOn(profiler, 'start').mockReturnValue({
            end() {
              throw error;
            },
          });
        }
        const original = Promise.resolve('ready');
        expect(profiler.traceAsync('test_phase', () => original)).toBe(
          original,
        );
        await expect(original).resolves.toBe('ready');
        const failure = new Error('initialization failed');
        await expect(
          profiler.traceAsync('failure', () => Promise.reject(failure)),
        ).rejects.toBe(failure);
      },
    );
  });

  describe('start', () => {
    it('should create a performance mark for a phase', () => {
      profiler.start('test_phase');

      const phase = profiler['phases'].get('test_phase');
      expect(phase).toBeDefined();
      expect(phase?.name).toBe('test_phase');

      // Verify performance mark was created
      const marks = performance.getEntriesByType('mark');
      const startMark = marks.find(
        (m) => m.name === 'startup:test_phase:start',
      );
      expect(startMark).toBeDefined();
    });

    it('should record start time with details', () => {
      const details = { key: 'value', count: 42 };
      profiler.start('test_phase', details);

      const phase = profiler['phases'].get('test_phase');
      expect(phase?.details).toEqual(details);
    });

    it('should return undefined when starting a phase that is already active', () => {
      profiler.start('test_phase');
      const handle = profiler.start('test_phase');
      expect(handle).toBeUndefined();
    });
  });

  describe('end', () => {
    it('should create a performance measure for a started phase', () => {
      const handle = profiler.start('test_phase');
      handle?.end();

      // Verify performance measure was created
      const measures = performance.getEntriesByType('measure');
      const measure = measures.find((m) => m.name === 'test_phase');
      expect(measure).toBeDefined();
      expect(measure?.duration).toBeGreaterThan(0);
    });

    it('should merge details when ending a phase', () => {
      const handle = profiler.start('test_phase', { initial: 'value' });
      handle?.end({ additional: 'data' });

      const phase = profiler['phases'].get('test_phase');
      expect(phase?.details).toEqual({
        initial: 'value',
        additional: 'data',
      });
    });

    it('should overwrite details with same key', () => {
      const handle = profiler.start('test_phase', { key: 'original' });
      handle?.end({ key: 'updated' });

      const phase = profiler['phases'].get('test_phase');
      expect(phase?.details).toEqual({ key: 'updated' });
    });
  });

  describe('flush', () => {
    it('should clear phases after flushing', () => {
      const handle = profiler.start('test_phase');
      handle?.end();

      profiler.flush();

      expect(profiler['phases'].size).toBe(0);
    });

    it('should use debug logging instead of standard logging', () => {
      const logSpy = vi.spyOn(runLogger, 'log');
      const debugSpy = vi.spyOn(runLogger, 'debug');

      const handle = profiler.start('test_phase');
      handle?.end();

      profiler.flush();

      expect(logSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalled();
    });
  });

  describe('integration scenarios', () => {
    it('完整启动保留本地测量，结束后释放标记', () => {
      const total = profiler.start('total_startup');
      profiler.start('load_settings')?.end();
      profiler.start('parse_arguments')?.end();
      total?.end();
      expect(
        performance
          .getEntriesByType('measure')
          .map((entry) => entry.name)
          .sort(),
      ).toEqual(['load_settings', 'parse_arguments', 'total_startup']);
      profiler.flush();
      expect(performance.getEntriesByType('mark')).toHaveLength(0);
      expect(performance.getEntriesByType('measure')).toHaveLength(0);
    });

    it('嵌套阶段保持真实耗时关系', () => {
      const outer = profiler.start('outer');
      profiler.start('inner')?.end();
      outer?.end();
      const outerMeasure = performance.getEntriesByName('outer', 'measure')[0];
      const innerMeasure = performance.getEntriesByName('inner', 'measure')[0];
      expect(outerMeasure.duration).toBeGreaterThanOrEqual(
        innerMeasure.duration,
      );
      profiler.flush();
      expect(profiler['phases'].size).toBe(0);
    });
  });

  describe('sanity checking', () => {
    it('should return undefined when starting a phase that is already active', () => {
      profiler.start('test_phase');
      const handle = profiler.start('test_phase');
      expect(handle).toBeUndefined();
    });

    it('should allow restarting a phase after it has ended', () => {
      const handle1 = profiler.start('test_phase');
      handle1?.end();

      // Should not throw
      expect(() => profiler.start('test_phase')).not.toThrow();
    });

    it('should not throw error when ending a phase that is already ended', () => {
      const handle = profiler.start('test_phase');
      handle?.end();

      // Calling end() again on the same handle should not throw
      expect(() => handle?.end()).not.toThrow();
    });
  });
});
