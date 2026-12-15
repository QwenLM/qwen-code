/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { setConfigHomeDirOverride } from '../../utils/paths.js';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));
vi.mock('../index.js', () => mocks);
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: { warn: vi.fn(), log: vi.fn(), debug: vi.fn() },
}));

const ENV = `${BRAND_FIXED_ENV_PREFIX}TRANSCRIPT_RESUME_FAST_READ`;
let home: string;
const rememberedFile = () =>
  path.join(home, 'transcript-resume-fast-read.json');
/** A fresh module is a new launch: nothing is cached from the last one. */
const launch = async () => {
  vi.resetModules();
  return import('./transcriptResumeFastRead.js');
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-fast-read-'));
  setConfigHomeDirOverride(home);
  vi.stubEnv(ENV, undefined);
});

afterEach(async () => {
  setConfigHomeDirOverride(undefined);
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

describe('transcript resume fast read gate', () => {
  it('is on when nothing says otherwise', async () => {
    const gate = await launch();
    await gate.rememberTranscriptResumeFastRead(undefined);
    expect(await gate.resolveTranscriptResumeFastRead()).toEqual({
      enabled: true,
      source: 'default',
    });
  });

  it.each([
    [false, false],
    [true, true],
    ['false', false],
    ['1', true],
    [{ enabled: false }, false],
  ])('applies the QCS value %j', async (value, enabled) => {
    mocks.getConfigValue.mockReturnValue(value);
    const gate = await launch();
    expect(await gate.resolveTranscriptResumeFastRead()).toEqual({
      enabled,
      source: 'qcs',
    });
  });

  it.each([2, [], 'not json', {}, { enabled: 'maybe' }])(
    'ignores the invalid QCS value %j',
    async (value) => {
      mocks.getConfigValue.mockReturnValue(value);
      const gate = await launch();
      expect(await gate.resolveTranscriptResumeFastRead()).toEqual({
        enabled: true,
        source: 'default',
      });
    },
  );

  it.each([
    ['0', false],
    ['1', true],
  ])('lets the environment value %s override QCS', async (env, enabled) => {
    vi.stubEnv(ENV, env);
    mocks.getConfigValue.mockReturnValue(!enabled);
    const gate = await launch();
    expect(await gate.resolveTranscriptResumeFastRead()).toEqual({
      enabled,
      source: 'env',
    });
  });

  it('applies on the next launch what QCS delivered in this one', async () => {
    const first = await launch();
    await first.rememberTranscriptResumeFastRead(false);

    // The next launch reads the transcript before QCS has answered.
    const second = await launch();
    expect(await second.resolveTranscriptResumeFastRead()).toEqual({
      enabled: false,
      source: 'remembered',
    });
    // Once QCS answers, its value applies again.
    mocks.getConfigValue.mockReturnValue(true);
    expect(await second.resolveTranscriptResumeFastRead()).toEqual({
      enabled: true,
      source: 'qcs',
    });
    await second.rememberTranscriptResumeFastRead(true);
    mocks.getConfigValue.mockReturnValue(undefined);
    const third = await launch();
    expect(await third.resolveTranscriptResumeFastRead()).toEqual({
      enabled: true,
      source: 'remembered',
    });
  });

  it.each([undefined, null, 'not json'])(
    'keeps the remembered value across launches on missing or invalid QCS update %j',
    async (value) => {
      const first = await launch();
      await first.rememberTranscriptResumeFastRead(false);
      mocks.getConfigValue.mockReturnValue(value);
      await first.rememberTranscriptResumeFastRead(value);
      expect(await first.resolveTranscriptResumeFastRead()).toEqual({
        enabled: false,
        source: 'remembered',
      });
      mocks.getConfigValue.mockReturnValue(undefined);
      const second = await launch();
      expect(await second.resolveTranscriptResumeFastRead()).toEqual({
        enabled: false,
        source: 'remembered',
      });
    },
  );

  it('remembers pushed values but not the reset a stopping service reports', async () => {
    const gate = await launch();
    gate.registerTranscriptResumeFastReadFeature();
    const [key, listener] = mocks.subscribeConfigValue.mock.calls[0];
    expect(key).toBe(gate.TRANSCRIPT_RESUME_FAST_READ_GATE);
    listener(false);
    await vi.waitFor(async () =>
      expect(await fs.readFile(rememberedFile(), 'utf8')).toBe('false'),
    );
    listener(undefined);
    expect(await gate.resolveTranscriptResumeFastRead()).toEqual({
      enabled: false,
      source: 'remembered',
    });
    const next = await launch();
    expect(await next.resolveTranscriptResumeFastRead()).toEqual({
      enabled: false,
      source: 'remembered',
    });
  });

  it('retries persisting the same value after a write failure while keeping it effective in memory', async () => {
    await fs.mkdir(rememberedFile());
    const first = await launch();
    await first.rememberTranscriptResumeFastRead(false);
    expect(await first.resolveTranscriptResumeFastRead()).toEqual({
      enabled: false,
      source: 'remembered',
    });

    await fs.rmdir(rememberedFile());
    await first.rememberTranscriptResumeFastRead(false);
    const second = await launch();
    expect(await second.resolveTranscriptResumeFastRead()).toEqual({
      enabled: false,
      source: 'remembered',
    });
  });

  it('treats an unreadable remembered file as nothing remembered', async () => {
    await fs.writeFile(rememberedFile(), '');
    const gate = await launch();
    expect(await gate.resolveTranscriptResumeFastRead()).toEqual({
      enabled: true,
      source: 'default',
    });
  });
});
