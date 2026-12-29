/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModReport } from '@qwen-code/qwen-code-core/mods/inspect.js';

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/mods/inspect.js', () => ({
  inspectMod: mocks.inspect,
  MOD_HOST_NAMES: ['terminal', 'headless', 'webShell'],
}));
vi.mock('../../config/settings.js', () => ({
  loadSettings: () => ({
    systemDefaults: { settings: {} },
    user: { settings: { pluginConfigs: { example: {} } } },
    system: { settings: {} },
  }),
}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
}));

import { formatModReport, handleValidate } from './validate.js';

const runs = (terminal: boolean, headless: boolean, webShell: boolean) => ({
  terminal,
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
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists what runs on each host', () => {
    const lines = formatModReport(report).split('\n');
    expect(lines[0]).toBe('Mod "example" loads.');
    // Columns are aligned with runs of spaces.
    const cells = lines.map((line) => line.trim().split(/ {2,}/));
    expect(cells.slice(2, 5)).toEqual([
      ['Hooks', 'Terminal', 'Headless', 'Web Shell'],
      ['tool.call', 'yes', 'yes', 'no'],
      ['ui.key', 'no', 'no', 'no', 'unknown name'],
    ]);
    expect(cells.slice(6, 8)).toEqual([
      ['Calls', 'Terminal', 'Headless', 'Web Shell'],
      ['$.fs.write', 'no', 'no', 'no'],
    ]);
    expect(lines[3].indexOf('yes')).toBe(lines[2].indexOf('Terminal'));
    expect(lines).toContain('Needs, not checked here: helper');
    expect(lines).toContain(
      'Your unsupportedEvents setting refuses it in: Headless, Web Shell',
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
    await handleValidate('./mod');
    expect(mocks.inspect).toHaveBeenCalledWith('./mod', [
      undefined,
      { example: {} },
      undefined,
    ]);
    expect(mocks.stdout).toHaveBeenCalledWith(formatModReport(report));
    expect(exit).not.toHaveBeenCalled();
  });

  it('fails for a Mod that does not load and for an extension without one', async () => {
    mocks.inspect.mockRejectedValueOnce(new Error('\u001b[31mBROKEN'));
    await handleValidate('./mod');
    expect(mocks.stderr).toHaveBeenLastCalledWith(
      'This Mod does not load: BROKEN',
    );
    mocks.inspect.mockResolvedValueOnce(undefined);
    await handleValidate('./mod');
    expect(mocks.stderr).toHaveBeenLastCalledWith(
      './mod has no Mod: its hooks manifest names no "modules".',
    );
    expect(exit.mock.calls).toEqual([[1], [1]]);
    expect(mocks.stdout).not.toHaveBeenCalled();
  });
});
