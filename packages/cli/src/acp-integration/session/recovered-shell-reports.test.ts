/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  deferInterruptedShellReported,
  flushInterruptedShellReported,
  flushRecoveredShellReports,
} from './recovered-shell-reports.js';
describe('recovered shell reports', () => {
  it('flushes only the delivered task ids', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'shell-reports-'));
    const dir = join(temp, 'background-shells', 'sess-1');
    await mkdir(dir, { recursive: true });
    const config = {
      getSessionId: () => 'sess-1',
      storage: { getProjectTempDir: () => temp },
    } as unknown as Config;
    try {
      deferInterruptedShellReported(config, 'bg_aaaa0001');
      deferInterruptedShellReported(config, 'bg_aaaa0002');
      await expect(
        flushInterruptedShellReported(config, ['bg_aaaa0001']),
      ).resolves.toBe(1);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0002.reported'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(flushInterruptedShellReported(config)).resolves.toBe(1);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0002.reported'), 'utf8'),
      ).resolves.toContain('1');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
  it('keeps pending ids when the marker write fails', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'shell-reports-'));
    const config = {
      getSessionId: () => 'sess-1',
      storage: { getProjectTempDir: () => temp },
    } as unknown as Config;
    try {
      deferInterruptedShellReported(config, 'bg_aaaa0001');
      await expect(flushInterruptedShellReported(config)).resolves.toBe(0);
      await mkdir(join(temp, 'background-shells', 'sess-1'), {
        recursive: true,
      });
      await expect(flushInterruptedShellReported(config)).resolves.toBe(1);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
  it('isolates pending reports across distinct Config instances for the same sessionId', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'shell-reports-'));
    const dir = join(temp, 'background-shells', 'sess-1');
    await mkdir(dir, { recursive: true });
    const configA = {
      getSessionId: () => 'sess-1',
      storage: { getProjectTempDir: () => temp },
    } as unknown as Config;
    const configB = {
      getSessionId: () => 'sess-1',
      storage: { getProjectTempDir: () => temp },
    } as unknown as Config;
    try {
      deferInterruptedShellReported(configA, 'bg_aaaa0001');
      await expect(flushInterruptedShellReported(configB)).resolves.toBe(0);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(flushInterruptedShellReported(configA)).resolves.toBe(1);
      await expect(
        readFile(join(dir, 'shell-bg_aaaa0001.reported'), 'utf8'),
      ).resolves.toContain('1');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('validates session and task ids before flushing', async () => {
    await expect(
      flushRecoveredShellReports('', undefined, () => undefined),
    ).rejects.toThrow(/Invalid or missing sessionId/);
    await expect(
      flushRecoveredShellReports('sess-1', ['bg_aaaa0001', 1], () => undefined),
    ).rejects.toThrow(/Invalid taskIds/);
    await expect(
      flushRecoveredShellReports('sess-1', undefined, () => undefined),
    ).resolves.toBe(0);
  });
});
