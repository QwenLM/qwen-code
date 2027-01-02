/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModReport } from '@qwen-code/qwen-code-core/mods/inspect.js';

const inspect = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/mods/inspect.js', () => ({
  inspectMod: inspect,
  MOD_HOST_NAMES: ['terminal', 'headless', 'webShell'],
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
  missingOptions: ['token'],
  dependencies: ['helper'],
};

describe('qwen extensions validate', () => {
  const written = { stdout: '', stderr: '' };

  beforeEach(() => {
    for (const name of ['stdout', 'stderr'] as const) {
      written[name] = '';
      vi.spyOn(process[name], 'write').mockImplementation(((
        text: string,
        done: () => void,
      ) => {
        written[name] += text;
        done();
        return true;
      }) as never);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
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
    expect(lines).toContain(
      'Ink needs the virtual history viewport for AssistantMessage and Thinking hooks.',
    );
    expect(lines).toContain('Needs, not checked here: helper');
    expect(lines).toContain('Needs these options set: token');
    const empty = formatModReport({
      name: 'example',
      hooks: [],
      calls: [],
      missingOptions: [],
      dependencies: [],
    });
    expect(empty).toContain('It registers no hooks.');
    expect(empty).toContain('No $ calls were found');
  });

  it('keeps text from the Mod on its own line', () => {
    const text = formatModReport({
      ...report,
      name: 'a\n\u001b[31mb',
      hooks: [{ name: 'ui.x\nMod "y" loads.', runs: runs(true, true, true) }],
      dependencies: ['c\nd'],
    });
    expect(text).toContain('Mod "a b" loads.\n');
    expect(text).toContain('\n  ui.x Mod "y" loads.  yes');
    expect(text).toContain('not checked here: c d\n');
  });

  it('prints the report and succeeds', async () => {
    inspect.mockResolvedValue(report);
    await handleValidate('./mod');
    expect(inspect).toHaveBeenCalledWith('./mod');
    expect(written).toEqual({
      stdout: `${formatModReport(report)}\n`,
      stderr: '',
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('fails for a Mod that does not load', async () => {
    inspect.mockRejectedValue(new Error('\u001b[31mBRO\nKEN'));
    await handleValidate('./mod');
    expect(written).toEqual({
      stdout: '',
      stderr: 'This Mod does not load: BRO KEN\n',
    });
    expect(process.exitCode).toBe(1);
  });

  it('fails on stderr if formatting the loaded Mod report fails', async () => {
    inspect.mockResolvedValue({
      ...report,
      get hooks() {
        throw new Error('BROKEN REPORT');
      },
    });
    await handleValidate('./mod');
    expect(written).toEqual({
      stdout: '',
      stderr: 'Could not format the Mod report: BROKEN REPORT\n',
    });
    expect(process.exitCode).toBe(1);
  });

  it('fails for an extension without a Mod', async () => {
    inspect.mockResolvedValue(undefined);
    await handleValidate('./mod');
    expect(written.stderr).toBe(
      './mod has no Mod: its hooks manifest names no "modules".\n',
    );
    expect(process.exitCode).toBe(1);
  });
});
