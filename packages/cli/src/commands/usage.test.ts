/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import yargs from 'yargs';
import { afterEach, expect, it, vi } from 'vitest';
import { usageCommand } from './usage.js';

const mocks = vi.hoisted(() => ({
  getUsage: vi.fn(),
  isSignedIn: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getUsage = mocks.getUsage;
    isSignedIn = mocks.isSignedIn;
  },
}));
vi.mock('../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
}));

const previousExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.clearAllMocks();
});

const run = (flag = '--json') =>
  yargs(['usage', flag])
    .command(usageCommand)
    .exitProcess(false)
    .showHelpOnFail(false)
    .fail((message) => {
      throw new Error(message);
    })
    .parseAsync();

it.each(['--no-json', '--json=false'])(
  'rejects %s before querying',
  async (flag) => {
    await expect(async () => run(flag)).rejects.toThrow('qwen usage --json');
    expect(mocks.getUsage).not.toHaveBeenCalled();
  },
);

it('prints one quota result without interactive output', async () => {
  const usage = { remainingPercent: 0, lowCredits: { zeroCredits: true } };
  mocks.getUsage.mockResolvedValue(usage);
  await run();
  expect(mocks.getUsage).toHaveBeenCalledTimes(1);
  expect(mocks.stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify(usage));
  expect(mocks.stderr).not.toHaveBeenCalled();
});

it.each([true, false])(
  'fails without printing server errors (signed in: %s)',
  async (signedIn) => {
    mocks.isSignedIn.mockReturnValue(signedIn);
    mocks.getUsage.mockRejectedValue(new Error('private details'));
    await run();
    expect(process.exitCode).toBe(1);
    expect(mocks.stdout).not.toHaveBeenCalled();
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining(signedIn ? 'try again' : '/auth'),
    );
    expect(mocks.stderr.mock.calls[0][0]).not.toContain('private details');
  },
);
