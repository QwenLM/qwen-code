/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  globalPath: vi.fn(),
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  readFileSync: mocks.readFileSync,
}));
vi.mock('../../../config/storage.js', () => ({
  Storage: { getGlobalSettingsPath: mocks.globalPath },
}));

import { readAutoJudgmentSettings } from './jev-settings.js';

const trustedPath = 'D:/test-only/user/settings.json';
const typesafe = {
  backend: 'typesafe' as const,
  model: 'jev-test',
  baseUrl: 'https://judge.example.test',
  apiKey: 'stub-key',
};
const managed = { backend: 'bailian' as const, model: 'managed-test' };
const writeStub = (value: unknown) =>
  mocks.readFileSync.mockReturnValue(JSON.stringify(value));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.globalPath.mockReturnValue(trustedPath);
  writeStub({});
});
afterEach(() => vi.unstubAllEnvs());

describe('trusted auto judgment settings', () => {
  it('reads only Storage global settings, never a workspace or merged source', () => {
    mocks.readFileSync.mockImplementation((file: string) => {
      if (file !== trustedPath) throw new Error('workspace must not be read');
      return '{}';
    });
    expect(readAutoJudgmentSettings()).toEqual({ classifier: 'llm' });
    expect(mocks.readFileSync.mock.calls).toEqual([[trustedPath, 'utf8']]);
    expect(readAutoJudgmentSettings({ defaultJudgment: managed })).toEqual({
      classifier: 'jev',
      judgment: managed,
    });
    expect(
      mocks.readFileSync.mock.calls.every(([file]) => file === trustedPath),
    ).toBe(true);
  });

  it('expands existing ENV references only in the trusted judgment data', () => {
    vi.stubEnv('JEV_STUB_ENDPOINT', 'https://typesafe.example.test');
    vi.stubEnv('JEV_STUB_MODEL', 'typesafe-stub');
    vi.stubEnv('JEV_STUB_KEY', 'stub-key');
    const parseJudgment = vi.fn(() => typesafe);
    writeStub({
      judgment: {
        backend: 'typesafe',
        baseUrl: '${JEV_STUB_ENDPOINT}',
        model: '${JEV_STUB_MODEL}',
        apiKey: '${JEV_STUB_KEY}',
      },
    });
    expect(readAutoJudgmentSettings({ parseJudgment }).judgment).toEqual(
      typesafe,
    );
    expect(parseJudgment).toHaveBeenCalledExactlyOnceWith({
      backend: 'typesafe',
      baseUrl: 'https://typesafe.example.test',
      model: 'typesafe-stub',
      apiKey: 'stub-key',
    });
  });

  it('retains TypeSafe data and optional multi question mode', () => {
    writeStub({ autoMode: { jevQuestionMode: 'multi' }, judgment: typesafe });
    expect(readAutoJudgmentSettings()).toEqual({
      classifier: 'jev',
      judgment: typesafe,
      jevQuestionMode: 'multi',
    });
  });

  it('accepts JSONC and BOM', () => {
    mocks.readFileSync.mockReturnValue(
      '\uFEFF{ // comment\n "autoMode": {"classifier":"jev"} }',
    );
    expect(readAutoJudgmentSettings({ defaultJudgment: managed })).toEqual({
      classifier: 'jev',
      judgment: managed,
    });
  });

  it('preserves an explicit LLM opt-out even with invalid JEV data', () => {
    writeStub({
      autoMode: { classifier: 'llm', jevBudget: -1 },
      judgment: 'PRIVATE_PAYLOAD',
    });
    const parseJudgment = vi.fn();
    expect(
      readAutoJudgmentSettings({ defaultJudgment: managed, parseJudgment }),
    ).toEqual({ classifier: 'llm' });
    expect(parseJudgment).not.toHaveBeenCalled();
  });

  it('uses the host default only for ENOENT, not other read failures', () => {
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('PRIVATE'), { code: 'ENOENT' });
    });
    expect(readAutoJudgmentSettings()).toEqual({ classifier: 'llm' });
    expect(
      readAutoJudgmentSettings({ defaultJudgment: managed }).judgment,
    ).toEqual(managed);
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('PRIVATE'), { code: 'EACCES' });
    });
    expect(readAutoJudgmentSettings({ defaultJudgment: managed })).toEqual({
      classifier: 'jev',
    });
  });

  it.each(['PRIVATE_INVALID_JSON', 'null', '[]', '42'])(
    'makes corrupt/non-object settings unavailable without exposing raw input',
    (text) => {
      mocks.readFileSync.mockReturnValue(text);
      expect(readAutoJudgmentSettings({ defaultJudgment: managed })).toEqual({
        classifier: 'jev',
      });
    },
  );

  it('does not leak parser errors or silently use the host default', () => {
    writeStub({ judgment: { backend: 'typesafe', apiKey: 'PRIVATE_KEY' } });
    const parseJudgment = vi.fn(() => {
      throw new Error('PRIVATE_KEY PRIVATE_ENDPOINT');
    });
    expect(
      readAutoJudgmentSettings({ defaultJudgment: managed, parseJudgment }),
    ).toEqual({ classifier: 'jev' });
  });

  it.each(['invalid', null, 1])(
    'rejects an invalid explicit question mode %j',
    (jevQuestionMode) => {
      writeStub({ autoMode: { jevQuestionMode }, judgment: typesafe });
      expect(readAutoJudgmentSettings()).toEqual({ classifier: 'jev' });
    },
  );
});

describe('JEV budget configuration', () => {
  it.each([{}, { maxBytes: 70000 }, null, { maxBytes: 0 }, 'invalid'])(
    'does not enable JEV with a budget alone: %j',
    (jevBudget) => {
      writeStub({ autoMode: { jevBudget } });
      const parseJudgment = vi.fn();
      expect(readAutoJudgmentSettings({ parseJudgment })).toEqual({
        classifier: 'llm',
      });
      expect(parseJudgment).not.toHaveBeenCalled();
    },
  );

  it('leaves omitted budgets to request preparation defaults', () => {
    writeStub({ judgment: typesafe });
    expect(readAutoJudgmentSettings()).not.toHaveProperty('jevBudget');
  });

  it.each([
    {},
    {
      maxBytes: 60000,
      targetBytes: 60000,
      maxEstimatedTokens: 60000,
      evidenceWindow: 8,
    },
    { targetBytes: 1 },
    { maxBytes: 70000 },
    { maxBytes: 1, targetBytes: 1, evidenceWindow: 1 },
    { evidenceWindow: 16, maxEstimatedTokens: 1000 },
  ])('accepts a positive integer partial budget %j', (jevBudget) => {
    writeStub({ autoMode: { jevBudget }, judgment: typesafe });
    expect(readAutoJudgmentSettings()).toEqual({
      classifier: 'jev',
      judgment: typesafe,
      jevBudget,
    });
  });

  it.each([
    null,
    [],
    true,
    'PRIVATE_BUDGET',
    0,
    { maxBytes: 0 },
    { maxBytes: -1 },
    { maxBytes: 1.5 },
    { targetBytes: 60001 },
    { maxBytes: 59999 },
    { maxBytes: 100, targetBytes: 101 },
    { maxEstimatedTokens: '60000' },
    { evidenceWindow: 0 },
    { unknownPrivateKey: 10 },
  ])(
    'makes invalid explicit budgets unavailable rather than using defaults: %j',
    (jevBudget) => {
      writeStub({ autoMode: { jevBudget } });
      const parseJudgment = vi.fn(() => typesafe);
      expect(
        readAutoJudgmentSettings({ defaultJudgment: managed, parseJudgment }),
      ).toEqual({ classifier: 'jev' });
      expect(parseJudgment).not.toHaveBeenCalled();
    },
  );

  it.each([NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects non-finite or unsafe integer limits',
    (limit) => {
      // JSON cannot encode non-finite numbers, but they must still fail closed as null.
      writeStub({
        autoMode: { jevBudget: { maxEstimatedTokens: limit } },
        judgment: typesafe,
      });
      expect(readAutoJudgmentSettings()).toEqual({ classifier: 'jev' });
    },
  );
});
