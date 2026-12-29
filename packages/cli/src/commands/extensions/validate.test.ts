/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOD_HOST_NAMES,
  type ModReport,
} from '@qwen-code/qwen-code-core/mods/inspect.js';

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
  settings: vi.fn(() => ({
    systemDefaults: { originalSettings: {} },
    user: { originalSettings: { pluginConfigs: { example: {} } } },
    system: { originalSettings: {} },
  })),
}));
vi.mock('@qwen-code/qwen-code-core/mods/inspect.js', () => ({
  inspectMod: mocks.inspect,
  MOD_HOST_NAMES: ['terminal', 'inkScrollback', 'headless', 'webShell'],
}));
vi.mock('@qwen-code/settings/config/settings.js', () => ({
  readSettingsSnapshot: mocks.settings,
  resolveOperatorModPluginConfigs: (
    scopes: Array<{ pluginConfigs?: unknown }>,
  ) => scopes.map(({ pluginConfigs }) => pluginConfigs),
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: vi.fn(),
}));

import { formatModReport, handleValidate } from './validate.js';

const runs = (terminal: boolean, headless: boolean, webShell: boolean) => ({
  terminal,
  inkScrollback: terminal,
  headless,
  webShell,
});
const report: ModReport = {
  name: 'example',
  hooks: [
    { name: 'tool.call', runs: runs(true, true, false) },
    { name: 'ui.key', runs: runs(false, false, false), isUnknown: true },
  ],
  calls: [{ name: '$.fs.write', runs: runs(false, false, false) }],
  refusedOn: ['headless', 'webShell'],
  dependencies: ['helper'],
};

describe('qwen extensions validate', () => {
  type WriteCallback = (error?: Error | null) => void;
  const writeImmediately = (
    _chunk: unknown,
    encoding?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean => {
    (typeof encoding === 'function' ? encoding : callback)?.();
    return true;
  };
  const stdout = vi.fn(writeImmediately);
  const stderr = vi.fn(writeImmediately);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process.stdout, 'write').mockImplementation(stdout);
    vi.spyOn(process.stderr, 'write').mockImplementation(stderr);
  });

  afterEach(() => vi.restoreAllMocks());

  it('lists what runs on each host', () => {
    const lines = formatModReport(report).split('\n');
    expect(lines[0]).toBe('Mod "example" loads.');
    // Columns are aligned with runs of spaces.
    const cells = lines.map((line) => line.trim().split(/ {2,}/));
    expect(cells.slice(2, 5)).toEqual([
      [
        'Hooks',
        'OpenTUI / Ink viewport',
        'Ink scrollback',
        'Headless',
        'Web Shell (legacy ACP)',
      ],
      ['tool.call', 'yes', 'yes', 'yes', 'no'],
      ['ui.key', 'no', 'no', 'no', 'no', 'unknown name'],
    ]);
    expect(cells.slice(6, 8)).toEqual([
      [
        'Calls',
        'OpenTUI / Ink viewport',
        'Ink scrollback',
        'Headless',
        'Web Shell (legacy ACP)',
      ],
      ['$.fs.write', 'no', 'no', 'no', 'no'],
    ]);
    expect(lines[3].indexOf('yes')).toBe(lines[2].indexOf('OpenTUI'));
    expect(lines).toContain('Needs, not checked here: helper');
    expect(lines).toContain(
      'Your unsupportedEvents setting refuses it in: Headless, Web Shell (legacy ACP)',
    );
    const empty = formatModReport({
      name: 'example',
      hooks: [],
      calls: [],
      refusedOn: [],
      dependencies: [],
    });
    expect(empty).toContain('It registers no hooks.');
    expect(empty).toContain('No $ calls were found');
  });

  it('checks with the operator options and succeeds', async () => {
    mocks.inspect.mockResolvedValue(report);
    await expect(handleValidate('./mod')).resolves.toBe(0);
    expect(mocks.settings).toHaveBeenCalledWith(process.cwd(), {
      environment: process.env,
      workspaceTrusted: false,
      tolerateUnsupportedVersion: true,
    });
    expect(mocks.inspect).toHaveBeenCalledWith('./mod', [
      undefined,
      { example: {} },
      undefined,
    ]);
    expect(stdout).toHaveBeenCalledWith(
      `${formatModReport(report)}\n`,
      expect.any(Function),
    );
  });

  it('fails for a Mod that does not load and for an extension without one', async () => {
    mocks.inspect.mockRejectedValueOnce(new Error('\u001b[31mBROKEN'));
    await expect(handleValidate('./mod')).resolves.toBe(1);
    expect(stderr).toHaveBeenLastCalledWith(
      'This Mod does not load: BROKEN\n',
      expect.any(Function),
    );
    mocks.inspect.mockResolvedValueOnce(undefined);
    await expect(handleValidate('./mod')).resolves.toBe(1);
    expect(stderr).toHaveBeenLastCalledWith(
      './mod has no supported Mod.\n',
      expect.any(Function),
    );
    expect(stdout).not.toHaveBeenCalled();
  });

  it('writes the refusal report and fails when every host rejects the Mod', async () => {
    mocks.inspect.mockResolvedValueOnce({
      ...report,
      refusedOn: MOD_HOST_NAMES,
    });
    await expect(handleValidate('./mod')).resolves.toBe(1);
    expect(stdout).toHaveBeenLastCalledWith(
      expect.stringContaining('Mod "example" is refused in every listed host.'),
      expect.any(Function),
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each([0, 1] as const)(
    'waits for the output before returning %s',
    async (code) => {
      const destination = code === 0 ? stdout : stderr;
      mocks.inspect.mockResolvedValueOnce(code === 0 ? report : undefined);
      let written: WriteCallback | undefined;
      destination.mockImplementationOnce((_chunk, encoding, callback) => {
        written = typeof encoding === 'function' ? encoding : callback;
        return false;
      });
      const finished = vi.fn();
      const validation = handleValidate('./mod').then(finished);
      await vi.waitFor(() => expect(written).toBeDefined());
      expect(finished).not.toHaveBeenCalled();
      written?.();
      await validation;
      expect(finished).toHaveBeenCalledWith(code);
    },
  );
});
